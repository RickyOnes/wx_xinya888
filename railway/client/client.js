#!/usr/bin/env node
'use strict';
// 本地 SOCKS5 客户端：把本机流量经 WebSocket(wss) 隧道发到远端服务器出口。
// 用法: SERVER=wss://你的域名 PASSWORD=你的密码 node client.js [本地端口，默认1080]
const net = require('net');
const WebSocket = require('ws');
const { createWebSocketStream } = WebSocket;

const SERVER = (process.env.SERVER || process.argv[3] || '').replace(/\/$/, '').replace(/^http/, 'ws');
const PASSWORD = process.env.PASSWORD || '';
const PORT = Number(process.argv[2] || process.env.LOCAL_PORT || 1080);
if (!SERVER || !PASSWORD) { console.error('需要环境变量 SERVER 和 PASSWORD'); process.exit(1); }

net.createServer(client => {
  client.on('error', () => {});
  let buf = Buffer.alloc(0), state = 0;
  const onData = chunk => {
    buf = Buffer.concat([buf, chunk]);
    if (state === 0) { // 问候
      if (buf.length < 2) return;
      const n = buf[1];
      if (buf.length < 2 + n) return;
      if (buf[0] !== 5 || ![...buf.slice(2, 2 + n)].includes(0)) { client.end(Buffer.from([5, 0xff])); return; }
      client.write(Buffer.from([5, 0])); buf = buf.slice(2 + n); state = 1;
    }
    if (state === 1) { // 请求
      if (buf.length < 5) return;
      if (buf[1] !== 1) { client.end(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0])); return; } // 仅 CONNECT
      let host, off;
      if (buf[3] === 1) { if (buf.length < 10) return; host = [...buf.slice(4, 8)].join('.'); off = 8; }
      else if (buf[3] === 3) { const l = buf[4]; if (buf.length < 7 + l) return; host = buf.slice(5, 5 + l).toString(); off = 5 + l; }
      else if (buf[3] === 4) { if (buf.length < 22) return; const g = []; for (let i = 0; i < 8; i++) g.push(buf.readUInt16BE(4 + i * 2).toString(16)); host = g.join(':'); off = 20; }
      else { client.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
      const port = buf.readUInt16BE(off), rest = buf.slice(off + 2);
      state = 2; client.removeListener('data', onData); client.pause();
      const ws = new WebSocket(`${SERVER}/tunnel?h=${encodeURIComponent(host)}&p=${port}`, { headers: { authorization: 'Bearer ' + PASSWORD } });
      const fail = code => { try { client.end(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0])); } catch {} ws.terminate(); };
      ws.on('unexpected-response', (_, r) => { console.error(`${host}:${port} -> HTTP ${r.statusCode}${r.statusCode === 401 ? ' (密码错误)' : ''}`); fail(r.statusCode === 403 ? 2 : 5); });
      ws.on('error', () => fail(1));
      ws.on('open', () => {
        client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        const d = createWebSocketStream(ws);
        d.on('error', () => client.destroy()); client.on('close', () => d.destroy()); d.on('close', () => client.destroy());
        if (rest.length) d.write(rest);
        client.pipe(d); d.pipe(client); client.resume();
      });
    }
  };
  client.on('data', onData);
}).listen(PORT, '127.0.0.1', () => console.log(`SOCKS5 已监听 127.0.0.1:${PORT} -> ${SERVER}`));
