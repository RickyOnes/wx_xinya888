# 使用说明

服务地址：`https://你的域名`（下文用 `你的域名` 指代）
两种方式用的是同一个密码，即服务端环境变量 `ACCESS_PASSWORD`（下文写作"你的密码"）。

> 已移除原第 3 种通道（3128 端口的明文 HTTP/CONNECT 代理）：它要求平台额外提供 TCP 端口，且密码与域名明文传输，风险高于收益。

## 1. 网页代理（最简单，不用装任何东西）

适合偶尔打开某个网页。

1. 浏览器打开 `https://你的域名`
2. 在登录页输入你的密码。登录后 30 天内不用再输。
3. 在首页输入框填网址，例如 `https://example.com`，点"访问"。
4. 也可以直接拼网址：`https://你的域名/p/https/example.com/路径`

局限：
- 复杂网站（重度 JavaScript、登录风控、WebSocket）可能显示不全。
- 只对从这个页面点进去的网页有效。
- 开了 Cloudflare 人机验证的站点打不开。

## 2. WebSocket 隧道 + 本地客户端（加密，推荐长期用）

本机跑一个小程序，开出本地 SOCKS5 代理，流量通过 wss（加密）发到 Railway。

1. 本机安装 Node.js（nodejs.org，选 LTS）。
2. 下载本仓库代码，进入 `client` 文件夹。
3. 在 cmd 里运行：

```bat
npm install
set SERVER=wss://你的域名
set PASSWORD=你的密码
node client.js 1080
```

看到 `SOCKS5 已监听 127.0.0.1:1080` 后保持这个窗口不关。

4. 另开一个 cmd 测试：

```bat
curl --socks5-hostname 127.0.0.1:1080 https://ifconfig.me
```

显示的应该是 Railway 机房的 IP，不是你自己的。

5. 浏览器使用：安装 SwitchyOmega 扩展，新建情景，协议选 SOCKS5，服务器填 `127.0.0.1`，端口填 `1080`。
   Firefox 可以直接在网络设置里填 SOCKS5 主机和端口，并勾选"代理 DNS 查询"。

注意：只对设置了这个代理的软件有效，不是全局 VPN。Windows 系统代理对 SOCKS5 支持差，不建议用系统设置。只代理 TCP，不支持 UDP。

### 测速

先启动客户端，再运行下面的命令，把结果和不走代理时的时间对比：

```bat
curl --socks5-hostname 127.0.0.1:1080 -o NUL -s -w "%{time_total}s\n" https://chatgpt.com
```

## 怎么选

- 偶尔看个网页：第 1 种。
- 长期使用，要安全：第 2 种。手机端用文末的 VLESS（同样是 wss 加密）。

## 费用与限制

两条通道共用每月流量上限（`MAX_GB_PER_MONTH`，默认 50GB）和每个 IP 的速率限制。流量按云厂商出站价计费（Railway 为 $0.05/GB，普通 VPS 多含在月费里）。
速度主要取决于服务器所在区域。

---

# 费用、部署与账户说明

以下数字按官方价格估算，实际用量请看 Railway 项目的 Settings → Usage。

## 收费组成

本项目只有一个服务，没有数据库，按用量计费：

- 出站流量：$0.05/GB，是最大的一项，因为所有代理流量都从服务器出去。
- 内存：$10/GB/月，按分钟计。Node 程序约占几十 MB，估计每月不到 $1。
- CPU：$20/vCPU/月，按分钟计。转发流量很轻，估计只有几十美分。
- 构建、TCP Proxy、`up.railway.app` 域名：不单独收费。
- 订阅费：Free 套餐 $0，Hobby 套餐 $5/月且含 $5 用量，Pro 套餐 $20/月且含 $20 用量。

每月流量上限默认 50GB（`MAX_GB_PER_MONTH`），约 $2.5 出站费用。这个计数存在内存里，服务重启后清零，不是硬性保险。

## 当前部署方式

代码与平台无关，任何能跑 Docker 或 Node 20+ 的地方都行。唯一硬性要求：**一个常驻进程 + WebSocket 长连接 + 外部 TLS**。

