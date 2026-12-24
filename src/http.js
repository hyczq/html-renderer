'use strict';

/**
 * HTTP 请求/响应工具：JSON、文本、HTML 输出与请求体读取。
 */

const zlib = require('node:zlib');
const { MAX_BODY, MAX_BYTES_LABEL, TRUST_PROXY } = require('./config');

const MIN_COMPRESS_BYTES = 1024;
const COMPRESSIBLE_TYPE = /^(?:text\/|application\/(?:json|javascript|xml|xhtml\+xml)|image\/svg\+xml)/i;

/** 解析 Accept-Encoding，仅接受显式 gzip（q=0 视为拒绝）。 */
function acceptsGzip(req) {
  const header = String(req.headers['accept-encoding'] || '').toLowerCase();
  if (!header.includes('gzip')) return false;
  const part = header
    .split(',')
    .map((s) => s.trim())
    .find((s) => s.startsWith('gzip'));
  if (!part) return false;
  const q = part.match(/q=([0-9.]+)/);
  return !q || Number(q[1]) > 0;
}

/** 统一写出响应体；文本类且超过阈值时按需 gzip（异步，避免阻塞事件循环）。 */
function sendBody(res, body, status, headers) {
  const req = res.req;
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const out = { ...headers };
  const type = out['Content-Type'] || '';
  const compressible = COMPRESSIBLE_TYPE.test(type);

  function write(payload) {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    out['Content-Length'] = payload.length;
    try {
      res.writeHead(status, out);
      res.end(payload);
    } catch {
      try {
        res.destroy();
      } catch {}
    }
  }

  if (compressible) {
    // 即使本次返回未压缩内容，也要让共享缓存按 Accept-Encoding 区分版本。
    out['Vary'] = out['Vary'] ? out['Vary'] + ', Accept-Encoding' : 'Accept-Encoding';
  }

  const shouldCompress =
    req && buf.length >= MIN_COMPRESS_BYTES && compressible && acceptsGzip(req);

  if (!shouldCompress) return write(buf);

  zlib.gzip(buf, { level: 6 }, (err, gz) => {
    if (!err && gz.length < buf.length) {
      out['Content-Encoding'] = 'gzip';
      return write(gz);
    }
    write(buf);
  });
}

function sendJson(res, obj, status = 200, extra = {}) {
  sendBody(res, JSON.stringify(obj), status, {
    'Content-Type': 'application/json;charset=UTF-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    ...extra,
  });
}

function sendText(res, text, status = 200, type = 'text/plain;charset=UTF-8') {
  sendBody(res, text, status, {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
  });
}

function sendHtml(res, html, extra = {}, status = 200) {
  sendBody(res, html, status, {
    'Content-Type': 'text/html;charset=UTF-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    ...extra,
  });
}

/** 空响应跳转；Location 必须由服务端配置生成，不能来自用户输入。 */
function sendRedirect(res, location, status = 302) {
  res.writeHead(status, {
    Location: location,
    'Cache-Control': 'no-store',
    'Content-Length': 0,
  });
  res.end();
}

/** 读取请求体，超过 limit 时抛出 code=TOO_LARGE。 */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'] || 0);
    if (declared && declared > limit) {
      req.pause();
      reject(Object.assign(new Error('body too large'), { code: 'TOO_LARGE' }));
      return;
    }
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        req.pause();
        reject(Object.assign(new Error('body too large'), { code: 'TOO_LARGE' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
    req.on('aborted', () => reject(Object.assign(new Error('request aborted'), { code: 'ABORTED' })));
  });
}

function sendBodyError(res, req, err) {
  sendJson(
    res,
    {
      success: false,
      error:
        err && err.code === 'TOO_LARGE' ? `内容过大，最大 ${MAX_BYTES_LABEL}` : '请求格式错误',
    },
    200,
    { Connection: 'close' }
  );
  setTimeout(() => {
    try {
      req.destroy();
    } catch {}
  }, 50);
}

async function readJson(req) {
  const buf = await readBody(req, MAX_BODY);
  if (!buf.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('invalid json'), { code: 'BAD_JSON' });
  }
  // API 请求体必须是对象；null / 数组 / 标量会让处理器按字段访问时抛错。
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('invalid json body'), { code: 'BAD_JSON' });
  }
  return parsed;
}

/** 读取 application/x-www-form-urlencoded 表单（链接解锁页使用）。 */
async function readForm(req, limit = 4096) {
  const buf = await readBody(req, limit);
  return new URLSearchParams(buf.toString('utf8'));
}

/** 代理场景下优先取 CF / XFF 首个地址，否则取 socket 地址。 */
function clientIp(req) {
  if (TRUST_PROXY) {
    const cf = req.headers['cf-connecting-ip'];
    if (cf) return String(cf).trim();
    const xff = req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim();
  }
  return req.socket.remoteAddress || '0.0.0.0';
}

/** 取当前请求对外呈现的协议；反向代理后依赖可信的 X-Forwarded-Proto。 */
function requestProtocol(req) {
  if (req.socket && req.socket.encrypted) return 'https:';
  if (TRUST_PROXY) {
    const proto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    if (proto === 'https') return 'https:';
  }
  return 'http:';
}

/** 有 Origin 时必须与 Host 同源，且协议一致（防御基础 CSRF）。 */
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const u = new URL(origin);
    return u.protocol === requestProtocol(req) && u.host === (req.headers.host || '');
  } catch {
    return false;
  }
}

module.exports = {
  sendBody,
  sendJson,
  sendText,
  sendHtml,
  sendRedirect,
  readBody,
  sendBodyError,
  readJson,
  readForm,
  clientIp,
  requestProtocol,
  sameOrigin,
};
