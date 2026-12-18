#!/usr/bin/env node

/**
 * ISR Engine CLI 主程序
 *
 * 主入口，负责命令注册和程序协调
 */

import { Command } from 'commander';
import pkg from '../../package.json';

import { alignDependencies } from './align';
import { inspectRuntime } from './doctor';
import { startDevServer } from './dev';
import { startProductionServer } from './start';
import { startFallbackProxy } from './fallback';
import { addServerBindingOptions } from './serverOptions';
import { logger } from '@/logger';
import { DEFAULT_PORT } from '@/config/defaults';

const program = new Command();

/**
 * 主程序配置
 */
program
  .name('isr-engine')
  .description('ISR Engine — Vite + React 19 RSC 的 ISR/SSG/SSR 编排层')
  // Existing launchers may append positional arguments after the server flags.
  .allowExcessArguments(true)
  .version(pkg.version);

program
  .command('align')
  .description('预览当前引擎所需的应用依赖版本')
  .option('--write', '将配套版本写入当前应用的 package.json')
  .action(({ write }: { write?: boolean }) => {
    try {
      const changes = alignDependencies(process.cwd(), write);
      console.log('Node.js ' + pkg.engines.node);
      if (!changes.length) return console.log('依赖声明已对齐');
      console.log(changes.join('\n'));
      console.log(
        write
          ? '已写入 package.json。请运行项目的安装命令，再执行 isr-engine doctor。'
          : '仅预览。添加 --write 可写入 package.json。'
      );
    } catch (error) {
      console.error(error instanceof Error ? error.message : '无法读取或写入 package.json');
      process.exitCode = 1;
    }
  });

program
  .command('doctor')
  .description('核对当前项目的 Node.js 和依赖版本')
  .action(() => {
    const rows = inspectRuntime(process.cwd());
    for (const row of rows) {
      console.log(
        row.ok ? 'OK' : 'FAIL',
        row.name,
        row.current ?? '无法读取',
        '要求',
        row.required
      );
    }
    if (rows.some(row => !row.ok)) {
      process.exitCode = 1;
      for (const row of rows.filter(item => !item.ok)) {
        if (row.name === 'node') console.error('请切换至 Node.js ' + row.required);
        else
          console.error(
            'pnpm add -E ' + (row.name === 'vite' ? '-D ' : '') + row.name + '@' + row.required
          );
      }
    }
  });

/**
 * dev 命令 - 开发服务器
 */
addServerBindingOptions(program.command('dev').description('启动开发服务器'))
  .option('--open', '启动后自动打开浏览器', true)
  .option('--no-open', '启动后不自动打开浏览器')
  .action(async options => {
    try {
      await startDevServer(options);
    } catch (error) {
      logger.error('[CLI]', '开发服务器启动失败', error);
      process.exit(1);
    }
  });

/**
 * start 命令 - 生产服务器
 */
addServerBindingOptions(program.command('start').description('启动生产服务器')).action(
  async options => {
    try {
      await startProductionServer(options);
    } catch (error) {
      logger.error('[CLI]', '生产服务器启动失败', error);
      process.exit(1);
    }
  }
);

/**
 * test-fallback-local 命令 - 本地 SSR→SPA 降级链路验证代理（nginx error_page 等价物）
 * 仅本地开发用；生产环境用 nginx
 */
program
  .command('test-fallback-local')
  .description('本地启动 fallback 代理，验证 SSR 死时自动切到 SPA shell')
  .option('-p, --port <port>', '本地代理监听端口', '8080')
  .option('--ssr-port <port>', 'SSR 上游端口', String(DEFAULT_PORT))
  .option('--api-port <port>', 'API/mock 上游端口', '3001')
  .option('--dist <path>', 'dist 根目录（含 client/ + spa/）', './dist')
  .action(options => {
    try {
      startFallbackProxy(options);
    } catch (error) {
      logger.error('[CLI]', 'test-fallback-local proxy 启动失败', error);
      process.exit(1);
    }
  });

// 主程序入口 - 直接执行
program.parse();
