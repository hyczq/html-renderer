'use strict';

/**
 * 端到端冒烟测试：启动真实 HTTP 服务，覆盖主要 API 流程。
 * 运行：npm test
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const net = require('node:net');
const http = require('node:http');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl) {
  for (let i = 0; i < 120; i++) {
    try {
      const res = await fetch(baseUrl + '/healthz');
      if (res.ok && (await res.text()) === 'ok') return;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('server did not become healthy');
}

async function stopServer(child) {
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function rawRequest(method, url, headers = {}, body) {
  return new Promise((resolve, reject) => {
    if (body !== undefined && headers['Content-Length'] === undefined) {
      headers = { ...headers, 'Content-Length': Buffer.byteLength(body) };
    }
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
      );
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('request timeout')));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function rawGet(url, headers = {}) {
  return rawRequest('GET', url, headers);
}

function createClient(baseUrl) {
  const jar = new Map();

  function cookieHeader() {
    return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  function absorbCookies(res) {
    const list =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : (res.headers.get('set-cookie') || '').split(/,(?=[^;]+=)/);
    for (const item of list) {
      if (!item) continue;
      const pair = item.split(';')[0].trim();
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
  }

  async function request(method, pathname, body, raw = false) {
    const headers = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (jar.size) headers.cookie = cookieHeader();
    const res = await fetch(baseUrl + pathname, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
    absorbCookies(res);
    if (raw) return { status: res.status, text: await res.text(), headers: res.headers };
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, text, json, headers: res.headers };
  }

  return {
    get: (p) => request('GET', p, undefined, true),
    post: (p, body) => request('POST', p, body),
    json: (p) => request('GET', p),
    cookieHeader,
  };
}

test('HTML 渲染器 API 冒烟测试', async (t) => {
  const port = await freePort();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-renderer-test-'));
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      BRAND_NAME: '测试渲染器',
      TRUST_PROXY: '0',
      LINK_DEFAULT_EXPIRY: '7d',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d;
  });

  t.after(async () => {
    await stopServer(child);
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  await waitForHealth(baseUrl);
  const client = createClient(baseUrl);
  const anon = createClient(baseUrl);

  await t.test('健康检查与首页', async () => {
    const health = await client.get('/healthz');
    assert.equal(health.status, 200);
    assert.equal(health.text, 'ok');

    const home = await client.get('/');
    assert.equal(home.status, 200);
    assert.match(home.text, /测试渲染器/);
    assert.match(home.text, /viewport-fit=cover/);
    assert.match(home.text, /@media\(max-width:600px\)/);
    const homeCsp = home.headers.get('content-security-policy') || '';
    assert.match(homeCsp, /base-uri 'none'/);
    assert.match(homeCsp, /object-src 'none'/);
    assert.match(homeCsp, /form-action 'self'/);

    // 有效期与访问密码在点击生成后弹出的设置弹窗中，而不是首页表单内。
    assert.match(home.text, /id="genModal"/);
    assert.match(home.text, /id="genConfirm"/);
    assert.match(home.text, /id="aliasInput"/);
    assert.match(home.text, /自定义编码/);
    assert.equal((home.text.match(/id="expiryChips"/g) || []).length, 1);
    assert.match(home.text, /生成后仍可随时调整/);
    assert.match(home.text, /示例模板/);
    assert.match(home.text, /data-template="blank"/);
    assert.match(home.text, /window\.confirm/);
    assert.match(home.text, /id="share"/);

    for (const page of ['/login', '/my', '/settings', '/recover']) {
      const res = await client.get(page);
      assert.equal(res.status, 200, page);
      assert.match(res.text, /测试渲染器/, page);
      assert.match(res.text, /href="\/theme\.css\?v=[A-Za-z0-9_-]+"/, page);
      assert.match(res.text, /src="\/theme\.js\?v=[A-Za-z0-9_-]+"/, page);
    }
    // 登录/注册必须只显示当前标签对应的面板，避免两个表单同时出现。
    const loginPage = await client.get('/login');
    assert.match(loginPage.text, /\.pn\{display:none\}/);
    assert.match(loginPage.text, /\.pn\.active\{display:block/);
    assert.match(loginPage.text, /function nextUrl/);

    // 首页与我的页面共用同一套页面骨架，避免布局再次分叉。
    for (const page of ['/', '/my', '/settings', '/recover']) {
      const res = await client.get(page);
      assert.match(res.text, /class="page"/, page);
      assert.match(res.text, /class="topbar"/, page);
      assert.match(res.text, /class="brand-name"/, page);
    }
    // 账号安全页使用侧边导航 + 单面板切换，而不是把所有表单堆在一屏。
    const settingsPage = await client.get('/settings');
    assert.match(settingsPage.text, /class="security-nav"/);
    assert.match(settingsPage.text, /id="panel-password"/);
    assert.match(settingsPage.text, /id="panel-danger"[^>]*hidden/);
    assert.match(settingsPage.text, /next=%2Fsettings/);

    // 删除确认使用站内样式化弹窗，而不是无法定制样式的原生 confirm。
    const myPage = await client.get('/my');
    assert.match(myPage.text, /id="delModal"/);
    assert.match(myPage.text, /id="sort"/);
    assert.match(myPage.text, /value="updated"/);
    assert.match(myPage.text, /收藏优先/);
    assert.match(myPage.text, /value="views"/);
    assert.match(myPage.text, /访问最多/);
    assert.match(myPage.text, /value="viewed"/);
    assert.match(myPage.text, /最近访问/);
    assert.match(myPage.text, /next=%2Fmy/);
    assert.match(myPage.text, /id="status"/);
    assert.match(myPage.text, /3 天内到期/);
    assert.match(myPage.text, /value="starred"/);
    assert.match(myPage.text, /star-btn/);
    assert.match(myPage.text, /id="expiryModal"/);
    assert.match(myPage.text, /id="expiryChips"/);
    assert.match(myPage.text, /id="batchToggle"/);
    assert.match(myPage.text, /id="batchBar"/);
    assert.match(myPage.text, /id="batchAll"/);
    assert.match(myPage.text, /id="batchStar"/);
    assert.match(myPage.text, /id="batchCopy"/);
    assert.match(myPage.text, /data-stat="expiring"/);
    assert.match(myPage.text, /data-stat="starred"/);
    assert.match(myPage.text, /id="tagModal"/);
    assert.match(myPage.text, /id="tagInput"/);
    assert.match(myPage.text, /tag-chip/);
    assert.match(myPage.text, /id="tagFilter"/);
    assert.match(myPage.text, /即将到期/);
    assert.match(myPage.text, /批量调整有效期/);
    assert.match(myPage.text, /最多 200 个/);
    assert.match(myPage.text, /btn-danger-solid/);
    assert.equal(myPage.text.includes('confirm('), false, 'my page should not use native confirm');
    // 编辑页允许在创建后调整有效期，不再限制有效期只能创建时确定。
    const editPage = await client.get('/edit/ABCDEFGH');
    assert.equal(editPage.status, 200);
    assert.match(editPage.text, /id="expiryChips"/);
    assert.match(editPage.text, /id="expirySave"/);
    assert.match(editPage.text, /api\/link\/expiry/);
    assert.match(editPage.text, /id="copyHtml"/);
    assert.match(editPage.text, /id="downloadHtml"/);
    assert.match(editPage.text, /id="draftNotice"/);
    assert.match(editPage.text, /draftDiffers/);
    assert.match(editPage.text, /id="historyPanel"/);
    assert.match(editPage.text, /id="historyList"/);
    assert.equal(editPage.text.includes('有效期在生成时确定，不能修改'), false);
    const themeCss = await client.get('/theme.css');
    assert.equal(themeCss.status, 200);
    assert.match(String(themeCss.headers.get('content-type')), /text\/css/, 'theme.css content type');
    assert.match(String(themeCss.headers.get('cache-control') || ''), /max-age=31536000, immutable/);
    assert.equal(String(themeCss.headers.get('vary') || ''), 'Accept-Encoding');
    assert.match(themeCss.text, /\.topbar/);
    assert.match(themeCss.text, /\[data-theme="dark"\]/);
    assert.match(themeCss.text, /\.modal-danger/);
    assert.match(themeCss.text, /\.btn-danger-solid/);
    const themeJs = await client.get('/theme.js');
    assert.equal(themeJs.status, 200);
    assert.match(String(themeJs.headers.get('content-type')), /javascript/, 'theme.js content type');
    assert.match(themeJs.text, /localStorage\.setItem\("theme"/);
    assert.match(themeJs.text, /showManualCopy/);
    assert.match(themeJs.text, /manualCopyModal/);
    assert.match(themeJs.text, /stopPropagation/);
    assert.match(themeJs.text, /待复制文本/);
    const avatar = await client.get('/avatar.svg');
    assert.equal(avatar.status, 200);
    assert.match(avatar.text, /<svg/);
  });

  await t.test('文本响应支持 gzip 压缩', async () => {
    const compressed = await rawGet(baseUrl + '/', { 'Accept-Encoding': 'gzip' });
    assert.equal(compressed.status, 200);
    assert.equal(compressed.headers['content-encoding'], 'gzip');
    assert.match(String(compressed.headers.vary || ''), /Accept-Encoding/);
    const text = zlib.gunzipSync(compressed.body).toString('utf8');
    assert.match(text, /测试渲染器/);

    const plain = await rawGet(baseUrl + '/', { 'Accept-Encoding': 'identity' });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.match(String(plain.headers.vary || ''), /Accept-Encoding/);
    assert.match(plain.body.toString('utf8'), /测试渲染器/);
    assert.ok(compressed.body.length < plain.body.length);

    const disabled = await rawGet(baseUrl + '/', { 'Accept-Encoding': 'gzip;q=0' });
    assert.equal(disabled.headers['content-encoding'], undefined);
    assert.match(String(disabled.headers.vary || ''), /Accept-Encoding/);

    const cssGzip = await rawGet(baseUrl + '/theme.css', { 'Accept-Encoding': 'gzip' });
    assert.equal(cssGzip.status, 200);
    assert.equal(cssGzip.headers['content-encoding'], 'gzip');
    assert.ok(cssGzip.headers.etag, '静态资源应带 ETag');
    assert.match(zlib.gunzipSync(cssGzip.body).toString('utf8'), /\.topbar/);
    const cssPlain = await rawGet(baseUrl + '/theme.css', { 'Accept-Encoding': 'identity' });
    assert.equal(cssPlain.headers['content-encoding'], undefined);
    assert.match(String(cssPlain.headers.vary || ''), /Accept-Encoding/);
    assert.equal(cssPlain.headers.etag, cssGzip.headers.etag, '不同编码应共用弱 ETag');
    assert.match(cssPlain.body.toString('utf8'), /\.topbar/);
    assert.ok(cssGzip.body.length < cssPlain.body.length, '静态 CSS 应通过 gzip 减小体积');

    const cssNotModified = await rawGet(baseUrl + '/theme.css', {
      'Accept-Encoding': 'gzip',
      'If-None-Match': cssGzip.headers.etag,
    });
    assert.equal(cssNotModified.status, 304);
    assert.equal(cssNotModified.body.length, 0);
    assert.equal(cssNotModified.headers.etag, cssGzip.headers.etag);
    assert.match(String(cssNotModified.headers.vary || ''), /Accept-Encoding/);

    const cssIdentityNotModified = await rawGet(baseUrl + '/theme.css', {
      'Accept-Encoding': 'identity',
      'If-None-Match': cssGzip.headers.etag,
    });
    assert.equal(cssIdentityNotModified.status, 304);

    const cssStale = await rawGet(baseUrl + '/theme.css', {
      'Accept-Encoding': 'gzip',
      'If-None-Match': '"stale"',
    });
    assert.equal(cssStale.status, 200);
    assert.equal(cssStale.headers['content-encoding'], 'gzip');

    const jsGzip = await rawGet(baseUrl + '/theme.js', { 'Accept-Encoding': 'gzip' });
    assert.equal(jsGzip.status, 200);
    assert.equal(jsGzip.headers['content-encoding'], 'gzip');
    assert.ok(jsGzip.headers.etag, 'theme.js 应带 ETag');
    assert.match(zlib.gunzipSync(jsGzip.body).toString('utf8'), /localStorage/);

    const jsHeadNotModified = await rawRequest('HEAD', baseUrl + '/theme.js', {
      'If-None-Match': jsGzip.headers.etag,
    });
    assert.equal(jsHeadNotModified.status, 304);
  });

  const pageA =
    '<!doctype html><html><head><title>冒烟测试页面</title></head><body><h1>Hello</h1></body></html>';

  await t.test('匿名生成、预览与编辑读取', async () => {
    const gen = await anon.post('/generate', { type: 'code', code: pageA });
    assert.equal(gen.json.success, true, gen.text);
    assert.match(gen.json.code, /^[A-Za-z0-9]{8}$/);
    assert.match(gen.json.editKey, /^[A-Za-z0-9]{16}$/);
    assert.equal(gen.json.name, '冒烟测试页面');
    assert.equal(gen.json.reused, false);

    const preview = await anon.get('/p/' + gen.json.code);
    assert.equal(preview.status, 200);
    assert.equal(preview.text, pageA);
    const previewCsp = preview.headers.get('content-security-policy') || '';
    assert.match(previewCsp, /(?:^|;)\s*sandbox\b/);
    assert.doesNotMatch(previewCsp, /allow-same-origin/);
    assert.equal(preview.headers.get('set-cookie'), null);

    const etag = preview.headers.get('etag');
    assert.ok(etag, '预览响应应带 ETag');
    const notModified = await rawGet(baseUrl + '/p/' + gen.json.code, {
      'If-None-Match': etag,
    });
    assert.equal(notModified.status, 304);

    const editPage = await anon.get(`/edit/${gen.json.code}?key=${gen.json.editKey}`);
    assert.equal(editPage.status, 200);
    assert.match(editPage.text, new RegExp(gen.json.code));
    const editCsp = editPage.headers.get('content-security-policy') || '';
    assert.match(editCsp, /base-uri 'none'/);
    assert.match(editCsp, /object-src 'none'/);
    assert.match(editCsp, /form-action 'self'/);

    const wrong = await anon.json('/api/get?code=' + gen.json.code + '&key=wrong');
    assert.equal(wrong.json.success, false);

    const got = await anon.json(
      `/api/get?code=${gen.json.code}&key=${encodeURIComponent(gen.json.editKey)}`
    );
    assert.equal(got.json.success, true);
    assert.equal(got.json.html, pageA);

    const gotHeader = await rawGet(`${baseUrl}/api/get?code=${gen.json.code}`, {
      'X-Edit-Key': gen.json.editKey,
    });
    const gotHeaderJson = JSON.parse(gotHeader.body.toString('utf8'));
    assert.equal(gotHeaderJson.success, true);
    assert.equal(gotHeaderJson.html, pageA);
  });

  await t.test('同一匿名浏览器内容去重', async () => {
    const again = await anon.post('/generate', { type: 'code', code: pageA });
    assert.equal(again.json.success, true, again.text);
    assert.equal(again.json.reused, true);
    assert.match(again.json.code, /^[A-Za-z0-9]{8}$/);
  });

  await t.test('保存修改后预览更新', async () => {
    const gen = await anon.post('/generate', { type: 'code', code: pageA });
    const pageB = pageA.replace('Hello', 'Hello v2');
    const saved = await anon.post('/api/save', {
      code: gen.json.code,
      key: gen.json.editKey,
      html: pageB,
      name: '改名后',
    });
    assert.equal(saved.json.success, true, saved.text);

    const preview = await anon.get('/p/' + gen.json.code);
    assert.equal(preview.text, pageB);
  });

  await t.test('链接有效期与单次访问', async () => {
    const oncePage =
      '<html><head><title>单次链接</title></head><body>only once</body></html>';
    const gen = await anon.post('/generate', {
      type: 'code',
      code: oncePage,
      expiry: 'once',
    });
    assert.equal(gen.json.success, true, gen.text);
    assert.equal(gen.json.expiry, 'once');
    assert.equal(gen.json.singleUse, true);
    assert.ok(gen.json.expiresAt, '单次链接应有兜底过期时间');

    const first = await anon.get('/p/' + gen.json.code);
    assert.equal(first.status, 200);
    assert.equal(first.text, oncePage);

    const second = await anon.get('/p/' + gen.json.code);
    assert.equal(second.status, 404);
    assert.match(second.text, /页面不存在或已过期/);

    const dayPage =
      '<html><head><title>一天链接</title></head><body>one day</body></html>';
    const day = await anon.post('/generate', {
      type: 'code',
      code: dayPage,
      expiry: '1d',
    });
    assert.equal(day.json.success, true, day.text);
    assert.equal(day.json.expiry, '1d');
    assert.equal(day.json.singleUse, false);
    const ttl = Date.parse(day.json.expiresAt) - Date.now();
    assert.ok(ttl > 23 * 60 * 60 * 1000 && ttl <= 24 * 60 * 60 * 1000, '1 天有效期');

    const foreverPage = '<html><head><title>永久链接</title></head><body>forever</body></html>';
    const forever = await anon.post('/generate', {
      type: 'code',
      code: foreverPage,
      expiry: 'never',
    });
    assert.equal(forever.json.success, true, forever.text);
    assert.equal(forever.json.expiry, 'never');
    assert.equal(forever.json.expiresAt, null);

    const dedupePage =
      '<html><head><title>有效期去重</title></head><body>dedupe expiry</body></html>';
    const week = await anon.post('/generate', {
      type: 'code',
      code: dedupePage,
      expiry: '7d',
    });
    const oneDay = await anon.post('/generate', {
      type: 'code',
      code: dedupePage,
      expiry: '1d',
    });
    assert.equal(week.json.success, true, week.text);
    assert.equal(oneDay.json.success, true, oneDay.text);
    assert.notEqual(oneDay.json.code, week.json.code, '不同有效期不应复用');
    const weekAgain = await anon.post('/generate', {
      type: 'code',
      code: dedupePage,
      expiry: '7d',
    });
    assert.equal(weekAgain.json.success, true, weekAgain.text);
    assert.equal(weekAgain.json.reused, true);
    assert.equal(weekAgain.json.code, week.json.code);

    const invalid = await anon.post('/generate', {
      type: 'code',
      code: '<html><body>invalid expiry</body></html>',
      expiry: '2d',
    });
    assert.equal(invalid.json.success, false);
  });

  await t.test('访问密码：生成、解锁、重置与关闭', async () => {
    const page =
      '<html><head><title>密码链接</title></head><body>secret</body></html>';
    const gen = await anon.post('/generate', {
      type: 'code',
      code: page,
      expiry: '7d',
      passwordMode: 'auto',
    });
    assert.equal(gen.json.success, true, gen.text);
    assert.equal(gen.json.passwordProtected, true);
    assert.match(gen.json.password, /^\d{6}$/);
    const code = gen.json.code;
    const editKey = gen.json.editKey;

    const locked = await anon.get('/p/' + code);
    assert.equal(locked.status, 200);
    assert.match(locked.text, /此链接受密码保护/);
    assert.match(locked.text, /id="pwToggle"/);
    assert.match(locked.text, /12 小时内无需再次输入密码/);
    assert.equal(locked.text.includes('secret'), false);

    // 解锁路径放宽 Origin 校验，其他写接口仍必须拒绝非法来源。
    const csrf = await rawRequest(
      'POST',
      baseUrl + '/generate',
      { 'Content-Type': 'application/json', Origin: 'null' },
      JSON.stringify({ type: 'code', code: '<html><body>csrf</body></html>' })
    );
    assert.equal(csrf.status, 403);

    const wrong = await rawRequest(
      'POST',
      baseUrl + '/p/' + code,
      { 'Content-Type': 'application/x-www-form-urlencoded' },
      'password=' + (gen.json.password === '000000' ? '000001' : '000000')
    );
    assert.equal(wrong.status, 200);
    assert.match(wrong.body.toString('utf8'), /密码错误/);

    const ok = await rawRequest(
      'POST',
      baseUrl + '/p/' + code,
      { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'null' },
      'password=' + encodeURIComponent(gen.json.password)
    );
    assert.equal(ok.status, 303);
    const cookie = String(ok.headers['set-cookie'][0]).split(';')[0];
    const view = await rawGet(baseUrl + '/p/' + code, { Cookie: cookie });
    assert.equal(view.status, 200);
    assert.equal(view.body.toString('utf8'), page);

    const reset = await anon.post('/api/link/password', {
      code,
      key: editKey,
      action: 'generate',
    });
    assert.equal(reset.json.success, true, reset.text);
    assert.match(reset.json.password, /^\d{6}$/);

    const old = await rawGet(baseUrl + '/p/' + code, { Cookie: cookie });
    assert.equal(old.status, 200);
    assert.match(old.body.toString('utf8'), /此链接受密码保护/);

    const ok2 = await rawRequest(
      'POST',
      baseUrl + '/p/' + code,
      { 'Content-Type': 'application/x-www-form-urlencoded' },
      'password=' + encodeURIComponent(reset.json.password)
    );
    assert.equal(ok2.status, 303);
    const cookie2 = String(ok2.headers['set-cookie'][0]).split(';')[0];
    const view2 = await rawGet(baseUrl + '/p/' + code, { Cookie: cookie2 });
    assert.equal(view2.body.toString('utf8'), page);

    const custom = await anon.post('/api/link/password', {
      code,
      key: editKey,
      action: 'set',
      password: 'my-pass-123',
    });
    assert.equal(custom.json.success, true, custom.text);
    const customView = await anon.get('/p/' + code);
    assert.match(customView.text, /此链接受密码保护/);
    const customOk = await rawRequest(
      'POST',
      baseUrl + '/p/' + code,
      { 'Content-Type': 'application/x-www-form-urlencoded' },
      'password=my-pass-123'
    );
    assert.equal(customOk.status, 303);

    const bad = await anon.post('/api/link/password', {
      code,
      key: editKey,
      action: 'set',
      password: '123',
    });
    assert.equal(bad.json.success, false);

    const off = await anon.post('/api/link/password', {
      code,
      key: editKey,
      action: 'remove',
    });
    assert.equal(off.json.success, true, off.text);
    assert.equal(off.json.passwordProtected, false);
    const open = await anon.get('/p/' + code);
    assert.equal(open.text, page);
  });

  await t.test('写接口拒绝同主机跨协议 Origin', async () => {
    const host = new URL(baseUrl).host;
    const crossScheme = await rawRequest('POST', baseUrl + '/api/logout', {
      Origin: 'https://' + host,
    });
    assert.equal(crossScheme.status, 403);

    const sameScheme = await rawRequest('POST', baseUrl + '/api/logout', {
      Origin: 'http://' + host,
    });
    assert.equal(sameScheme.status, 200);
    assert.equal(JSON.parse(sameScheme.body.toString('utf8')).success, true);
  });

  const username = 'tester_' + Date.now().toString(36);
  const password = 'test-pass-123';

  await t.test('注册、登录态与我的页面', async () => {
    const reg = await client.post('/api/register', { username, password });
    assert.equal(reg.json.success, true, reg.text);
    assert.equal(reg.json.user.username, username);

    const me = await client.json('/api/me');
    assert.equal(me.json.success, true);
    assert.equal(me.json.user.username, username);

    const pageC = '<html><head><title>登录用户页面</title></head><body>C</body></html>';
    const gen = await client.post('/generate', { type: 'code', code: pageC });
    assert.equal(gen.json.success, true, gen.text);

    const my = await client.json('/api/my');
    assert.equal(my.json.success, true);
    assert.equal(my.json.total, 1);
    assert.equal(my.json.items[0].code, gen.json.code);

    const renamed = await client.post('/api/rename', { code: gen.json.code, name: '重命名页面' });
    assert.equal(renamed.json.success, true, renamed.text);

    const my2 = await client.json('/api/my');
    assert.equal(my2.json.items[0].name, '重命名页面');
    assert.equal(gen.json.expiry, '7d');
    assert.ok(gen.json.expiresAt);
    assert.equal(my2.json.items[0].passwordProtected, false);

    const pw = await client.post('/api/link/password', {
      code: gen.json.code,
      action: 'generate',
    });
    assert.equal(pw.json.success, true, pw.text);
    assert.match(pw.json.password, /^\d{6}$/);
    const my3 = await client.json('/api/my');
    assert.equal(my3.json.items[0].passwordProtected, true);
  });

  await t.test('创建后可调整有效期，支持所有者与编辑密钥', async () => {
    const page =
      '<html><head><title>有效期调整</title></head><body>expiry update</body></html>';
    const gen = await client.post('/generate', {
      type: 'code',
      code: page,
      expiry: '1d',
    });
    assert.equal(gen.json.success, true, gen.text);
    assert.equal(gen.json.expiry, '1d');
    const code = gen.json.code;
    const editKey = gen.json.editKey;

    const noAuth = await anon.post('/api/link/expiry', { code, expiry: 'never' });
    assert.equal(noAuth.json.success, false);
    assert.match(noAuth.json.error, /无权修改/);

    const wrongKey = await anon.post('/api/link/expiry', {
      code,
      key: 'wrong-edit-key-0000',
      expiry: 'never',
    });
    assert.equal(wrongKey.json.success, false);

    const invalid = await client.post('/api/link/expiry', { code, expiry: '2d' });
    assert.equal(invalid.json.success, false);
    const missing = await client.post('/api/link/expiry', { code });
    assert.equal(missing.json.success, false);
    assert.match(missing.json.error, /请选择有效期/);

    const forever = await client.post('/api/link/expiry', { code, expiry: 'never' });
    assert.equal(forever.json.success, true, forever.text);
    assert.equal(forever.json.expiry, 'never');
    assert.equal(forever.json.expiresAt, null);
    assert.equal(forever.json.singleUse, false);
    assert.ok(forever.json.updatedAt);

    const month = await anon.post('/api/link/expiry', {
      code,
      key: editKey,
      expiry: '30d',
    });
    assert.equal(month.json.success, true, month.text);
    assert.equal(month.json.expiry, '30d');
    assert.equal(month.json.singleUse, false);
    const monthTtl = Date.parse(month.json.expiresAt) - Date.now();
    assert.ok(
      monthTtl > 29 * 24 * 60 * 60 * 1000 && monthTtl <= 30 * 24 * 60 * 60 * 1000,
      '调整有效期应从修改时刻重新计时'
    );

    const once = await anon.post('/api/link/expiry', {
      code,
      key: editKey,
      expiry: 'once',
    });
    assert.equal(once.json.success, true, once.text);
    assert.equal(once.json.singleUse, true);
    assert.ok(once.json.expiresAt);
    const consumed = await anon.get('/p/' + code);
    assert.equal(consumed.status, 200);

    // 已消费的单次链接不能被“改成永久”复活。
    const resurrect = await client.post('/api/link/expiry', { code, expiry: 'never' });
    assert.equal(resurrect.json.success, false);
    const stillGone = await anon.get('/p/' + code);
    assert.equal(stillGone.status, 404);
  });

  await t.test('支持自定义链接编码并保证唯一', async () => {
    const alias =
      'd' +
      Date.now().toString(36) +
      Math.random().toString(36).slice(2, 6).replace(/[^a-z0-9]/g, '');
    const page = '<html><head><title>自定义编码</title></head><body>alias page</body></html>';
    const gen = await client.post('/generate', {
      type: 'code',
      code: page,
      alias,
    });
    assert.equal(gen.json.success, true, gen.text);
    assert.equal(gen.json.code, alias);
    assert.equal(gen.json.reused, false);

    const preview = await client.get('/p/' + alias);
    assert.equal(preview.status, 200);
    assert.equal(preview.text, page);
    const got = await client.json('/api/get?code=' + encodeURIComponent(alias) + '&key=' + gen.json.editKey);
    assert.equal(got.json.success, true, got.text);
    assert.equal(got.json.html, page);
    const editPage = await client.get('/edit/' + alias);
    assert.equal(editPage.status, 200);

    const duplicate = await client.post('/generate', {
      type: 'code',
      code: '<html><body>another alias</body></html>',
      alias,
    });
    assert.equal(duplicate.json.success, false);
    assert.match(duplicate.json.error, /已被占用/);

    const invalid = await client.post('/generate', {
      type: 'code',
      code: '<html><body>bad alias</body></html>',
      alias: 'bad-alias',
    });
    assert.equal(invalid.json.success, false);
    assert.match(invalid.json.error, /自定义编码/);
    const tooShort = await client.post('/generate', {
      type: 'code',
      code: '<html><body>short alias</body></html>',
      alias: 'abc',
    });
    assert.equal(tooShort.json.success, false);

    const my = await client.json('/api/my?limit=200&q=' + encodeURIComponent(alias));
    assert.equal(my.json.success, true, my.text);
    assert.equal(my.json.items.length, 1);
    assert.equal(my.json.items[0].code, alias);
  });

  await t.test('保存创建历史版本并支持恢复', async () => {
    const v1 = '<html><head><title>历史 V1</title></head><body>one</body></html>';
    const v2 = '<html><head><title>历史 V2</title></head><body>two</body></html>';
    const v3 = '<html><head><title>历史 V3</title></head><body>three</body></html>';
    const hashOf = (value) => crypto.createHash('sha256').update(value, 'utf8').digest('hex');
    const h1 = hashOf(v1);
    const h2 = hashOf(v2);
    const h3 = hashOf(v3);
    const gen = await client.post('/generate', { type: 'code', code: v1, expiry: '7d' });
    assert.equal(gen.json.success, true, gen.text);
    const code = gen.json.code;
    const editKey = gen.json.editKey;

    const saveV2 = await client.post('/api/save', { code, key: editKey, html: v2 });
    assert.equal(saveV2.json.success, true, saveV2.text);
    assert.equal(saveV2.json.history.length, 1);
    assert.equal(saveV2.json.history[0].hash, h1);

    const saveV3 = await client.post('/api/save', { code, key: editKey, html: v3 });
    assert.equal(saveV3.json.success, true, saveV3.text);
    assert.equal(saveV3.json.history.length, 2);
    assert.equal(saveV3.json.history[0].hash, h2);
    assert.equal(saveV3.json.history[1].hash, h1);

    const got = await client.json(
      '/api/get?code=' + encodeURIComponent(code) + '&key=' + encodeURIComponent(editKey)
    );
    assert.equal(got.json.success, true, got.text);
    assert.equal(got.json.html, v3);
    assert.equal(got.json.history.length, 2);

    const unauth = await anon.post('/api/restore', { code, hash: h1 });
    assert.equal(unauth.json.success, false);
    assert.match(unauth.json.error, /无权恢复/);
    const wrongKey = await anon.post('/api/restore', { code, key: 'wrong-key', hash: h1 });
    assert.equal(wrongKey.json.success, false);
    const missing = await client.post('/api/restore', { code, hash: 'a'.repeat(64) });
    assert.equal(missing.json.success, false);
    assert.match(missing.json.error, /历史版本不存在/);

    const restoreV1 = await client.post('/api/restore', { code, hash: h1 });
    assert.equal(restoreV1.json.success, true, restoreV1.text);
    assert.equal(restoreV1.json.html, v1);
    assert.equal(restoreV1.json.history.length, 2);
    assert.equal(restoreV1.json.history[0].hash, h3);
    assert.equal(restoreV1.json.history[1].hash, h2);
    assert.equal((await client.get('/p/' + code)).text, v1);

    const restoreV3 = await anon.post('/api/restore', {
      code,
      key: editKey,
      hash: h3,
    });
    assert.equal(restoreV3.json.success, true, restoreV3.text);
    assert.equal(restoreV3.json.html, v3);
    assert.equal(restoreV3.json.history[0].hash, h1);
    assert.equal(restoreV3.json.history[1].hash, h2);
    assert.equal((await client.get('/p/' + code)).text, v3);
  });

  await t.test('链接标签、权限与标签搜索', async () => {
    const page = '<html><head><title>标签测试</title></head><body>tags</body></html>';
    const gen = await client.post('/generate', { type: 'code', code: page, expiry: '7d' });
    assert.equal(gen.json.success, true, gen.text);
    const code = gen.json.code;
    const editKey = gen.json.editKey;

    const unauth = await anon.post('/api/link/tags', { code, tags: ['工作'] });
    assert.equal(unauth.json.success, false);
    assert.match(unauth.json.error, /无权修改/);

    const viaKey = await anon.post('/api/link/tags', {
      code,
      key: editKey,
      tags: ['工作', 'demo'],
    });
    assert.equal(viaKey.json.success, true, viaKey.text);
    assert.deepEqual(viaKey.json.tags, ['工作', 'demo']);

    const got = await client.json(
      '/api/get?code=' + encodeURIComponent(code) + '&key=' + encodeURIComponent(editKey)
    );
    assert.equal(got.json.success, true, got.text);
    assert.deepEqual(got.json.tags, ['工作', 'demo']);

    const byChinese = await client.json('/api/my?limit=200&q=' + encodeURIComponent('工作'));
    assert.ok(byChinese.json.items.some((item) => item.code === code));
    const byEnglish = await client.json('/api/my?limit=200&q=demo');
    assert.ok(byEnglish.json.items.some((item) => item.code === code));
    const byTag = await client.json('/api/my?limit=200&tag=' + encodeURIComponent('工作'));
    assert.equal(byTag.json.success, true, byTag.text);
    assert.ok(byTag.json.items.some((item) => item.code === code));
    assert.ok(byTag.json.tags.some((tag) => tag.name === '工作' && tag.count === 1));
    const invalidTagFilter = await client.json('/api/my?tag=bad%20tag');
    assert.equal(invalidTagFilter.json.success, false);
    assert.match(invalidTagFilter.json.error, /标签筛选无效/);

    const tooMany = await client.post('/api/link/tags', {
      code,
      tags: ['a', 'b', 'c', 'd', 'e', 'f'],
    });
    assert.equal(tooMany.json.success, false);
    assert.match(tooMany.json.error, /最多 5 个标签/);
    const invalid = await client.post('/api/link/tags', {
      code,
      tags: ['bad tag'],
    });
    assert.equal(invalid.json.success, false);
    assert.match(invalid.json.error, /标签需为/);

    const cleared = await client.post('/api/link/tags', { code, tags: [] });
    assert.equal(cleared.json.success, true, cleared.text);
    assert.deepEqual(cleared.json.tags, []);
    const after = await client.json('/api/my?limit=200&q=' + encodeURIComponent('工作'));
    assert.equal(after.json.items.some((item) => item.code === code), false);
    const afterTag = await client.json('/api/my?tag=' + encodeURIComponent('工作'));
    assert.equal(afterTag.json.matched, 0);
  });

  await t.test('批量删除与批量调整有效期仅作用于本人链接', async () => {
    const stamp = Date.now().toString(36);
    const ownCodes = [];
    for (let i = 0; i < 3; i++) {
      const page = `<html><head><title>批量测试 ${stamp} ${i}</title></head><body>${i}</body></html>`;
      const gen = await client.post('/generate', {
        type: 'code',
        code: page,
        expiry: '7d',
      });
      assert.equal(gen.json.success, true, gen.text);
      ownCodes.push(gen.json.code);
    }
    const otherPage = `<html><head><title>他人链接 ${stamp}</title></head><body>other</body></html>`;
    const otherGen = await anon.post('/generate', {
      type: 'code',
      code: otherPage,
      expiry: '7d',
    });
    assert.equal(otherGen.json.success, true, otherGen.text);
    const otherCode = otherGen.json.code;
    const otherKey = otherGen.json.editKey;

    const unauth = await anon.post('/api/batch', { action: 'delete', codes: [ownCodes[0]] });
    assert.equal(unauth.json.success, false);
    assert.equal(unauth.json.needLogin, true);

    const badAction = await client.post('/api/batch', { action: 'merge', codes: ownCodes });
    assert.equal(badAction.json.success, false);
    const empty = await client.post('/api/batch', { action: 'delete', codes: [] });
    assert.equal(empty.json.success, false);
    const invalid = await client.post('/api/batch', { action: 'delete', codes: ['bad!'] });
    assert.equal(invalid.json.success, false);
    const tooMany = await client.post('/api/batch', {
      action: 'delete',
      codes: Array.from({ length: 201 }, (_, i) => String(i).padStart(8, 'A')),
    });
    assert.equal(tooMany.json.success, false);
    assert.match(tooMany.json.error, /200/);
    const missingExpiry = await client.post('/api/batch', {
      action: 'expiry',
      codes: ownCodes,
    });
    assert.equal(missingExpiry.json.success, false);
    const badExpiry = await client.post('/api/batch', {
      action: 'expiry',
      codes: ownCodes,
      expiry: '2d',
    });
    assert.equal(badExpiry.json.success, false);

    const before = await client.json('/api/my?limit=200');
    const expiry = await client.post('/api/batch', {
      action: 'expiry',
      codes: [...ownCodes, otherCode],
      expiry: '30d',
    });
    assert.equal(expiry.json.success, true, expiry.text);
    assert.equal(expiry.json.requested, 4);
    assert.equal(expiry.json.affected, 3);
    assert.equal(expiry.json.skipped, 1);
    assert.equal(expiry.json.expiry, '30d');
    for (const code of ownCodes) {
      const found = await client.json('/api/my?limit=200&q=' + encodeURIComponent(code));
      assert.equal(found.json.success, true);
      assert.equal(found.json.items.length, 1);
      assert.equal(found.json.items[0].expiry, '30d');
      assert.equal(found.json.items[0].singleUse, false);
    }
    const otherGet = await anon.get(
      '/api/get?code=' + otherCode + '&key=' + otherKey
    );
    const otherJson = JSON.parse(otherGet.text);
    assert.equal(otherJson.expiry, '7d', '不能修改其他用户的链接');

    // 已消费的单次链接不会被批量调整有效期复活，但可以被本人清理。
    const oncePage = `<html><head><title>批量单次 ${stamp}</title></head><body>once</body></html>`;
    const once = await client.post('/generate', {
      type: 'code',
      code: oncePage,
      expiry: 'once',
    });
    assert.equal(once.json.success, true, once.text);
    const consumed = await client.get('/p/' + once.json.code);
    assert.equal(consumed.status, 200);
    const revive = await client.post('/api/batch', {
      action: 'expiry',
      codes: [once.json.code],
      expiry: 'never',
    });
    assert.equal(revive.json.success, true, revive.text);
    assert.equal(revive.json.affected, 0);
    assert.equal(revive.json.skipped, 1);
    assert.equal((await client.get('/p/' + once.json.code)).status, 404);

    const del = await client.post('/api/batch', {
      action: 'delete',
      codes: [ownCodes[0], ownCodes[1], otherCode, once.json.code],
    });
    assert.equal(del.json.success, true, del.text);
    assert.equal(del.json.requested, 4);
    assert.equal(del.json.affected, 3);
    assert.equal(del.json.skipped, 1);
    assert.equal(del.json.stats.count, before.json.stats.count - 2);
    const gone = await client.json('/api/my?limit=200&q=' + encodeURIComponent(ownCodes[0]));
    assert.equal(gone.json.items.length, 0);
    const kept = await client.json('/api/my?limit=200&q=' + encodeURIComponent(ownCodes[2]));
    assert.equal(kept.json.items.length, 1);
    assert.equal((await anon.get('/p/' + otherCode)).status, 200);
    await assert.rejects(
      fs.access(path.join(dataDir, 'pastes', once.json.code + '.json')),
      (err) => err.code === 'ENOENT'
    );
  });

  await t.test('并发生成相同内容只创建一个链接', async () => {
    const pageD = '<html><head><title>并发测试</title></head><body>D</body></html>';
    const results = await Promise.all(
      Array.from({ length: 12 }, () => client.post('/generate', { type: 'code', code: pageD }))
    );
    assert.ok(results.every((r) => r.json && r.json.success));
    const codes = new Set(results.map((r) => r.json.code));
    assert.equal(codes.size, 1);
    assert.equal(results.filter((r) => r.json.reused === false).length, 1);
  });

  await t.test('退出与重新登录', async () => {    const out = await client.post('/api/logout', {});
    assert.equal(out.json.success, true);

    const me = await client.json('/api/me');
    assert.equal(me.json.success, false);
    assert.equal(me.json.needLogin, true);

    const login = await client.post('/api/login', { username, password });
    assert.equal(login.json.success, true, login.text);
  });

  await t.test('删除自己的页面', async () => {
    const my = await client.json('/api/my');
    const code = my.json.items[0].code;
    const del = await client.post('/api/delete', { code });
    assert.equal(del.json.success, true, del.text);

    const preview = await client.get('/p/' + code);
    assert.equal(preview.status, 404);
  });

  await t.test('删除共享正文的链接后统计仍按 hash 去重', async () => {
    const page = '<html><head><title>共享统计</title></head><body>shared stats</body></html>';
    const week = await client.post('/generate', { type: 'code', code: page, expiry: '7d' });
    const day = await client.post('/generate', { type: 'code', code: page, expiry: '1d' });
    assert.equal(week.json.success, true, week.text);
    assert.equal(day.json.success, true, day.text);
    assert.notEqual(week.json.code, day.json.code, '不同有效期应创建独立链接');

    const before = await client.json('/api/my');
    assert.equal(before.json.success, true);
    const size = Buffer.byteLength(page, 'utf8');

    const first = await client.post('/api/delete', { code: week.json.code });
    assert.equal(first.json.success, true, first.text);
    assert.equal(first.json.stats.count, before.json.stats.count - 1);
    assert.equal(first.json.stats.bytes, before.json.stats.bytes, '仍有一个链接引用同一正文');

    const second = await client.post('/api/delete', { code: day.json.code });
    assert.equal(second.json.success, true, second.text);
    assert.equal(second.json.stats.bytes, before.json.stats.bytes - size);

    const after = await client.json('/api/my');
    assert.deepEqual(after.json.stats, second.json.stats);
  });

  await t.test('我的页面搜索与类型筛选覆盖全部历史', async () => {
    const created = [];
    for (let i = 0; i < 6; i++) {
      const title = `搜索测试 ${String(i).padStart(2, '0')}`;
      const page = `<html><head><title>${title}</title></head><body>${i}</body></html>`;
      const gen = await client.post('/generate', { type: 'code', code: page });
      assert.equal(gen.json.success, true, gen.text);
      created.push(gen.json.code);
    }

    const all = await client.json('/api/my?limit=200');
    assert.equal(all.json.success, true);
    assert.equal(all.json.matched, all.json.total, '无筛选时 matched 应等于 total');

    const common = await client.json('/api/my?limit=10&q=' + encodeURIComponent('搜索测试'));
    assert.equal(common.json.success, true);
    assert.equal(common.json.matched, 6);
    assert.equal(common.json.items.length, 6);
    assert.equal(common.json.total, all.json.total, 'total 仍表示全部记录数');
    assert.deepEqual(common.json.stats, all.json.stats, '筛选不应改变账户总统计');

    const firstPage = await client.json('/api/my?limit=2&q=' + encodeURIComponent('搜索测试'));
    assert.equal(firstPage.json.matched, 6);
    assert.equal(firstPage.json.items.length, 2);

    const oldest = await client.json(
      '/api/my?limit=10&q=' + encodeURIComponent('搜索测试 00')
    );
    assert.equal(oldest.json.matched, 1);
    assert.equal(oldest.json.items.length, 1);
    assert.equal(oldest.json.items[0].code, created[0]);

    const urls = await client.json('/api/my?limit=200&type=url');
    assert.equal(urls.json.success, true);
    assert.equal(urls.json.matched, 0);
    assert.equal(urls.json.items.length, 0);

    const invalid = await client.json('/api/my?type=pdf');
    assert.equal(invalid.json.success, false);
  });

  await t.test('我的页面支持按创建时间、名称与到期时间排序', async () => {
    const prefix = '排序测试 ' + Date.now().toString(36);
    const specs = [
      { name: prefix + ' Zeta', expiry: '30d', wait: true },
      { name: prefix + ' Alpha', expiry: '1d', wait: true },
      { name: prefix + ' Beta', expiry: '7d', wait: false },
    ];
    const created = [];
    for (const spec of specs) {
      const page = `<html><head><title>${spec.name}</title></head><body>${spec.name}</body></html>`;
      const gen = await client.post('/generate', {
        type: 'code',
        code: page,
        name: spec.name,
        expiry: spec.expiry,
      });
      assert.equal(gen.json.success, true, gen.text);
      created.push(gen.json.code);
      if (spec.wait) await new Promise((resolve) => setTimeout(resolve, 8));
    }

    const q = '&q=' + encodeURIComponent(prefix);
    const oldest = await client.json('/api/my?limit=10&sort=oldest' + q);
    assert.equal(oldest.json.success, true, oldest.text);
    assert.equal(oldest.json.sort, 'oldest');
    assert.deepEqual(
      oldest.json.items.map((item) => item.code),
      created
    );

    const newest = await client.json('/api/my?limit=10&sort=newest' + q);
    assert.deepEqual(
      newest.json.items.map((item) => item.code),
      [...created].reverse()
    );

    const byName = await client.json('/api/my?limit=10&sort=name' + q);
    assert.deepEqual(
      byName.json.items.map((item) => item.name),
      [prefix + ' Alpha', prefix + ' Beta', prefix + ' Zeta']
    );

    const expiring = await client.json('/api/my?limit=10&sort=expiring' + q);
    assert.deepEqual(
      expiring.json.items.map((item) => item.code),
      [created[1], created[2], created[0]]
    );

    const pageTwo = await client.json('/api/my?limit=1&offset=1&sort=name' + q);
    assert.equal(pageTwo.json.items.length, 1);
    assert.equal(pageTwo.json.items[0].name, prefix + ' Beta');

    const invalidSort = await client.json('/api/my?sort=random');
    assert.equal(invalidSort.json.success, false);
    assert.match(invalidSort.json.error, /排序方式无效/);
  });

  await t.test('我的页面支持状态筛选与到期统计', async () => {
    const username = 'status_' + Date.now().toString(36);
    const statusClient = createClient(baseUrl);
    const reg = await statusClient.post('/api/register', {
      username,
      password: 'test-pass-123',
    });
    assert.equal(reg.json.success, true, reg.text);

    const specs = [
      { key: 'soon', expiry: '1d' },
      { key: 'forever', expiry: 'never' },
      { key: 'once', expiry: 'once' },
      { key: 'locked', expiry: '7d', passwordMode: 'auto' },
    ];
    const codes = {};
    for (const spec of specs) {
      const page = `<html><head><title>状态 ${spec.key}</title></head><body>${spec.key}</body></html>`;
      const gen = await statusClient.post('/generate', {
        type: 'code',
        code: page,
        expiry: spec.expiry,
        ...(spec.passwordMode ? { passwordMode: spec.passwordMode } : {}),
      });
      assert.equal(gen.json.success, true, gen.text);
      codes[spec.key] = gen.json.code;
    }

    const all = await statusClient.json('/api/my?limit=50');
    assert.equal(all.json.success, true, all.text);
    assert.equal(all.json.total, 4);
    assert.equal(all.json.stats.count, 4);
    assert.ok(all.json.stats.bytes > 0);
    assert.equal(all.json.stats.expiring, 1);
    assert.equal(all.json.stats.passwordProtected, 1);
    assert.equal(all.json.stats.singleUse, 1);

    const soon = await statusClient.json('/api/my?status=expiring');
    assert.equal(soon.json.success, true, soon.text);
    assert.equal(soon.json.status, 'expiring');
    assert.equal(soon.json.matched, 1);
    assert.equal(soon.json.items[0].code, codes.soon);

    const locked = await statusClient.json('/api/my?status=password');
    assert.equal(locked.json.matched, 1);
    assert.equal(locked.json.items[0].code, codes.locked);

    const permanent = await statusClient.json('/api/my?status=permanent');
    assert.equal(permanent.json.matched, 1);
    assert.equal(permanent.json.items[0].code, codes.forever);

    const once = await statusClient.json('/api/my?status=once');
    assert.equal(once.json.matched, 1);
    assert.equal(once.json.items[0].code, codes.once);

    const allStatus = await statusClient.json('/api/my?status=all');
    assert.equal(allStatus.json.matched, 4);
    assert.equal(allStatus.json.status, 'all');
    assert.deepEqual(allStatus.json.stats, all.json.stats, '状态筛选不改变账户总统计');

    const combined = await statusClient.json('/api/my?status=password&type=code');
    assert.equal(combined.json.matched, 1);
    assert.equal(combined.json.items[0].code, codes.locked);

    const combinedQuery = await statusClient.json(
      '/api/my?status=expiring&q=soon&sort=name&limit=1'
    );
    assert.equal(combinedQuery.json.success, true, combinedQuery.text);
    assert.equal(combinedQuery.json.matched, 1);
    assert.equal(combinedQuery.json.items.length, 1);
    assert.equal(combinedQuery.json.items[0].code, codes.soon);

    const invalidStatus = await statusClient.json('/api/my?status=deleted');
    assert.equal(invalidStatus.json.success, false);
    assert.match(invalidStatus.json.error, /状态筛选无效/);
  });

  await t.test('我的页面支持收藏与收藏筛选', async () => {
    const username = 'star_' + Date.now().toString(36);
    const starClient = createClient(baseUrl);
    const reg = await starClient.post('/api/register', {
      username,
      password: 'test-pass-123',
    });
    assert.equal(reg.json.success, true, reg.text);

    const page =
      '<html><head><title>收藏测试</title></head><body>favorite</body></html>';
    const gen = await starClient.post('/generate', {
      type: 'code',
      code: page,
      expiry: '7d',
    });
    assert.equal(gen.json.success, true, gen.text);
    const code = gen.json.code;

    const unauth = await anon.post('/api/star', { code, starred: true });
    assert.equal(unauth.json.success, false);
    assert.equal(unauth.json.needLogin, true);

    const invalid = await starClient.post('/api/star', { code, starred: 'yes' });
    assert.equal(invalid.json.success, false);
    assert.match(invalid.json.error, /收藏状态无效/);

    const other = createClient(baseUrl);
    const otherReg = await other.post('/api/register', {
      username: 'star_other_' + Date.now().toString(36),
      password: 'test-pass-123',
    });
    assert.equal(otherReg.json.success, true, otherReg.text);
    const forbidden = await other.post('/api/star', { code, starred: true });
    assert.equal(forbidden.json.success, false);
    assert.match(forbidden.json.error, /无权收藏/);

    const starred = await starClient.post('/api/star', { code, starred: true });
    assert.equal(starred.json.success, true, starred.text);
    assert.equal(starred.json.starred, true);

    const my = await starClient.json('/api/my?limit=50');
    assert.equal(my.json.success, true, my.text);
    assert.equal(my.json.items[0].starred, true);
    assert.equal(my.json.stats.starred, 1);

    const filtered = await starClient.json('/api/my?status=starred');
    assert.equal(filtered.json.matched, 1);
    assert.equal(filtered.json.items[0].code, code);

    const unstarred = await starClient.post('/api/star', { code, starred: false });
    assert.equal(unstarred.json.success, true, unstarred.text);
    assert.equal(unstarred.json.starred, false);
    const after = await starClient.json('/api/my?status=starred');
    assert.equal(after.json.matched, 0);
    assert.equal(after.json.stats.starred, 0);

    const oncePage =
      '<html><head><title>收藏单次</title></head><body>once star</body></html>';
    const once = await starClient.post('/generate', {
      type: 'code',
      code: oncePage,
      expiry: 'once',
    });
    assert.equal(once.json.success, true, once.text);
    assert.equal((await starClient.get('/p/' + once.json.code)).status, 200);
    const gone = await starClient.post('/api/star', {
      code: once.json.code,
      starred: true,
    });
    assert.equal(gone.json.success, false, '已消费的单次链接不可收藏');
  });

  await t.test('批量收藏仅作用于本人有效链接', async () => {
    const username = 'batchstar_' + Date.now().toString(36);
    const batchClient = createClient(baseUrl);
    const reg = await batchClient.post('/api/register', {
      username,
      password: 'test-pass-123',
    });
    assert.equal(reg.json.success, true, reg.text);

    const codes = [];
    for (let i = 0; i < 2; i++) {
      const page = `<html><head><title>批量收藏 ${i}</title></head><body>${i}</body></html>`;
      const gen = await batchClient.post('/generate', {
        type: 'code',
        code: page,
        expiry: '7d',
      });
      assert.equal(gen.json.success, true, gen.text);
      codes.push(gen.json.code);
    }

    const otherClient = createClient(baseUrl);
    const otherReg = await otherClient.post('/api/register', {
      username: 'batchstar_other_' + Date.now().toString(36),
      password: 'test-pass-123',
    });
    assert.equal(otherReg.json.success, true, otherReg.text);
    const otherPage =
      '<html><head><title>批量收藏他人</title></head><body>other</body></html>';
    const otherGen = await otherClient.post('/generate', {
      type: 'code',
      code: otherPage,
      expiry: '7d',
    });
    assert.equal(otherGen.json.success, true, otherGen.text);

    const unauth = await anon.post('/api/batch', {
      action: 'star',
      codes: [codes[0]],
      starred: true,
    });
    assert.equal(unauth.json.success, false);
    assert.equal(unauth.json.needLogin, true);

    const invalid = await batchClient.post('/api/batch', {
      action: 'star',
      codes,
      starred: 'yes',
    });
    assert.equal(invalid.json.success, false);
    assert.match(invalid.json.error, /收藏状态无效/);

    const missing = await batchClient.post('/api/batch', {
      action: 'star',
      codes,
    });
    assert.equal(missing.json.success, false);
    assert.match(missing.json.error, /收藏状态无效/);

    const starred = await batchClient.post('/api/batch', {
      action: 'star',
      codes: [...codes, otherGen.json.code],
      starred: true,
    });
    assert.equal(starred.json.success, true, starred.text);
    assert.equal(starred.json.requested, 3);
    assert.equal(starred.json.affected, 2);
    assert.equal(starred.json.skipped, 1);
    assert.equal(starred.json.starred, true);

    const my = await batchClient.json('/api/my?limit=50');
    assert.equal(my.json.success, true, my.text);
    assert.equal(my.json.stats.starred, 2);
    assert.ok(my.json.items.every((item) => item.starred === true));

    const otherMy = await otherClient.json('/api/my?limit=50');
    assert.equal(otherMy.json.success, true, otherMy.text);
    assert.equal(otherMy.json.items[0].starred, false);

    const unstarred = await batchClient.post('/api/batch', {
      action: 'star',
      codes,
      starred: false,
    });
    assert.equal(unstarred.json.success, true, unstarred.text);
    assert.equal(unstarred.json.affected, 2);
    assert.equal(unstarred.json.starred, false);
    const after = await batchClient.json('/api/my?status=starred');
    assert.equal(after.json.matched, 0);
    assert.equal(after.json.stats.starred, 0);
  });

  await t.test('我的页面支持按最近更新与收藏优先排序', async () => {
    const username = 'sort2_' + Date.now().toString(36);
    const sortClient = createClient(baseUrl);
    const reg = await sortClient.post('/api/register', {
      username,
      password: 'test-pass-123',
    });
    assert.equal(reg.json.success, true, reg.text);

    const codes = [];
    for (let i = 0; i < 2; i++) {
      const page = `<html><head><title>排序二 ${i}</title></head><body>${i}</body></html>`;
      const gen = await sortClient.post('/generate', {
        type: 'code',
        code: page,
        expiry: '7d',
      });
      assert.equal(gen.json.success, true, gen.text);
      codes.push(gen.json.code);
      if (i === 0) await new Promise((resolve) => setTimeout(resolve, 15));
    }

    const starred = await sortClient.post('/api/star', { code: codes[1], starred: true });
    assert.equal(starred.json.success, true, starred.text);

    const byStar = await sortClient.json('/api/my?sort=starred&limit=10');
    assert.equal(byStar.json.success, true, byStar.text);
    assert.equal(byStar.json.items[0].code, codes[1]);

    const byUpdatedFirst = await sortClient.json('/api/my?sort=updated&limit=10');
    assert.equal(byUpdatedFirst.json.success, true, byUpdatedFirst.text);
    assert.equal(byUpdatedFirst.json.items[0].code, codes[1]);

    await new Promise((resolve) => setTimeout(resolve, 15));
    const renamed = await sortClient.post('/api/rename', {
      code: codes[0],
      name: '最近更新 A',
    });
    assert.equal(renamed.json.success, true, renamed.text);

    const byUpdatedSecond = await sortClient.json('/api/my?sort=updated&limit=10');
    assert.equal(byUpdatedSecond.json.items[0].code, codes[0]);
    const byStarAgain = await sortClient.json('/api/my?sort=starred&limit=10');
    assert.equal(byStarAgain.json.items[0].code, codes[1]);
  });

  await t.test('预览次数统计与访问最多排序', async () => {
    const username = 'views_' + Date.now().toString(36);
    const viewClient = createClient(baseUrl);
    const reg = await viewClient.post('/api/register', {
      username,
      password: 'test-pass-123',
    });
    assert.equal(reg.json.success, true, reg.text);

    const pageA = '<html><head><title>访问统计 A</title></head><body>A</body></html>';
    const pageB = '<html><head><title>访问统计 B</title></head><body>B</body></html>';
    const a = await viewClient.post('/generate', { type: 'code', code: pageA, expiry: '7d' });
    const b = await viewClient.post('/generate', { type: 'code', code: pageB, expiry: '7d' });
    assert.equal(a.json.success, true, a.text);
    assert.equal(b.json.success, true, b.text);

    let etagA = '';
    for (let i = 0; i < 3; i++) {
      const preview = await viewClient.get('/p/' + a.json.code);
      assert.equal(preview.status, 200);
      if (!etagA) etagA = preview.headers.get('etag') || '';
    }
    assert.ok(etagA);
    const previewB = await viewClient.get('/p/' + b.json.code);
    assert.equal(previewB.status, 200);
    const headB = await rawRequest('HEAD', baseUrl + '/p/' + b.json.code);
    assert.equal(headB.status, 200);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const cachedA = await rawGet(baseUrl + '/p/' + a.json.code, {
      'If-None-Match': etagA,
    });
    assert.equal(cachedA.status, 304);

    const pageC = '<html><head><title>转单次访问</title></head><body>C</body></html>';
    const c = await viewClient.post('/generate', { type: 'code', code: pageC, expiry: '7d' });
    assert.equal(c.json.success, true, c.text);
    for (let i = 0; i < 2; i++) {
      const preview = await viewClient.get('/p/' + c.json.code);
      assert.equal(preview.status, 200);
    }
    const toOnce = await viewClient.post('/api/link/expiry', {
      code: c.json.code,
      expiry: 'once',
    });
    assert.equal(toOnce.json.success, true, toOnce.text);
    const consumed = await viewClient.get('/p/' + c.json.code);
    assert.equal(consumed.status, 200);
    const cRecord = JSON.parse(
      await fs.readFile(path.join(dataDir, 'pastes', c.json.code + '.json'), 'utf8')
    );
    assert.equal(cRecord.views, 3, '转单次时应合并此前的待落盘计数');

    const my = await viewClient.json('/api/my?limit=50');
    assert.equal(my.json.success, true, my.text);
    const viewsA = my.json.items.find((item) => item.code === a.json.code);
    const viewsB = my.json.items.find((item) => item.code === b.json.code);
    assert.equal(viewsA.views, 4, '304 缓存命中也算成功预览');
    assert.equal(viewsB.views, 1);
    assert.ok(viewsA.lastViewedAt);
    assert.ok(viewsB.lastViewedAt);

    const sorted = await viewClient.json('/api/my?sort=views&limit=10');
    assert.equal(sorted.json.success, true, sorted.text);
    assert.equal(sorted.json.sort, 'views');
    assert.equal(sorted.json.items[0].code, a.json.code);
    const recent = await viewClient.json('/api/my?sort=viewed&limit=10');
    assert.equal(recent.json.success, true, recent.text);
    assert.equal(recent.json.sort, 'viewed');
    assert.equal(recent.json.items[0].code, a.json.code);
  });

  await t.test('URL 抓取拦截内网地址（SSRF）', async () => {
    const res = await anon.post('/generate', {
      type: 'url',
      url: 'http://127.0.0.1/healthz',
    });
    assert.equal(res.json.success, false);
    assert.match(res.json.error, /不允许访问该地址/);
  });

  await t.test('未知路径返回样式化 404', async () => {
    const res = await client.get('/nope');
    assert.equal(res.status, 404);
    assert.match(String(res.headers.get('content-type')), /text\/html/);
    assert.match(res.text, /class="card error-card"/);
    assert.match(res.text, /页面不存在或已过期/);
    assert.match(res.text, /href="\/theme\.css\?v=[A-Za-z0-9_-]+"/);

    const missing = await client.get('/p/ZZZZZZZZ');
    assert.equal(missing.status, 404);
    assert.match(missing.text, /class="card error-card"/);
    assert.match(missing.text, /页面不存在或已过期/);

    const api = await client.json('/api/nope');
    assert.equal(api.status, 404);
    assert.equal(api.json.success, false);
  });

  await t.test('非对象 JSON 请求体返回格式错误且服务保持可用', async () => {
    for (const body of ['null', '[]', '"text"', '123']) {
      const res = await rawRequest(
        'POST',
        baseUrl + '/api/login',
        { 'Content-Type': 'application/json' },
        body
      );
      assert.equal(res.status, 200);
      const json = JSON.parse(res.body.toString('utf8'));
      assert.equal(json.success, false, body);
      assert.equal(json.error, '请求格式错误', body);
    }

    const health = await client.get('/healthz');
    assert.equal(health.status, 200);
    assert.equal(health.text, 'ok');
  });

  assert.equal(stderr, '', '服务不应向 stderr 输出错误');
});

test('预览独立域名隔离', async (t) => {
  const port = await freePort();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-renderer-preview-'));
  const baseUrl = `http://127.0.0.1:${port}`;
  const previewHost = 'preview.example.test';
  const previewOrigin = `https://${previewHost}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      TRUST_PROXY: '0',
      PREVIEW_ORIGIN: previewOrigin,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d;
  });

  t.after(async () => {
    await stopServer(child);
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  await waitForHealth(baseUrl);
  const client = createClient(baseUrl);
  const username = 'preview_' + Date.now().toString(36);
  const reg = await client.post('/api/register', { username, password: 'test-pass-123' });
  assert.equal(reg.json.success, true, reg.text);

  const page =
    '<!doctype html><html><head><title>隔离测试</title></head><body>preview</body></html>';
  const gen = await client.post('/generate', { type: 'code', code: page });
  assert.equal(gen.json.success, true, gen.text);
  const code = gen.json.code;

  await t.test('主站 /p 只跳转，不再同源渲染', async () => {
    const res = await client.get('/p/' + code);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), `${previewOrigin}/p/${code}`);
  });

  await t.test('预览域只读渲染，不写 Cookie', async () => {
    const res = await rawGet(`${baseUrl}/p/${code}`, { Host: previewHost });
    assert.equal(res.status, 200);
    assert.equal(res.body.toString('utf8'), page);
    assert.equal(res.headers['set-cookie'], undefined);
    assert.doesNotMatch(String(res.headers['content-security-policy'] || ''), /allow-same-origin/);
  });

  await t.test('预览域无法访问账号 API', async () => {
    const res = await rawGet(`${baseUrl}/api/my`, {
      Host: previewHost,
      Cookie: client.cookieHeader(),
    });
    assert.equal(res.status, 404);
    assert.equal(res.headers['set-cookie'], undefined);

    const home = await rawGet(`${baseUrl}/`, { Host: previewHost });
    assert.equal(home.status, 404);

    const post = await rawRequest(
      'POST',
      `${baseUrl}/generate`,
      { Host: previewHost, 'Content-Type': 'application/json' },
      JSON.stringify({ type: 'code', code: '<html></html>' })
    );
    assert.equal(post.status, 404);
  });

  await t.test('预览域链接失效时返回样式化 404', async () => {
    const res = await rawGet(`${baseUrl}/p/ZZZZZZZZ`, { Host: previewHost });
    assert.equal(res.status, 404);
    assert.match(String(res.headers['content-type']), /text\/html/);
    assert.match(res.body.toString('utf8'), /class="card error-card"/);
    assert.match(res.body.toString('utf8'), /页面不存在或已过期/);
    assert.equal(res.headers['set-cookie'], undefined);

    const css = await rawGet(`${baseUrl}/theme.css`, { Host: previewHost });
    assert.equal(css.status, 200);
    assert.match(String(css.headers['content-type']), /text\/css/);
    assert.equal(css.headers['set-cookie'], undefined);
  });

  await t.test('预览域密码解锁可用且解锁 Cookie 限定路径', async () => {
    const page2 =
      '<html><head><title>预览域密码</title></head><body>preview secret</body></html>';
    const g = await client.post('/generate', {
      type: 'code',
      code: page2,
      expiry: '7d',
      passwordMode: 'auto',
    });
    assert.equal(g.json.success, true, g.text);
    const code2 = g.json.code;

    const locked = await rawGet(`${baseUrl}/p/${code2}`, { Host: previewHost });
    assert.equal(locked.status, 200);
    assert.match(locked.body.toString('utf8'), /此链接受密码保护/);
    assert.equal(locked.headers['set-cookie'], undefined);

    const ok = await rawRequest(
      'POST',
      `${baseUrl}/p/${code2}`,
      { Host: previewHost, 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'null' },
      'password=' + encodeURIComponent(g.json.password)
    );
    assert.equal(ok.status, 303);
    const cookie = String(ok.headers['set-cookie'][0]);
    assert.match(cookie, new RegExp('Path=/p/' + code2));
    const view = await rawGet(`${baseUrl}/p/${code2}`, {
      Host: previewHost,
      Cookie: cookie.split(';')[0],
    });
    assert.equal(view.status, 200);
    assert.equal(view.body.toString('utf8'), page2);
  });

  await t.test('主站账号与页面仍正常，链接指向预览域', async () => {
    const me = await client.json('/api/me');
    assert.equal(me.json.success, true);
    assert.equal(me.json.user.username, username);

    const home = await client.get('/');
    assert.ok(home.text.includes(`content="${previewOrigin}"`), '首页应注入预览域');

    const edit = await client.get(`/edit/${code}?key=${encodeURIComponent(gen.json.editKey)}`);
    assert.ok(edit.text.includes(`${previewOrigin}/p/${code}`), '编辑页预览链接应指向预览域');
  });

  assert.equal(stderr, '', '服务不应向 stderr 输出错误');
});

test('旧版内嵌 HTML 数据自动迁移', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-renderer-migrate-'));
  const legacyHtml =
    '<!doctype html><html><head><title>旧版页面</title></head><body>legacy</body></html>';
  await fs.mkdir(path.join(dataDir, 'pastes'), { recursive: true });
  await fs.writeFile(
    path.join(dataDir, 'pastes', 'LEGACY01.json'),
    JSON.stringify({ code: 'LEGACY01', html: legacyHtml, createdAt: new Date().toISOString() })
  );

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      TRUST_PROXY: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    await stopServer(child);
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  await waitForHealth(baseUrl);
  const client = createClient(baseUrl);

  const preview = await client.get('/p/LEGACY01');
  assert.equal(preview.status, 200);
  assert.equal(preview.text, legacyHtml);

  const record = JSON.parse(await fs.readFile(path.join(dataDir, 'pastes', 'LEGACY01.json'), 'utf8'));
  assert.equal(record.html, undefined);
  assert.match(record.hash, /^[a-f0-9]{64}$/);
  assert.equal(record.name, '旧版页面');
  assert.match(record.editKey, /^[A-Za-z0-9]{16}$/);

  const blob = await fs.readFile(path.join(dataDir, 'blobs', record.hash + '.html'), 'utf8');
  assert.equal(blob, legacyHtml);

  const got = await client.json(`/api/get?code=LEGACY01&key=${record.editKey}`);
  assert.equal(got.json.success, true);
  assert.equal(got.json.html, legacyHtml);
});

test('未配置预览域名时禁止关闭 CSP sandbox', () => {
  const result = spawnSync(process.execPath, ['-e', "require('./src/config')"], {
    cwd: ROOT,
    env: { ...process.env, PREVIEW_ORIGIN: '', PREVIEW_SANDBOX: '0' },
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /PREVIEW_SANDBOX/);
});

test('页面与接口的大小限制跟随 MAX_PASTE_BYTES 配置', async (t) => {
  const port = await freePort();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-renderer-limit-'));
  const baseUrl = `http://127.0.0.1:${port}`;
  const maxBytes = 1024 * 1024;
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      TRUST_PROXY: '0',
      MAX_PASTE_BYTES: String(maxBytes),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    await stopServer(child);
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await waitForHealth(baseUrl);
  const client = createClient(baseUrl);

  const home = await client.get('/');
  assert.match(home.text, /<meta name="max-paste-bytes" content="1048576">/);
  assert.match(home.text, /最大 1MB/);
  assert.equal(home.text.includes('最大 2MB'), false);

  const page = '<html><head><title>限制测试</title></head><body>small</body></html>';
  const gen = await client.post('/generate', { type: 'code', code: page });
  assert.equal(gen.json.success, true, gen.text);

  const edit = await client.get('/edit/' + gen.json.code);
  assert.match(edit.text, /<meta name="max-paste-bytes" content="1048576">/);
  assert.match(edit.text, /\/ 1MB/);
  assert.equal(edit.text.includes('/ 2 MB'), false);

  const over = '<html><body>' + 'x'.repeat(maxBytes) + '</body></html>';
  const tooBig = await client.post('/generate', { type: 'code', code: over });
  assert.equal(tooBig.json.success, false);
  assert.equal(tooBig.json.error, '内容过大，最大 1MB');

  const tooBigSave = await client.post('/api/save', {
    code: gen.json.code,
    key: gen.json.editKey,
    html: over,
  });
  assert.equal(tooBigSave.json.success, false);
  assert.equal(tooBigSave.json.error, '内容过大，最大 1MB');

  const hugeBody = JSON.stringify({ type: 'code', code: 'x'.repeat(maxBytes * 2) });
  const tooBigBody = await rawRequest(
    'POST',
    baseUrl + '/generate',
    { 'Content-Type': 'application/json' },
    hugeBody
  );
  assert.equal(tooBigBody.status, 200);
  assert.equal(JSON.parse(tooBigBody.body.toString('utf8')).error, '内容过大，最大 1MB');
});

test('HTTPS 代理下会话 Cookie 使用 __Host- 前缀', async (t) => {
  const port = await freePort();
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-renderer-cookie-'));
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      TRUST_PROXY: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    await stopServer(child);
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await waitForHealth(baseUrl);

  const body = JSON.stringify({
    username: 'host_' + Date.now().toString(36),
    password: 'test-pass-123',
  });
  const reg = await rawRequest(
    'POST',
    baseUrl + '/api/register',
    { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
    body
  );
  assert.equal(reg.status, 200);
  assert.equal(JSON.parse(reg.body.toString('utf8')).success, true);
  const setCookies = reg.headers['set-cookie'] || [];
  assert.ok(
    setCookies.some((c) => c.startsWith('__Host-hr_session=')),
    'HTTPS 下应设置 __Host- 会话 Cookie'
  );

  const logout = await rawRequest('POST', baseUrl + '/api/logout', {
    'X-Forwarded-Proto': 'https',
  });
  const cleared = logout.headers['set-cookie'] || [];
  assert.ok(cleared.some((c) => c.startsWith('hr_session=')));
  assert.ok(cleared.some((c) => c.startsWith('__Host-hr_session=')));

  const proxyHost = `127.0.0.1:${port}`;
  const crossScheme = await rawRequest('POST', baseUrl + '/api/logout', {
    'X-Forwarded-Proto': 'https',
    Origin: 'http://' + proxyHost,
  });
  assert.equal(crossScheme.status, 403);

  const sameScheme = await rawRequest('POST', baseUrl + '/api/logout', {
    'X-Forwarded-Proto': 'https',
    Origin: 'https://' + proxyHost,
  });
  assert.equal(sameScheme.status, 200);
});

test('SSRF：IPv6 私网覆盖与端口白名单', async () => {
  const { isPrivateIp, isAllowedPort, fetchHtml, resolvePublicHost } = require(
    path.join(ROOT, 'src/fetch-html.js')
  );

  const blocked = [
    '127.0.0.1',
    '10.0.0.1',
    '169.254.169.254',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '2002:7f00:1::',
    '64:ff9b::7f00:1',
    'fec0::1',
    'fe80::1',
    'fc00::1',
    'ff02::1',
    '2001:db8::1',
  ];
  for (const ip of blocked) assert.equal(isPrivateIp(ip), true, ip);

  for (const ip of ['8.8.8.8', '2001:4860:4860::8888', '::ffff:8.8.8.8']) {
    assert.equal(isPrivateIp(ip), false, ip);
  }

  assert.equal(isAllowedPort(new URL('http://example.com/')), true);
  assert.equal(isAllowedPort(new URL('https://example.com:443/')), true);
  assert.equal(isAllowedPort(new URL('http://example.com:22/')), false);

  await assert.rejects(resolvePublicHost('localhost'), /不允许访问该地址/);
  await assert.rejects(resolvePublicHost('127.0.0.1'), /不允许访问该地址/);
  await assert.rejects(fetchHtml('http://example.com:22/'), /端口不允许访问/);
  await assert.rejects(fetchHtml('ftp://example.com/'), /仅支持 http\/https/);
});

test('URL 抓取共享总超时并允许最多 5 次重定向', async () => {
  const { fetchHtml } = require(path.join(ROOT, 'src/fetch-html.js'));
  const resolveHost = async () => [{ address: '93.184.216.34', family: 4 }];
  const deadlines = [];
  let calls = 0;
  const request = async (url, records, deadline) => {
    calls++;
    deadlines.push(deadline);
    if (calls <= 5) {
      return {
        status: 302,
        headers: { location: '/next-' + calls },
        location: '/next-' + calls,
        body: null,
      };
    }
    return {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: Buffer.from('<html>ok</html>'),
    };
  };

  const html = await fetchHtml('http://example.com/start', { resolveHost, request });
  assert.equal(html, '<html>ok</html>');
  assert.equal(calls, 6);
  assert.equal(new Set(deadlines).size, 1, '所有重定向应共享同一个截止时间');

  calls = 0;
  await assert.rejects(
    fetchHtml('http://example.com/loop', {
      resolveHost,
      request: async () => {
        calls++;
        return { status: 302, headers: { location: '/loop' }, location: '/loop', body: null };
      },
    }),
    /重定向次数过多/
  );
  assert.equal(calls, 6, '允许 5 次重定向，第 6 次应拒绝');
});

test('URL 抓取单次请求受总时限约束', async (t) => {
  const { requestOnce } = require(path.join(ROOT, 'src/fetch-html.js'));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    const timer = setInterval(() => res.write('a'), 20);
    res.on('close', () => clearInterval(timer));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(
    () =>
      new Promise((resolve) => {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(() => resolve());
      })
  );

  let fallbackTimer;
  const result = await Promise.race([
    requestOnce(new URL(`http://example.test:${server.address().port}/`), '127.0.0.1', 100)
      .then(() => 'resolved')
      .catch((err) => 'rejected:' + err.message),
    new Promise((resolve) => {
      fallbackTimer = setTimeout(() => resolve('timeout'), 2000);
    }),
  ]);
  clearTimeout(fallbackTimer);
  assert.equal(result, 'rejected:获取远程页面超时');
});

test('重启后从 pastes/ 重建索引', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-renderer-restart-'));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    TRUST_PROXY: '0',
  };
  const start = () =>
    spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  let child = start();
  t.after(async () => {
    await stopServer(child);
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await waitForHealth(baseUrl);

  const username = 'restart_' + Date.now().toString(36);
  const password = 'test-pass-123';
  const client = createClient(baseUrl);
  const reg = await client.post('/api/register', { username, password });
  assert.equal(reg.json.success, true, reg.text);
  const page = '<html><head><title>重启测试</title></head><body>restart</body></html>';
  const gen = await client.post('/generate', { type: 'code', code: page });
  assert.equal(gen.json.success, true, gen.text);
  const code = gen.json.code;

  await stopServer(child);
  child = start();
  await waitForHealth(baseUrl);

  const client2 = createClient(baseUrl);
  const login = await client2.post('/api/login', { username, password });
  assert.equal(login.json.success, true, login.text);
  const my = await client2.json('/api/my');
  assert.equal(my.json.success, true);
  assert.equal(my.json.total, 1);
  assert.equal(my.json.items[0].code, code);
  const preview = await client2.get('/p/' + code);
  assert.equal(preview.status, 200);
  assert.equal(preview.text, page);
});

test('过期链接在启动时自动删除', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-renderer-expiry-'));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    TRUST_PROXY: '0',
  };
  const start = () =>
    spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  let child = start();
  t.after(async () => {
    await stopServer(child);
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await waitForHealth(baseUrl);

  const client = createClient(baseUrl);
  const page = '<html><head><title>过期清理</title></head><body>expire</body></html>';
  const gen = await client.post('/generate', { type: 'code', code: page, expiry: '1d' });
  assert.equal(gen.json.success, true, gen.text);
  const code = gen.json.code;

  await stopServer(child);
  const file = path.join(dataDir, 'pastes', code + '.json');
  const record = JSON.parse(await fs.readFile(file, 'utf8'));
  record.expiresAt = new Date(Date.now() - 1000).toISOString();
  await fs.writeFile(file, JSON.stringify(record));

  child = start();
  await waitForHealth(baseUrl);

  const preview = await client.get('/p/' + code);
  assert.equal(preview.status, 404);
  await assert.rejects(fs.access(file), (err) => err.code === 'ENOENT');
});

test('blob 引用计数：删除一个引用不删正文，最后一个引用才回收', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-renderer-gc-'));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const page = '<html><head><title>GC 测试</title></head><body>shared</body></html>';
  const hash = crypto.createHash('sha256').update(page, 'utf8').digest('hex');
  const blobPath = path.join(dataDir, 'blobs', hash + '.html');
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      TRUST_PROXY: '0',
      BLOB_GC_GRACE_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    await stopServer(child);
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await waitForHealth(baseUrl);

  const a = createClient(baseUrl);
  const b = createClient(baseUrl);
  const regA = await a.post('/api/register', {
    username: 'gc_a_' + Date.now().toString(36),
    password: 'test-pass-123',
  });
  const regB = await b.post('/api/register', {
    username: 'gc_b_' + Date.now().toString(36),
    password: 'test-pass-123',
  });
  assert.equal(regA.json.success, true, regA.text);
  assert.equal(regB.json.success, true, regB.text);

  const genA = await a.post('/generate', { type: 'code', code: page });
  const genB = await b.post('/generate', { type: 'code', code: page });
  assert.equal(genA.json.success, true, genA.text);
  assert.equal(genB.json.success, true, genB.text);
  assert.notEqual(genA.json.code, genB.json.code);
  assert.equal(await fs.readFile(blobPath, 'utf8'), page);

  const delA = await a.post('/api/delete', { code: genA.json.code });
  assert.equal(delA.json.success, true, delA.text);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await fs.readFile(blobPath, 'utf8'), page, '仍有引用时不应删除 blob');

  const delB = await b.post('/api/delete', { code: genB.json.code });
  assert.equal(delB.json.success, true, delB.text);
  let gone = false;
  for (let i = 0; i < 30; i++) {
    try {
      await fs.access(blobPath);
      await new Promise((r) => setTimeout(r, 100));
    } catch {
      gone = true;
      break;
    }
  }
  assert.equal(gone, true, '最后一个引用删除后应回收 blob');
});

test('启动时回收孤儿 blob，索引加载失败时不清理', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-renderer-orphan-'));
  const orphanPath = path.join(dataDir, 'blobs', 'a'.repeat(64) + '.html');
  await fs.mkdir(path.dirname(orphanPath), { recursive: true });
  await fs.writeFile(orphanPath, 'orphan');

  let child = null;
  t.after(async () => {
    if (child) await stopServer(child);
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  async function start() {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        HOST: '127.0.0.1',
        DATA_DIR: dataDir,
        TRUST_PROXY: '0',
        BLOB_GC_GRACE_MS: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitForHealth(baseUrl);
  }

  await start();
  let gone = false;
  for (let i = 0; i < 40; i++) {
    try {
      await fs.access(orphanPath);
      await new Promise((r) => setTimeout(r, 100));
    } catch {
      gone = true;
      break;
    }
  }
  assert.equal(gone, true, '无引用的孤儿 blob 应在启动后回收');

  await stopServer(child);
  child = null;

  const blockedOrphanPath = path.join(dataDir, 'blobs', 'b'.repeat(64) + '.html');
  await fs.writeFile(blockedOrphanPath, 'orphan-while-index-broken');
  await fs.writeFile(
    path.join(dataDir, 'pastes', 'BROKEN.json'),
    JSON.stringify({ code: 'BROKEN', hash: 'not-a-valid-hash' })
  );

  await start();
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(
    await fs.readFile(blockedOrphanPath, 'utf8'),
    'orphan-while-index-broken',
    '索引加载失败时不应自动清理孤儿 blob'
  );
});

test('账号安全：改密、退出所有设备、恢复码与注销', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-renderer-account-'));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      TRUST_PROXY: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    await stopServer(child);
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  await waitForHealth(baseUrl);

  const username = 'acct_' + Date.now().toString(36);
  const password = 'original-pass-123';
  const newPassword = 'rotated-pass-456';
  const recoveredPassword = 'recovered-pass-789';
  const a = createClient(baseUrl);
  const b = createClient(baseUrl);

  const reg = await a.post('/api/register', { username, password });
  assert.equal(reg.json.success, true, reg.text);
  const loginB = await b.post('/api/login', { username, password });
  assert.equal(loginB.json.success, true, loginB.text);

  await t.test('修改密码后旧会话失效、当前会话保持', async () => {
    const changed = await a.post('/api/password', {
      oldPassword: password,
      newPassword,
    });
    assert.equal(changed.json.success, true, changed.text);

    const meA = await a.json('/api/me');
    assert.equal(meA.json.success, true, '当前设备应获得新会话');
    const meB = await b.json('/api/me');
    assert.equal(meB.json.success, false);
    assert.equal(meB.json.needLogin, true, '其他设备旧会话应失效');

    const oldLogin = await b.post('/api/login', { username, password });
    assert.equal(oldLogin.json.success, false);
    const newLogin = await b.post('/api/login', { username, password: newPassword });
    assert.equal(newLogin.json.success, true, newLogin.text);
  });

  await t.test('退出所有设备会吊销全部会话', async () => {
    const out = await a.post('/api/logout-all', {});
    assert.equal(out.json.success, true, out.text);
    const meA = await a.json('/api/me');
    assert.equal(meA.json.success, false);
    const meB = await b.json('/api/me');
    assert.equal(meB.json.success, false);
  });

  await t.test('恢复码可重置密码且只能使用一次', async () => {
    const login = await a.post('/api/login', { username, password: newPassword });
    assert.equal(login.json.success, true, login.text);
    const codes = await a.post('/api/recovery-codes', { password: newPassword });
    assert.equal(codes.json.success, true, codes.text);
    assert.equal(codes.json.codes.length, 10);
    assert.match(codes.json.codes[0], /^[A-Z0-9]{4}(?:-[A-Z0-9]{4}){3}$/);

    const logout = await a.post('/api/logout', {});
    assert.equal(logout.json.success, true);
    const recover = await a.post('/api/recover', {
      username,
      code: codes.json.codes[0],
      newPassword: recoveredPassword,
    });
    assert.equal(recover.json.success, true, recover.text);
    const me = await a.json('/api/me');
    assert.equal(me.json.success, true);

    await a.post('/api/logout', {});
    const reuse = await a.post('/api/recover', {
      username,
      code: codes.json.codes[0],
      newPassword: 'another-pass-000',
    });
    assert.equal(reuse.json.success, false, '恢复码只能使用一次');

    const oldLogin = await a.post('/api/login', { username, password: newPassword });
    assert.equal(oldLogin.json.success, false);
    const recoveredLogin = await a.post('/api/login', {
      username,
      password: recoveredPassword,
    });
    assert.equal(recoveredLogin.json.success, true, recoveredLogin.text);
  });

  await t.test('注销账号会删除页面并释放用户名', async () => {
    const page = '<html><head><title>注销测试</title></head><body>delete me</body></html>';
    const gen = await a.post('/generate', { type: 'code', code: page });
    assert.equal(gen.json.success, true, gen.text);
    const code = gen.json.code;

    // 已消费的单次链接不在“我的页面”列表里，注销时也必须删除其记录。
    const oncePage =
      '<html><head><title>注销单次</title></head><body>consume me</body></html>';
    const once = await a.post('/generate', {
      type: 'code',
      code: oncePage,
      expiry: 'once',
    });
    assert.equal(once.json.success, true, once.text);
    const consumed = await a.get('/p/' + once.json.code);
    assert.equal(consumed.status, 200);

    const deleted = await a.post('/api/account/delete', {
      password: recoveredPassword,
      confirmUsername: username,
    });
    assert.equal(deleted.json.success, true, deleted.text);

    const me = await a.json('/api/me');
    assert.equal(me.json.success, false);
    const preview = await a.get('/p/' + code);
    assert.equal(preview.status, 404);
    await assert.rejects(
      fs.access(path.join(dataDir, 'pastes', once.json.code + '.json')),
      (err) => err.code === 'ENOENT'
    );
    const login = await a.post('/api/login', { username, password: recoveredPassword });
    assert.equal(login.json.success, false);

    const again = await a.post('/api/register', {
      username,
      password: recoveredPassword,
    });
    assert.equal(again.json.success, true, again.text);
  });
});

test('旧用户快照不能生成恢复码、注销账号或继续改密', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-renderer-snapshot-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));

  const script = `
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const config = require('./src/config');
    const store = require('./src/store');
    const auth = require('./src/auth');
    (async () => {
      await fs.mkdir(config.PASTE_DIR, { recursive: true });
      await fs.mkdir(config.BLOB_DIR, { recursive: true });
      await fs.mkdir(config.USER_DIR, { recursive: true });
      await fs.mkdir(config.USER_PASTE_DIR, { recursive: true });
      await auth.loadSecret();
      const user = await auth.createUser('race_' + Date.now().toString(36), 'old-pass-123');
      const stale = { ...user };
      await auth.changePassword(user.id, 'old-pass-123', 'new-pass-123');

      let recoveryRejected = false;
      try {
        await auth.createRecoveryCodes(stale);
      } catch (e) {
        recoveryRejected = /账号状态已变化/.test(e.message);
      }

      let deleteRejected = false;
      try {
        await auth.assertUserFresh(stale);
      } catch (e) {
        deleteRejected = /账号状态已变化/.test(e.message);
      }

      const fresh = await store.readUserById(user.id);
      const codes = await auth.createRecoveryCodes(fresh);

      const user2 = await auth.createUser('race2_' + Date.now().toString(36), 'old-pass-123');
      const originalWithLock = store.withLock;
      let bumped = false;
      store.withLock = function (fn) {
        if (bumped) return originalWithLock(fn);
        bumped = true;
        return originalWithLock(async () => {
          const file = path.join(config.USER_DIR, user2.id + '.json');
          const record = JSON.parse(await fs.readFile(file, 'utf8'));
          record.sessionEpoch = Number(record.sessionEpoch || 0) + 1;
          await fs.writeFile(file, JSON.stringify(record));
          return fn();
        });
      };
      let changeRejected = false;
      try {
        await auth.changePassword(user2.id, 'old-pass-123', 'new-pass-123');
      } catch (e) {
        changeRejected = /账号状态已变化/.test(e.message);
      }
      store.withLock = originalWithLock;
      const after = await store.readUserById(user2.id);
      const oldStillWorks = await auth.verifyUserPassword(after, 'old-pass-123');
      const newRejected = !(await auth.verifyUserPassword(after, 'new-pass-123'));
      console.log(JSON.stringify({
        recoveryRejected,
        deleteRejected,
        codes: codes.length,
        changeRejected,
        oldStillWorks,
        newRejected,
      }));
    })().catch((e) => {
      console.error(e);
      process.exit(1);
    });
  `;

  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: dataDir, TRUST_PROXY: '0' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split('\n');
  const output = JSON.parse(lines[lines.length - 1]);
  assert.equal(output.recoveryRejected, true);
  assert.equal(output.deleteRejected, true);
  assert.equal(output.codes, 10);
  assert.equal(output.changeRejected, true);
  assert.equal(output.oldStillWorks, true);
  assert.equal(output.newRejected, true);
});

test('改为单次链接时在途预览也会原子消耗', async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'html-renderer-once-race-'));
  t.after(() => fs.rm(dataDir, { recursive: true, force: true }));

  const page =
    '<html><head><title>并发单次</title></head><body>race preview</body></html>';
  const script = `
    const store = require('./src/store');
    const bootstrap = require('./src/bootstrap');
    const { createServer } = require('./src/app');
    (async () => {
      await bootstrap.init();
      const server = createServer();
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const base = 'http://127.0.0.1:' + server.address().port;
      const page = ${JSON.stringify(page)};
      const gen = await fetch(base + '/generate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'code', code: page, expiry: '7d' }),
      }).then((r) => r.json());
      if (!gen.success) throw new Error('generate failed');

      const original = store.pasteContent;
      let release;
      let markEntered;
      const entered = new Promise((resolve) => { markEntered = resolve; });
      const gate = new Promise((resolve) => { release = resolve; });
      store.pasteContent = async function patchedPasteContent(paste) {
        if (paste && paste.code === gen.code) {
          markEntered();
          await gate;
        }
        return original.call(store, paste);
      };

      const previewPromise = fetch(base + '/p/' + gen.code);
      await entered;
      const changed = await fetch(base + '/api/link/expiry', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: gen.code, key: gen.editKey, expiry: 'once' }),
      }).then((r) => r.json());
      release();
      const first = await previewPromise;
      const firstBody = await first.text();
      const second = await fetch(base + '/p/' + gen.code);
      const third = await fetch(base + '/p/' + gen.code);
      console.log(JSON.stringify({
        changed: changed.success,
        first: first.status,
        bodyMatched: firstBody === page,
        second: second.status,
        third: third.status,
      }));
      store.pasteContent = original;
      server.close();
    })().catch((e) => {
      console.error(e);
      process.exit(1);
    });
  `;

  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: dataDir, TRUST_PROXY: '0' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split('\n');
  const output = JSON.parse(lines[lines.length - 1]);
  assert.equal(output.changed, true);
  assert.equal(output.first, 200);
  assert.equal(output.bodyMatched, true);
  assert.equal(output.second, 404, '在途预览消耗后不应再次成功');
  assert.equal(output.third, 404);
});

test('登录 next 回跳只允许同源普通路径', () => {
  const html = require('node:fs').readFileSync(path.join(ROOT, 'public/login.html'), 'utf8');
  const match = html.match(/function nextUrl\(\)\{[\s\S]*?\n\}/);
  assert.ok(match, 'login page should define nextUrl');
  const factory = new Function(
    'location',
    'URL',
    'URLSearchParams',
    match[0] + '; return nextUrl;'
  );
  const origin = 'http://example.test';
  const run = (search) =>
    factory({ search, origin }, URL, URLSearchParams)();

  assert.equal(run(''), '/my');
  assert.equal(run('?next=%2Fsettings'), '/settings');
  assert.equal(run('?next=%2Fmy%3Fq%3Dabc%23x'), '/my?q=abc#x');
  assert.equal(run('?next=http%3A%2F%2Fexample.test%2Fsettings'), '/settings');
  assert.equal(run('?next=https%3A%2F%2Fevil.example%2F'), '/my');
  assert.equal(run('?next=%2F%2Fevil.example'), '/my');
  assert.equal(run('?next=%2F%5Cevil.example'), '/my');
  assert.equal(run('?next=javascript%3Aalert(1)'), '/my');
  assert.equal(run('?next=%2Flogin%3Fnext%3D%2Fsettings'), '/my');
  assert.equal(run('?next=%2Flogin%2Ffoo'), '/my');
  assert.equal(run('?next=%2Fapi%2Fme'), '/my');
  assert.equal(run('?next=%2Fapi'), '/my');
});

test('编辑页草稿比较逻辑', () => {
  const html = require('node:fs').readFileSync(path.join(ROOT, 'public/edit.html'), 'utf8');
  const match = html.match(/function draftDiffers\(draft,html,name\)\{[\s\S]*?\n\}/);
  assert.ok(match, 'edit page should define draftDiffers');
  const draftDiffers = new Function(match[0] + '; return draftDiffers;')();
  assert.equal(draftDiffers(null, 'a', 'x'), false);
  assert.equal(draftDiffers({ html: 'a', name: 'x' }, 'a', 'x'), false);
  assert.equal(draftDiffers({ html: 'b', name: 'x' }, 'a', 'x'), true);
  assert.equal(draftDiffers({ html: 'a', name: 'y' }, 'a', 'x'), true);
  const keyMatch = html.match(/function keyFingerprint\(value\)\{[\s\S]*?\n\}/);
  assert.ok(keyMatch, 'edit page should define keyFingerprint');
  const keyFingerprint = new Function(keyMatch[0] + '; return keyFingerprint;')();
  assert.notEqual(keyFingerprint('edit-key-a'), keyFingerprint('edit-key-b'));
  assert.equal(keyFingerprint('same-key'), keyFingerprint('same-key'));
});

test('批量复制链接文本', () => {
  const html = require('node:fs').readFileSync(path.join(ROOT, 'public/my.html'), 'utf8');
  const match = html.match(/function batchLinkText\(items,base\)\{[\s\S]*?\n\}/);
  assert.ok(match, 'my page should define batchLinkText');
  const batchLinkText = new Function(match[0] + '; return batchLinkText;')();
  assert.equal(
    batchLinkText([{ code: 'AAAA' }, { code: 'BBBB' }], 'http://example.test'),
    'http://example.test/p/AAAA\nhttp://example.test/p/BBBB'
  );
});

test('异步路由异常会被兜底捕获，服务保持可用', async (t) => {
  process.env.TRUST_PROXY = '0';
  const handlers = require('../src/handlers');
  const { createServer } = require('../src/app');
  const originalHandleMe = handlers.handleMe;
  const originalError = console.error;
  handlers.handleMe = async () => {
    throw new Error('simulated async handler failure');
  };
  console.error = () => {};

  const server = createServer();
  t.after(() => {
    handlers.handleMe = originalHandleMe;
    console.error = originalError;
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    return new Promise((resolve) => server.close(() => resolve()));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const failed = await fetch(baseUrl + '/api/me');
  assert.equal(failed.status, 500);

  const health = await fetch(baseUrl + '/healthz');
  assert.equal(health.status, 200);
  assert.equal(await health.text(), 'ok');
});
