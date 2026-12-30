import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
/** backend/ 目录 */
export const backendRoot = path.resolve(path.dirname(__filename), '..');
/** 仓库根目录 */
export const repoRoot = path.resolve(backendRoot, '..');

/**
 * 读取 MOVIENEST_* 环境变量；依次兼容 SEROVELA_* 与 v1.x 的 PANHUB_* 旧变量名，
 * 老部署升级镜像后无需立即改 compose / .env 也能读到原配置。
 */
function envRaw(name) {
  for (const prefix of ['MOVIENEST_', 'SEROVELA_', 'PANHUB_']) {
    const value = process.env[`${prefix}${name}`];
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

function envInt(name, fallback) {
  const raw = envRaw(name);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const dataDir = path.resolve(envRaw('DATA_DIR') || path.join(backendRoot, 'data'));
const portFallback = Number.parseInt(process.env.PORT || '', 10) || 3000;

export const config = {
  env: process.env.NODE_ENV || 'development',
  isProd: process.env.NODE_ENV === 'production',
  version: '1.0.0',
  port: envInt('PORT', portFallback),
  host: envRaw('HOST') || '0.0.0.0',
  dataDir,
  dbFile: path.join(dataDir, 'movienest.db'),
  logsDir: path.join(envRaw('LOG_DIR') || dataDir, 'logs'),
  backupsDir: path.join(dataDir, 'backups'),
  secretsFile: path.join(dataDir, 'secrets.json'),
  publicDir: path.resolve(repoRoot, 'frontend', 'dist'),
  logLevel: envRaw('LOG_LEVEL') || (process.env.NODE_ENV === 'production' ? 'info' : 'debug'),
  /** 外部接口请求超时（毫秒） */
  httpTimeoutMs: envInt('HTTP_TIMEOUT_MS', 20000),
  /** 外部接口失败重试次数（不含首次） */
  httpRetries: envInt('HTTP_RETRIES', 2),
  /** 任务队列并发数 */
  taskConcurrency: envInt('TASK_CONCURRENCY', 2),
  /** SSE 心跳间隔 */
  sseHeartbeatMs: 25000,
  /** 自动同步调度轮询间隔 */
  schedulerTickMs: 60000,
  /** 图片代理内存缓存条数 */
  imageCacheEntries: envInt('IMAGE_CACHE', 200),
};

export function ensureDirs() {
  for (const dir of [config.dataDir, config.logsDir, config.backupsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
