'use strict';
const http = require('http');
const https = require('https');
const net = require('net');
const dns = require('dns');
const crypto = require('crypto');
const { WebSocketServer, createWebSocketStream } = require('ws');

// ---------- 配置：全部来自环境变量，不绑定任何平台 ----------
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0'; // 反代在前的场景可设为 127.0.0.1，只允许本机 Caddy/Nginx 访问
const PASSWORD = process.env.ACCESS_PASSWORD || '';
const MAX_GB_PER_MONTH = Number(process.env.MAX_GB_PER_MONTH || 50); // 出站流量月度上限
const RATE_PER_MIN = Number(process.env.RATE_PER_MIN || 600);        // 每 IP 每分钟请求数
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS || 30000);          // 建连/上游超时
const MAX_REWRITE_BYTES = Number(process.env.MAX_REWRITE_BYTES || 8 * 1024 * 1024);
const TLS_PORT = Number(process.env.TLS_PORT || 443);                // VLESS 分享链接里的端口，须与外部 TLS 入口一致
const MAX_URL_LEN = Number(process.env.MAX_URL_LEN || 8192);
const LIMIT_BYTES = MAX_GB_PER_MONTH * 1e9;
// COOKIE_SECURE: 留空=按请求实际协议自动判断；1=强制 Secure；0=不加密 Cookie（仅内网 HTTP 调试用）
const COOKIE_SECURE = String(process.env.COOKIE_SECURE || '').toLowerCase();
const SECURE_COOKIE_ENV = COOKIE_SECURE === '1' || COOKIE_SECURE === 'true' ? true
  : COOKIE_SECURE === '0' || COOKIE_SECURE === 'false' ? false : null;

const SECRET = crypto.createHash('sha256').update('px:' + PASSWORD).digest();
const COOKIE = 'px_auth';
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

// VLESS UUID 由密码派生（提到最前，避免"先用后定义"的顺序依赖）
const VLESS_UUID_BYTES = crypto.createHmac('sha256', SECRET).update('vless-uuid').digest().subarray(0, 16);
const VLESS_UUID = (() => {
  const h = Buffer.from(VLESS_UUID_BYTES).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
})();

const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const DROP_RES = new Set(['content-encoding', 'content-length', 'set-cookie', 'content-security-policy', 'content-security-policy-report-only',
  'x-frame-options', 'strict-transport-security', 'alt-svc', 'clear-site-data', 'cross-origin-opener-policy', 'cross-origin-embedder-policy', 'cross-origin-resource-policy']);

// 请求头剥离：逐跳头 + 客户端身份相关头 + 各类平台（含反代/CDN）注入的私有头
const DROP_REQ_EXACT = new Set(['host', 'accept-encoding', 'referer', 'via', 'forwarded', 'x-real-ip', 'x-client-ip',
  'x-cluster-client-ip', 'true-client-ip', 'fastly-client-ip', 'proxy-connection']);
const DROP_REQ_PREFIX = ['x-forwarded', 'x-railway', 'x-vercel', 'x-koyeb', 'x-render', 'x-netlify', 'x-cloudrun', 'x-appengine',
  'x-azure', 'x-envoy', 'x-heroku', 'x-amzn', 'x-amz-cf', 'x-fastly', 'x-github', 'x-nf-', 'x-do-', 'fly-', 'cf-'];
const dropReqHeader = l => DROP_REQ_EXACT.has(l) || DROP_REQ_PREFIX.some(p => l.startsWith(p));

// ---------- 用量与限流（进程内存，重启清零；只用于软保护，不是硬计费）----------
let egress = 0, month = new Date().getUTCMonth();
function overQuota() {
  const m = new Date().getUTCMonth();
  if (m !== month) { month = m; egress = 0; }
  return egress >= LIMIT_BYTES;
}
const spend = n => { egress += n; };

const hits = new Map();
function windowOf(key) {
  const now = Date.now(), e = hits.get(key);
  if (!e || now - e.t > 60000) { const r = { t: now, n: 1 }; hits.set(key, r); return r; }
  e.n++;
  return e;
}
const limited = (key, max = RATE_PER_MIN) => windowOf(key).n > max;
const count = key => { const e = hits.get(key); return e && Date.now() - e.t <= 60000 ? e.n : 0; };
const bump = key => windowOf(key).n;

