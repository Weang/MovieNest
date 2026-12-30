import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** 后端先启动、前端 dist 后构建出来时，无需重启后端即可提供页面 */
test('frontend/dist 延迟生成时自动恢复前端服务', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'movienest-dist-'));
  process.env.MOVIENEST_DATA_DIR = dir;
  process.env.MOVIENEST_LOG_LEVEL = 'error';
  process.env.NODE_ENV = 'test';

  const { createApp } = await import('../src/app.js');
  const { initDatabase, closeDatabase } = await import('../src/database/client.js');
  initDatabase();
  const app = createApp({ publicDir: dir });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    let res = await fetch(`${base}/`);
    assert.equal(res.status, 503);
    assert.match(await res.text(), /前端资源未构建/);
    res = await fetch(`${base}/media/1`);
    assert.equal(res.status, 404);

    await writeFile(path.join(dir, 'index.html'), '<!doctype html><title>MovieNest</title>', 'utf8');
    res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /MovieNest/);
    res = await fetch(`${base}/media/1`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /MovieNest/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    closeDatabase();
    await rm(dir, { recursive: true, force: true });
  }
});
