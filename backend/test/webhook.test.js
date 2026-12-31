import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHmac } from 'node:crypto';

const { startHarness } = await import('./harness.js');
const h = await startHarness();
const { testWebhook, triggerIngestWebhook } = await import('../src/modules/webhook/webhook.service.js');

let receiver;
let receiverUrl;
let received = [];
let responseStatus = 200;
let responseBodyOverride = null;
const mockServers = [];
const localRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'movienest-webhook-'));

test.before(async () => {
  receiver = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({
        method: req.method,
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(responseStatus, { 'Content-Type': 'application/json' });
      res.end(responseBodyOverride ?? JSON.stringify({ ok: responseStatus < 400 }));
    });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  receiverUrl = `http://127.0.0.1:${receiver.address().port}/hook`;
});

test.after(async () => {
  for (const server of mockServers) await server.close();
  fs.rmSync(localRoot, { recursive: true, force: true });
  await new Promise((resolve) => receiver.close(resolve));
  await h.close();
});

test('设置定义包含 Webhook 五项，默认关闭且敏感项不回显', async () => {
  const { body } = await h.api('/api/settings');
  assert.equal(body.ok, true);
  const enabled = body.data.find((item) => item.key === 'webhook.enabled');
  const url = body.data.find((item) => item.key === 'webhook.url');
  const source = body.data.find((item) => item.key === 'webhook.source');
  const secret = body.data.find((item) => item.key === 'webhook.secret');
  const headers = body.data.find((item) => item.key === 'webhook.headers');
  assert.equal(enabled.group, 'webhook');
  assert.equal(enabled.value, false);
  assert.equal(url.value, '');
  assert.equal(source.value, 'movienest');
  assert.equal(secret.sensitive, true);
  assert.equal(secret.value, '');
  assert.equal(headers.sensitive, true);
  assert.equal(headers.value, '');
});

test('测试接口：无地址或非法协议返回 422', async () => {
  const empty = await h.api('/api/settings/webhook/test', { method: 'POST', body: {} });
  assert.equal(empty.status, 422);

  const bad = await h.api('/api/settings/webhook/test', {
    method: 'POST',
    body: { url: 'file:///etc/passwd' },
  });
  assert.equal(bad.status, 422);
});

test('测试接口：草稿地址可直接测试并附带 HMAC 签名', async () => {
  received = [];
  responseStatus = 200;
  const { body } = await h.api('/api/settings/webhook/test', {
    method: 'POST',
    body: { url: receiverUrl, secret: 'my-secret' },
  });
  assert.equal(body.ok, true);
  assert.equal(body.data.status, 200);
  assert.equal(received.length, 1);
  const req = received[0];
  assert.equal(req.method, 'POST');
  assert.equal(req.body.event, 'ingest.completed');
  assert.equal(req.body.source, 'movienest');
  assert.equal(req.body.data.example, true);
  assert.equal(req.headers['x-movienest-event'], 'ingest.completed');
  const expected = createHmac('sha256', 'my-secret').update(JSON.stringify(req.body)).digest('hex');
  assert.equal(req.headers['x-movienest-signature'], `sha256=${expected}`);
});

test('测试接口：可通过 event 参数覆盖事件名', async () => {
  received = [];
  const { body } = await h.api('/api/settings/webhook/test', {
    method: 'POST',
    body: { url: receiverUrl, event: 'webhook.test' },
  });
  assert.equal(body.ok, true);
  assert.equal(received[0].body.event, 'webhook.test');
});

test('测试接口：目标返回非 2xx 时明确报错', async () => {
  received = [];
  responseStatus = 500;
  const { status, body } = await h.api('/api/settings/webhook/test', {
    method: 'POST',
    body: { url: receiverUrl },
  });
  assert.equal(status, 502);
  assert.match(body.error.message, /HTTP 500/);
  responseStatus = 200;
});

