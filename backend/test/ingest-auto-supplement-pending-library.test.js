import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './harness.js';

const h = await startHarness();
const { createMockQuark } = await import('./mock-quark.js');
const { createMockTmdb } = await import('./mock-tmdb.js');
const { createMockPansou } = await import('./mock-pansou.js');
const { createMockEmbyServer } = await import('./mock-emby.js');
const { getDb } = await import('../src/database/client.js');
const { taskQueue } = await import('../src/modules/task/task.queue.js');

const servers = [];
after(async () => {
  for (const server of servers) await server.close();
  await h.close();
});

test('媒体库尚未同步出新剧时，按 TMDB 占位条目直接完成入库自动补缺，且占位不污染影视库/缺失统计', async () => {
  const tmdb = await createMockTmdb({ apiKey: 'test-tmdb-key' });
  // 媒体库里完全没有这部新剧：模拟飞牛扫描滞后
  const emby = await createMockEmbyServer({
    serverName: '滞后媒体库测试 Emby',
    pageLimit: 10,
    data: { movies: [], series: [], seasons: [], episodes: [] },
    views: [{ Id: 'lib-tv-pending', Name: '电视剧', CollectionType: 'tvshows' }],
  });
  const partialShareId = 'pendingpartial01';
  const restShareId = 'pendingrest02';
  const quark = await createMockQuark({
    cookie: 'pending-supplement-cookie',
    shares: [
      {
        shareId: partialShareId,
        passcode: '',
        title: '三体 第一季（部分集）',
        items: [{
          name: '三体 S01',
          isDir: true,
          children: [
            { name: 'S01E01.mp4', size: 800 * 1024 * 1024 },
            { name: 'S01E02.mp4', size: 810 * 1024 * 1024 },
          ],
        }],
      },
      {
        shareId: restShareId,
        passcode: '',
        title: '三体 补集',
        items: [
          {
            name: '三体 S01',
            isDir: true,
            children: [
              { name: 'S01E03.mp4', size: 820 * 1024 * 1024 },
              { name: 'S01E04.mp4', size: 830 * 1024 * 1024 },
            ],
          },
          {
            name: '三体 S02',
            isDir: true,
            children: [{ name: 'S02E01.mp4', size: 840 * 1024 * 1024 }],
          },
        ],
      },
    ],
  });
  const pansou = await createMockPansou({
    fixtures: {
      三体: [
        {
          title: '三体 第一季 全5集 4K 2160p 中字',
          content: '三体 全5集',
          datetime: '2026-12-11T09:50:28Z',
          links: [{ type: 'quark', url: `https://pan.quark.cn/s/${partialShareId}`, password: '' }],
          images: [],
        },
        {
          title: '三体 1080p H265',
          content: '三体',
          datetime: '2026-12-10T09:50:28Z',
          links: [{ type: 'quark', url: `https://pan.quark.cn/s/${restShareId}`, password: '' }],
          images: [],
        },
      ],
    },
  });
  servers.push(tmdb, emby, pansou, quark);

  getDb()
    .prepare("INSERT INTO library_server (name, type, base_url, api_key, status) VALUES ('滞后媒体库测试 Emby', 'emby', ?, 'test-key', 'unknown')")
    .run(emby.url);

  const settings = await h.api('/api/settings', {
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
        'quark.targetPath': '/MovieNest',
      },
    },
  });
  assert.equal(settings.status, 200, JSON.stringify(settings.body));
  await h.api('/api/cloud/accounts/sync', { method: 'POST', body: {} });

  const createdRun = await h.api('/api/ingest/run', {
    method: 'POST',
    body: { tmdbId: '108545', type: 'series' },
  });
  assert.equal(createdRun.status, 200, JSON.stringify(createdRun.body));
  const ingestTask = await h.waitForTask(createdRun.body.data.task.id, { timeout: 40000 });
  assert.equal(ingestTask.status, 'completed', JSON.stringify(ingestTask.error));
  assert.equal(ingestTask.result.moved, 2);

  const auto = ingestTask.result.autoSupplement;
  assert.ok(auto, '入库整理后应自动发起第二轮补缺');
  assert.deepEqual(auto.targets, [
    { seasonNumber: 1, episodeNumbers: [3, 4] },
    { seasonNumber: 2, episodeNumbers: [1] },
  ]);

  const supplementTask = await h.waitForTask(auto.taskId, { timeout: 40000 });
  assert.equal(supplementTask.status, 'completed', JSON.stringify(supplementTask.error));
  assert.notEqual(supplementTask.result.reason, 'media_not_ready', '不应因媒体库尚未同步出新剧而空转放弃');
  assert.equal(supplementTask.result.beforeMissing, 3);
  assert.equal(supplementTask.result.pendingEpisodes, 3);
  assert.deepEqual(
    supplementTask.result.supplementedEpisodes.map((ep) => [ep.seasonNumber, ep.episodeNumber]),
    [[1, 3], [1, 4], [2, 1]],
  );
  assert.ok(quark.findByName('三体 - S01E03.mp4'), '补缺文件应已整理到网盘正式目录');
  assert.ok(quark.findByName('三体 - S02E01.mp4'));

  // TMDB 元数据占位条目：无 media_item_source，因此不进入影视库/缺失统计
  const placeholder = getDb()
    .prepare("SELECT id, metadata_state, tmdb_id FROM media_item WHERE type = 'series' AND tmdb_id = '108545'")
    .get();
  assert.ok(placeholder, '应为新剧建立 TMDB 元数据占位条目');
  assert.equal(placeholder.metadata_state, 'matched');
  const sourceCount = getDb()
    .prepare('SELECT COUNT(*) AS count FROM media_item_source WHERE media_item_id = ?')
    .get(placeholder.id).count;
  assert.equal(sourceCount, 0, '占位条目不能被当作媒体库在库条目');

  const mediaList = await h.api('/api/media?type=series&pageSize=100');
  assert.equal(mediaList.status, 200);
  assert.ok(!mediaList.body.data.items.some((item) => item.id === placeholder.id), '占位条目不应出现在影视库列表');
  const missingOverview = await h.api('/api/missing/overview');
  assert.equal(missingOverview.body.data.seriesTotal, 0, '占位条目不应计入缺失统计');
});

