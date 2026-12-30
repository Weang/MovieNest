import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './harness.js';

const h = await startHarness();
const { getDb } = await import('../src/database/client.js');
const mediaRepo = await import('../src/modules/media/media.repository.js');

let serverId;
let seriesId;
let movieId;

before(async () => {
  const db = getDb();
  serverId = Number(
    db
      .prepare(
        `INSERT INTO library_server (name, type, base_url, api_key, status)
         VALUES ('隐藏测试服务器', 'emby', 'http://127.0.0.1:9', 'x', 'unknown')`,
      )
      .run().lastInsertRowid,
  );
  seriesId = Number(
    db
      .prepare(
        `INSERT INTO media_item (type, title, year, match_key, metadata_state, tmdb_id)
         VALUES ('series', '隐藏测试剧', 2024, 'series|隐藏测试剧', 'matched', '990002')`,
      )
      .run().lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO media_item_source (media_item_id, server_id, external_id, item_type)
     VALUES (?, ?, 'ext-hidden', 'series')`,
  ).run(seriesId, serverId);
  const season = db
    .prepare(`INSERT INTO season (media_item_id, season_number, title, source) VALUES (?, 1, '第 1 季', 'tmdb')`)
    .run(seriesId).lastInsertRowid;
  for (const ep of [1, 2]) {
    db.prepare(
      `INSERT INTO episode (media_item_id, season_id, season_number, episode_number, title, source, aired)
       VALUES (?, ?, 1, ?, '未入库', 'tmdb', 1)`,
    ).run(seriesId, season, ep);
  }
  mediaRepo.recomputeSeriesStats(db, seriesId);

  movieId = Number(
    db
      .prepare(
        `INSERT INTO media_item (type, title, match_key, metadata_state)
         VALUES ('movie', '隐藏测试电影', 'movie|隐藏测试电影', 'matched')`,
      )
      .run().lastInsertRowid,
  );
});

after(async () => {
  await h.close();
});

test('隐藏项校验：非法 ID 与电影明确拒绝', async () => {
  const invalid = await h.api('/api/missing/abc/hidden', { method: 'POST', body: { hidden: true } });
  assert.equal(invalid.status, 422);

  const missing = await h.api('/api/missing/999999/hidden', { method: 'POST', body: { hidden: true } });
  assert.equal(missing.status, 404);

  const movie = await h.api(`/api/missing/${movieId}/hidden`, { method: 'POST', body: { hidden: true } });
  assert.equal(movie.status, 400);
});

test('隐藏后默认列表不显示，勾选显示已隐藏后出现且带 hidden 标记', async () => {
  const before = await h.api('/api/missing');
  assert.equal(before.status, 200);
  assert.equal(before.body.data.total, 1);
  assert.equal(before.body.data.items[0].hidden, false);
  assert.equal(before.body.data.items[0].id, seriesId);

  const hide = await h.api(`/api/missing/${seriesId}/hidden`, { method: 'POST', body: { hidden: true } });
  assert.equal(hide.status, 200);
  assert.equal(hide.body.data.hidden, true);

  const afterHide = await h.api('/api/missing');
  assert.equal(afterHide.body.data.total, 0);
  assert.equal(afterHide.body.data.items.length, 0);

  const withHidden = await h.api('/api/missing?includeHidden=true');
  assert.equal(withHidden.body.data.total, 1);
  assert.equal(withHidden.body.data.items[0].id, seriesId);
  assert.equal(withHidden.body.data.items[0].hidden, true);

  // 隐藏只影响列表展示，不改变缺失集真实统计
  const overview = await h.api('/api/missing/overview');
  assert.equal(overview.body.data.seriesWithMissing, 1);
  assert.equal(overview.body.data.missingEpisodes, 2);

  const unhide = await h.api(`/api/missing/${seriesId}/hidden`, { method: 'POST', body: { hidden: false } });
  assert.equal(unhide.status, 200);
  assert.equal(unhide.body.data.hidden, false);

  const restored = await h.api('/api/missing');
  assert.equal(restored.body.data.total, 1);
  assert.equal(restored.body.data.items[0].hidden, false);
});
