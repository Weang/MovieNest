import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './harness.js';

const h = await startHarness();
const { createMockPansou } = await import('./mock-pansou.js');
const { createMockQuark } = await import('./mock-quark.js');
const { getDb } = await import('../src/database/client.js');
const followRepo = await import('../src/modules/follow/follow.repository.js');
const transferRepo = await import('../src/modules/transfer/transfer.repository.js');
const transferService = await import('../src/modules/transfer/transfer.service.js');

const servers = [];
after(async () => {
  for (const server of servers) await server.close();
  await h.close();
});

let seq = 0;

/** 造一部 S01E01-E10 已播出、库中只有 E1 和 E3 的剧 */
function insertSeries(title) {
  seq += 1;
  const db = getDb();
  const serverId = Number(
    db
      .prepare("INSERT INTO library_server (name, type, base_url, api_key, status) VALUES (?, 'emby', 'http://127.0.0.1:9', 'x', 'unknown')")
      .run(`${title}-server-${seq}`).lastInsertRowid,
  );
  const itemId = Number(
    db
      .prepare(
        `INSERT INTO media_item (type, title, original_title, year, match_key, metadata_state, tmdb_id)
         VALUES ('series', ?, ?, 2026, ?, 'matched', ?)`,
      )
      .run(title, title, `series|${title}|${seq}`, `tmdb-invalid-share-${seq}`).lastInsertRowid,
  );
  db.prepare("INSERT INTO media_item_source (media_item_id, server_id, external_id, item_type) VALUES (?, ?, ?, 'series')")
    .run(itemId, serverId, `ext-${seq}`);
  const seasonId = Number(
    db.prepare("INSERT INTO season (media_item_id, season_number, title, source, expected_episode_count) VALUES (?, 1, '第 1 季', 'tmdb', 10)")
      .run(itemId).lastInsertRowid,
  );
  for (let n = 1; n <= 10; n += 1) {
    const info = db
      .prepare("INSERT INTO episode (media_item_id, season_id, season_number, episode_number, title, air_date, source, aired) VALUES (?, ?, 1, ?, ?, '2026-11-01', 'tmdb', 1)")
      .run(itemId, seasonId, n, `第 ${n} 集`);
    if (n === 1 || n === 3) {
      db.prepare(
        `INSERT INTO media_file (server_id, media_item_id, episode_id, file_type, season_number, episode_number, external_item_id, path)
         VALUES (?, ?, ?, 'episode', 1, ?, ?, ?)`,
      ).run(serverId, itemId, Number(info.lastInsertRowid), n, `file-${seq}-${n}`, `/tv/${title}/S01E${n}.mp4`);
    }
  }
  return itemId;
}

function placeholderShare(title, shareId) {
  return {
    shareId,
    passcode: '',
    title: `${title} S01E02-E10 1080p`,
    items: [
      {
        name: `${title} S01E02-E10 1080p`,
        isDir: true,
        children: [{ name: `${title} S01E02-E10 1080p.zip`, size: 342 }],
      },
    ],
  };
}

function videoShare(title, shareId) {
  const children = [2, 4, 5, 6, 7, 8, 9, 10].map((n) => ({
    name: `S01E${String(n).padStart(2, '0')}.mp4`,
    size: 800 * 1024 * 1024,
  }));
  return {
    shareId,
    passcode: '',
    title: `${title} S01E02-E10 1080p`,
    items: [{ name: `${title} S01E02-E10 1080p`, isDir: true, children }],
  };
}

async function setupEnv(title, shares, fixtures) {
  const quark = await createMockQuark({ cookie: `invalid-share-cookie-${seq}`, shares });
  servers.push(quark);
  const pansou = await createMockPansou({ fixtures: { [title]: fixtures } });
  servers.push(pansou);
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
      },
    },
  });
  // 复用同一个夸克账号更新 Cookie，避免多个用例累积账号后转存选中旧凭据
  const existing = getDb().prepare("SELECT id FROM cloud_account WHERE provider = 'quark' ORDER BY id ASC LIMIT 1").get();
  await h.api('/api/cloud/accounts/sync', {
    method: 'POST',
    body: existing ? { accountId: existing.id, cookie: quark.cookie } : {},
  });
  return quark;
}

