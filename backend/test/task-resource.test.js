import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './harness.js';

/** 任务中心「添加入库」是否已找到资源的派生语义 */
test('添加入库任务派生 resourceFound / resourceReason', async () => {
  const h = await startHarness();
  try {
    const { taskQueue } = await import('../src/modules/task/task.queue.js');
    await taskQueue.stop();
    const repo = await import('../src/modules/task/task.repository.js');
    const resolve = repo.resolveIngestResource;

    assert.deepEqual(
      resolve({ type: 'ingest.run', status: 'completed' }, { status: 'skipped', reason: '未找到可用资源：无符合分辨率的候选' }),
      { found: false, reason: '未找到可用资源：无符合分辨率的候选' },
    );
    assert.deepEqual(
      resolve({ type: 'ingest.run', status: 'completed' }, { status: 'completed', moved: 15 }),
      { found: true, reason: null },
    );
    assert.deepEqual(
      resolve({ type: 'ingest.run', status: 'running' }, null),
      { found: null, reason: null },
    );
    // 老数据没有 result 时，从失败信息兜底识别「未找到可用资源」
    assert.deepEqual(
      resolve({ type: 'ingest.run', status: 'failed', error: '未找到可用资源：候选为空' }, null),
      { found: false, reason: '未找到可用资源：候选为空' },
    );
    assert.deepEqual(
      resolve({ type: 'ingest.run', status: 'failed', error: '网盘 Cookie 失效' }, null),
      { found: null, reason: null },
    );
    assert.deepEqual(
      resolve({ type: 'library.sync', status: 'completed' }, { status: 'skipped' }),
      { found: null, reason: null },
    );

    const skipped = repo.createTask({ type: 'ingest.run', payload: { title: '此刻的生活' } });
    repo.finishTask(skipped.id, {
      status: 'completed',
      result: { status: 'skipped', reason: '未找到可用资源：无符合要求的候选', candidates: 3 },
    });
    const found = repo.createTask({ type: 'ingest.run', payload: { title: '梦响年代' } });
    repo.finishTask(found.id, { status: 'completed', result: { status: 'completed', moved: 15 } });

    assert.equal(repo.getTask(skipped.id).resourceFound, false);
    assert.equal(repo.getTask(found.id).resourceFound, true);

    const { body } = await h.api('/api/tasks?type=ingest.run');
    const items = Object.fromEntries(body.data.items.map((task) => [task.id, task]));
    assert.equal(items[skipped.id].resourceFound, false);
    assert.equal(items[skipped.id].resourceReason, '未找到可用资源：无符合要求的候选');
    assert.equal(items[found.id].resourceFound, true);
  } finally {
    await h.close();
  }
});
