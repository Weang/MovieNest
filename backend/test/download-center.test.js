import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHarness, ACTIVE_TASK_STATUSES } from './harness.js';

const h = await startHarness();
const { createMockQuark } = await import('./mock-quark.js');
const { createMockTmdb } = await import('./mock-tmdb.js');
const { createMockPansou } = await import('./mock-pansou.js');

const created = [];
const testRoots = [];

async function waitForDownloadTask(ingestRunId, { timeout = 30000 } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const runsRes = await h.api('/api/downloads/runs?pageSize=100');
    const dRuns = (runsRes.body?.data?.items || []).filter((item) => String(item.ingestRunId) === String(ingestRunId));
    if (dRuns.length) {
      const dRun = dRuns[0];
      const tasksRes = await h.api('/api/tasks?type=download.run&pageSize=100');
      const task = (tasksRes.body?.data?.items || []).find((item) => String(item.payload?.runId) === String(dRun.id));
      if (task && !ACTIVE_TASK_STATUSES.includes(task.status)) return { dRun, task };
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('等待 download.run 任务超时');
}

async function setupFixtures({ contentChunks = null, shareId = 'dlcenter1' } = {}) {
  const testLocalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'movienest-dlc-'));
  testRoots.push(testLocalRoot);
  const fixtures = {
    三体: [{ title: '三体 全30集 Three-Body S01 2023 1080p WEB-DL H264', content: '', datetime: '2026-12-11T00:00:00Z',
      links: [{ type: 'quark', url: `https://pan.quark.cn/s/${shareId}`, password: '' }] }],
  };
  const tmdb = await createMockTmdb({ apiKey: 'test-tmdb-key' });
  const pansou = await createMockPansou({ fixtures });
  const quark = await createMockQuark({
    cookie: 'dlcenter-cookie',
    contentChunks,
    share: { shareId, passcode: '', title: '三体 第一季',
      items: [{ name: 'S01E01.mp4', size: 800 }, { name: 'S01E02.mp4', size: 810 }] },
  });
  created.push(tmdb, pansou, quark);
  await h.api('/api/settings', { method: 'PUT', body: { values: {
    'tmdb.apiKey': 'test-tmdb-key', 'tmdb.baseUrl': tmdb.url, 'tmdb.imageBaseUrl': 'https://img.test/t/p',
    'pansou.baseUrl': pansou.url, 'quark.cookie': quark.cookie,
    'quark.driveEndpoint': quark.endpoints.drive, 'quark.shareEndpoint': quark.endpoints.share,
    'quark.accountEndpoint': quark.endpoints.account, 'local.tvDir': testLocalRoot,
  } } });
  return { quark, tmdb, pansou, localRoot: testLocalRoot };
}

after(async () => {
  for (const server of created) await server.close();
  for (const root of testRoots) fs.rmSync(root, { recursive: true, force: true });
  await h.close();
});

test('下载完成后逐文件状态为 completed，详情接口返回 fileStates', async () => {
  const { localRoot: doneRoot } = await setupFixtures({ shareId: 'dlcenter-done' });
  const createdRun = await h.api('/api/ingest/run', {
    method: 'POST', body: { tmdbId: '108545', type: 'series', downloadToLocal: true },
  });
  assert.equal(createdRun.status, 200, JSON.stringify(createdRun.body));
  const task = await h.waitForTask(createdRun.body.data.task.id);
  assert.equal(task.status, 'completed', task.error);
  const { dRun, task: dTask } = await waitForDownloadTask(createdRun.body.data.run.id);
  assert.equal(dTask.status, 'completed', dTask.error);

  // 详情接口返回逐文件进度
  const detail = await h.api(`/api/downloads/runs/${dRun.id}`);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  const states = detail.body.data.fileStates;
  assert.equal(states.length, 2);
  assert.ok(states.every((s) => s.status === 'completed'), JSON.stringify(states));
  assert.ok(states.every((s) => s.name && s.destPath), '每个文件应有名称与本地路径');

  // 每个文件下载完成后都应通知媒体库刷新（library.scan 队列任务）
  const scanRes = await h.api('/api/tasks?type=library.scan&pageSize=100');
  const scanTasks = (scanRes.body?.data?.items || []).filter((item) => String(item.dedupeKey || '').startsWith(`download.scan:${dRun.id}:`));
  assert.ok(scanTasks.length >= states.length, `应为每个文件派生媒体库刷新通知，实际 ${scanTasks.length}`);
  assert.ok(scanTasks.every((item) => item.payload?.mediaType === 'series'));

  // 任务中心列表不展示本地下载类型任务
  const listRes = await h.api('/api/tasks?pageSize=200');
  assert.ok((listRes.body?.data?.items || []).every((item) => item.type !== 'download.run'));
  const typesRes = await h.api('/api/tasks/types');
  assert.ok((typesRes.body?.data || []).every((item) => item.value !== 'download.run'));

  // 已完成的记录不支持删除
  const delDone = await h.api(`/api/downloads/runs/${dRun.id}`, { method: 'DELETE' });
  assert.equal(delDone.status, 422, JSON.stringify(delDone.body));
});