function fixtureFor(title, shareId) {
  return {
    title: `${title} S01E02-E10 1080p H265`,
    content: '',
    datetime: '2026-12-11T00:00:00Z',
    links: [{ type: 'quark', url: `https://pan.quark.cn/s/${shareId}`, password: '' }],
  };
}

test('分享只剩 342 字节占位 zip 时校验剔除并自动换用真视频候选', async () => {
  const title = '占位剔除换候选剧';
  const id = insertSeries(title);
  const fakeId = `fakezip${seq}`;
  const goodId = `goodshare${seq}`;
  await setupEnv(title, [placeholderShare(title, fakeId), videoShare(title, goodId)], [
    fixtureFor(title, fakeId),
    fixtureFor(title, goodId),
  ]);
  const rule = followRepo.createRule({ mediaItemId: id, keyword: title });

  const enqueue = await h.api('/api/follow/supplement-oneshot', {
    method: 'POST',
    body: { mediaItemId: id, ruleId: rule.id, targets: [{ seasonNumber: 1, episodeNumbers: [2, 4, 5, 6, 7, 8, 9, 10] }] },
  });
  assert.equal(enqueue.status, 202, JSON.stringify(enqueue.body));
  const task = await h.waitForTask(enqueue.body.data.task.id, { timeout: 40000 });
  assert.equal(task.status, 'completed', JSON.stringify(task.error));
  assert.deepEqual(
    task.result.supplementedEpisodes.map((ep) => [ep.seasonNumber, ep.episodeNumber]),
    [[1, 2], [1, 4], [1, 5], [1, 6], [1, 7], [1, 8], [1, 9], [1, 10]],
  );

  const runs = await h.api(`/api/follow/runs?mediaItemId=${id}`);
  const selected = runs.body.data.items[0].selectedResources;
  assert.equal(selected.length, 1);
  assert.ok(selected[0].shareUrl.includes(goodId), '应选真视频分享而不是占位 zip');

  const fakeResource = getDb()
    .prepare('SELECT id FROM resource WHERE share_url LIKE ?')
    .get(`%${fakeId}%`);
  assert.ok(fakeResource);
  assert.ok(
    getDb().prepare('SELECT 1 FROM follow_resource_failure WHERE media_item_id = ? AND resource_id = ?').get(id, fakeResource.id),
    '确认无视频的占位 zip 资源应被按剧拉黑',
  );
});

test('唯一候选是占位 zip 时明确报失效并拉黑，不再重复命中该链接', async () => {
  const title = '占位唯一候选剧';
  const id = insertSeries(title);
  const fakeId = `onlyfake${seq}`;
  await setupEnv(title, [placeholderShare(title, fakeId)], [fixtureFor(title, fakeId)]);
  const rule = followRepo.createRule({ mediaItemId: id, keyword: title });
  const body = { mediaItemId: id, ruleId: rule.id, targets: [{ seasonNumber: 1, episodeNumbers: [2, 4, 5, 6, 7, 8, 9, 10] }] };
  const first = await h.api('/api/follow/supplement-oneshot', { method: 'POST', body });
  const firstTask = await h.waitForTask(first.body.data.task.id, { timeout: 40000 });
  assert.equal(firstTask.status, 'completed');
  assert.equal(firstTask.result.skipped, true, '应明确跳过，而不是报「补缺完成」');
  const fakeResource = getDb().prepare('SELECT id FROM resource WHERE share_url LIKE ?').get(`%${fakeId}%`);
  assert.ok(fakeResource);
  assert.equal(firstTask.result.reason, 'no_candidate');
  assert.match(firstTask.result.message, /没有视频文件/);
  const transferCount = () => getDb().prepare('SELECT COUNT(*) AS count FROM transfer WHERE media_item_id = ?').get(id).count;
  assert.equal(transferCount(), 0, '校验阶段就应拦住占位 zip，不产生转存');
  assert.equal(followRepo.resourceAlreadyUsed(id, fakeResource.id), true, '失效资源应已拉黑');

  const second = await h.api('/api/follow/supplement-oneshot', { method: 'POST', body });
  const secondTask = await h.waitForTask(second.body.data.task.id, { timeout: 40000 });
  assert.equal(secondTask.status, 'completed');
  assert.equal(secondTask.result.skipped, true);
  assert.equal(secondTask.result.reason, 'no_candidate');
  assert.doesNotMatch(secondTask.result.message, /候选分享已失效/, '第二次补缺应已排除此前拉黑的失效资源');
  assert.equal(transferCount(), 0);
});