test('入库成功 Webhook：未启用时不发送；启用后发送完整 payload 且失败不影响主流程', async () => {
  received = [];
  const logs = [];
  const log = (level, text) => logs.push({ level, text });
  const result = {
    runId: 7, tmdbId: 550, type: 'movie', title: '示例影片', year: 1999,
    movedFiles: 2, skippedFiles: 1, targetPath: '/MovieNest/示例影片 (1999)',
    message: '已整理 2 个文件', scanTaskIds: [11], downloadRunId: null, downloadTaskId: null,
  };

  const disabled = await triggerIngestWebhook(result, { log });
  assert.deepEqual(disabled, { sent: false, reason: 'disabled' });
  assert.equal(received.length, 0);

  await h.api('/api/settings', {
    method: 'PUT',
    body: { values: { 'webhook.enabled': true, 'webhook.url': receiverUrl, 'webhook.secret': 'ingest-secret' } },
  });
  const sent = await triggerIngestWebhook(result, { log });
  assert.equal(sent.sent, true);
  assert.equal(received.length, 1);
  assert.equal(received[0].body.event, 'ingest.completed');
  assert.equal(received[0].body.data.tmdbId, 550);
  assert.equal(received[0].body.data.movedFiles, 2);
  const expected = createHmac('sha256', 'ingest-secret').update(JSON.stringify(received[0].body)).digest('hex');
  assert.equal(received[0].headers['x-movienest-signature'], `sha256=${expected}`);

  // 目标异常时返回失败结果，不抛出异常
  responseStatus = 503;
  const failed = await triggerIngestWebhook(result, { log });
  assert.equal(failed.sent, false);
  assert.match(failed.error, /HTTP 503/);
  assert.ok(logs.some((entry) => entry.level === 'warn' && entry.text.includes('Webhook 发送失败')));
  responseStatus = 200;
});

test('事件来源 source 可配置，兼容 LitePan 旧版 PanHub 规则', async () => {
  received = [];
  await h.api('/api/settings', {
    method: 'PUT',
    body: { values: { 'webhook.source': 'panhub' } },
  });
  const { body } = await h.api('/api/settings/webhook/test', { method: 'POST', body: {} });
  assert.equal(body.ok, true);
  assert.equal(received[0].body.source, 'panhub');

  await triggerIngestWebhook({ tmdbId: 1, movedFiles: 1 }, { log: () => {} });
  assert.equal(received[1].body.source, 'panhub');

  const draft = await h.api('/api/settings/webhook/test', {
    method: 'POST',
    body: { source: 'custom-source' },
  });
  assert.equal(draft.body.ok, true);
  assert.equal(received[2].body.source, 'custom-source');

  await h.api('/api/settings', {
    method: 'PUT',
    body: { values: { 'webhook.source': 'movienest' } },
  });
});

test('下游返回 matched=0 时明确告警，避免 HTTP 200 静默失效', async () => {
  received = [];
  responseBodyOverride = JSON.stringify({ ok: true, data: { matched: 0, triggered: [] } });
  const logs = [];
  const sent = await triggerIngestWebhook({ tmdbId: 1, movedFiles: 1 }, {
    log: (level, text) => logs.push({ level, text }),
  });
  assert.equal(sent.sent, true);
  assert.equal(sent.matched, 0);
  assert.ok(logs.some((entry) => entry.level === 'warn' && entry.text.includes('未命中下游联动规则')));
  responseBodyOverride = null;
});

test('已保存的签名密钥在未传草稿 secret 的测试请求中继续生效', async () => {
  received = [];
  const { body } = await h.api('/api/settings/webhook/test', { method: 'POST', body: {} });
  assert.equal(body.ok, true);
  assert.equal(received.length, 1);
  const expected = createHmac('sha256', 'ingest-secret').update(JSON.stringify(received[0].body)).digest('hex');
  assert.equal(received[0].headers['x-movienest-signature'], `sha256=${expected}`);
});

