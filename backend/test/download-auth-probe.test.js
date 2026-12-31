import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './harness.js';

/**
 * 夸克下载鉴权探测：
 * 夸克 API（列目录 / 账号信息 / 拿直链）在登录态过期后仍可能成功，
 * 只有 CDN 直链会返回 403 auth expired 或 412，账号在线检测与下载报错都要能识别。
 */
const h = await startHarness();
const { createMockQuark } = await import('./mock-quark.js');
const { QuarkAdapter } = await import('../src/adapters/quark/QuarkAdapter.js');
const { testCookie, refreshCloudAccount } = await import('../src/modules/cloud/cloud.service.js');
const cloudRepo = await import('../src/modules/cloud/cloud.repository.js');

let quark;

before(async () => {
  quark = await createMockQuark({
    cookie: 'auth-probe-cookie',
    downloadAuth: 'ok',
    tree: [
      { name: '影音库', isDir: true, children: [{ name: 'sample.mkv', size: 1024 }] },
    ],
  });
  await h.api('/api/settings', {
    method: 'PUT',
    body: {
      values: {
        'quark.driveEndpoint': quark.endpoints.drive,
        'quark.shareEndpoint': quark.endpoints.share,
        'quark.accountEndpoint': quark.endpoints.account,
      },
    },
  });
});

after(async () => {
  if (quark) await quark.close();
  await h.close();
});

function adapter() {
  return new QuarkAdapter({ cookie: quark.cookie, endpoints: quark.endpoints });
}

test('verifyDownloadAuth：CDN 正常时探测成功，无文件时返回 checked=false 不误报离线', async () => {
  const ok = await adapter().verifyDownloadAuth();
  assert.equal(ok.checked, true);
  assert.equal(ok.ok, true);
  assert.equal(ok.fileName, 'sample.mkv');

  const emptyQuark = await createMockQuark({
    cookie: 'empty-cookie',
    tree: [{ name: '空目录', isDir: true, children: [] }],
  });
  try {
    const empty = await new QuarkAdapter({ cookie: emptyQuark.cookie, endpoints: emptyQuark.endpoints })
      .verifyDownloadAuth();
    assert.equal(empty.checked, false);
    assert.equal(empty.ok, true);
  } finally {
    await emptyQuark.close();
  }
});

test('verifyDownloadAuth 与 downloadTo：403 auth expired 明确提示登录态失效', async () => {
  quark.setDownloadAuth('auth-expired');
  try {
    await assert.rejects(
      () => adapter().verifyDownloadAuth(),
      (error) => {
        assert.equal(error.code, 'UPSTREAM_UNAUTHORIZED');
        assert.match(error.message, /require login \[auth expired\]/);
        assert.match(error.message, /重新获取 Cookie/);
        return true;
      },
    );
    await assert.rejects(
      () => adapter().downloadTo({ fid: quark.findByName('sample.mkv').fid, destPath: '/tmp/auth-probe.mkv' }),
      (error) => {
        assert.equal(error.code, 'UPSTREAM_UNAUTHORIZED');
        assert.match(error.message, /重新获取 Cookie/);
        return true;
      },
    );
  } finally {
    quark.setDownloadAuth('ok');
  }
});

test('verifyDownloadAuth 与 downloadTo：412 Tengine 明确提示下载鉴权失败', async () => {
  quark.setDownloadAuth('precondition-failed');
  try {
    await assert.rejects(
      () => adapter().verifyDownloadAuth(),
      (error) => {
        assert.equal(error.code, 'UPSTREAM_UNAUTHORIZED');
        assert.match(error.message, /HTTP 412/);
        assert.match(error.message, /重新获取 Cookie/);
        return true;
      },
    );
    await assert.rejects(
      () => adapter().downloadTo({ fid: quark.findByName('sample.mkv').fid, destPath: '/tmp/auth-probe-412.mkv' }),
      (error) => {
        assert.equal(error.code, 'UPSTREAM_UNAUTHORIZED');
        assert.match(error.message, /HTTP 412/);
        return true;
      },
    );
  } finally {
    quark.setDownloadAuth('ok');
  }
});

test('测试 Cookie 与刷新账号均包含下载鉴权探测，过期时标 offline 并给出明确提示', async () => {
  const good = await testCookie(quark.cookie);
  assert.equal(good.ok, true);
  assert.equal(good.downloadAuth?.checked, true);

  const sync = await h.api('/api/cloud/accounts/sync', {
    method: 'POST',
    body: { cookie: quark.cookie },
  });
  assert.equal(sync.status, 200, JSON.stringify(sync.body));
  const accountId = sync.body.data.account.id;
  assert.equal(sync.body.data.account.status, 'online');
  assert.equal(sync.body.data.downloadAuth?.checked, true);

  quark.setDownloadAuth('auth-expired');
  try {
    await assert.rejects(() => testCookie(quark.cookie), /重新获取 Cookie/);
    await assert.rejects(() => refreshCloudAccount(accountId), /重新获取 Cookie/);
    const offline = cloudRepo.getAccount(accountId);
    assert.equal(offline.status, 'offline');
    assert.match(offline.statusMessage, /auth expired/);
  } finally {
    quark.setDownloadAuth('ok');
  }

  const recovered = await refreshCloudAccount(accountId);
  assert.equal(recovered.account.status, 'online');
  assert.equal(recovered.account.statusMessage, null);
  assert.equal(recovered.downloadAuth?.checked, true);
});