test('取消下载：download_run 标记 cancelled、剩余文件 cancelled、关联入库撤销', async () => {
  const { quark, localRoot: cancelRoot } = await setupFixtures({
    shareId: 'dlcenter-cancel', contentChunks: { count: 20, delayMs: 40 },
  });
  const createdRun = await h.api('/api/ingest/run', {
    method: 'POST', body: { tmdbId: '108545', type: 'series', downloadToLocal: true },
  });
  assert.equal(createdRun.status, 200, JSON.stringify(createdRun.body));
  const ingestTask = await h.waitForTask(createdRun.body.data.task.id);
  assert.equal(ingestTask.status, 'completed', ingestTask.error);

  // 等下载任务进入 running 后取消
  const started = Date.now();
  let dRun = null;
  while (Date.now() - started < 20000) {
    const runsRes = await h.api('/api/downloads/runs?pageSize=100');
    dRun = (runsRes.body?.data?.items || []).find((item) => String(item.ingestRunId) === String(createdRun.body.data.run.id));
    if (dRun && dRun.status === 'running') break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(dRun, '应生成 download_run');
  assert.equal(dRun.status, 'running', `下载应处于运行中，实际 ${dRun?.status}`);

  const cancelRes = await h.api(`/api/downloads/runs/${dRun.id}/cancel`, { method: 'POST' });
  assert.equal(cancelRes.status, 200, JSON.stringify(cancelRes.body));

  // 等待下载任务进入终态
  const { dRun: afterRun, task: dTask } = await waitForDownloadTask(createdRun.body.data.run.id);
  assert.equal(dTask.status, 'cancelled', `任务应取消，实际 ${dTask.status}`);
  assert.equal(afterRun.status, 'cancelled', `下载记录应取消，实际 ${afterRun.status}`);

  const detail = await h.api(`/api/downloads/runs/${dRun.id}`);
  const states = detail.body.data.fileStates || [];
  assert.ok(states.some((s) => s.status === 'cancelled'), '应有文件被标记为 cancelled');

  // 关联入库被撤销：pending 列表不再含该条目
  const ingestRuns = await h.api('/api/ingest/runs');
  const run = (ingestRuns.body.data.items || []).find((item) => item.id === createdRun.body.data.run.id);
  assert.equal(run.status, 'cancelled', '关联 ingest_run 应被取消');
  assert.equal(run.movedFiles, 0, '关联 ingest_run 的 moved_files 应清零');

  // 本地文件被清理，下载创建的空剧集文件夹也一并删除
  const localDir = path.join(cancelRoot, '三体 (2023)', 'Season 01');
  assert.equal(fs.existsSync(localDir), false, '本地下载目录应被清理');
  assert.equal(fs.existsSync(path.join(cancelRoot, '三体 (2023)')), false, '空的剧集文件夹应被删除');

  // 网盘临时转存文件与文件夹也清理干净
  assert.equal(quark.findByName('三体 - S01E01.mp4'), null, '网盘暂存文件应被删除');
  assert.equal(quark.findByName('三体 - S01E02.mp4'), null, '网盘暂存文件应被删除');
  assert.equal(quark.findByName('MovieNest临时转存'), null, '网盘暂存文件夹应被删除');

  // 已取消的记录支持删除
  const delRes = await h.api(`/api/downloads/runs/${dRun.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200, JSON.stringify(delRes.body));
  const afterDel = await h.api(`/api/downloads/runs/${dRun.id}`);
  assert.equal(afterDel.status, 404, '删除后记录应不存在');
});

test('取消已暂停下载：清理网盘暂存，空文件夹删除但保留已有其它文件的目录', async () => {
  const { quark, localRoot } = await setupFixtures({
    shareId: 'dlcenter-cancel-paused', contentChunks: { count: 20, delayMs: 40 },
  });
  const keepDir = path.join(localRoot, '三体 (2023)', 'Season 01');
  fs.mkdirSync(keepDir, { recursive: true });
  fs.writeFileSync(path.join(keepDir, 'keep.txt'), 'keep');
  const createdRun = await h.api('/api/ingest/run', {
    method: 'POST', body: { tmdbId: '108545', type: 'series', downloadToLocal: true },
  });
  assert.equal(createdRun.status, 200, JSON.stringify(createdRun.body));
  const ingestRunId = createdRun.body.data.run.id;
  const ingestTask = await h.waitForTask(createdRun.body.data.task.id);
  assert.equal(ingestTask.status, 'completed', ingestTask.error);

  const running = await waitRun({ ingestRunId, check: (run) => run.status === 'running' });
  const pauseRes = await h.api(`/api/downloads/runs/${running.id}/pause`, { method: 'POST' });
  assert.equal(pauseRes.status, 200, JSON.stringify(pauseRes.body));
  const paused = await waitRun({ ingestRunId, check: (run) => run.status === 'paused' });
  await waitForDownloadTask(ingestRunId);

  const cancelRes = await h.api(`/api/downloads/runs/${paused.id}/cancel`, { method: 'POST' });
  assert.equal(cancelRes.status, 200, JSON.stringify(cancelRes.body));
  assert.equal(cancelRes.body.data.status, 'cancelled');

  const detail = await h.api(`/api/downloads/runs/${paused.id}`);
  assert.equal(detail.body.data.status, 'cancelled');
  assert.equal(detail.body.data.deletedCloudFiles, 2);

  // 网盘暂存文件与文件夹清理干净
  assert.equal(quark.findByName('三体 - S01E01.mp4'), null, '网盘暂存文件应被删除');
  assert.equal(quark.findByName('三体 - S01E02.mp4'), null, '网盘暂存文件应被删除');
  assert.equal(quark.findByName('MovieNest临时转存'), null, '网盘暂存文件夹应被删除');

  // 本地下载文件清理，但保留用户已有的其它文件
  assert.deepEqual(fs.readdirSync(keepDir), ['keep.txt'], '应只删除下载文件，保留目录中其它文件');
});

async function waitRun(predicate, { timeout = 20000 } = {}) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeout) {
    const detail = await h.api('/api/downloads/runs?pageSize=5');
    const list = detail.body?.data?.items || [];
    last = list.find((item) => item.ingestRunId === predicate.ingestRunId) || null;
    if (last && predicate.check(last)) return last;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`等待下载状态超时：${JSON.stringify(last?.status)}`);
}

test('暂停/继续下载分组：暂停保留进度，继续后完整下载', async () => {
  const { localRoot } = await setupFixtures({ shareId: 'dlcenter-pause-run', contentChunks: { count: 18, delayMs: 50 } });
  const createdRun = await h.api('/api/ingest/run', {
    method: 'POST', body: { tmdbId: '108545', type: 'series', downloadToLocal: true },
  });
  assert.equal(createdRun.status, 200, JSON.stringify(createdRun.body));
  const ingestRunId = createdRun.body.data.run.id;
  const ingestTask = await h.waitForTask(createdRun.body.data.task.id);
  assert.equal(ingestTask.status, 'completed', ingestTask.error);

  const running = await waitRun({ ingestRunId, check: (run) => run.status === 'running' });
  const pauseRes = await h.api(`/api/downloads/runs/${running.id}/pause`, { method: 'POST' });
  assert.equal(pauseRes.status, 200, JSON.stringify(pauseRes.body));
  assert.equal(pauseRes.body.data.status, 'paused');

  // 等待执行循环收尾：任务进入终态，run 保持 paused，未完的文件保留 paused 状态
  const paused = await waitRun({ ingestRunId, check: (run) => run.status === 'paused' && run.taskId });
  const { task: pauseTask } = await waitForDownloadTask(ingestRunId);
  assert.equal(pauseTask.status, 'completed', '暂停后任务应正常结束等待继续');
  assert.ok(paused.fileStates.some((state) => ['paused', 'pending'].includes(state.status)));

  // 继续下载
  const resumeRes = await h.api(`/api/downloads/runs/${paused.id}/resume`, { method: 'POST' });
  assert.equal(resumeRes.status, 200, JSON.stringify(resumeRes.body));
  assert.ok(['pending', 'running'].includes(resumeRes.body.data.status));

  const done = await waitRun({ ingestRunId, check: (run) => run.status === 'completed' }, { timeout: 30000 });
  assert.ok(done.fileStates.every((state) => state.status === 'completed'), JSON.stringify(done.fileStates));
  const localDir = path.join(localRoot, '三体 (2023)', 'Season 01');
  assert.equal(fs.readdirSync(localDir).filter((name) => name.endsWith('.mp4')).length, 2);
});

test('暂停/继续单个文件：只暂停该文件，其余文件继续，继续后完成', async () => {
  const { localRoot } = await setupFixtures({ shareId: 'dlcenter-pause-file', contentChunks: { count: 12, delayMs: 40 } });
  const createdRun = await h.api('/api/ingest/run', {
    method: 'POST', body: { tmdbId: '108545', type: 'series', downloadToLocal: true },
  });
  assert.equal(createdRun.status, 200, JSON.stringify(createdRun.body));
  const ingestRunId = createdRun.body.data.run.id;
  const ingestTask = await h.waitForTask(createdRun.body.data.task.id);
  assert.equal(ingestTask.status, 'completed', ingestTask.error);

  const running = await waitRun({ ingestRunId, check: (run) => run.status === 'running' && (run.fileStates || []).length === 2 });
  const second = running.fileStates[1];
  const pauseFileRes = await h.api(`/api/downloads/runs/${running.id}/files/${second.fid}/pause`, { method: 'POST' });
  assert.equal(pauseFileRes.status, 200, JSON.stringify(pauseFileRes.body));
  assert.equal(pauseFileRes.body.data.fileStates[1].status, 'paused');

  // 第一个文件照常完成，剩下第二个暂停，整组进入 paused
  const paused = await waitRun({
    ingestRunId,
    check: (run) => run.status === 'paused' && run.fileStates?.[0]?.status === 'completed' && run.fileStates?.[1]?.status === 'paused',
  });
  assert.equal(paused.downloadedFiles, 1);

  const resumeFileRes = await h.api(`/api/downloads/runs/${paused.id}/files/${second.fid}/resume`, { method: 'POST' });
  assert.equal(resumeFileRes.status, 200, JSON.stringify(resumeFileRes.body));
  const done = await waitRun({ ingestRunId, check: (run) => run.status === 'completed' }, { timeout: 30000 });
  assert.ok(done.fileStates.every((state) => state.status === 'completed'), JSON.stringify(done.fileStates));
  const localDir = path.join(localRoot, '三体 (2023)', 'Season 01');
  assert.equal(fs.readdirSync(localDir).filter((name) => name.endsWith('.mp4')).length, 2);
});

test('下载记录按影视分组：同一剧集的多个下载批次合并到同一分组', async () => {
  const repo = await import('../src/modules/download/download.repository.js');
  const first = repo.createRun({
    tmdbId: '990001', title: '分组测试剧', type: 'series', status: 'completed',
    localDir: '/media/tv', totalFiles: 3, plan: [], fileStates: [],
  });
  repo.updateRun(first.id, { downloadedFiles: 3, deletedCloudFiles: 2 });
  const second = repo.createRun({
    tmdbId: '990001', title: '分组测试剧', type: 'series', status: 'completed',
    localDir: '/media/tv', totalFiles: 2, plan: [], fileStates: [],
  });
  repo.updateRun(second.id, { downloadedFiles: 2, deletedCloudFiles: 1 });
  repo.createRun({
    tmdbId: '990002', title: '另一部测试剧', type: 'series', status: 'failed',
    localDir: '/media/tv', totalFiles: 1, plan: [], fileStates: [],
  });

  const groupsRes = await h.api('/api/downloads/groups?page=1&pageSize=100');
  assert.equal(groupsRes.status, 200, JSON.stringify(groupsRes.body));
  const groups = groupsRes.body.data.items || [];
  const group = groups.find((item) => item.key === 'series:990001');
  assert.ok(group, '同一 TMDB ID 的剧集应合为一个分组');
  assert.equal(group.title, '分组测试剧');
  assert.equal(group.type, 'series');
  assert.equal(group.runs.length, 2);
  assert.deepEqual(group.runs.map((run) => run.id), [second.id, first.id], '分组内批次按最新在前排序');
  assert.equal(group.downloadedFiles, 5);
  assert.equal(group.totalFiles, 5);
  assert.equal(group.deletedCloudFiles, 3);
  assert.equal(group.status, 'completed');
  assert.equal(group.localDir, '/media/tv');
  assert.ok(groupsRes.body.data.total >= 2);
  assert.ok(groupsRes.body.data.totalRuns >= 3);

  // 另一部剧单独成组，不合并
  const other = groups.find((item) => item.key === 'series:990002');
  assert.ok(other);
  assert.notEqual(other.key, group.key);

  // 状态页签过滤：已完成只含 completed 批次对应的分组，失败只看 failed 批次
  const completedRes = await h.api('/api/downloads/groups?tab=completed&pageSize=100');
  const completedGroups = completedRes.body.data.items || [];
  assert.ok(completedGroups.some((item) => item.key === 'series:990001'));
  assert.ok(completedGroups.every((item) => item.runs.every((run) => ['completed', 'partial'].includes(run.status))));

  const failedRes = await h.api('/api/downloads/groups?tab=failed&pageSize=100');
  const failedGroups = failedRes.body.data.items || [];
  assert.ok(failedGroups.some((item) => item.key === 'series:990002'));
  assert.ok(failedGroups.every((item) => item.runs.every((run) => run.status === 'failed')));

  // 分组分页：pageSize=1 时每页只返回一个分组，total 为分组总数
  const pagedRes = await h.api('/api/downloads/groups?page=1&pageSize=1');
  assert.equal(pagedRes.body.data.items.length, 1);
  assert.equal(pagedRes.body.data.pageSize, 1);
  assert.ok(pagedRes.body.data.total >= 2);
});

test('删除失败下载项：移除该文件并清理残缺文件，记录状态重算', async () => {
  const repo = await import('../src/modules/download/download.repository.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'movienest-dlfail-'));
  testRoots.push(root);
  const dir = path.join(root, '失败测试剧 (2023)', 'Season 01');
  fs.mkdirSync(dir, { recursive: true });
  const okPath = path.join(dir, '失败测试剧 - S01E01.mp4');
  const failPath = path.join(dir, '失败测试剧 - S01E02.mp4');
  const partPath = `${failPath}.movienest-part`;
  fs.writeFileSync(okPath, 'done');
  fs.writeFileSync(partPath, 'partial');

  const run = repo.createRun({
    tmdbId: '990003', title: '失败项删除测试', type: 'series', status: 'partial', localDir: root,
    totalFiles: 2,
    plan: [
      { file: { fid: 'fail1-ok' }, newName: '失败测试剧 - S01E01.mp4', targetDir: '失败测试剧 (2023)/Season 01' },
      { file: { fid: 'fail1-bad' }, newName: '失败测试剧 - S01E02.mp4', targetDir: '失败测试剧 (2023)/Season 01' },
    ],
    fileStates: [
      { fid: 'fail1-ok', name: '失败测试剧 - S01E01.mp4', destPath: okPath, status: 'completed', received: 100, total: 100, error: null },
      { fid: 'fail1-bad', name: '失败测试剧 - S01E02.mp4', destPath: failPath, status: 'failed', received: 10, total: 100, error: '模拟下载失败' },
    ],
  });
  repo.updateRun(run.id, { downloadedFiles: 1, deletedCloudFiles: 1, error: '失败测试剧 - S01E02.mp4: 模拟下载失败', finishedAt: new Date().toISOString() });

  // 非失败项不允许删除
  const rejectCompleted = await h.api(`/api/downloads/runs/${run.id}/files/fail1-ok`, { method: 'DELETE' });
  assert.equal(rejectCompleted.status, 422, JSON.stringify(rejectCompleted.body));

  // 删除失败项：记录变为全部完成，plan/fileStates 同步缩短，残缺文件清理，已完成文件保留
  const res = await h.api(`/api/downloads/runs/${run.id}/files/fail1-bad`, { method: 'DELETE' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const updated = res.body.data;
  assert.equal(updated.status, 'completed');
  assert.equal(updated.totalFiles, 1);
  assert.equal(updated.downloadedFiles, 1);
  assert.equal(updated.fileStates.length, 1);
  assert.equal(updated.fileStates[0].fid, 'fail1-ok');
  assert.equal(updated.plan.length, 1);
  assert.equal(updated.error, null);
  assert.equal(fs.existsSync(partPath), false, '本地残缺文件应被清理');
  assert.equal(fs.existsSync(okPath), true, '已完成文件不应被删除');

  // 失败项不存在返回 404
  const missing = await h.api(`/api/downloads/runs/${run.id}/files/not-exist`, { method: 'DELETE' });
  assert.equal(missing.status, 404, JSON.stringify(missing.body));
});

test('删除唯一失败项后整条下载记录移除；下载中的失败项不可删除', async () => {
  const repo = await import('../src/modules/download/download.repository.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'movienest-dlfail2-'));
  testRoots.push(root);
  const failPath = path.join(root, 'only.mp4');
  const partPath = `${failPath}.movienest-part`;
  fs.writeFileSync(partPath, 'x');
  const run = repo.createRun({
    tmdbId: '990004', title: '仅失败项测试', type: 'movie', status: 'failed', localDir: root,
    totalFiles: 1,
    plan: [{ file: { fid: 'only-bad' }, newName: 'only.mp4', targetDir: '' }],
    fileStates: [{ fid: 'only-bad', name: 'only.mp4', destPath: failPath, status: 'failed', received: 0, total: 100, error: '失败' }],
  });
  repo.updateRun(run.id, { finishedAt: new Date().toISOString() });
  const res = await h.api(`/api/downloads/runs/${run.id}/files/only-bad`, { method: 'DELETE' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.deleted, true);
  const after = await h.api(`/api/downloads/runs/${run.id}`);
  assert.equal(after.status, 404, '无剩余文件时整条记录应删除');
  assert.equal(fs.existsSync(partPath), false, '本地残缺文件应被清理');

  const running = repo.createRun({
    tmdbId: '990005', title: '下载中失败项测试', type: 'movie', status: 'running', localDir: root,
    totalFiles: 2,
    plan: [{ file: { fid: 'run-bad' }, newName: 'a.mp4', targetDir: '' }, { file: { fid: 'run-pending' }, newName: 'b.mp4', targetDir: '' }],
    fileStates: [
      { fid: 'run-bad', name: 'a.mp4', destPath: null, status: 'failed', received: 0, total: 100, error: '失败' },
      { fid: 'run-pending', name: 'b.mp4', destPath: null, status: 'pending', received: 0, total: 0, error: null },
    ],
  });
  const rejectRunning = await h.api(`/api/downloads/runs/${running.id}/files/run-bad`, { method: 'DELETE' });
  assert.equal(rejectRunning.status, 422, JSON.stringify(rejectRunning.body));
});

test('下载清单按剧集顺序排序：按季→集升序，字幕紧跟同集正片，无法识别的保持原顺序', async () => {
  const { sortDownloadPlan } = await import('../src/modules/download/download.service.js');
  const mk = (newName) => ({ newName, targetDir: '剧 (2023)/Season 01', file: { fid: `fid-${newName}`, name: newName } });
  const sorted = sortDownloadPlan([
    mk('测试剧 - S01E10.mp4'),
    mk('测试剧 - S02E01.mp4'),
    mk('测试剧 - S01E02.ass'),
    mk('花絮.mp4'),
    mk('测试剧 - S01E01.mp4'),
    mk('测试剧 - S01E02.mp4'),
    mk('测试剧 - S01E03.mp4'),
  ]);
  assert.deepEqual(sorted.map((entry) => entry.newName), [
    '测试剧 - S01E01.mp4',
    '测试剧 - S01E02.mp4',
    '测试剧 - S01E02.ass',
    '测试剧 - S01E03.mp4',
    '测试剧 - S01E10.mp4',
    '测试剧 - S02E01.mp4',
    '花絮.mp4',
  ]);
});

test('重试失败下载项：保留错误详情、清理残缺文件并重新入队完成下载', async () => {
  const repo = await import('../src/modules/download/download.repository.js');
  const { quark } = await setupFixtures({ shareId: 'dlcenter-retry' });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'movienest-dlretry-'));
  testRoots.push(root);
  const dir = path.join(root, '重试测试剧 (2023)', 'Season 01');
  fs.mkdirSync(dir, { recursive: true });

  // 先走一次入库（不下载），让网盘暂存里留下可下载的 fid
  const createdRun = await h.api('/api/ingest/run', {
    method: 'POST', body: { tmdbId: '108545', type: 'series' },
  });
  assert.equal(createdRun.status, 200, JSON.stringify(createdRun.body));
  const ingestTask = await h.waitForTask(createdRun.body.data.task.id);
  assert.equal(ingestTask.status, 'completed', ingestTask.error);
  const first = quark.findByName('三体 - S01E01.mp4');
  const second = quark.findByName('三体 - S01E02.mp4');
  assert.ok(first && second, '网盘暂存中应有转存后的文件');

  const okPath = path.join(dir, '重试测试剧 - S01E01.mp4');
  const failPath = path.join(dir, '重试测试剧 - S01E02.mp4');
  const partPath = `${failPath}.movienest-part`;
  fs.writeFileSync(okPath, 'done');
  fs.writeFileSync(partPath, 'partial');
  const run = repo.createRun({
    tmdbId: '990006', title: '重试测试剧', type: 'series', status: 'partial', localDir: root,
    totalFiles: 2,
    plan: [
      { file: { fid: first.fid }, newName: '重试测试剧 - S01E01.mp4', targetDir: '重试测试剧 (2023)/Season 01' },
      { file: { fid: second.fid }, newName: '重试测试剧 - S01E02.mp4', targetDir: '重试测试剧 (2023)/Season 01' },
    ],
    fileStates: [
      { fid: first.fid, name: '重试测试剧 - S01E01.mp4', destPath: okPath, status: 'completed', received: 100, total: 100, error: null },
      { fid: second.fid, name: '重试测试剧 - S01E02.mp4', destPath: failPath, status: 'failed', received: 10, total: 100, error: '模拟下载失败：HTTP 403' },
    ],
  });
  repo.updateRun(run.id, { downloadedFiles: 1, error: '重试测试剧 - S01E02.mp4: 模拟下载失败：HTTP 403', finishedAt: new Date().toISOString() });

  // 失败详情应随接口返回，供前端 hover 展示
  const before = await h.api(`/api/downloads/runs/${run.id}`);
  assert.equal(before.body.data.fileStates[1].error, '模拟下载失败：HTTP 403');

  // 非失败项不支持重试
  const rejectCompleted = await h.api(`/api/downloads/runs/${run.id}/files/${first.fid}/retry`, { method: 'POST' });
  assert.equal(rejectCompleted.status, 422, JSON.stringify(rejectCompleted.body));

  // 重试失败项：立即重置状态并重新入队
  const retryRes = await h.api(`/api/downloads/runs/${run.id}/files/${second.fid}/retry`, { method: 'POST' });
  assert.equal(retryRes.status, 200, JSON.stringify(retryRes.body));
  const retried = retryRes.body.data;
  assert.ok(['pending', 'running'].includes(retried.status), `重试后应恢复运行，实际 ${retried.status}`);
  assert.equal(retried.fileStates[1].status, 'pending');
  assert.equal(retried.fileStates[1].error, null);
  assert.equal(retried.fileStates[1].received, 0);
  assert.equal(retried.fileStates[0].status, 'completed', '已完成的其它文件不应被重置');
  assert.equal(fs.existsSync(partPath), false, '重试前应清理上次残留的残缺文件');

  // 等待新入队的下载任务完成
  const task = await h.waitForTask(retried.taskId);
  assert.equal(task.status, 'completed', task.error);
  const after = await h.api(`/api/downloads/runs/${run.id}`);
  assert.equal(after.body.data.status, 'completed', JSON.stringify(after.body.data.fileStates));
  assert.equal(after.body.data.downloadedFiles, 2);
  assert.equal(after.body.data.error, null);
  assert.ok(after.body.data.fileStates.every((state) => state.status === 'completed'));

  // 重复重试已成功项返回 422
  const rejectAgain = await h.api(`/api/downloads/runs/${run.id}/files/${second.fid}/retry`, { method: 'POST' });
  assert.equal(rejectAgain.status, 422, JSON.stringify(rejectAgain.body));
});

test('整组下载中仍可重试单个失败项：改执行循环内存状态，当前任务接手不再重入队', async () => {
  const repo = await import('../src/modules/download/download.repository.js');
  const { quark } = await setupFixtures({
    shareId: 'dlcenter-active-retry',
    contentChunks: { count: 24, delayMs: 25 },
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'movienest-dlactive-'));
  testRoots.push(root);
  const dir = path.join(root, '运行中重试测试剧', 'Season 01');
  fs.mkdirSync(dir, { recursive: true });

  const createdRun = await h.api('/api/ingest/run', {
    method: 'POST', body: { tmdbId: '108545', type: 'series' },
  });
  assert.equal(createdRun.status, 200, JSON.stringify(createdRun.body));
  const ingestTask = await h.waitForTask(createdRun.body.data.task.id);
  assert.equal(ingestTask.status, 'completed', ingestTask.error);
  const first = quark.findByName('三体 - S01E01.mp4');
  const second = quark.findByName('三体 - S01E02.mp4');
  assert.ok(first && second, '网盘暂存中应有转存后的文件');

  const firstPath = path.join(dir, '运行中重试测试剧 - S01E01.mp4');
  const secondPath = path.join(dir, '运行中重试测试剧 - S01E02.mp4');
  fs.writeFileSync(`${firstPath}.movienest-part`, 'partial-1');
  fs.writeFileSync(`${secondPath}.movienest-part`, 'partial-2');
  const run = repo.createRun({
    tmdbId: '990007', title: '运行中重试测试剧', type: 'series', status: 'failed', localDir: root,
    totalFiles: 2,
    plan: [
      { file: { fid: first.fid }, newName: '运行中重试测试剧 - S01E01.mp4', targetDir: '运行中重试测试剧/Season 01' },
      { file: { fid: second.fid }, newName: '运行中重试测试剧 - S01E02.mp4', targetDir: '运行中重试测试剧/Season 01' },
    ],
    fileStates: [
      { fid: first.fid, name: '运行中重试测试剧 - S01E01.mp4', destPath: firstPath, status: 'failed', received: 10, total: 100, error: 'HTTP 412' },
      { fid: second.fid, name: '运行中重试测试剧 - S01E02.mp4', destPath: secondPath, status: 'failed', received: 10, total: 100, error: 'HTTP 403' },
    ],
  });
  repo.updateRun(run.id, {
    downloadedFiles: 0,
    error: '运行中重试测试剧 - S01E01.mp4: HTTP 412；运行中重试测试剧 - S01E02.mp4: HTTP 403',
    finishedAt: new Date().toISOString(),
  });

  // 先重试第一个失败项，让整组进入运行中
  const retryFirst = await h.api(`/api/downloads/runs/${run.id}/files/${first.fid}/retry`, { method: 'POST' });
  assert.equal(retryFirst.status, 200, JSON.stringify(retryFirst.body));
  const taskId = retryFirst.body.data.taskId;
  const started = Date.now();
  let sawDownloading = false;
  while (Date.now() - started < 10000) {
    const detail = await h.api(`/api/downloads/runs/${run.id}`);
    if (detail.body.data.status === 'running' && detail.body.data.fileStates[0].status === 'downloading') {
      sawDownloading = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(sawDownloading, true, '应观察到第一个文件正在下载');

  // 下载中重试第二个失败项：不重新入队，直接由当前循环接手
  const retrySecond = await h.api(`/api/downloads/runs/${run.id}/files/${second.fid}/retry`, { method: 'POST' });
  assert.equal(retrySecond.status, 200, JSON.stringify(retrySecond.body));
  assert.equal(retrySecond.body.data.fileStates[1].status, 'pending');
  assert.equal(retrySecond.body.data.fileStates[1].error, null);
  assert.equal(retrySecond.body.data.error, null);
  assert.equal(fs.existsSync(`${secondPath}.movienest-part`), false);
  assert.equal(retrySecond.body.data.taskId, taskId, '不应重复入队新任务');

  const task = await h.waitForTask(taskId);
  assert.equal(task.status, 'completed', task.error);
  const after = await h.api(`/api/downloads/runs/${run.id}`);
  assert.equal(after.body.data.status, 'completed', JSON.stringify(after.body.data.fileStates));
  assert.equal(after.body.data.downloadedFiles, 2);
  assert.ok(after.body.data.fileStates.every((state) => state.status === 'completed'));
});