test('自定义请求头：支持 API Key 鉴权头，非法 JSON 返回 422', async () => {
  received = [];
  const bad = await h.api('/api/settings/webhook/test', {
    method: 'POST',
    body: { url: receiverUrl, headers: 'not-json' },
  });
  assert.equal(bad.status, 422);
  assert.match(bad.body.error.message, /JSON/);

  const { body } = await h.api('/api/settings/webhook/test', {
    method: 'POST',
    body: {
      url: receiverUrl,
      headers: JSON.stringify({ Authorization: 'Bearer lpk_api_draft', 'X-API-Key': 'lpk_api_draft' }),
    },
  });
  assert.equal(body.ok, true);
  assert.equal(received.length, 1);
  assert.equal(received[0].headers.authorization, 'Bearer lpk_api_draft');
  assert.equal(received[0].headers['x-api-key'], 'lpk_api_draft');

  await h.api('/api/settings', {
    method: 'PUT',
    body: { values: { 'webhook.headers': JSON.stringify({ Authorization: 'Bearer lpk_api_saved' }) } },
  });
  received = [];
  const sent = await triggerIngestWebhook({ tmdbId: 1, movedFiles: 1 }, { log: () => {} });
  assert.equal(sent.sent, true);
  assert.equal(received[0].headers.authorization, 'Bearer lpk_api_saved');
  assert.equal(received[0].body.event, 'ingest.completed');
  assert.equal(received[0].body.source, 'movienest');
  await h.api('/api/settings', { method: 'PUT', body: { values: { 'webhook.headers': '' } } });
});

test('端到端：添加入库成功后自动发送 ingest.completed Webhook', async () => {
  const { createMockTmdb } = await import('./mock-tmdb.js');
  const { createMockPansou } = await import('./mock-pansou.js');
  const { createMockQuark } = await import('./mock-quark.js');
  const tmdb = await createMockTmdb({ apiKey: 'test-tmdb-key' });
  const pansou = await createMockPansou({
    fixtures: {
      三体: [
        {
          title: '三体 全30集 S01 2023 1080p WEB-DL H264',
          content: '三体 全30集',
          datetime: '2026-12-11T09:50:28Z',
          links: [{ type: 'quark', url: 'https://pan.quark.cn/s/threebody30', password: '' }],
          images: [],
        },
      ],
    },
  });
  const quark = await createMockQuark({
    cookie: 'webhook-cookie',
    share: {
      shareId: 'threebody30',
      passcode: '',
      title: '三体 第一季',
      items: [
        { name: 'S01E01.mp4', size: 800 },
        { name: 'S01E02.mp4', size: 810 },
      ],
    },
    tree: [
      {
        name: 'MovieNest临时转存',
        isDir: true,
        children: [
          {
            name: '别的剧 (2024)',
            isDir: true,
            children: [
              { name: '别的剧 - S01E01.mp4', size: 900 },
              { name: '别的剧 - S01E02.mp4', size: 910 },
            ],
          },
        ],
      },
    ],
  });
  mockServers.push(tmdb, pansou, quark);

  await h.api('/api/settings', {
    method: 'PUT',
    body: {
      values: {
        'tmdb.apiKey': 'test-tmdb-key',
        'tmdb.baseUrl': tmdb.url,
        'tmdb.imageBaseUrl': 'https://img.test/t/p',
        'tmdb.language': 'zh-CN',
        'pansou.baseUrl': pansou.url,
        'quark.cookie': quark.cookie,
        'quark.driveEndpoint': quark.endpoints.drive,
        'quark.shareEndpoint': quark.endpoints.share,
        'quark.accountEndpoint': quark.endpoints.account,
        'ingest.notifyScan': false,
        'local.tvDir': localRoot,
        'webhook.enabled': true,
        'webhook.url': receiverUrl,
      },
    },
  });

  received = [];
  const createdRun = await h.api('/api/ingest/run', {
    method: 'POST',
    body: { tmdbId: '108545', type: 'series' },
  });
  assert.equal(createdRun.status, 200, JSON.stringify(createdRun.body));
  const task = await h.waitForTask(createdRun.body.data.task.id);
  assert.equal(task.status, 'completed', task.error);
  assert.equal(task.result?.status, 'completed', JSON.stringify(task.result));
  assert.equal(received.length, 1, '入库成功应发送一次 Webhook');
  assert.equal(received[0].body.event, 'ingest.completed');
  assert.equal(received[0].body.data.tmdbId, 108545);
  assert.equal(received[0].body.data.title, '三体');
  assert.equal(received[0].body.data.type, 'series');
  assert.ok(received[0].body.data.movedFiles >= 1);
});