setInterval(() => {
  const n = Date.now();
  for (const [k, v] of hits) if (n - v.t > 60000) hits.delete(k);
  if (hits.size > 100000) hits.clear(); // 兜底：被海量 IP 打时不让 Map 无限增长
}, 60000).unref();

const firstOf = v => String(v || '').split(',')[0].trim();
const clientIp = req => {
  const cf = req.headers['cf-connecting-ip'];
  if (cf) return firstOf(cf);
  const xff = req.headers['x-forwarded-for'];
  if (xff) return firstOf(xff);
  return String((req.socket && req.socket.remoteAddress) || '');
};
function isHttps(req) {
  const xf = firstOf(req.headers['x-forwarded-proto']).toLowerCase();
  if (xf) return xf === 'https' || xf === 'wss';
  return !!(req.socket && req.socket.encrypted);
}

// ---------- 认证 ----------
const sign = () => crypto.createHmac('sha256', SECRET).update('ok').digest('hex');
function eq(a, b) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); }
function getCookie(req, name) {
  for (const p of String(req.headers.cookie || '').split(';')) {
    const i = p.indexOf('=');
    if (i > 0 && p.slice(0, i).trim() === name) return p.slice(i + 1).trim();
  }
  return '';
}
const authed = req => !!PASSWORD && eq(getCookie(req, COOKIE), sign());

// ---------- SSRF 防护：在连接时校验 IP，防 DNS rebinding ----------
function isPrivate(ip) {
  ip = String(ip).toLowerCase().split('%')[0];
  if (net.isIPv4(ip)) {
    const [a, b, c] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && c === 0) ||
      (a === 198 && (b === 18 || b === 19)) || (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113);
  }
  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true;
    const m = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (m) return isPrivate(m[1]);
    const h = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (h) { const x = parseInt(h[1], 16), y = parseInt(h[2], 16); return isPrivate(`${x >> 8}.${x & 255}.${y >> 8}.${y & 255}`); }
    return /^(f[cd]|fe[89ab]|ff)/.test(ip) || ip.startsWith('2001:db8') || ip.startsWith('64:ff9b:') ||
      ip === '100::' || ip.startsWith('100::') || /^2001:0+:/.test(ip);
  }
  return true;
}
const forbid = () => Object.assign(new Error('forbidden target'), { code: 'EFORBIDDEN' });
// 只从解析结果里挑公网地址去连：即使域名为双栈且其中一条指向内网，也能正常出网，同时不会连到内网。
function safeLookup(host, opts, cb) {
  dns.lookup(host, { ...opts, all: true }, (err, addrs) => {
    if (err) return cb(err);
    const ok = addrs.filter(a => !isPrivate(a.address));
    if (!ok.length) return cb(forbid());
    if (opts && opts.all) return cb(null, ok);
    cb(null, ok[0].address, ok[0].family);
  });
}

// 复用连接，降低每次请求的握手开销
const agentHttp = new http.Agent({ keepAlive: true, maxSockets: 256 });
const agentHttps = new https.Agent({ keepAlive: true, maxSockets: 256 });

// ---------- 页面 ----------
const style = `<meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><style>body{font-family:system-ui,sans-serif;background:#0f1020;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0}main{width:min(640px,90vw)}p{color:#aab;line-height:1.6}input,button{font-size:16px;padding:12px;border-radius:8px;border:0;box-sizing:border-box}input{width:calc(100% - 108px)}button{width:96px;background:#7c5cff;color:#fff;cursor:pointer;margin-left:6px}</style>`;
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const home = `<!doctype html>${style}<title>反向代理</title><main><h1>反向代理</h1><p>输入要访问的网址，将通过本站服务器转发。</p>
<form id=f><input id=v placeholder="https://example.com" required><button>访问</button></form></main>
<script>document.getElementById('f').addEventListener('submit',function(e){e.preventDefault();var s=document.getElementById('v').value.trim();if(!/^https?:\\/\\//i.test(s))s='https://'+s;var u=new window.URL(s);location.href='/p/'+u.protocol.slice(0,-1)+'/'+u.host+u.pathname+u.search+u.hash})</script>`;
const loginPage = err => `<!doctype html>${style}<title>登录</title><main><h1>访问验证</h1>${err ? '<p style=color:#f88>密码错误</p>' : ''}
<form method=post action=/login><input type=password name=password placeholder="访问密码" autofocus required><button>进入</button></form></main>`;