1. 启动命令 `node server.js`，健康检查路径 `/healthz`，进程内只监听一个 HTTP 端口（默认 8080）。
2. 环境变量：
   - `ACCESS_PASSWORD`（必填，不填则拒绝一切代理请求）
   - `PORT`（默认 8080）、`HOST`（默认 0.0.0.0；前面挂 Caddy/Nginx 时可设 127.0.0.1 只允许本机访问）
   - `TLS_PORT`（默认 443，只用于 `/mobile` 生成的 VLESS 分享链接，须与外部 TLS 入口一致）
   - `MAX_GB_PER_MONTH`（默认 50）、`RATE_PER_MIN`（默认 600）、`TIMEOUT_MS`（默认 30000）
   - `COOKIE_SECURE`：留空=按请求协议自动判断；`1`=强制 Secure；`0`=不加密（仅内网 HTTP 调试）
3. 仓库自带 `Dockerfile`：`docker build -t proxy . && docker run -e ACCESS_PASSWORD=你的密码 -p 8080:8080 proxy`

## 在其他 VPS 上部署

以 Ubuntu 为例，先装好 Node.js 20 以上版本：

```bash
git clone https://github.com/RickyOne-xinya/reverse-proxy-site.git
cd reverse-proxy-site && npm install
ACCESS_PASSWORD=你的密码 PORT=8080 node server.js
```

- 长期运行建议用 systemd 或 pm2 托管。
- 防火墙只需放行 80/tcp（Caddy 申请证书）和 443/tcp，8080 不必对外。
- 本地客户端的 `SERVER` 必须是 `wss://` 加密地址：给 VPS 配一个域名，用 Caddy 反代 8080 端口，Caddyfile 一行即可，Caddy 会自动申请证书：

```
你的域名 { reverse_proxy localhost:8080 }
```

- 这样 `/vless` 也在同一域名 443 下，`TLS_PORT` 保持默认 443 即可。
- VPS 不受 PaaS 服务条款限制，还可以部署 WireGuard（如 wg-access-server），能用 UDP，是真正的 VPN。

## 账户时长与免费额度

- 新账户有 30 天试用，一次性送 $5，30 天或花完后试用结束。
- 试用结束后可以切到 Free 套餐：每月送 $5 用量，不用绑信用卡。这不是只能用 30 天。
- 但 $5 每月重置、不累计，花完服务会停到下个月，不会自动扣费。
- Free 套餐的 $5 里 CPU、内存和流量共用，按官方说法纯流量大约 100GB，实际会更少。

Free 套餐对本项目的影响：

- 服务会休眠：5 到 10 分钟没有出站流量就睡，下次请求再唤醒，首次访问会慢几秒。
- 不能选区域，当前的新加坡设置可能失效，由 Railway 自己选。
- 要一直在线并固定区域，需要 Hobby（$5/月，含 $5 用量）。

## 关闭开发虚拟机（省钱）

用来写代码的云端开发机是一台虚拟机，醒着时按虚拟机费率计费（内存 $50/GB/月、CPU $50/vCPU/月），与已部署的服务分开计费。

- 5 分钟内没有 SSH 连接、网络流量很少、且没有编码 Agent 在工作时，它会自动休眠，休眠后停止计费，文件保留。
- 想立刻关掉：在本机装 Railway CLI 后运行 `railway ca sleep <agent名称>`。
- 休眠只会停掉开发机，已部署在 Railway 上的服务不受影响。
- 不要删除 agent，删除会同时删除它的磁盘；代码都在 GitHub 上，但未提交的修改会丢失。

---

# 手机使用（VLESS over WebSocket）

服务端内置 `/vless` 入口，走入口域名的 443 端口，由 TLS 加密，兼容 v2rayNG、NekoBox、Clash Meta 等支持 VLESS 的通用代理 App。UUID 由 `ACCESS_PASSWORD` 派生，不需要另设变量；分享链接里的端口由 `TLS_PORT`（默认 443）决定。

1. 手机浏览器打开 `https://你的域名/mobile`，输入密码登录。
2. 页面会显示一条 `vless://...` 链接和手动填写的参数。
3. 在代理 App 里选择"从剪贴板导入"并粘贴链接；手动填写时：协议 VLESS，端口 443，加密 none，传输 ws，路径 `/vless`，TLS 开，SNI 和 Host 填域名。
4. 启动 App 里的连接。

只支持 TCP，不支持 UDP。
