import { createHmac } from 'node:crypto';
import { getSetting } from '../settings/settings.service.js';
import { Errors } from '../../utils/errors.js';

const WEBHOOK_TIMEOUT_MS = 8000;
const USER_AGENT = 'MovieNest-Webhook/1.0';
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'upgrade']);

function parseCustomHeaders(raw) {
  if (!raw) return {};
  let parsed;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    throw Errors.validation('自定义请求头不是合法的 JSON 对象');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Errors.validation('自定义请求头必须是 JSON 对象，例如 {"Authorization":"Bearer lpk_api_xxx"}');
  }
  const headers = {};
  for (const [name, value] of Object.entries(parsed)) {
    const key = String(name).trim();
    if (!HEADER_NAME.test(key) || FORBIDDEN_HEADERS.has(key.toLowerCase())) continue;
    if (value === null || value === undefined) continue;
    headers[key] = String(value);
  }
  return headers;
}

/** 事件来源标识：下游（如 LitePan 自动联动）可按 source 精确过滤，默认保持旧版 PanHub 兼容值由设置决定 */
function getWebhookSource() {
  return String(getSetting('webhook.source') || 'movienest').trim() || 'movienest';
}

/** 读取下游返回的联动命中数（兼容顶层 matched 与 { ok, data: { matched } } 两种格式） */
function parseMatchCount(responseBody) {
  try {
    const parsed = JSON.parse(responseBody || '{}');
    const raw = parsed?.matched ?? parsed?.data?.matched;
    return raw === undefined || raw === null || raw === '' ? null : Number(raw);
  } catch {
    return null;
  }
}

function normalizeUrl(url) {
  const text = String(url || '').trim();
  if (!text) throw Errors.validation('请先填写 Webhook 地址');
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw Errors.validation('Webhook 地址格式不正确，需为完整的 http/https 地址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw Errors.validation('Webhook 地址仅支持 http 或 https');
  }
  return parsed.toString();
}

/**
 * 发送一次 Webhook POST。
 * 成功返回 { status, responseBody }；非 2xx 或网络异常抛出明确错误（由调用方决定容错）。
 */
export async function sendWebhook({ url, secret = '', headers: customHeaders = '', payload, timeoutMs = WEBHOOK_TIMEOUT_MS }) {
  const target = normalizeUrl(url);
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'User-Agent': USER_AGENT,
    'X-MovieNest-Event': String(payload?.event || ''),
    ...parseCustomHeaders(customHeaders),
  };
  if (secret) {
    const signature = createHmac('sha256', secret).update(body).digest('hex');
    headers['X-MovieNest-Signature'] = `sha256=${signature}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(target, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
      redirect: 'follow',
    });
    const text = await response.text();
    const responseBody = text.length > 500 ? `${text.slice(0, 500)}…` : text;
    if (!response.ok) {
      throw Errors.upstream(`Webhook 返回 HTTP ${response.status}${responseBody ? `：${responseBody}` : ''}`, {
        status: response.status,
        body: responseBody,
      });
    }
    return { status: response.status, responseBody, url: target, matched: parseMatchCount(responseBody) };
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw Errors.upstream(`Webhook 请求超时（${timeoutMs}ms）`, { kind: 'timeout' });
    }
    if (error?.name === 'AppError') throw error;
    throw Errors.upstream(`Webhook 请求失败：${error.message}`, { kind: 'network' });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 入库 / 补缺 / 追更确有文件落盘后触发通知（默认 ingest.completed，兼容下游刷新 STRM 等联动）：
 * 发送失败只记日志，绝不影响主任务结果。result.extra 可附带来源等扩展字段。
 */
export async function triggerIngestWebhook(result, { log = () => {}, event = 'ingest.completed' } = {}) {
  if (getSetting('webhook.enabled') !== true) return { sent: false, reason: 'disabled' };
  const url = String(getSetting('webhook.url') || '').trim();
  if (!url) return { sent: false, reason: 'no-url' };

  const rawTmdbId = result.tmdbId;
  const tmdbId = rawTmdbId === null || rawTmdbId === undefined || rawTmdbId === ''
    ? null
    : (Number.isFinite(Number(rawTmdbId)) ? Number(rawTmdbId) : rawTmdbId);
  const eventSource = getWebhookSource();
  const payload = {
    event,
    source: eventSource,
    path: result.targetPath ?? '',
    timestamp: new Date().toISOString(),
    data: {
      runId: result.runId ?? null,
      tmdbId,
      type: result.type ?? null,
      title: result.title ?? null,
      year: result.year ?? null,
      movedFiles: result.movedFiles ?? 0,
      skippedFiles: result.skippedFiles ?? 0,
      targetPath: result.targetPath ?? null,
      message: result.message ?? null,
      scanTaskIds: result.scanTaskIds || [],
      downloadRunId: result.downloadRunId ?? null,
      downloadTaskId: result.downloadTaskId ?? null,
      ...(result.extra || {}),
    },
  };
  try {
    const sent = await sendWebhook({
      url,
      secret: getSetting('webhook.secret') || '',
      headers: getSetting('webhook.headers') || '',
      payload,
    });
    log('info', `媒体更新 Webhook 已送达（HTTP ${sent.status}）`, { url, event, source: eventSource });
    if (sent.matched === 0) {
      log('warn', `媒体更新 Webhook 已送达但未命中下游联动规则（event=${event}, source=${eventSource}），请检查接收端事件名与来源标识`, { url, event, source: eventSource });
    }
    return { sent: true, status: sent.status, matched: sent.matched };
  } catch (error) {
    log('warn', `媒体更新 Webhook 发送失败：${error.message}`, { url });
    return { sent: false, error: error.message };
  }
}

/**
 * 设置页「测试 Webhook」：默认发送 ingest.completed 示例事件，
 * 与真实入库成功通知一致，可直接验证下游自动化（如 LitePan 刷新 STRM）。
 * 允许传未保存的草稿 url/secret/headers，并可指定 event 覆盖事件名。
 */
export async function testWebhook({ url, secret, headers, event = 'ingest.completed', source } = {}) {
  const target = normalizeUrl(url === undefined ? getSetting('webhook.url') : url);
  const signingSecret = secret === undefined ? (getSetting('webhook.secret') || '') : (secret || '');
  const customHeaders = headers === undefined ? (getSetting('webhook.headers') || '') : (headers || '');
  const eventName = String(event || 'ingest.completed').trim() || 'ingest.completed';
  const sourceName = source === undefined
    ? getWebhookSource()
    : (String(source || '').trim() || getWebhookSource());
  return sendWebhook({
    url: target,
    secret: signingSecret,
    headers: customHeaders,
    payload: {
      event: eventName,
      source: sourceName,
      path: '',
      timestamp: new Date().toISOString(),
      data: {
        runId: null,
        tmdbId: 550,
        type: 'movie',
        title: '示例影片',
        year: 1999,
        movedFiles: 1,
        skippedFiles: 0,
        targetPath: '',
        message: '这是 MovieNest 的测试通知，收到即表示 Webhook 配置可用。',
        scanTaskIds: [],
        downloadRunId: null,
        downloadTaskId: null,
        example: true,
      },
    },
  });
}