test('绑定影视的转存整理出 0 个视频时按失败统计，不把空转报成成功', async () => {
  const title = '空转统计口径剧';
  const id = insertSeries(title);
  const fakeId = `statfake${seq}`;
  await setupEnv(title, [placeholderShare(title, fakeId)], [fixtureFor(title, fakeId)]);
  const resourceId = Number(
    getDb()
      .prepare(
        `INSERT INTO resource (provider, title, share_url, cloud_type, dedupe_hash, share_id, parsed, match_score)
         VALUES ('pansou', ?, ?, 'quark', ?, ?, ?, 0.8)`,
      )
      .run(`${title} S01E02-E10 1080p`, `https://pan.quark.cn/s/${fakeId}`, `stat-${seq}`, fakeId, JSON.stringify({})).lastInsertRowid,
  );
  const account = getDb().prepare("SELECT id FROM cloud_account WHERE provider = 'quark' ORDER BY id DESC LIMIT 1").get();
  assert.ok(account);
  const created = transferService.createTransfers({
    items: [{ resourceId, cloudAccountId: account.id }],
    targetPath: '/MovieNest',
    mediaItemId: id,
    enqueue: false,
  });
  assert.equal(created.transfers.length, 1);
  const transferId = created.transfers[0].id;

  const logs = [];
  const ctx = {
    update() {},
    log(level, message) { logs.push({ level, message }); },
    throwIfCancelled() {},
  };
  const summary = await transferService.runTransferTask(ctx, { transferIds: [transferId], targetPath: '/MovieNest' });
  assert.equal(summary.completed, 0, '转存本身成功但整理出 0 视频，不能计入 completed');
  assert.equal(summary.failed, 1, '应计为失败，让补缺侧换候选重试或明确失败');
  assert.equal(summary.organized || 0, 0);
  const final = transferRepo.getTransfer(transferId);
  assert.match(final.error || '', /临时目录里没有视频文件/);
});

test('标题写全但分享内只有零散几集的残缺资源，按真实集数让位给完整资源一次补齐', async () => {
  const title = '真实集数换候选剧';
  const id = insertSeries(title);
  const partialId = `partial${seq}`;
  const completeId = `complete${seq}`;
  const fixtureTitle = `${title} 更新至10集 4K`;
  const childrenOf = (numbers) => numbers.map((n) => ({
    name: `S01E${String(n).padStart(2, '0')}.mp4`,
    size: 800 * 1024 * 1024,
  }));
  const shareOf = (shareId, numbers) => ({
    shareId,
    passcode: '',
    title: fixtureTitle,
    items: [{ name: fixtureTitle, isDir: true, children: childrenOf(numbers) }],
  });
  const fixtureOf = (shareId) => ({
    title: fixtureTitle,
    content: '',
    datetime: '2026-12-11T00:00:00Z',
    links: [{ type: 'quark', url: `https://pan.quark.cn/s/${shareId}`, password: '' }],
  });
  await setupEnv(title, [shareOf(partialId, [2, 7, 8]), shareOf(completeId, [2, 4, 5, 6, 7, 8, 9, 10])], [
    fixtureOf(partialId),
    fixtureOf(completeId),
  ]);
  const rule = followRepo.createRule({ mediaItemId: id, keyword: title });

  const enqueue = await h.api('/api/follow/supplement-oneshot', {
    method: 'POST',
    body: { mediaItemId: id, ruleId: rule.id, targets: [{ seasonNumber: 1, episodeNumbers: [2, 4, 5, 6, 7, 8, 9, 10] }] },
  });
  assert.equal(enqueue.status, 202, JSON.stringify(enqueue.body));
  const task = await h.waitForTask(enqueue.body.data.task.id, { timeout: 40000 });
  assert.equal(task.status, 'completed', JSON.stringify(task.error));
  assert.deepEqual(
    task.result.supplementedEpisodes.map((ep) => ep.episodeNumber),
    [2, 4, 5, 6, 7, 8, 9, 10],
    '应一次补齐全部 8 集，而不是只补残缺分享里的 3 集',
  );

  const runs = await h.api(`/api/follow/runs?mediaItemId=${id}`);
  const selected = runs.body.data.items[0].selectedResources;
  assert.equal(selected.length, 1);
  assert.ok(selected[0].shareUrl.includes(completeId), '应选中分享内真实集齐全的资源');
});
