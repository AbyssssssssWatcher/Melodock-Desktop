# Spike 结论：`@yakult-green-tea/qq-music-api@3.3.6` 能否作为独立子进程使用

- 日期：2026-11-17
- 环境：Windows 11 / Node **v24.18.0**（另用 `npx node@18.20.8` 做兼容对照）/ npm 11.16.0
- 验证范围：**只验证「服务能起 + 二维码能生成」**，未扫码登录（无账号）

## 1. 安装结果

| 项 | 值 |
| --- | --- |
| 目录 | `mf-desktop/tools/spike-qqapi/`（独立 `package.json` + `package-lock.json`） |
| 命令 | `npm i @yakult-green-tea/qq-music-api@3.3.6 --no-audit --no-fund` |
| 耗时 | **22.8s**（`added 105 packages in 22s`） |
| 体积 | 全目录 **12.8MB**（其中 `node_modules` 12.8MB，包本体 1.79MB） |
| native / 编译 | **无**：无 `.node`、无 `binding.gyp`、依赖树内无 `install`/`postinstall` 脚本 |
| 对宿主影响 | `mf-desktop/package.json` / `package-lock.json` **未被修改**（mtime 仍为 2026-11-15，搜 `qq-music-api` 命中 0） |
| 警告 | `koa-router@7.4.0` deprecated（上游自己的依赖，不影响使用） |

## 2. 启动方式（关键：import 即 listen）

```js
process.env.PORT = '19863';        // 必须在 import 之前（config 在 require 时读并冻结）
process.env.CI = '1';              // 阻止自动打开 API Explorer
delete process.env.NODE_ENV;       // NODE_ENV=test → 不 listen，server 导出为 null
const mod = await import('.../node_modules/@yakult-green-tea/qq-music-api/dist/src/app.js');
await new Promise((r) => mod.server.once('listening', r));  // mod.server = http.Server
```

- `main = dist/src/app.js`，**没有 `createApp()`**；`require` 的副作用就是 `app.listen(port)`。
- 导出三个东西：`default`（Koa app）、`server`（`http.Server | null`）、`configureAuthSessionRepository`（宿主注入凭证持久化）。
- 端口只由 `PORT` 决定（默认 3200）；无需传配置对象、无需存储目录。
- 实测 base URL `http://127.0.0.1:19863`，**冷启动 386–478ms**，全程无报错。
- 登录态默认只在内存里（日志 `auth-session.ready { kind: 'memory' }`）→ 重启即丢。设 `QQ_AUTH_SESSION_PATH` + `QQ_SESSION_SECRET` 后实测变为 `kind: 'file'`（AES 加密落盘）；设备指纹默认写 `<cwd>/.auth-state/qq-device.json`，可用 `QQ_AUTH_STATE_PATH` 改。

## 3. 二维码结果

| 调用 | 结果 |
| --- | --- |
| `GET /login/qr/key` | 200，`data.unikey` 48 字符；前缀依次 `c24fa52b` / `dc90bfaa` / `8f3bfced` / `42e94285` / `e3e72105` / `bed40785` |
| `GET /login/qr/create?key=<unikey>` | 200，`data.qrimg` 为 `data:image/png;base64,...`，长度 **586–598 字符** |
| 登录通道 | Node 运行时默认 `channel=qq`（MQTT 通道），无需 relay |

连续 6 次运行全部通过（Node 24 × 4、Node 18 × 2），QR 均真实由上游生成（日志 `qq-auth.qr-created`）。

## 4. 遇到的问题

**① Node 18 会失败（可绕过）** — Electron 25 内置 Node 18：

```
[probe][FAILED] HTTP 502 /login/qr/create -> {"code":502,"message":"Unable to create QR login",
  "retryAfterMs":15000,"failureStage":"mqtt-listener","failureReason":"unexpected-error"}
TypeError: Cannot read properties of undefined (reading 'getRandomValues')
    at randomInt (...@yakult-green-tea/qq-music-api/dist/src/services/auth/androidDevice.js:122:35)
    at randomDigits (.../androidDevice.js:133:18)
    at connectMqtt (.../services/auth/mqtt.js:303:102)
```

根因：Node 19+ 才有 `globalThis.crypto`，包内 `androidDevice.randomInt` 直接依赖它。**属「② 需要特定 Node 版本」**。
绕过（实测有效，Node 18 也 200）：import 包之前补一行 `globalThis.crypto = require('node:crypto').webcrypto`。

**② `server.close()` 后进程不退出** — 日志 `activeHandlesAfterClose = ["Socket","Socket","TLSSocket"]`（Node 19+ `http.globalAgent` 默认 keepAlive，axios 连接不复用即不释放）。子进程必须 `process.exit()` 或由宿主 `kill()`。

**③ 其他**：`engines: node >= 20`；安装时机器级 `NODE_TLS_REJECT_UNAUTHORIZED=0` 会被子进程继承（不安全，建议 spawn 时显式删除）。

**④ 数据面覆盖（读 manifest，共 93 条路由）**：收藏歌单 `/user/playlist`、专辑 `/user/albums`、日推 `/user/daily-songs`、FM `/user/personal-fm`、猜你喜欢 `/user/guess-you-like`、推荐歌单 `/recommend/playlists`、榜单 `/recommend/toplists`、相似 `/song/similar` 全部具备；**缺「最近播放」专用端点**（只有 `/user/listening-rank`、`/user/daily-songs/history`）。

## 5. 结论

**可直接作为独立子进程使用：需条件（是）**

1. 运行它的 Node 必须 **≥ 20**；若沿用 Electron 25 的 Node 18（`ELECTRON_RUN_AS_NODE`），必须加 `globalThis.crypto = require('node:crypto').webcrypto` 垫片，否则扫码登录链路 100% 失败；
2. 退出要显式 `kill` / `process.exit`，不能只 `close()`；
3. 想保留登录态必须传 `QQ_AUTH_SESSION_PATH` + `QQ_SESSION_SECRET`，并把 `cwd`（或 `QQ_AUTH_STATE_PATH`）指到用户数据目录；
4. 端口用 `PORT` 环境变量指定，建议像本次一样先探测空闲端口再 spawn。

## 6. Spike 目录（清理用）

`D:\AI\Code\music-free\mf-desktop\tools\spike-qqapi\`（含 `node_modules` 12.8MB、`.auth-state/`、`probe-run-*.log`、`diag-mqtt*.mjs`），整目录可直接删除，不影响主工程。