import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './harness.js';

/**
 * 剧集在媒体库中被删除后：
 * - 自动追更规则应同步移除，未完成的补集运行标记取消；
 * - 待补剧集（缺失列表）/首页追更统计不再包含它；
 * - 仍残留的孤儿规则不会被列表展示，也不会被后续补缺任务执行。
 */
const h = await startHarness();
const { getDb } = await import('../src/database/client.js');
const mediaRepo = await import('../src/modules/media/media.repository.js');
const followRepo = await import('../src/modules/follow/follow.repository.js');
const followService = await import('../src/modules/follow/follow.service.js');

let serverId;
let seriesId;

function seedSeries(title, matchKey, tmdbId, { withSource = true } = {}) {
  const db = getDb();
  const id = Number(
    db
      .prepare(
        `INSERT INTO media_item (type, title, year, match_key, metadata_state, tmdb_id,
           aired_episode_count, available_aired_episode_count, missing_episode_count, completeness)
         VALUES ('series', ?, 2024, ?, 'matched', ?, 1, 0, 1, 0)`,
      )
      .run(title, matchKey, tmdbId).lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO episode (media_item_id, season_number, episode_number, title, air_date, aired, source)
     VALUES (?, 1, 1, '第 1 集', '2024-01-01', 1, 'tmdb')`,
  ).run(id);
  if (withSource) {
    db.prepare(
      `INSERT INTO media_item_source (media_item_id, server_id, external_id, item_type)
       VALUES (?, ?, ?, 'series')`,
    ).run(id, serverId, `ext-${matchKey}`);
  }
  return id;
}

before(async () => {
  const db = getDb();
  serverId = Number(
    db
      .prepare(
        `INSERT INTO library_server (name, type, base_url, api_key, status)
         VALUES ('删除清理测试服务器', 'emby', 'http://127.0.0.1:9', 'x', 'unknown')`,
      )
      .run().lastInsertRowid,
  );
  seriesId = seedSeries('待删剧集', 'series|待删剧集|2024', '990101');
});

after(async () => {
  await h.close();
});

test('剧集被删除后移除追更规则，待补剧集和首页追更统计同步消失', async () => {
  const rule = followRepo.createRule({ mediaItemId: seriesId, keyword: '待删剧集' });
  const run = followRepo.createRun({ ruleId: rule.id, mediaItemId: seriesId, kind: 'follow', beforeMissing: 1 });
  followRepo.updateRun(run.id, { status: 'running' });

  const rulesBefore = await h.api('/api/follow/rules');
  assert.ok(rulesBefore.body.data.items.some((item) => item.id === rule.id));
  const missingBefore = await h.api('/api/missing');
  assert.ok(missingBefore.body.data.items.some((item) => item.id === seriesId));

  // 模拟媒体库同步发现剧集已被删除：来源关联被清掉
  getDb().prepare("DELETE FROM media_item_source WHERE media_item_id = ? AND item_type = 'series'").run(seriesId);

  // 同步收尾清理：移除追更规则、取消未完成运行
  const cleanup = followRepo.cleanupOrphanedRules();
  assert.equal(cleanup.removed, 1);
  assert.equal(followRepo.getRule(rule.id), null);
  const cancelled = followRepo.getRun(run.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.match(cancelled.message, /媒体库删除/);

  // 自动追更列表不再出现
  const rulesAfter = await h.api('/api/follow/rules');
  assert.ok(!rulesAfter.body.data.items.some((item) => item.mediaItemId === seriesId));

  // 待补剧集不再出现
  const missingAfter = await h.api('/api/missing');
  assert.ok(!missingAfter.body.data.items.some((item) => item.id === seriesId));

  // 首页缺失/追更统计不再包含
  const dashboard = await h.api('/api/dashboard');
  assert.equal(dashboard.body.data.follow.ruleCount, 0);
  assert.equal(dashboard.body.data.follow.watching.length, 0);
  assert.equal(dashboard.body.data.missing.seriesWithMissing, 0);
});

test('孤儿追更规则不会展示、不会触发检查，补缺任务直接跳过', async () => {
  const orphanId = seedSeries('孤儿剧集', 'series|孤儿剧集|2024', '990102', { withSource: false });
  const rule = followRepo.createRule({ mediaItemId: orphanId, keyword: '孤儿剧集' });

  // 即使还没跑同步清理，列表与到期检查也不展示/不执行孤儿规则
  const rules = await h.api('/api/follow/rules');
  assert.ok(!rules.body.data.items.some((item) => item.mediaItemId === orphanId));
  assert.ok(!followRepo.listDueRules({ limit: 50 }).some((item) => item.mediaItemId === orphanId));

  // 直接执行补缺（例如同步前已入队的任务）会跳过并顺手移除孤儿规则
  const result = await followService.runUnifiedSupplement(
    { update() {}, log() {}, throwIfCancelled() {}, task: { payload: {} } },
    { mediaItemId: orphanId, kind: 'supplement' },
  );
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'not_in_library');
  assert.equal(followRepo.getRule(rule.id), null);
});

test('删除媒体服务器后同步移除该来源剧集的追更规则', async () => {
  const db = getDb();
  const tempServerId = Number(
    db
      .prepare(
        `INSERT INTO library_server (name, type, base_url, api_key, status)
         VALUES ('待删服务器', 'emby', 'http://127.0.0.1:9', 'x', 'unknown')`,
      )
      .run().lastInsertRowid,
  );
  const itemId = Number(
    db
      .prepare(
        `INSERT INTO media_item (type, title, year, match_key, metadata_state, tmdb_id)
         VALUES ('series', '整服删除剧集', 2024, 'series|整服删除剧集|2024', 'matched', '990103')`,
      )
      .run().lastInsertRowid,
  );
  db.prepare(
    `INSERT INTO media_item_source (media_item_id, server_id, external_id, item_type)
     VALUES (?, ?, 'ext-990103', 'series')`,
  ).run(itemId, tempServerId);
  const rule = followRepo.createRule({ mediaItemId: itemId, keyword: '整服删除剧集' });

  const removed = await h.api(`/api/libraries/${tempServerId}`, { method: 'DELETE' });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(followRepo.getRule(rule.id), null);
  assert.equal(mediaRepo.isMediaItemInLibrary(itemId), false);
});
