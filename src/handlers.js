'use strict';

/**
 * 业务处理器：注册/登录、生成、读取、保存、重命名、删除、我的页面。
 * 所有错误统一遵循：HTTP 200 + { success:false, error }。
 */

const crypto = require('node:crypto');
const config = require('./config');
const { sendJson, sendBodyError, readJson } = require('./http');
const { rateLimited } = require('./rate-limit');
const store = require('./store');
const auth = require('./auth');
const { fetchHtml } = require('./fetch-html');

const CODE_RE = /^[A-Za-z0-9]{4,32}$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const TAG_RE = /^[\p{L}\p{N}_-]{1,24}$/u;
const USERNAME_RE = /^[\p{L}\p{N}_-]{3,32}$/u;

const EXPIRY_KEYS = new Set(Object.keys(config.LINK_EXPIRY));
const PASSWORD_MIN = 6;
const PASSWORD_MAX = 64;
const BATCH_MAX = 200;
const HISTORY_LIMIT = 10;
const TAG_MAX = 5;
const EXPIRING_SOON_MS = 3 * 24 * 60 * 60 * 1000;

function normalizeExpiry(raw) {
  if (raw === undefined || raw === null || raw === '') return config.DEFAULT_LINK_EXPIRY;
  const key = String(raw);
  return EXPIRY_KEYS.has(key) ? key : null;
}

/** 系统生成的访问密码：6 位数字，允许前导零。 */
function generateLinkPassword() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

/** 解析 passwordMode/password；返回 { mode, plain } 或 { error }。 */
function parsePasswordInput(body) {
  let mode = body.passwordMode;
  if (mode === undefined || mode === null || mode === '') {
    mode = body.password ? 'custom' : 'none';
  }
  mode = String(mode);
  if (mode === 'none') return { mode: 'none', plain: null };
  if (mode === 'auto') return { mode: 'auto', plain: generateLinkPassword() };
  if (mode !== 'custom') return { error: '不支持的密码模式' };
  const plain = String(body.password || '').trim();
  if (plain.length < PASSWORD_MIN || plain.length > PASSWORD_MAX) {
    return { error: `访问密码需 ${PASSWORD_MIN}-${PASSWORD_MAX} 位` };
  }
  if (/[\u0000-\u001f\u007f]/.test(plain)) return { error: '访问密码包含非法字符' };
  return { mode: 'custom', plain };
}

/** 链接返回给前端的公开字段（绝不包含密码哈希）。 */
function publicPasteMeta(paste) {
  return {
    expiry: paste.expiry || 'never',
    expiresAt: paste.expiresAt || null,
    singleUse: !!paste.singleUse,
    consumedAt: paste.consumedAt || null,
    views: Number(paste.views || 0),
    passwordProtected: !!paste.passwordHash,
    starred: !!paste.starred,
    tags: publicTags(paste.tags),
  };
}

function publicTags(tags) {
  if (!Array.isArray(tags)) return [];
  return tags
    .filter((tag) => typeof tag === 'string' && TAG_RE.test(tag))
    .slice(0, TAG_MAX);
}

function normalizeTags(raw) {
  if (raw === undefined || raw === null) return { tags: [] };
  if (!Array.isArray(raw)) return { error: '标签格式错误' };
  const tags = [];
  for (const value of raw) {
    const tag = String(value || '').trim();
    if (!tag) continue;
    if (!TAG_RE.test(tag)) {
      return { error: '标签需为 1-24 位中英文、数字、下划线或短横线' };
    }
    if (!tags.includes(tag)) tags.push(tag);
    if (tags.length > TAG_MAX) return { error: `最多 ${TAG_MAX} 个标签` };
  }
  return { tags };
}

/** 普通链接是否将在 3 天内到期（单次链接另行提示，不计入到期提醒）。 */
function expiringSoon(paste, now = Date.now()) {
  if (!paste || paste.singleUse || !paste.expiresAt) return false;
  const ts = Date.parse(paste.expiresAt);
  return Number.isFinite(ts) && ts > now && ts - now <= EXPIRING_SOON_MS;
}

/** 同一 hash 的多个链接只占一份正文，统计时按 hash 去重。 */
function pasteStats(pastes) {
  const seenSizes = new Map();
  let totalBytes = 0;
  let expiring = 0;
  let passwordProtected = 0;
  let singleUse = 0;
  let starred = 0;
  const now = Date.now();
  for (const paste of pastes) {
    if (expiringSoon(paste, now)) expiring++;
    if (paste.passwordHash || paste.passwordProtected) passwordProtected++;
    if (paste.singleUse) singleUse++;
    if (paste.starred) starred++;
    const currentKey = paste.hash || 'code:' + paste.code;
    if (!seenSizes.has(currentKey)) seenSizes.set(currentKey, Number(paste.size || 0));
    if (Array.isArray(paste.history)) {
      for (const entry of paste.history) {
        if (!entry || typeof entry.hash !== 'string' || !HASH_RE.test(entry.hash)) continue;
        if (!seenSizes.has(entry.hash)) seenSizes.set(entry.hash, Number(entry.size || 0));
      }
    }
  }
  for (const size of seenSizes.values()) totalBytes += size;
  return { count: pastes.length, bytes: totalBytes, expiring, passwordProtected, singleUse, starred };
}

function publicHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter((entry) => entry && typeof entry.hash === 'string' && HASH_RE.test(entry.hash))
    .slice(0, HISTORY_LIMIT)
    .map((entry) => ({
      hash: entry.hash,
      size: Number(entry.size || 0),
      savedAt: entry.savedAt || null,
    }));
}

/** 把版本加入历史，去重并移除与当前版本相同的条目。 */
function prependHistory(history, entry, currentHash) {
  const seen = new Set();
  const out = [];
  for (const item of [entry, ...(Array.isArray(history) ? history : [])]) {
    if (!item || typeof item.hash !== 'string' || !HASH_RE.test(item.hash) || seen.has(item.hash)) {
      continue;
    }
    if (currentHash && item.hash === currentHash) continue;
    seen.add(item.hash);
    out.push(item);
    if (out.length >= HISTORY_LIMIT) break;
  }
  return out;
}

/**
 * 去重是否可复用：只有未设密码、非单次、有效期档位相同，且剩余时间不短于
 * 该档位的链接才复用。5 分钟容差用于覆盖“刚创建、剩余时间略短于整档”的情况。
 */
function canReusePaste(paste, expiry, now) {
  if (!store.isAvailable(paste)) return false;
  if (paste.singleUse || paste.passwordHash) return false;
  if ((paste.expiry || 'never') !== expiry) return false;
  const tier = config.LINK_EXPIRY[expiry];
  if (!tier || tier.ms === null) return true;
  const remaining = paste.expiresAt ? Date.parse(paste.expiresAt) - now : Infinity;
  if (!Number.isFinite(remaining)) return false;
  return remaining >= tier.ms - 5 * 60 * 1000;
}

function keyEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

