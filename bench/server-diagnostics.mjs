// CI-only preload. Observe the Node HTTP boundary without changing engine code,
// request handling, timeouts, or benchmark acceptance criteria.
import { subscribe } from 'node:diagnostics_channel';
import { appendFileSync, writeFileSync } from 'node:fs';
import {
  constants,
  createHistogram,
  monitorEventLoopDelay,
  performance,
  PerformanceObserver,
} from 'node:perf_hooks';

const output = process.env.BENCH_SERVER_DIAGNOSTICS;
if (output) {
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  const started = performance.now();
  // Keep fixed-size histograms instead of retaining one entry per collection.
  // Report phases separately. Incremental marking is not a stop-the-world pause.
  const phases = new Map([
    [constants.NODE_PERFORMANCE_GC_MINOR, 'minor'],
    [constants.NODE_PERFORMANCE_GC_MAJOR, 'major'],
    [constants.NODE_PERFORMANCE_GC_INCREMENTAL, 'incremental'],
    [constants.NODE_PERFORMANCE_GC_WEAKCB, 'weakCallback'],
  ]);
  const gc = new Map(
    [...phases].map(([kind, name]) => [
      kind,
      { name, distribution: createHistogram({ figures: 3 }), total: 0 },
    ])
  );
  function observe(entries) {
    for (const entry of entries) {
      const phase = gc.get(entry.detail.kind);
      if (!phase) continue;
      phase.total += entry.duration;
      phase.distribution.record(Math.max(1, Math.round(entry.duration * 1e6)));
    }
  }
  const observer = new PerformanceObserver(list => observe(list.getEntries()));
  observer.observe({ entryTypes: ['gc'] });
  function gcReport() {
    observe(observer.takeRecords());
    const result = {};
    for (const { name, distribution, total } of gc.values()) {
      const { count } = distribution;
      result[name] = {
        count,
        total_ms: total,
        p95_ms: count ? distribution.percentile(95) / 1e6 : null,
        p99_ms: count ? distribution.percentile(99) / 1e6 : null,
        max_ms: count ? distribution.max / 1e6 : null,
      };
    }
    return result;
  }
  const servers = new WeakSet();
  const sockets = new Map();
  const samples = [];
  let accepted = 0;
  let requests = 0;
  let finished = 0;
  let aborted = 0;
  subscribe('http.server.request.start', ({ server, socket, response }) => {
    if (!servers.has(server)) {
      servers.add(server);
      server.on('connection', connection => {
        accepted++;
        sockets.set(connection, {
          port: connection.remotePort,
          acceptedAt: performance.now(),
          requests: 0,
          finished: 0,
        });
        connection.once('close', () => sockets.delete(connection));
      });
    }
    requests++;
    const state = sockets.get(socket);
    if (state) {
      state.requests++;
      state.lastRequestAt = performance.now();
    }
    response.once('finish', () => {
      finished++;
      if (state) {
        state.finished++;
        state.lastFinishAt = performance.now();
      }
    });
    response.once('close', () => {
      if (!response.writableFinished) aborted++;
    });
  });
  const interval = setInterval(() => {
    const now = performance.now();
    // Avoid materializing and filtering the entire socket map at high concurrency.
    const stalled = [];
    for (const socket of sockets.keys()) {
      const state = sockets.get(socket);
      if (state.requests > 0 && state.requests <= state.finished) continue;
      if (now - (state.lastRequestAt ?? state.acceptedAt) <= 2000) continue;
      stalled.push({
        ...state,
        bytesRead: socket.bytesRead,
        bytesWritten: socket.bytesWritten,
        writableLength: socket.writableLength,
      });
      if (stalled.length === 20) break;
    }
    samples.push({
      elapsed_ms: now - started,
      accepted,
      active: sockets.size,
      requests,
      finished,
      aborted,
      resource_usage: process.resourceUsage(),
      event_loop_utilization: performance.eventLoopUtilization().utilization,
      event_loop_delay_max_ms: delay.max / 1e6,
      memory: process.memoryUsage(),
      stalled,
    });
    if (process.env.BENCH_SAMPLE_LOG) {
      const { elapsed_ms, memory, event_loop_delay_max_ms } = samples.at(-1);
      appendFileSync(
        process.env.BENCH_SAMPLE_LOG,
        JSON.stringify({ elapsed_ms, memory, event_loop_delay_max_ms }) + '\n'
      );
    }
    if (samples.length > 600) samples.shift();
  }, 1000);
  interval.unref();
  const flush = () => {
    writeFileSync(
      output,
      JSON.stringify({ accepted, requests, finished, aborted, samples, gc: gcReport() })
    );
  };
  // Preserve evidence even if the engine cannot drain before CI's forced kill.
  process.once('SIGTERM', flush);
  process.once('exit', () => {
    clearInterval(interval);
    flush();
  });
}
