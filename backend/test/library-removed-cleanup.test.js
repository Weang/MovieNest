import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './harness.js';

/**
 * 回归：媒体服务器上删除剧集后，影视库刷新应移除该剧集。
 * 历史数据里 media_item_source / media_file 的 library_id 可能因媒体库重建被置空（ON DELETE SET NULL），
 * 仅按 library_id 清理会漏掉这些记录；整台服务器完整同步成功后需按 server_id 兜底清理。
 */
const h = await startHarness();
const { createMockFnosServer, FNOS_DATA } = await import('./mock-fnos.js');
const { getDb } = await import('../src/database/client.js');

let mock;
let serverId;

function waitForTask(id, timeout = 25000) {
  return h.waitForTask(id, { timeout });
}

async function syncServer() {
  const sync = await h.api(`/api/libraries/${serverId}/sync`, { method: 'POST', body: {} });
  assert.equal(sync.status, 202, JSON.stringify(sync.body));
  const task = await waitForTask(sync.body.data.task.id);
  assert.equal(task.status, 'completed', task.error);
  return task;
}

before(async () => {
  mock = await createMockFnosServer({ username: 'fnos', password: 'fnos-pass' });
  const created = await h.api('/api/libraries', {
    method: 'POST',
    body: {
      name: '飞牛影视',
      type: 'fnos',
      baseUrl: mock.url,
      username: 'fnos',
      password: 'fnos-pass',
      syncEnabled: false,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  serverId = created.body.data.id;
  await waitForTask(created.body.data.probeTaskId);
  await syncServer();
});

after(async () => {
  if (mock) await mock.close();
  await h.close();
});

test('服务器删除剧集后，即使来源/文件的 library_id 为空，整服同步也会清理并从影视库移除', async () => {
  const db = getDb();
  const series = db.prepare("SELECT id FROM media_item WHERE title = '三体'").get();
  assert.ok(series, '首次同步应写入三体');

  const listBefore = await h.api('/api/media?type=series&q=' + encodeURIComponent('三体'));
  assert.equal(listBefore.body.data.total, 1);

  // 复现历史脏数据：媒体库被删/重建后外键置空，来源与文件都不再带 library_id
  db.prepare('UPDATE media_item_source SET library_id = NULL WHERE media_item_id = ?').run(series.id);
  db.prepare('UPDATE media_file SET library_id = NULL WHERE media_item_id = ?').run(series.id);
  assert.ok(db.prepare('SELECT COUNT(*) AS c FROM media_item_source WHERE media_item_id = ?').get(series.id).c > 0);
  assert.ok(db.prepare('SELECT COUNT(*) AS c FROM media_file WHERE media_item_id = ?').get(series.id).c > 0);

  // 飞牛服务器上删除该剧集
  FNOS_DATA.series.splice(0, FNOS_DATA.series.length);

  const task = await syncServer();
  const result = typeof task.result === 'string' ? JSON.parse(task.result || '{}') : task.result || {};
  assert.ok(result.removedServerSources >= 1, '应清理服务器上已删除的来源');
  assert.ok(result.removedServerFiles >= 1, '应清理服务器上已删除的文件');

  const sourcesAfter = db.prepare('SELECT COUNT(*) AS c FROM media_item_source WHERE media_item_id = ?').get(series.id).c;
  const filesAfter = db.prepare('SELECT COUNT(*) AS c FROM media_file WHERE media_item_id = ?').get(series.id).c;
  const episodesAfter = db.prepare("SELECT COUNT(*) AS c FROM episode WHERE media_item_id = ? AND source <> 'tmdb'").get(series.id).c;
  assert.equal(sourcesAfter, 0, '已删除剧集的来源应清空');
  assert.equal(filesAfter, 0, '已删除剧集的文件应清空');
  assert.equal(episodesAfter, 0, '已删除剧集的媒体库分集记录应清空');

  const listAfter = await h.api('/api/media?type=series&q=' + encodeURIComponent('三体'));
  assert.equal(listAfter.body.data.total, 0, '影视库刷新后不应再显示已删除剧集');
});
