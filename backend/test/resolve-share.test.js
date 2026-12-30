import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './harness.js';

const h = await startHarness();
const { createMockQuark } = await import('./mock-quark.js');
const { cleanShareKeyword } = await import('../src/modules/resource/resource.service.js');
const { getDb } = await import('../src/database/client.js');

const quark = await createMockQuark({
  cookie: 'resolve-cookie',
  share: {
    shareId: 'directshare1',
    passcode: '1234',
    title: '此刻的生活 (2026) 1080p H265 全12集',
    items: [
      {
        name: '此刻的生活 (2026) S01',
        isDir: true,
        children: [{ name: 'S01E01.mp4', size: 800 * 1024 * 1024 }],
      },
    ],
  },
});

await h.api('/api/settings', {
  method: 'PUT',
  body: {
    values: {
      'quark.cookie': quark.cookie,
      'quark.driveEndpoint': quark.endpoints.drive,
      'quark.shareEndpoint': quark.endpoints.share,
      'quark.accountEndpoint': quark.endpoints.account,
    },
  },
});

const db = getDb();
const accountId = Number(
  db
    .prepare("INSERT INTO cloud_account (name, provider, status) VALUES ('直接转存测试账号', 'quark', 'online')")
    .run().lastInsertRowid,
);

after(async () => {
  await quark.close();
  await h.close();
});

test('清洗分享标题：去掉视频技术标签与季集标记，保留片名与年份', () => {
  assert.equal(cleanShareKeyword('此刻的生活 (2026) 1080p H265 全12集'), '此刻的生活 2026');
  assert.equal(cleanShareKeyword('沙丘.2021.2160p.HDR.杜比视界.mkv'), '沙丘 2021');
  assert.equal(cleanShareKeyword('示例剧.S01E01.1080p.WEB-DL.mp4'), '示例剧');
  assert.equal(cleanShareKeyword('纯片名'), '纯片名');
});

test('解析分享链接：缺少链接或无法识别 ID 时明确拒绝', async () => {
  const empty = await h.api('/api/resources/resolve-share', { method: 'POST', body: {} });
  assert.equal(empty.status, 422);
  assert.match(empty.body.error.message, /请粘贴/);

  const badId = await h.api('/api/resources/resolve-share', {
    method: 'POST',
    body: { shareUrl: 'https://pan.quark.cn/s/abc', cloudType: 'quark' },
  });
  assert.equal(badId.status, 422);
  assert.match(badId.body.error.message, /分享 ID/);

  const unknown = await h.api('/api/resources/resolve-share', {
    method: 'POST',
    body: { shareUrl: 'https://example.com/s/directshare1' },
  });
  assert.equal(unknown.status, 422);
  assert.match(unknown.body.error.message, /网盘类型/);
});

test('解析分享链接：读取分享标题与顶层文件夹名，生成 TMDB 搜索关键词并登记资源', async () => {
  const result = await h.api('/api/resources/resolve-share', {
    method: 'POST',
    body: {
      shareUrl: 'https://pan.quark.cn/s/directshare1',
      cloudType: 'quark',
      accessCode: '1234',
    },
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const data = result.body.data;
  assert.equal(data.shareId, 'directshare1');
  assert.equal(data.cloudType, 'quark');
  // mock 的分享详情不返回 share.title，此时回退到顶层文件夹名
  assert.equal(data.title, null);
  assert.equal(data.folderName, '此刻的生活 (2026) S01');
  assert.equal(data.keyword, '此刻的生活 2026');
  assert.ok(data.resourceId > 0);
  assert.equal(data.topFiles[0].name, '此刻的生活 (2026) S01');

  const resource = db.prepare('SELECT * FROM resource WHERE id = ?').get(data.resourceId);
  assert.equal(resource.provider, 'manual');
  assert.equal(resource.source, 'direct-share');
  assert.equal(resource.access_code, '1234');
  assert.equal(resource.share_url, 'https://pan.quark.cn/s/directshare1');

  // 重复解析同一链接应复用同一条资源记录
  const again = await h.api('/api/resources/resolve-share', {
    method: 'POST',
    body: { shareUrl: 'https://pan.quark.cn/s/directshare1', cloudType: 'quark', accessCode: '1234' },
  });
  assert.equal(again.body.data.resourceId, data.resourceId);
  assert.equal(again.body.data.keyword, '此刻的生活 2026');

  // 登记的资源可直接用于「确认影视并转存」的入库链路
  const ingest = await h.api('/api/ingest/run', {
    method: 'POST',
    body: {
      tmdbId: '999999',
      type: 'series',
      resourceId: data.resourceId,
      cloudAccountId: accountId,
      title: '此刻的生活',
      year: 2026,
    },
  });
  assert.equal(ingest.status, 200, JSON.stringify(ingest.body));
  assert.equal(ingest.body.data.run.resourceId, data.resourceId);
  assert.ok(ingest.body.data.task?.id);
});
