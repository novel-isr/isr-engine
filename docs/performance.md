# 性能测量与过载处理

## 在同一台机器复测

使用仓库锁定的 Node 和 pnpm，保持 CPU、内存限额和模拟数据一致。在引擎仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --dir bench/app run build
SOAK_CONNECTIONS=100 SOAK_SECONDS=60 pnpm bench:soak
```

脚本启动一个生产进程和一个本机模拟 CMS。每次回源延迟 20 ms，返回 60 篇文章摘要和 1,000 条翻译。负载交替请求 SSR HTML 和 Flight，每段最长 30 秒，包含内容校验。该页面直接 fetch，测量渲染并发对上游的影响。单独的加载器限流由单元测试覆盖。

- `test-results/soak/<时间戳>/traffic.jsonl` 按段记录 QPS、P95/P99（毫秒）、错误、回源次数和并发峰值。回源数包含预热和收尾请求。非 2xx、内容不符或请求出错会使测试失败。
- `memory.jsonl` 每秒记录服务端内存（字节）和事件循环延迟。压测客户端与模拟 CMS 的内存不计入服务端 RSS。
- `server.json` 保留最后 600 次采样、全程 GC 分布和请求计数。应按时间窗口比较预热后 RSS、堆使用量低点和尾延迟。
- 在独立压测机设置 `SOAK_SECONDS=86400` 或 `259200` 做 24 或 72 小时测试。先用短测挑选可持续负载。请勿用短测推断长期内存稳定性。

发布工作流调用 `.github/workflows/bench.yml`，对同一工作负载的两个提交分别测缓存命中、SSR 和再生成。发布使用 10 并发，定时任务默认使用 10、100、1,000 并发。CMS 场景另做短时正确性检查，结果随基准数据上传。比较吞吐时也要检查 P99、拒绝数和回源峰值。

## 调度与回源

生产环境中，缓存命中和静态文件可以直接返回。进入渲染的请求共用一条 FIFO 队列，默认最多同时渲染 96 个，最多等待 1,024 个，等待上限 5 秒。每轮事件循环最多启动 16 个，响应流结束或中断后释放名额。等待超时或队满返回 503，附带 `Retry-After: 1` 和 `X-ISR-Overload: timeout` 或 `full`，响应禁止缓存。

在 `server.renderLimits` 设置 `maxActive`、`maxQueued`、`maxWaitMs`，以及可选的进程 RSS 预算 `rssBudgetMiB`。等待上限设为 0 个请求时，无法立即启动的请求直接被拒绝。内存使用率取 V8 堆占上限的比例与 RSS 占配置预算比例的较高值。有请求时每秒最多采样一次。达到 90% 时并发目标减半，最低为初始上限的八分之一，低于 75% 后逐步恢复。已有渲染继续执行。该机制无法保证 RSS 硬上限。

`createCachedFetcher` 先合并相同键，再限制不同键的并发。默认每个加载器最多执行 16 个任务，排队 128 个，最长等待 1 秒。内置元数据请求在同一运行时共享一组限额。多个自定义加载器可共享同一个实例。

```ts
import { createOriginLimiter } from 'isr-engine/site-hooks';

const originLimiter = createOriginLimiter({ maxActive: 8, maxQueued: 32, maxWaitMs: 500 });
// 在多个 createCachedFetcher 的 options 中传入同一个 originLimiter。
// 直接请求也可以显式使用它，并将读取响应体纳入执行时间。
const signal = AbortSignal.timeout(2000);
const data = await originLimiter(async () => {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}, signal);
```

排队超时或队满抛出 `OriginBusyError`。加载器可按配置使用旧数据或降级值。等待超时只限制排队时长，已开始的请求需要自行设置网络超时。普通 fetch 不会被全局拦截。预算按进程计算，部署多个 worker 或副本时需给上游预留总容量。

## 排查顺序

1. 查看 `X-Cache-Status` 与 `X-Cache-Stale-Reason`，区分未命中、后台刷新和个性化请求绕过缓存。
2. 同时观察 `isr_render_active`、`isr_render_waiting` 和 `isr_render_rejections_total{reason}`。排队持续增长时先定位上游耗时、CPU 和响应背压。
3. 用 `isr_http_request_duration_seconds` 按路由与缓存状态比较尾延迟。调高并发前检查 RSS、GC 和上游承载能力。