test('勾选下载的添加入库：不通知媒体库刷新，也不发送 Webhook', async () => {
  const { createMockTmdb } = await import('./mock-tmdb.js');
  const { createMockPansou } = await import('./mock-pansou.js');
  const { createMockQuark } = await import('./mock-quark.js');
  const tmdb = await createMockTmdb({ apiKey: 'test-tmdb-key' });
  const pansou = await createMockPansou({
    fixtures: {
      三体: [
        {
          title: '三体 全30集 S01 2023 1080p WEB-DL H264',
          content: '三体 全30集',
          datetime: '2026-12-11T09:50:28Z',
          links: [{ type: 'quark', url: 'https://pan.quark.cn/s/threebody30', password: '' }],
          images: [],
        },
      ],
    },
  });
  const quark = await createMockQuark({
    cookie: 'webhook-download-cookie',
    share: {
      shareId: 'threebody30',
      passcode: '',
      title: '三体 第一季',
      items: [
        { name: 'S01E01.mp4', size: 800 },
        { name: 'S01E02.mp4', size: 810 },
      ],
    },
  });
  mockServers.push(tmdb, pansou, quark);

  await h.api('/api/settings', {
    method: 'PUT',
    body: {
      values: {
        'tmdb.apiKey': 'test-tmdb-key',
        'tmdb.baseUrl': tmdb.url,
        'tmdb.imageBaseUrl': 'https://img.test/t/p',
        'tmdb.language': 'zh-CN',
        'pansou.baseUrl': pansou.url,
        'quark.cookie': quark.cookie,
        'quark.driveEndpoint': quark.endpoints.drive,
        'quark.shareEndpoint': quark.endpoints.share,
        'quark.accountEndpoint': quark.endpoints.account,
        'ingest.notifyScan': true,
        'local.tvDir': localRoot,
        'webhook.enabled': true,
        'webhook.url': receiverUrl,
      },
    },
  });

  received = [];
  const createdRun = await h.api('/api/ingest/run', {
    method: 'POST',
    body: { tmdbId: '108545', type: 'series', downloadToLocal: true },
  });
  assert.equal(createdRun.status, 200, JSON.stringify(createdRun.body));
  const task = await h.waitForTask(createdRun.body.data.task.id);
  assert.equal(task.status, 'completed', task.error);
  assert.ok(task.result?.downloadRunId, '应已添加到下载');
  assert.deepEqual(task.result?.scanTaskIds || [], [], '勾选下载时不应通知媒体库扫描');
  assert.equal(received.length, 0, '勾选下载时不应发送入库 Webhook');
});

