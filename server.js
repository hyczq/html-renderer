'use strict';

/**
 * HTML 渲染器（自托管版）
 * 纯 Node.js 标准库实现，无第三方运行时依赖。
 *
 * 启动：node server.js
 * 配置见 README.md / .env.example。
 */

const config = require('./src/config');
const { init } = require('./src/bootstrap');
const { createServer } = require('./src/app');
const store = require('./src/store');

async function main() {
  await init();
  if (config.PREVIEW_ORIGIN) {
    console.log(
      `[security] preview isolated at ${config.PREVIEW_ORIGIN}` +
        (config.PREVIEW_SANDBOX ? ' (CSP sandbox enabled)' : '')
    );
  } else {
    console.log(
      '[security] PREVIEW_ORIGIN not set; preview pages run with CSP sandbox. ' +
        'Set PREVIEW_ORIGIN to a separate domain for full origin isolation.'
    );
  }
  const server = createServer();

  server.listen(config.PORT, config.HOST, () => {
    console.log(
      `[server] listening on http://${config.HOST}:${config.PORT}, data=${config.DATA_DIR}`
    );
  });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      console.log('[server] shutting down', sig);
      // 先发起一次 flush，避免空闲 keep-alive 连接延迟 close 回调时丢失计数。
      store.flushPendingViews().catch(() => {});
      server.close(() => {
        store
          .flushPendingViews()
          .catch(() => {})
          .finally(() => process.exit(0));
      });
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
      // 硬超时不能等待 flush，否则写锁或磁盘卡住时进程可能永远不退出。
      setTimeout(() => process.exit(0), 5000).unref();
    });
  }
}

main().catch((e) => {
  console.error('[server] fatal', e);
  process.exit(1);
});