// 注入页面：把 JS 发出的 fetch / XHR 根路径与绝对地址也走代理
const shim = `<script>(function(){var m=location.pathname.match(/^\\/p\\/(https?)\\/([^\\/]+)/);if(!m)return;var P='/p/'+m[1]+'/'+m[2];
function fx(u){try{if(typeof u!=='string')return u;if(u.indexOf('/p/')===0)return u;if(/^\\/(?!\\/)/.test(u))return P+u;
var a=new window.URL(u,m[1]+'://'+m[2]+'/');if(a.origin!==location.origin&&/^https?:$/.test(a.protocol))return'/p/'+a.protocol.slice(0,-1)+'/'+a.host+a.pathname+a.search+a.hash;}catch(e){}return u}
var f=window.fetch;window.fetch=function(i,o){if(typeof i==='string')i=fx(i);else if(i&&i.url){try{var n=fx(i.url);if(n!==i.url)i=new Request(n,i)}catch(e){}}return f.call(this,i,o)};
var x=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(a,u){arguments[1]=fx(String(u));return x.apply(this,arguments)}})()</script>`;

// ---------- 改写 ----------
const pu = (abs) => `/p/${abs.protocol.slice(0, -1)}/${abs.host}${abs.pathname}${abs.search}${abs.hash}`;
function toProxy(v, base) {
  const t = String(v).trim();
  if (!t || /^(#|data:|mailto:|tel:|javascript:|blob:|about:)/i.test(t)) return v;
  try { const a = new URL(t, base); return /^https?:$/.test(a.protocol) ? pu(a) : v; } catch { return v; }
}
const srcset = (v, base) => String(v).split(',').map(p => { const m = p.trim().match(/^(\S+)(\s+.*)?$/); return m ? toProxy(m[1], base) + (m[2] || '') : p; }).join(', ');
const css = (s, base) => s
  .replace(/url\(\s*("([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi, (_, q, d, s1, b) => `url("${toProxy(d ?? s1 ?? b ?? '', base)}")`)
  .replace(/@import\s+("([^"]*)"|'([^']*)')/gi, (_, q, d, s1) => `@import "${toProxy(d ?? s1 ?? '', base)}"`);
function html(s, base) {
  s = s.replace(/<meta[^>]+http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '')
    .replace(/\s(integrity|crossorigin)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\b(href|src|action|poster|formaction|data-src|data-href)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi, (_, n, q, d, s1, b) => `${n}="${toProxy(d ?? s1 ?? b ?? '', base)}"`)
    .replace(/\b(srcset|imagesrcset)\s*=\s*("([^"]*)"|'([^']*)')/gi, (_, n, q, d, s1) => `${n}="${srcset(d ?? s1 ?? '', base)}"`)
    .replace(/\bstyle\s*=\s*("([^"]*)"|'([^']*)')/gi, (_, q, d, s1) => `style="${css(d ?? s1 ?? '', base)}"`);
  return /<head[^>]*>/i.test(s) ? s.replace(/<head[^>]*>/i, m => m + shim) : shim + s;
}
function cookie(c, prefix) {
  const parts = c.split(';').map(s => s.trim()), out = [parts.shift()];
  let path = false;
  for (const p of parts) {
    const i = p.indexOf('='), n = (i < 0 ? p : p.slice(0, i)).toLowerCase(), v = i < 0 ? '' : p.slice(i + 1);
    if (n === 'domain' || n === 'secure') continue;
    if (n === 'path') { path = true; out.push('Path=' + prefix + (v === '/' || !v ? '' : v.startsWith('/') ? v : '/' + v)); continue; }
    out.push(p);
  }
  if (!path) out.push('Path=' + prefix);
  return out.join('; ');
}

// ---------- 上游请求 ----------
function upstream(target, req, headers) {
  return new Promise((resolve, reject) => {
    const secure = target.protocol === 'https:';
    const r = (secure ? https : http).request(target, {
      method: req.method, headers, lookup: safeLookup, timeout: TIMEOUT_MS,
      agent: secure ? agentHttps : agentHttp,
    }, resolve);
    r.on('timeout', () => r.destroy(new Error('upstream timeout')));
    r.on('error', reject);
    req.on('close', () => { if (!req.complete) r.destroy(); });
    if (['GET', 'HEAD'].includes(req.method)) r.end(); else req.pipe(r);
  });
}
function readBody(msg, limit) {
  return new Promise((resolve, reject) => {
    const bufs = []; let n = 0;
    msg.on('data', c => { n += c.length; if (n > limit) { msg.destroy(); reject(Object.assign(new Error('too large'), { code: 'ETOOLARGE' })); } else bufs.push(c); });
    msg.on('end', () => resolve(Buffer.concat(bufs)));
    msg.on('error', reject);
  });
}
const send = (res, code, type, body, extra = {}) => {
  res.writeHead(code, { 'content-type': type + '; charset=utf-8', 'x-content-type-options': 'nosniff', ...extra });
  res.end(body);
};

const server = http.createServer(async (req, res) => {
  const ip = clientIp(req);
  try {
    if (req.url === '/healthz') return res.end('ok');
    if (!PASSWORD) return send(res, 503, 'text/plain', '服务未配置 ACCESS_PASSWORD，已拒绝提供代理。');
    if (String(req.url).length > MAX_URL_LEN) return send(res, 414, 'text/plain', 'uri too long');
    if (limited(ip)) return send(res, 429, 'text/plain', 'too many requests');

    if (req.url === '/login') {
      if (req.method === 'POST') {
        if (limited('login:' + ip, 10)) return send(res, 429, 'text/plain', '尝试次数过多，请稍后再试');
        const body = (await readBody(req, 4096)).toString();
        const pw = new URLSearchParams(body).get('password') || '';
        if (eq(sha256(pw), sha256(PASSWORD))) {
          const secure = SECURE_COOKIE_ENV === null ? isHttps(req) : SECURE_COOKIE_ENV;
          return send(res, 302, 'text/plain', '', {
            location: '/',
            'set-cookie': `${COOKIE}=${sign()}; Path=/; HttpOnly${secure ? '; Secure' : ''}; SameSite=Lax; Max-Age=2592000`,
          });
        }
        bump('loginfail:' + ip);
        return send(res, 401, 'text/html', loginPage(true));
      }
      return send(res, 200, 'text/html', loginPage(false));
    }
    if (!authed(req)) return send(res, 401, 'text/html', loginPage(false));

    if (req.url === '/mobile') {
      const host = esc(firstOf(req.headers['x-forwarded-host'] || req.headers.host || ''));
      const link = esc(`vless://${VLESS_UUID}@${host}:${TLS_PORT}?encryption=none&security=tls&sni=${host}&type=ws&host=${host}&path=%2Fvless#proxy`);
      return send(res, 200, 'text/html', `<!doctype html>${style}<title>手机配置</title><main><h1>手机客户端配置</h1><p>在支持 VLESS 的代理 App 中选择“从剪贴板导入”或“扫码”，粘贴下面的链接：</p><textarea readonly rows=6 style="width:100%;font-size:14px;padding:8px;border-radius:8px" onclick="this.select()">${link}</textarea><p>手动填写：协议 VLESS，地址 ${host}，端口 ${TLS_PORT}，UUID ${VLESS_UUID}，加密 none，传输 ws，路径 /vless，TLS 开，SNI/Host ${host}。</p></main>`);
    }
    if (req.url === '/' || req.url.startsWith('/?')) return send(res, 200, 'text/html', home);
    const m = String(req.url).match(/^\/p\/(https?)\/([^/?#]+)(.*)$/);
    if (!m) return send(res, 404, 'text/plain', 'not found');
    let target;
    try { target = new URL(`${m[1]}://${m[2]}${m[3].startsWith('/') ? m[3] : '/' + m[3]}`); } catch { return send(res, 400, 'text/plain', 'bad url'); }
    if (!/^https?:$/.test(target.protocol)) return send(res, 400, 'text/plain', 'bad url');
    const h = target.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(h) && isPrivate(h)) return send(res, 403, 'text/plain', 'forbidden target');
    const prefix = `/p/${m[1]}/${target.host}`;
    if (overQuota()) return send(res, 503, 'text/plain', '本月流量额度已用完');

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const l = k.toLowerCase();
      if (HOP.has(l) || dropReqHeader(l)) continue;
      if (l === 'origin') { headers.origin = target.origin; continue; }
      if (l === 'cookie') { const c = v.split(';').filter(p => p.trim().split('=')[0] !== COOKIE).join(';').trim(); if (c) headers.cookie = c; continue; }
      headers[k] = v;
    }
    headers.host = target.host;
    headers['accept-encoding'] = 'identity';

    const up = await upstream(target, req, headers);
    const out = {};
    for (const [k, v] of Object.entries(up.headers)) if (!HOP.has(k) && !DROP_RES.has(k)) out[k] = v;
    if (out.location) { try { const u = new URL(out.location, target); if (/^https?:$/.test(u.protocol)) out.location = pu(u); } catch {} }
    if (up.headers['set-cookie']) out['set-cookie'] = up.headers['set-cookie'].map(c => cookie(c, prefix));

    const ct = String(out['content-type'] || '').toLowerCase();
    const len = Number(up.headers['content-length'] || 0);
    const utf8 = !/charset=(?!utf-?8)/.test(ct);
    const rewrite = req.method !== 'HEAD' && utf8 && /text\/(html|css)/.test(ct) && (!len || len <= MAX_REWRITE_BYTES);
    if (rewrite) {
      let t = (await readBody(up, MAX_REWRITE_BYTES)).toString('utf8');
      t = ct.includes('html') ? html(t, target) : css(t, target);
      const buf = Buffer.from(t);
      spend(buf.length);
      if (overQuota()) return send(res, 503, 'text/plain', '本月流量额度已用完');
      res.writeHead(up.statusCode, out);
      return res.end(buf);
    }
    res.writeHead(up.statusCode, out);
    up.on('data', c => {
      spend(c.length);
      // 超额后直接断链（而不是静默截断），让客户端明确看到传输失败
      if (overQuota()) { up.destroy(); res.destroy(); }
    });
    up.pipe(res);
    res.on('close', () => up.destroy());
  } catch (e) {
    if (res.headersSent) return res.destroy();
    if (e.code === 'EFORBIDDEN') return send(res, 403, 'text/plain', 'forbidden target');
    if (e.code === 'ETOOLARGE') return send(res, 413, 'text/plain', 'response too large');
    send(res, 502, 'text/plain', 'bad gateway: ' + e.message);
  }
});

// ---------- WebSocket：隧道 + VLESS ----------
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4 * 1024 * 1024, clientTracking: false });
function reject(socket, code, msg) {
  socket.end(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

// VLESS over WebSocket：给手机上的通用代理 App 用，加密由入口的 TLS 提供（平台域名或自建 Caddy）
function handleVless(req, socket, head, ip) {
  if (limited('vless:' + ip, 300)) return reject(socket, 429, 'Too Many Requests');
  if (count('fail:vless:' + ip) > 20) return reject(socket, 429, 'Too Many Requests');
  if (overQuota()) return reject(socket, 503, 'Quota Exceeded');
  wss.handleUpgrade(req, socket, head, ws => {
    let up = null, started = false, closed = false;
    const pauseWs = () => { try { if (ws._socket) ws._socket.pause(); } catch {} };
    const resumeWs = () => { try { if (ws._socket) ws._socket.resume(); } catch {} };
    const close = () => { if (closed) return; closed = true; try { up && up.destroy(); } catch {} try { ws.terminate(); } catch {} };
    ws.on('error', close);
    ws.on('close', close);
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]);
      if (started) {
        if (up && !up.destroyed) { if (!up.write(buf)) { pauseWs(); up.once('drain', resumeWs); } }
        return;
      }
      started = true;
      try {
        if (buf.length < 24 || buf[0] !== 0) return close();
        if (!crypto.timingSafeEqual(buf.subarray(1, 17), VLESS_UUID_BYTES)) { bump('fail:vless:' + ip); return close(); }
        let o = 17 + 1 + buf[17];
        if (buf[o] !== 1) return close(); // 仅 TCP
        const port = buf.readUInt16BE(o + 1); o += 3;
        const t = buf[o++]; let host;
        if (t === 1) { host = [...buf.subarray(o, o + 4)].join('.'); o += 4; }
        else if (t === 2) { const l = buf[o++]; host = buf.subarray(o, o + l).toString(); o += l; }
        else if (t === 3) { const g = []; for (let i = 0; i < 8; i++) g.push(buf.readUInt16BE(o + i * 2).toString(16)); host = g.join(':'); o += 16; }
        else return close();
        if (!host || !port) return close();
        if (net.isIP(host) && isPrivate(host)) return close();
        const first = buf.subarray(o);
        up = net.connect({ host, port, lookup: safeLookup, timeout: TIMEOUT_MS });
        up.once('error', close);
        up.once('timeout', () => up.destroy());
        up.once('connect', () => {
          up.setTimeout(300000, () => up.destroy());
          up.removeListener('error', close);
          up.on('error', close);
          if (first.length) up.write(first);
          let sentHeader = false;
          up.on('data', c => {
            spend(c.length);
            if (overQuota()) return up.destroy();
            if (ws.readyState !== 1) return;
            ws.send(sentHeader ? c : Buffer.concat([Buffer.from([0, 0]), c]));
            sentHeader = true;
            if (ws.bufferedAmount > 1 << 20) {
              up.pause();
              const t2 = setInterval(() => {
                if (ws.bufferedAmount < 1 << 18 || ws.readyState !== 1) { clearInterval(t2); up.resume(); }
              }, 20);
            }
          });
          up.on('close', close);
          // 无数据时也要先回 VLESS 响应头，客户端才会认为连接建立
          setTimeout(() => { if (!sentHeader && ws.readyState === 1) { ws.send(Buffer.from([0, 0])); sentHeader = true; } }, 50);
        });
      } catch { close(); }
    });
  });
}

// /tunnel?h=主机&p=端口，Authorization: Bearer <密码>，纯 TCP 双向转发
function handleTunnel(req, socket, head, ip, u) {
  if (limited('tun:' + ip, 120)) return reject(socket, 429, 'Too Many Requests');
  if (count('fail:tun:' + ip) > 20) return reject(socket, 429, 'Too Many Requests');
  const pw = String(req.headers.authorization || '').replace(/^Bearer /i, '');
  if (!eq(sha256(pw), sha256(PASSWORD))) { bump('fail:tun:' + ip); return reject(socket, 401, 'Unauthorized'); }
  hits.delete('fail:tun:' + ip);
  if (overQuota()) return reject(socket, 503, 'Quota Exceeded');
  const host = (u.searchParams.get('h') || '').replace(/^\[|\]$/g, ''), port = Number(u.searchParams.get('p'));
  if (!host || !(port > 0 && port < 65536)) return reject(socket, 400, 'Bad Request');
  if (net.isIP(host) && isPrivate(host)) return reject(socket, 403, 'Forbidden');
  const up = net.connect({ host, port, lookup: safeLookup, timeout: TIMEOUT_MS });
  up.once('error', e => reject(socket, e.code === 'EFORBIDDEN' ? 403 : 502, 'Bad Gateway'));
  up.once('timeout', () => up.destroy());
  up.once('connect', () => {
    up.setTimeout(300000, () => up.destroy());
    up.removeAllListeners('error');
    wss.handleUpgrade(req, socket, head, ws => {
      const duplex = createWebSocketStream(ws);
      up.on('data', c => {
        spend(c.length);
        if (overQuota()) up.destroy();
      });
      up.on('error', () => duplex.destroy());
      duplex.on('error', () => up.destroy());
      duplex.on('close', () => up.destroy());
      up.on('close', () => duplex.destroy());
      duplex.pipe(up);
      up.pipe(duplex);
    });
  });
}

server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  const ip = clientIp(req);
  if (!PASSWORD) return reject(socket, 503, 'Service Unavailable');
  let u;
  try { u = new URL(req.url, 'http://x'); } catch { return reject(socket, 400, 'Bad Request'); }
  if (u.pathname === '/vless') return handleVless(req, socket, head, ip);
  if (u.pathname !== '/tunnel') return reject(socket, 404, 'Not Found');
  handleTunnel(req, socket, head, ip, u);
});

server.on('error', e => { console.error('server error:', e.message); process.exitCode = 1; });
server.listen(PORT, HOST, () => console.log('listening', HOST + ':' + PORT, PASSWORD ? '' : '(ACCESS_PASSWORD not set: proxy disabled)'));

const shutdown = () => { try { server.close(); } catch {} setTimeout(() => process.exit(0), 2000); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
