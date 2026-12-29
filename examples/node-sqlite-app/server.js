'use strict';

const fs = require('node:fs');
const http = require('node:http');
const { open } = require('./storage');

const store = open();
const socketPath = process.env.APP_SOCKET || '';
const listenPort = Number.parseInt(process.env.PORT || '3000', 10);

const server = http.createServer((request, response) => {
  const requestUrl = new URL(request.url || '/', 'http://localhost');
  if (requestUrl.pathname === '/health') {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ status: 'ok' }));
    return;
  }
  if (requestUrl.pathname === '/') {
    const state = store.load();
    response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(state));
    return;
  }
  response.writeHead(404, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ error: 'Not Found' }));
});

function shutdown() {
  server.close(() => {
    store.close();
    if (socketPath && fs.existsSync(socketPath)) {
      fs.unlinkSync(socketPath);
    }
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

if (socketPath) {
  if (fs.existsSync(socketPath)) {
    fs.unlinkSync(socketPath);
  }
  server.listen(socketPath, () => {
    fs.chmodSync(socketPath, 0o660);
  });
} else {
  server.listen(listenPort, '127.0.0.1');
}
