/**
 * 服务器类型定义
 */

import type { Express } from 'express';
import type { ProxyTrustPolicy } from '../types';
import type { Server } from 'node:http';
import type { ViteDevServer } from 'vite';

/** 路由注册函数 */
export type RouteSetupFn = (requestHandler: Express) => void;

/** 服务器配置 */
export interface ServerConfig {
  /** Express trust proxy policy; defaults to false. Prefer explicit proxy addresses/CIDRs. */
  trustProxy?: ProxyTrustPolicy;
  port: number;
  host?: string;
  /** true: port in use fails fast; false: try following ports for local dev ergonomics. */
  strictPort?: boolean;
}

/** Node origin HTTP/1.1 服务器实例 */
export type ServerInstance = Server;

/** startServer 返回值 */
export interface ServerStartResult {
  server: ServerInstance;
  url: string;
}

/** 服务器上下文 */
export interface ServerContext {
  /** Express 请求处理器 */
  requestHandler: Express;
  /** Vite 开发中间件（仅开发模式） */
  viteDevMiddleware: ViteDevServer | null;
  /** 底层 HTTP 服务器实例 */
  httpServer: ServerInstance | null;
  /** 是否开发模式 */
  isDev: boolean;
  /** 已加载的生产 manifest（仅生产模式） */
  manifest: Record<string, unknown> | null;
  /** 服务启动 URL（startServer 填入） */
  url?: string;
}
