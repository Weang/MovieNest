import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './harness.js';

/**
 * 回归：媒体库刷新时合集同步更新
 * - 电影从媒体服务器删除后，影视库刷新会同步清理合集关联；合集没有在库电影时整个合集移除
 * - 合集里仅部分电影删除时，合集保留，被删电影重新计为缺失
 * - 新入库电影所属合集会在媒体库刷新时自动补全成员列表
 */
const h = await startHarness();
const { createMockEmbyServer, buildMovieItem } = await import('./mock-emby.js');
const { createMockTmdb } = await import('./mock-tmdb.js');
const { getDb } = await import('../src/database/client.js');
const collectionRepo = await import('../src/modules/collection/collection.repository.js');

const movies = [];
let emby;
let tmdb;
let serverId;

function waitForTask(id, timeout = 30000) {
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
  tmdb = await createMockTmdb({ apiKey: 'test-tmdb-key' });
  emby = await createMockEmbyServer({
    serverName: 'Mock Emby',
    data: { movies, series: [], seasons: [], episodes: [] },
  });
  await h.api('/api/settings', {
    method: 'PUT',
    body: {
      values: {
        'tmdb.apiKey': 'test-tmdb-key',
        'tmdb.baseUrl': tmdb.url,
        'tmdb.imageBaseUrl': 'https://img.test/t/p',
        'tmdb.language': 'zh-CN',
      },
    },
  });
  const created = await h.api('/api/libraries', {
    method: 'POST',
    body: { name: 'Emby合集测试', type: 'emby', baseUrl: emby.url, apiKey: 'test-key', syncEnabled: false },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  serverId = created.body.data.id;
  await waitForTask(created.body.data.probeTaskId);
  // createServer 会同时入队一次自动 library.sync；先等它结束，避免与后续手动同步撞 dedupeKey
  if (created.body.data.syncTaskId) await waitForTask(created.body.data.syncTaskId);
});

after(async () => {
  if (emby) await emby.close();
  if (tmdb) await tmdb.close();
  await h.close();
});

test('新入库电影：媒体库刷新时自动建立合集并拉取完整成员', async () => {
  movies.push(buildMovieItem('mv-dune', '沙丘', 2021, 438631));
  await syncServer();

  const db = getDb();
  const list = await h.api('/api/movie-collections');
  assert.equal(list.status, 200);
  assert.equal(list.body.data.total, 1, '刷新媒体库应自动生成合集');
  const collection = list.body.data.items[0];
  assert.equal(collection.name, '沙丘合集');
  assert.equal(collection.ownedCount, 1);
  assert.equal(collection.missingCount, 1, '刷新媒体库应自动补全 TMDB 成员（沙丘 2 缺失）');

  const detail = await h.api(`/api/movie-collections/${collection.id}`);
  assert.equal(detail.body.data.items.length, 2);
  const dune2 = detail.body.data.items.find((item) => item.tmdbMovieId === '693134');
  assert.equal(dune2.owned, false);
  assert.equal(dune2.mediaItemId, null);
  assert.ok(db.prepare("SELECT COUNT(*) AS c FROM media_item_source WHERE item_type = 'movie'").get().c >= 1);
});

test('删除唯一在库电影：刷新媒体库后合集一并移除', async () => {
  const db = getDb();
  assert.equal(collectionRepo.getCollectionByTmdbId('726871') !== null, true);

  // 媒体服务器上删除沙丘
  movies.splice(0, movies.length);
  const task = await syncServer();
  const result = typeof task.result === 'string' ? JSON.parse(task.result || '{}') : task.result || {};
  assert.ok(result.removedCollections >= 1, '同步结果应记录移除的空合集');

  const list = await h.api('/api/movie-collections');
  assert.equal(list.body.data.total, 0, '合集页不应再显示已删除电影的合集');
  assert.equal(collectionRepo.getCollectionByTmdbId('726871'), null, '空合集记录应删除');

  const media = await h.api('/api/media?type=movie&q=' + encodeURIComponent('沙丘'));
  assert.equal(media.body.data.total, 0, '影视库不应再显示已删除电影');
  assert.equal(
    db.prepare("SELECT tmdb_collection_id FROM media_item WHERE tmdb_id = '438631'").get()?.tmdb_collection_id ?? null,
    null,
    '已删除电影的合集归属标记应清空，重新入库后可再次归属',
  );
});

test('合集仍有一部在库电影时保留，被删的那部重新计为缺失', async () => {
  // 只入库沙丘 2：合集自动重新建立，成员自动补全
  movies.push(buildMovieItem('mv-dune2', '沙丘 2', 2024, 693134));
  await syncServer();
  let list = await h.api('/api/movie-collections');
  assert.equal(list.body.data.total, 1);
  assert.equal(list.body.data.items[0].ownedCount, 1);
  assert.equal(list.body.data.items[0].missingCount, 1);

  // 再把沙丘加回媒体服务器：合集仍只有 1 个，已入库数变 2
  movies.push(buildMovieItem('mv-dune', '沙丘', 2021, 438631));
  await syncServer();
  list = await h.api('/api/movie-collections');
  assert.equal(list.body.data.total, 1, '同一合集不应重复创建');
  assert.equal(list.body.data.items[0].ownedCount, 2);
  assert.equal(list.body.data.items[0].missingCount, 0);

  // 删除沙丘 2：合集保留（沙丘仍在库），被删的沙丘 2 变为缺失
  movies.splice(movies.findIndex((item) => item.Id === 'mv-dune2'), 1);
  await syncServer();
  list = await h.api('/api/movie-collections');
  assert.equal(list.body.data.total, 1, '还有在库电影的合集不应被删除');
  assert.equal(list.body.data.items[0].ownedCount, 1);
  assert.equal(list.body.data.items[0].missingCount, 1);

  const detail = await h.api(`/api/movie-collections/${list.body.data.items[0].id}`);
  const dune = detail.body.data.items.find((item) => item.tmdbMovieId === '438631');
  const dune2 = detail.body.data.items.find((item) => item.tmdbMovieId === '693134');
  assert.equal(dune.owned, true);
  assert.ok(dune.mediaItemId > 0);
  assert.equal(dune2.owned, false, '已删除电影不应再算已入库');
  assert.equal(dune2.mediaItemId, null, '已删除电影不再暴露本地详情入口');

  const missing = await h.api('/api/movie-collections/missing');
  assert.ok(missing.body.data.items.some((item) => item.tmdbMovieId === '693134'), '被删电影应重新出现在缺失清单');
  assert.ok(!missing.body.data.items.some((item) => item.tmdbMovieId === '438631'));
});