test('无法建立占位时不再 15 秒空转，改为等待 library.sync 完成后重排', async () => {
  // 关闭 TMDB Key 使占位链路不可用，走事件驱动兜底
  const settings = await h.api('/api/settings', {
    method: 'PUT',
    body: { values: { 'tmdb.apiKey': '' } },
  });
  assert.equal(settings.status, 200, JSON.stringify(settings.body));

  const { task } = taskQueue.enqueue({
    type: 'follow.supplement.oneshot',
    payload: {
      ingestAuto: true,
      tmdbId: '999999',
      title: '等待同步的新剧',
      year: 2026,
      kind: 'oneshot',
      targets: [{ seasonNumber: 1, episodeNumbers: [1, 2] }],
      includePending: false,
      round: 2,
      autoAttempt: 0,
    },
    priority: 5,
    dedupeKey: 'ingest.auto-supplement:999999',
    maxAttempts: 1,
  });
  const waiting = await h.waitForTask(task.id, { timeout: 30000 });
  assert.equal(waiting.status, 'completed');
  assert.equal(waiting.result.reason, 'media_not_ready');
  assert.equal(waiting.result.awaitingLibrarySync, true);

  const retryTasks = getDb()
    .prepare("SELECT id FROM task WHERE dedupe_key LIKE 'ingest.auto-supplement:999999:retry:%'")
    .all();
  assert.equal(retryTasks.length, 0, '不应产生 15 秒间隔的空转重试任务');

  const sync = await h.api('/api/libraries/sync-all', { method: 'POST', body: {} });
  assert.equal(sync.status, 202, JSON.stringify(sync.body));
  const syncTask = await h.waitForTask(sync.body.data.tasks[0].id, { timeout: 30000 });
  assert.equal(syncTask.status, 'completed', JSON.stringify(syncTask.error));
  assert.equal(syncTask.result.awaitingSupplementsResumed, 1, '媒体库同步完成后应重排等待中的补缺');

  const resumed = getDb()
    .prepare("SELECT payload, dedupe_key FROM task WHERE dedupe_key = 'ingest.auto-supplement:999999:sync-wait:1'")
    .get();
  assert.ok(resumed, '应入队等待同步后的补缺任务');
  assert.equal(JSON.parse(resumed.payload).syncWaitAttempt, 1);
});