async function handleRegister(req, res) {
  if (rateLimited(req, 'auth', 30, 15 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!USERNAME_RE.test(username)) {
    return sendJson(res, { success: false, error: '用户名需 3-32 位，仅限中英文、数字、下划线、短横线' });
  }
  if (password.length < 6 || password.length > 128) {
    return sendJson(res, { success: false, error: '密码长度需 6-128 位' });
  }
  try {
    const user = await auth.createUser(username, password);
    res.setHeader('Set-Cookie', auth.sessionCookie(req, auth.issueSession(user.id, user.sessionEpoch || 0)));
    return sendJson(res, { success: true, user: auth.publicUser(user) });
  } catch (e) {
    return sendJson(res, { success: false, error: e.message || '注册失败' });
  }
}

async function handleLogin(req, res) {
  if (rateLimited(req, 'auth', 30, 15 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const user = await store.readUserByName(username);
  if (!(await auth.verifyUserPassword(user, password))) {
    return sendJson(res, { success: false, error: '用户名或密码错误' });
  }
  res.setHeader('Set-Cookie', auth.sessionCookie(req, auth.issueSession(user.id, user.sessionEpoch || 0)));
  return sendJson(res, { success: true, user: auth.publicUser(user) });
}

async function handleMe(req, res) {
  const user = await auth.currentUser(req);
  if (!user) return sendJson(res, { success: false, error: '未登录', needLogin: true });
  return sendJson(res, { success: true, user: auth.publicUser(user) });
}

async function handleChangePassword(req, res, user) {
  if (!user) return sendJson(res, { success: false, error: '未登录', needLogin: true });
  if (rateLimited(req, 'password', 10, 60 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const oldPassword = String(body.oldPassword || '');
  const newPassword = String(body.newPassword || '');
  if (newPassword.length < 6 || newPassword.length > 128) {
    return sendJson(res, { success: false, error: '新密码长度需 6-128 位' });
  }
  if (newPassword === oldPassword) {
    return sendJson(res, { success: false, error: '新密码不能与旧密码相同' });
  }
  try {
    const updated = await auth.changePassword(user.id, oldPassword, newPassword);
    res.setHeader(
      'Set-Cookie',
      auth.sessionCookie(req, auth.issueSession(user.id, updated.sessionEpoch || 0))
    );
    return sendJson(res, { success: true });
  } catch (e) {
    if (e.message === '旧密码错误') {
      return sendJson(res, { success: false, error: '旧密码错误' });
    }
    if (e.message === '账号状态已变化，请重试') {
      return sendJson(res, { success: false, error: e.message });
    }
    return sendJson(res, { success: false, error: '修改失败，请重试' });
  }
}

async function handleLogoutAll(req, res, user) {
  if (!user) return sendJson(res, { success: false, error: '未登录', needLogin: true });
  if (rateLimited(req, 'logout-all', 20, 60 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  try {
    await auth.logoutAll(user.id);
    res.setHeader('Set-Cookie', auth.clearSessionCookie(req));
    return sendJson(res, { success: true });
  } catch (e) {
    console.error('[logout-all] failed', e);
    return sendJson(res, { success: false, error: '操作失败，请重试' });
  }
}

async function handleGenerateRecoveryCodes(req, res, user) {
  if (!user) return sendJson(res, { success: false, error: '未登录', needLogin: true });
  if (rateLimited(req, 'recovery-codes', 10, 60 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const password = String(body.password || '');
  if (!(await auth.verifyUserPassword(user, password))) {
    return sendJson(res, { success: false, error: '密码错误' });
  }
  try {
    const codes = await auth.createRecoveryCodes(user);
    return sendJson(res, { success: true, codes });
  } catch (e) {
    if (e.message === '账号状态已变化，请重试') {
      return sendJson(res, { success: false, error: e.message });
    }
    return sendJson(res, { success: false, error: '生成恢复码失败，请重试' });
  }
}

async function handleRecover(req, res) {
  if (rateLimited(req, 'recover', 10, 15 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const username = String(body.username || '').trim();
  const code = String(body.code || '');
  const newPassword = String(body.newPassword || '');
  if (!USERNAME_RE.test(username) || !code || newPassword.length < 6 || newPassword.length > 128) {
    return sendJson(res, { success: false, error: '恢复码无效或已使用' });
  }
  try {
    const user = await auth.resetPasswordWithRecovery(username, code, newPassword);
    res.setHeader(
      'Set-Cookie',
      auth.sessionCookie(req, auth.issueSession(user.id, user.sessionEpoch || 0))
    );
    return sendJson(res, { success: true });
  } catch (e) {
    console.error('[recover] unexpected failure', e);
    return sendJson(res, { success: false, error: '恢复码无效或已使用' });
  }
}

async function handleDeleteAccount(req, res, user) {
  if (!user) return sendJson(res, { success: false, error: '未登录', needLogin: true });
  if (rateLimited(req, 'account-delete', 5, 60 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const password = String(body.password || '');
  if (!(await auth.verifyUserPassword(user, password))) {
    return sendJson(res, { success: false, error: '密码错误' });
  }
  if (String(body.confirmUsername || '').trim() !== user.username) {
    return sendJson(res, { success: false, error: '请输入完整用户名确认注销' });
  }
  try {
    await store.withLock(async () => {
      // 密码校验发生在锁外；进入写锁后再次确认快照，避免并发改密后的旧请求继续生效。
      const fresh = await auth.assertUserFresh(user);
      // 必须包含已过期/已消费的记录，否则注销后这些元数据会残留在 pastes/。
      const pages = store.allPastes().filter((paste) => paste.userId === user.id);
      for (const paste of pages) {
        await store.deletePasteLocked(paste.code);
      }
      await auth.deleteUserLocked(fresh);
    });
    res.setHeader('Set-Cookie', auth.clearSessionCookie(req));
    return sendJson(res, { success: true });
  } catch (e) {
    if (e.message === '账号状态已变化，请重试') {
      return sendJson(res, { success: false, error: e.message });
    }
    console.error('[account-delete] failed', e);
    return sendJson(res, { success: false, error: '注销失败，请重试' });
  }
}

async function handleMy(req, res, url, user) {
  if (!user) return sendJson(res, { success: false, error: '未登录', needLogin: true });
  await store.flushPendingViews();
  const offset = Math.max(0, Number(url.searchParams.get('offset') || 0) || 0);
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 100) || 100));
  const q = String(url.searchParams.get('q') || '').trim().toLowerCase().slice(0, 100);
  const type = String(url.searchParams.get('type') || '').trim().toLowerCase();
  if (type && type !== 'all' && type !== 'code' && type !== 'url') {
    return sendJson(res, { success: false, error: '筛选类型无效' });
  }
  const rawStatus = String(url.searchParams.get('status') || '').trim().toLowerCase();
  const status = rawStatus || 'all';
  if (!['all', 'expiring', 'password', 'permanent', 'once', 'starred'].includes(status)) {
    return sendJson(res, { success: false, error: '状态筛选无效' });
  }
  const tag = String(url.searchParams.get('tag') || '').trim();
  if (tag && !TAG_RE.test(tag)) {
    return sendJson(res, { success: false, error: '标签筛选无效' });
  }
  const rawSort = String(url.searchParams.get('sort') || '').trim().toLowerCase();
  const sort = rawSort || 'newest';
  if (!['newest', 'oldest', 'name', 'expiring', 'updated', 'starred', 'views', 'viewed'].includes(sort)) {
    return sendJson(res, { success: false, error: '排序方式无效' });
  }
  const pastes = store.listUserPastes(user.id);
  const items = pastes.map((p) => ({
    code: p.code,
    editKey: p.editKey,
    name: p.name || '',
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    lastViewedAt: p.lastViewedAt || null,
    size: Number(p.size || 0),
    type: p.type || 'code',
    sourceUrl: p.sourceUrl || null,
    hash: p.hash,
    ...publicPasteMeta(p),
  }));
  items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const tagCounts = new Map();
  for (const item of items) {
    for (const name of item.tags) tagCounts.set(name, (tagCounts.get(name) || 0) + 1);
  }
  const tags = [...tagCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .slice(0, 50)
    .map(([name, count]) => ({ name, count }));
  const filtered = items.filter((item) => {
    if (type && type !== 'all' && item.type !== type) return false;
    if (status !== 'all') {
      if (status === 'expiring' && !expiringSoon(item)) return false;
      if (status === 'password' && !item.passwordProtected) return false;
      if (status === 'permanent' && item.expiresAt) return false;
      if (status === 'once' && !item.singleUse) return false;
      if (status === 'starred' && !item.starred) return false;
    }
    if (tag && !item.tags.includes(tag)) return false;
    if (!q) return true;
    return (
      String(item.name || '').toLowerCase().includes(q) ||
      item.code.toLowerCase().includes(q) ||
      String(item.type || '').toLowerCase().includes(q) ||
      item.tags.join(' ').toLowerCase().includes(q)
    );
  });
  const byNewest = (a, b) =>
    String(b.createdAt).localeCompare(String(a.createdAt)) || a.code.localeCompare(b.code);
  const expiryTime = (item) => {
    if (!item.expiresAt) return Infinity;
    const ts = Date.parse(item.expiresAt);
    return Number.isFinite(ts) ? ts : Infinity;
  };
  const viewedTime = (item) => {
    if (!item.lastViewedAt) return 0;
    const ts = Date.parse(item.lastViewedAt);
    return Number.isFinite(ts) ? ts : 0;
  };
  if (sort === 'oldest') {
    filtered.sort((a, b) =>
      String(a.createdAt).localeCompare(String(b.createdAt)) || a.code.localeCompare(b.code)
    );
  } else if (sort === 'name') {
    filtered.sort((a, b) => {
      const an = String(a.name || '').trim();
      const bn = String(b.name || '').trim();
      if (!an && !bn) return byNewest(a, b);
      if (!an) return 1;
      if (!bn) return -1;
      return (
        an.localeCompare(bn, 'zh-CN', { numeric: true, sensitivity: 'base' }) || byNewest(a, b)
      );
    });
  } else if (sort === 'expiring') {
    filtered.sort((a, b) => expiryTime(a) - expiryTime(b) || byNewest(a, b));
  } else if (sort === 'updated') {
    filtered.sort(
      (a, b) =>
        String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)) ||
        byNewest(a, b)
    );
  } else if (sort === 'starred') {
    filtered.sort(
      (a, b) => Number(!!b.starred) - Number(!!a.starred) || byNewest(a, b)
    );
  } else if (sort === 'views') {
    filtered.sort((a, b) => Number(b.views || 0) - Number(a.views || 0) || byNewest(a, b));
  } else if (sort === 'viewed') {
    filtered.sort((a, b) => viewedTime(b) - viewedTime(a) || byNewest(a, b));
  } else {
    filtered.sort(byNewest);
  }
  return sendJson(res, {
    success: true,
    total: items.length,
    matched: filtered.length,
    sort,
    status,
    tag,
    tags,
    stats: pasteStats(pastes),
    items: filtered.slice(offset, offset + limit),
  });
}

async function handleDelete(req, res, user) {
  if (!user) return sendJson(res, { success: false, error: '未登录', needLogin: true });
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const code = String(body.code || '');
  if (!CODE_RE.test(code)) return sendJson(res, { success: false, error: '页面不存在或已过期' });
  const paste = await store.readPaste(code);
  if (!paste) return sendJson(res, { success: false, error: '页面不存在或已过期' });
  if (paste.userId !== user.id) return sendJson(res, { success: false, error: '无权删除该页面' });

  await store.withLock(() => store.deletePasteLocked(code));
  return sendJson(res, {
    success: true,
    stats: pasteStats(store.listUserPastes(user.id)),
  });
}

/** 批量删除或批量调整有效期：仅登录所有者可操作自己的链接。 */
async function handleBatch(req, res, user) {
  if (!user) return sendJson(res, { success: false, error: '未登录', needLogin: true });
  if (rateLimited(req, 'batch', 60, 60 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const action = String(body.action || '');
  if (action !== 'delete' && action !== 'expiry' && action !== 'star') {
    return sendJson(res, { success: false, error: '不支持的批量操作' });
  }
  if (!Array.isArray(body.codes)) {
    return sendJson(res, { success: false, error: '请选择要操作的页面' });
  }
  if (body.codes.length > BATCH_MAX) {
    return sendJson(res, { success: false, error: `一次最多操作 ${BATCH_MAX} 个页面` });
  }
  const codes = [...new Set(body.codes.map((value) => String(value)))];
  if (!codes.length) return sendJson(res, { success: false, error: '请选择要操作的页面' });
  if (codes.some((code) => !CODE_RE.test(code))) {
    return sendJson(res, { success: false, error: '页面编码无效' });
  }

  let expiry = null;
  let tier = null;
  let starred = null;
  if (action === 'expiry') {
    if (body.expiry === undefined || body.expiry === null || body.expiry === '') {
      return sendJson(res, { success: false, error: '请选择有效期' });
    }
    expiry = normalizeExpiry(body.expiry);
    if (!expiry) return sendJson(res, { success: false, error: '有效期选项无效' });
    tier = config.LINK_EXPIRY[expiry];
  } else if (action === 'star') {
    if (typeof body.starred !== 'boolean') {
      return sendJson(res, { success: false, error: '收藏状态无效' });
    }
    starred = body.starred;
  }

  try {
    const outcome = await store.withLock(async () => {
      let affected = 0;
      const now = Date.now();
      const expiresAt =
        action === 'expiry' && tier.ms !== null ? new Date(now + tier.ms).toISOString() : null;
      for (const code of codes) {
        const paste = store.getPaste(code);
        if (!paste || paste.userId !== user.id) continue;
        if (action === 'delete') {
          await store.deletePasteLocked(code);
          affected++;
          continue;
        }
        // 已过期或已消费的链接不可通过批量操作复活或收藏。
        if (!store.isAvailable(paste)) continue;
        if (action === 'star') {
          await store.updatePasteLocked(code, { starred });
          affected++;
          continue;
        }
        await store.updatePasteLocked(code, {
          expiry,
          expiresAt,
          singleUse: !!tier.singleUse,
          consumedAt: null,
        });
        affected++;
      }
      return { affected, stats: pasteStats(store.listUserPastes(user.id)) };
    });
    return sendJson(res, {
      success: true,
      action,
      requested: codes.length,
      affected: outcome.affected,
      skipped: codes.length - outcome.affected,
      stats: outcome.stats,
      ...(action === 'expiry' ? { expiry } : {}),
      ...(action === 'star' ? { starred } : {}),
    });
  } catch (e) {
    console.error('[batch] failed', e);
    return sendJson(res, { success: false, error: '操作失败，请重试' });
  }
}

/** 调用方必须已持有 withLock，避免锁重入死锁。 */
async function applyNameLocked(paste, name) {
  if (!name || paste.name === name) return paste;
  return store.renamePasteLocked(paste.code, name);
}

async function applyName(paste, name) {
  if (!name || paste.name === name) return paste;
  return store.withLock(() => store.renamePasteLocked(paste.code, name));
}

async function handleGenerate(req, res, user, anonId) {
  const limit = user ? 200 : 60;
  const bucket = user ? 'gen-user:' + user.id : 'gen-anon';
  if (rateLimited(req, bucket, limit, 60 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const type = body.type;
  if (type !== 'url' && type !== 'code') {
    return sendJson(res, { success: false, error: '不支持的类型' });
  }

  const expiry = normalizeExpiry(body.expiry);
  if (!expiry) return sendJson(res, { success: false, error: '有效期选项无效' });
  const password = parsePasswordInput(body);
  if (password.error) return sendJson(res, { success: false, error: password.error });
  let alias = null;
  if (body.alias !== undefined && body.alias !== null && String(body.alias).trim() !== '') {
    alias = String(body.alias).trim();
    if (!CODE_RE.test(alias)) {
      return sendJson(res, { success: false, error: '自定义编码需 4-32 位字母或数字' });
    }
  }

  let html;
  if (type === 'url') {
    if (!config.URL_FETCH_ENABLED) {
      return sendJson(res, { success: false, error: 'URL 抓取已关闭' });
    }
    if (!body.url || typeof body.url !== 'string') {
      return sendJson(res, { success: false, error: '请提供 URL' });
    }
    try {
      html = await fetchHtml(body.url);
    } catch (e) {
      return sendJson(res, { success: false, error: e.message || '获取远程页面失败' });
    }
  } else {
    html = typeof body.code === 'string' ? body.code : '';
  }

  const size = Buffer.byteLength(html, 'utf8');
  if (size > config.MAX_BYTES) {
    return sendJson(res, { success: false, error: `内容过大，最大 ${config.MAX_BYTES_LABEL}` });
  }
  return handleGenerateContent(res, {
    user,
    anonId,
    type,
    url: body.url,
    html,
    size,
    expiry,
    password,
    alias,
    name: body.name,
  });
}

async function handleGenerateContent(res, input) {
  const { user, anonId, type, html, size, expiry, password, alias, name } = input;

  const hash = store.sha256(html);
  const explicitName = store.cleanName(name);
  const derivedName =
    explicitName ||
    store.extractTitle(html) ||
    (type === 'url' ? store.urlHost(input.url) : '');

  const tier = config.LINK_EXPIRY[expiry];
  const now = Date.now();
  const expiresAt = tier.ms === null ? null : new Date(now + tier.ms).toISOString();

  let passwordInfo = null;
  if (password.plain) {
    try {
      passwordInfo = await auth.hashLinkPassword(password.plain);
    } catch (e) {
      console.error('[generate] hash password failed', e);
      return sendJson(res, { success: false, error: '生成失败，请重试' });
    }
  }

  // 密码链接与单次链接不复用；其余按剩余有效期判断，避免复用“快过期”的旧链接。
  function reusable(list) {
    if (alias || password.plain || expiry === 'once') return null;
    return list.find((item) => canReusePaste(item, expiry, now)) || null;
  }

  function reusedResponse(paste) {
    return sendJson(res, {
      success: true,
      code: paste.code,
      editKey: paste.editKey,
      name: paste.name || '',
      reused: true,
      createdAt: paste.createdAt,
      ...publicPasteMeta(paste),
    });
  }

  try {
    if (user) {
      let existing = reusable(store.findUserPastesByHash(user.id, hash));
      if (existing) {
        if (explicitName) existing = await applyName(existing, explicitName);
        return reusedResponse(existing);
      }
    } else {
      const existing = reusable(store.findAnonPastesByHash(anonId, hash));
      if (existing) return reusedResponse(existing);
    }

    const created = await store.withLock(async () => {
      // 锁内二次检查，避免并发重复生成
      if (user) {
        let existing = reusable(store.findUserPastesByHash(user.id, hash));
        if (existing) {
          if (explicitName) existing = await applyNameLocked(existing, explicitName);
          return { reused: existing };
        }
      } else {
        const existing = reusable(store.findAnonPastesByHash(anonId, hash));
        if (existing) return { reused: existing };
      }
      let code;
      if (alias) {
        if (store.getPaste(alias)) return { conflict: true };
        code = alias;
      } else {
        code = await store.uniqueCode();
      }
      const editKey = store.newCode(16);
      const paste = await store.createPasteLocked({
        code,
        userId: user ? user.id : null,
        anonId,
        name: derivedName,
        hash,
        html,
        editKey,
        type,
        sourceUrl: type === 'url' ? String(input.url) : undefined,
        size,
        expiry,
        expiresAt,
        singleUse: !!tier.singleUse,
        passwordHash: passwordInfo ? passwordInfo.hash : null,
        passwordSalt: passwordInfo ? passwordInfo.salt : null,
        passwordUpdatedAt: passwordInfo ? new Date().toISOString() : null,
      });
      return { paste };
    });

    if (created.conflict) {
      return sendJson(res, { success: false, error: '该自定义编码已被占用，请更换' });
    }
    if (created.reused) return reusedResponse(created.reused);
    return sendJson(res, {
      success: true,
      code: created.paste.code,
      editKey: created.paste.editKey,
      name: created.paste.name || '',
      reused: false,
      createdAt: created.paste.createdAt,
      ...publicPasteMeta(created.paste),
      password: password.mode === 'auto' ? password.plain : undefined,
    });
  } catch (e) {
    console.error('[generate] failed', e);
    return sendJson(res, { success: false, error: '生成失败，请重试' });
  }
}

async function handleGet(req, res, url) {
  const code = url.searchParams.get('code') || '';
  // 优先从请求头读取，避免编辑密钥进入 URL / 访问日志；查询参数保留兼容。
  const key = String(req.headers['x-edit-key'] || url.searchParams.get('key') || '');
  if (!CODE_RE.test(code)) return sendJson(res, { success: false, error: '页面不存在或已过期' });
  const paste = await store.readPaste(code);
  if (!paste) return sendJson(res, { success: false, error: '页面不存在或已过期' });
  if (!keyEquals(key, paste.editKey)) return sendJson(res, { success: false, error: '密钥错误' });
  const html = await store.pasteContent(paste);
  if (html === null) {
    console.error('[get] blob missing', code, paste.hash);
    return sendJson(res, { success: false, error: '页面内容不可用，请从备份恢复' });
  }
  return sendJson(res, {
    success: true,
    html,
    name: paste.name || '',
    history: publicHistory(paste.history),
    ...publicPasteMeta(paste),
  });
}

async function handleSave(req, res) {
  if (rateLimited(req, 'save', 300, 60 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const code = String(body.code || '');
  const key = String(body.key || '');
  if (!CODE_RE.test(code)) return sendJson(res, { success: false, error: '页面不存在或已过期' });
  const paste = await store.readPaste(code);
  if (!paste) return sendJson(res, { success: false, error: '页面不存在或已过期' });
  if (!keyEquals(key, paste.editKey)) return sendJson(res, { success: false, error: '密钥错误' });

  const html = typeof body.html === 'string' ? body.html : '';
  const size = Buffer.byteLength(html, 'utf8');
  if (size > config.MAX_BYTES) {
    return sendJson(res, { success: false, error: `内容过大，最大 ${config.MAX_BYTES_LABEL}` });
  }
  const hash = store.sha256(html);
  const patch = { hash, size, html };
  if (body.name !== undefined) patch.name = store.cleanName(body.name);

  try {
    const updated = await store.withLock(async () => {
      const fresh = store.getPaste(code);
      if (!store.isAvailable(fresh)) return null;
      const nextPatch = { ...patch };
      if (fresh.hash !== hash) {
        nextPatch.history = prependHistory(
          fresh.history,
          {
            hash: fresh.hash,
            size: Number(fresh.size || 0),
            savedAt: fresh.contentUpdatedAt || fresh.updatedAt || fresh.createdAt || new Date().toISOString(),
          },
          hash
        );
      }
      return store.updatePasteLocked(code, nextPatch);
    });
    if (!updated) return sendJson(res, { success: false, error: '页面不存在或已过期' });
    return sendJson(res, {
      success: true,
      name: updated.name || '',
      hash: updated.hash,
      size: updated.size,
      updatedAt: updated.updatedAt,
      history: publicHistory(updated.history),
    });
  } catch (e) {
    console.error('[save] failed', e);
    return sendJson(res, { success: false, error: '保存失败，请重试' });
  }
}

/** 恢复历史版本：恢复后当前版本进入历史，目标版本从历史移出。 */
async function handleRestore(req, res, user) {
  if (rateLimited(req, 'restore', 120, 60 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const code = String(body.code || '');
  const key = String(req.headers['x-edit-key'] || body.key || '');
  const hash = String(body.hash || '');
  if (!CODE_RE.test(code)) return sendJson(res, { success: false, error: '页面不存在或已过期' });
  if (!HASH_RE.test(hash)) return sendJson(res, { success: false, error: '历史版本无效' });
  const paste = await store.readPaste(code);
  if (!paste) return sendJson(res, { success: false, error: '页面不存在或已过期' });

  const byOwner = !!(user && paste.userId && paste.userId === user.id);
  const byKey = !!key && keyEquals(key, paste.editKey);
  if (!byOwner && !byKey) return sendJson(res, { success: false, error: '无权恢复该版本' });

  try {
    const outcome = await store.withLock(async () => {
      const fresh = store.getPaste(code);
      if (!store.isAvailable(fresh)) return { unavailable: true };
      const freshOwner = !!(user && fresh.userId && fresh.userId === user.id);
      const freshKey = !!key && keyEquals(key, fresh.editKey);
      if (!freshOwner && !freshKey) return { forbidden: true };
      if (fresh.createdAt !== paste.createdAt || fresh.editKey !== paste.editKey) {
        return { forbidden: true };
      }
      const target = (Array.isArray(fresh.history) ? fresh.history : []).find(
        (entry) => entry && entry.hash === hash
      );
      if (!target) return { missing: true };
      const content = await store.pasteContent({ ...fresh, hash: target.hash });
      if (content === null) return { contentMissing: true };
      if (target.hash === fresh.hash) return { paste: fresh, html: content };
      const history = prependHistory(
        fresh.history,
        {
          hash: fresh.hash,
          size: Number(fresh.size || 0),
          savedAt: fresh.contentUpdatedAt || fresh.updatedAt || fresh.createdAt || new Date().toISOString(),
        },
        target.hash
      );
      const updated = await store.updatePasteLocked(code, {
        hash: target.hash,
        size: Number(target.size || Buffer.byteLength(content, 'utf8')),
        history,
      });
      return { paste: updated, html: content };
    });
    if (outcome.unavailable) {
      return sendJson(res, { success: false, error: '页面不存在或已过期' });
    }
    if (outcome.forbidden) {
      return sendJson(res, { success: false, error: '无权恢复该版本' });
    }
    if (outcome.missing) return sendJson(res, { success: false, error: '历史版本不存在' });
    if (outcome.contentMissing) {
      return sendJson(res, { success: false, error: '历史版本内容不可用' });
    }
    return sendJson(res, {
      success: true,
      name: outcome.paste.name || '',
      html: outcome.html,
      hash: outcome.paste.hash,
      size: outcome.paste.size,
      updatedAt: outcome.paste.updatedAt,
      history: publicHistory(outcome.paste.history),
      ...publicPasteMeta(outcome.paste),
    });
  } catch (e) {
    console.error('[restore] failed', e);
    return sendJson(res, { success: false, error: '恢复失败，请重试' });
  }
}

async function handleRename(req, res, user) {
  if (rateLimited(req, 'rename', 300, 60 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const code = String(body.code || '');
  const key = String(body.key || '');
  if (!CODE_RE.test(code)) return sendJson(res, { success: false, error: '页面不存在或已过期' });
  const paste = await store.readPaste(code);
  if (!paste) return sendJson(res, { success: false, error: '页面不存在或已过期' });

  const byOwner = !!(user && paste.userId && paste.userId === user.id);
  const byKey = !!key && keyEquals(key, paste.editKey);
  if (!byOwner && !byKey) return sendJson(res, { success: false, error: '无权修改该页面' });

  const name = store.cleanName(body.name);
  try {
    await store.withLock(() => store.renamePasteLocked(code, name));
    return sendJson(res, { success: true, name });
  } catch (e) {
    console.error('[rename] failed', e);
    return sendJson(res, { success: false, error: '重命名失败，请重试' });
  }
}

/** 设置/重置/移除链接访问密码：登录所有者或持有 editKey 均可操作。 */
async function handleLinkPassword(req, res, user) {
  if (rateLimited(req, 'link-password', 60, 60 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const code = String(body.code || '');
  const key = String(req.headers['x-edit-key'] || body.key || '');
  if (!CODE_RE.test(code)) return sendJson(res, { success: false, error: '页面不存在或已过期' });
  const paste = await store.readPaste(code);
  if (!paste) return sendJson(res, { success: false, error: '页面不存在或已过期' });

  const byOwner = !!(user && paste.userId && paste.userId === user.id);
  const byKey = !!key && keyEquals(key, paste.editKey);
  if (!byOwner && !byKey) return sendJson(res, { success: false, error: '无权修改该链接' });

  const action = String(body.action || '');
  let plain = null;
  if (action === 'generate') {
    plain = generateLinkPassword();
  } else if (action === 'set') {
    const parsed = parsePasswordInput({ passwordMode: 'custom', password: body.password });
    if (parsed.error) return sendJson(res, { success: false, error: parsed.error });
    plain = parsed.plain;
  } else if (action !== 'remove') {
    return sendJson(res, { success: false, error: '不支持的密码操作' });
  }

  let info = null;
  if (plain) {
    try {
      info = await auth.hashLinkPassword(plain);
    } catch (e) {
      console.error('[link-password] hash failed', e);
      return sendJson(res, { success: false, error: '操作失败，请重试' });
    }
  }

  try {
    const updated = await store.withLock(() =>
      store.updatePasteLocked(code, {
        passwordHash: info ? info.hash : null,
        passwordSalt: info ? info.salt : null,
        passwordUpdatedAt: info ? new Date().toISOString() : null,
      })
    );
    return sendJson(res, {
      success: true,
      passwordProtected: !!updated.passwordHash,
      password: action === 'generate' ? plain : undefined,
    });
  } catch (e) {
    console.error('[link-password] failed', e);
    return sendJson(res, { success: false, error: '操作失败，请重试' });
  }
}

/**
 * 调整链接有效期：登录所有者或持有 editKey 均可操作。
 * 所有有效期档位都从修改时刻重新计时；改为永久会清除到期时间。
 * 必须在写锁内重新检查可用性，避免与单次访问消耗或过期清扫竞态而复活失效链接。
 */
async function handleLinkExpiry(req, res, user) {
  if (rateLimited(req, 'link-expiry', 120, 60 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const code = String(body.code || '');
  const key = String(req.headers['x-edit-key'] || body.key || '');
  if (!CODE_RE.test(code)) return sendJson(res, { success: false, error: '页面不存在或已过期' });
  const paste = await store.readPaste(code);
  if (!paste) return sendJson(res, { success: false, error: '页面不存在或已过期' });

  const byOwner = !!(user && paste.userId && paste.userId === user.id);
  const byKey = !!key && keyEquals(key, paste.editKey);
  if (!byOwner && !byKey) return sendJson(res, { success: false, error: '无权修改该链接' });

  if (body.expiry === undefined || body.expiry === null || body.expiry === '') {
    return sendJson(res, { success: false, error: '请选择有效期' });
  }
  const expiry = normalizeExpiry(body.expiry);
  if (!expiry) return sendJson(res, { success: false, error: '有效期选项无效' });
  const tier = config.LINK_EXPIRY[expiry];

  try {
    const outcome = await store.withLock(async () => {
      const fresh = store.getPaste(code);
      if (!store.isAvailable(fresh)) return { unavailable: true };
      const now = Date.now();
      const updated = await store.updatePasteLocked(code, {
        expiry,
        expiresAt: tier.ms === null ? null : new Date(now + tier.ms).toISOString(),
        singleUse: !!tier.singleUse,
        consumedAt: null,
      });
      return { paste: updated };
    });
    if (outcome.unavailable) {
      return sendJson(res, { success: false, error: '页面不存在或已过期' });
    }
    return sendJson(res, {
      success: true,
      code,
      updatedAt: outcome.paste.updatedAt,
      ...publicPasteMeta(outcome.paste),
    });
  } catch (e) {
    console.error('[link-expiry] failed', e);
    return sendJson(res, { success: false, error: '操作失败，请重试' });
  }
}

/** 设置链接标签：登录所有者或持有 editKey 均可操作。 */
async function handleLinkTags(req, res, user) {
  if (rateLimited(req, 'link-tags', 120, 60 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const code = String(body.code || '');
  const key = String(req.headers['x-edit-key'] || body.key || '');
  if (!CODE_RE.test(code)) return sendJson(res, { success: false, error: '页面不存在或已过期' });
  if (!Array.isArray(body.tags)) {
    return sendJson(res, { success: false, error: '标签格式错误' });
  }
  const normalized = normalizeTags(body.tags);
  if (normalized.error) return sendJson(res, { success: false, error: normalized.error });
  const paste = await store.readPaste(code);
  if (!paste) return sendJson(res, { success: false, error: '页面不存在或已过期' });

  const byOwner = !!(user && paste.userId && paste.userId === user.id);
  const byKey = !!key && keyEquals(key, paste.editKey);
  if (!byOwner && !byKey) return sendJson(res, { success: false, error: '无权修改该链接' });

  try {
    const updated = await store.withLock(async () => {
      const fresh = store.getPaste(code);
      if (!store.isAvailable(fresh)) return null;
      return store.updatePasteLocked(code, { tags: normalized.tags });
    });
    if (!updated) return sendJson(res, { success: false, error: '页面不存在或已过期' });
    return sendJson(res, {
      success: true,
      code,
      tags: publicTags(updated.tags),
      updatedAt: updated.updatedAt,
    });
  } catch (e) {
    console.error('[link-tags] failed', e);
    return sendJson(res, { success: false, error: '操作失败，请重试' });
  }
}

/** 收藏/取消收藏：仅登录所有者可操作，收藏状态属于账号列表。 */
async function handleStar(req, res, user) {
  if (!user) return sendJson(res, { success: false, error: '未登录', needLogin: true });
  if (rateLimited(req, 'star', 600, 60 * 60 * 1000)) {
    return sendJson(res, { success: false, error: '操作太频繁，请稍后再试' });
  }
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return sendBodyError(res, req, e);
  }
  const code = String(body.code || '');
  if (!CODE_RE.test(code)) return sendJson(res, { success: false, error: '页面不存在或已过期' });
  if (typeof body.starred !== 'boolean') {
    return sendJson(res, { success: false, error: '收藏状态无效' });
  }
  const paste = await store.readPaste(code);
  if (!paste) return sendJson(res, { success: false, error: '页面不存在或已过期' });
  if (paste.userId !== user.id) return sendJson(res, { success: false, error: '无权收藏该页面' });

  try {
    const outcome = await store.withLock(async () => {
      const fresh = store.getPaste(code);
      if (!store.isAvailable(fresh) || fresh.userId !== user.id) return null;
      return store.updatePasteLocked(code, { starred: body.starred });
    });
    if (!outcome) return sendJson(res, { success: false, error: '页面不存在或已过期' });
    return sendJson(res, { success: true, code, starred: !!outcome.starred });
  } catch (e) {
    console.error('[star] failed', e);
    return sendJson(res, { success: false, error: '操作失败，请重试' });
  }
}

module.exports = {
  handleRegister,
  handleLogin,
  handleMe,
  handleChangePassword,
  handleLogoutAll,
  handleGenerateRecoveryCodes,
  handleRecover,
  handleDeleteAccount,
  handleMy,
  handleDelete,
  handleBatch,
  handleGenerate,
  handleGet,
  handleSave,
  handleRestore,
  handleRename,
  handleLinkPassword,
  handleLinkExpiry,
  handleLinkTags,
  handleStar,
};
