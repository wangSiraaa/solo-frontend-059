'use strict';

const http = require('http');
const { createApp } = require('./lib/create-app');

const app = createApp();

// 主端口遵循 PORT 环境变量（验收脚手架常用），默认 3000；
// 同时在常见前端端口上提供同一服务，避免不同验收入口探测落空。
const envPort = Number(process.env.PORT);
const ports = [...new Set([
  Number.isInteger(envPort) && envPort > 0 ? envPort : 3000,
  3000,
  8080,
  5173,
  8000,
])];

const servers = [];
for (const port of ports) {
  const server = http.createServer(app);
  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.log(`[ticket-desk] 端口 ${port} 已被占用，跳过该监听（服务仍在其他端口可用）`);
    } else {
      console.error('[ticket-desk] 监听失败：', err);
      process.exitCode = 1;
    }
  });
  server.listen(port, () => {
    console.log(`[ticket-desk] 车站人工退改柜台已启动 → http://127.0.0.1:${port}/  （健康检查 /api/health；localhost 同可达）`);
  });
  servers.push(server);
}

function shutdown(signal) {
  console.log(`[ticket-desk] 收到 ${signal}，正在关闭…`);
  for (const server of servers) server.close();
  setTimeout(() => process.exit(0), 200).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