let supplementSeq = 0;
/** 造一部有媒体库来源、已播出到 E5 但只有 E1 的剧，并配好 PanSou + 夸克分享 */
async function setupSupplementWebhookEnv({ title, shareId, cookie }) {
  supplementSeq += 1;
  const { createMockPansou } = await import('./mock-pansou.js');
  const { createMockQuark } = await import('./mock-quark.js');
  const { getDb } = await import('../src/database/client.js');
  const db = getDb();
  const serverId = Number(
    db.prepare("INSERT INTO library_server (name, type, base_url, api_key, status) VALUES (?, 'emby', 'http://127.0.0.1:9', 'x', 'unknown')")
      .run(`webhook-supp-${supplementSeq}`).lastInsertRowid,
  );
  const itemId = Number(
    db.prepare(
      `INSERT INTO media_item (type, title, original_title, year, match_key, metadata_state, tmdb_id)
       VALUES ('series', ?, ?, 2024, ?, 'matched', ?)`,
    ).run(title, title, `series|webhook|${supplementSeq}`, `tmdb-webhook-${supplementSeq}`).lastInsertRowid,
  );
  db.prepare("INSERT INTO media_item_source (media_item_id, server_id, external_id, item_type) VALUES (?, ?, ?, 'series')")
    .run(itemId, serverId, `ext-webhook-${supplementSeq}`);
  const seasonId = Number(
    db.prepare("INSERT INTO season (media_item_id, season_number, title, source, expected_episode_count) VALUES (?, 1, '第 1 季', 'tmdb', 5)")
      .run(itemId).lastInsertRowid,
  );
  for (let n = 1; n <= 5; n += 1) {
    const epId = Number(
      db.prepare("INSERT INTO episode (media_item_id, season_id, season_number, episode_number, title, air_date, source, aired) VALUES (?, ?, 1, ?, ?, '2026-11-01', 'tmdb', 1)")
        .run(itemId, seasonId, n, `第 ${n} 集`).lastInsertRowid,
    );
    if (n === 1) {
      db.prepare(
        `INSERT INTO media_file (server_id, media_item_id, episode_id, file_type, season_number, episode_number, external_item_id, path)
         VALUES (?, ?, ?, 'episode', 1, ?, ?, ?)`,
      ).run(serverId, itemId, epId, n, `file-webhook-${supplementSeq}-${n}`, `/tv/${title}/S01E${n}.mp4`);
    }
  }
  const children = [2, 3, 4, 5].map((n) => ({ name: `S01E0${n}.mp4`, size: 800 * 1024 * 1024 }));
  const quark = await createMockQuark({
    cookie,
    share: {
      shareId,
      passcode: '',
      title: `${title} 第一季`,
      items: [{ name: `${title} S01`, isDir: true, children }],
    },
  });
  const pansou = await createMockPansou({
    fixtures: {
      [title]: [
        {
          title: `${title} S01E02-E05 1080p H265`,
          content: '',
          datetime: '2026-12-11T00:00:00Z',
          links: [{ type: 'quark', url: `https://pan.quark.cn/s/${shareId}`, password: '' }],
        },
      ],
    },
  });
  mockServers.push(quark, pansou);
  await h.api('/api/settings', {
    method: 'PUT',
    body: {
      values: {
        'pansou.baseUrl': pansou.url,
        'quark.cookie': quark.cookie,
        'quark.driveEndpoint': quark.endpoints.drive,
        'quark.shareEndpoint': quark.endpoints.share,
        'quark.accountEndpoint': quark.endpoints.account,
        'quark.targetPath': '/MovieNest',
        'ingest.notifyScan': false,
        'webhook.enabled': true,
        'webhook.url': receiverUrl,
        'webhook.headers': '',
      },
    },
  });
  await h.api('/api/cloud/accounts/sync', { method: 'POST', body: {} });
  return itemId;
}

test('补缺成功（follow.supplement.oneshot）发送 ingest.completed 刷新 Webhook', async () => {
  const id = await setupSupplementWebhookEnv({
    title: '补缺通知剧', shareId: 'supphook1', cookie: 'webhook-supp-cookie',
  });
  received = [];
  const created = await h.api('/api/follow/supplement-oneshot', {
    method: 'POST', body: { mediaItemId: id },
  });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const task = await h.waitForTask(created.body.data.task.id, { timeout: 40000 });
  assert.equal(task.status, 'completed', task.error);
  assert.equal(received.length, 1, '补缺整理成功应发送一次刷新 Webhook');
  assert.equal(received[0].body.event, 'ingest.completed');
  assert.equal(received[0].body.data.type, 'series');
  assert.equal(received[0].body.data.title, '补缺通知剧');
  assert.equal(received[0].body.data.kind, 'oneshot');
  assert.ok(received[0].body.data.movedFiles >= 1);
});

test('追更成功（follow.run）发送 ingest.completed 刷新 Webhook', async () => {
  const id = await setupSupplementWebhookEnv({
    title: '追更通知剧', shareId: 'followhook1', cookie: 'webhook-supp-cookie',
  });
  const ruleRes = await h.api('/api/follow/rules', {
    method: 'POST', body: { mediaItemId: id, enabled: true, autoScan: false },
  });
  assert.equal(ruleRes.status, 201, JSON.stringify(ruleRes.body));
  received = [];
  const created = await h.api(`/api/follow/rules/${ruleRes.body.data.id}/run`, {
    method: 'POST', body: { force: true },
  });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const task = await h.waitForTask(created.body.data.task.id, { timeout: 40000 });
  assert.equal(task.status, 'completed', task.error);
  assert.equal(received.length, 1, '追更整理成功应发送一次刷新 Webhook');
  assert.equal(received[0].body.event, 'ingest.completed');
  assert.equal(received[0].body.data.kind, 'follow');
  assert.ok(received[0].body.data.movedFiles >= 1);
});
