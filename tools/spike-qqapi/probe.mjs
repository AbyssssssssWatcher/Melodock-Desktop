/**
 * Spike 探针：验证 @yakult-green-tea/qq-music-api 能否作为「独立子进程」使用。
 *
 * 只做三件事：
 *   1. 起 Koa 服务（自选空闲端口）；
 *   2. GET /login/qr/key  拿二维码 key（只打印前 8 位）；
 *   3. GET /login/qr/create 拿二维码 dataURL（只打印长度，不打印内容）。
 *
 * 关键约束（读包源码得出，改代码前先看这里）：
 *   - 包的 `main = dist/src/app.js`，**require 即 listen**（导入副作用），
 *     端口取自 `process.env.PORT`，默认 3200，所以必须在 import 之前设置 PORT。
 *   - `NODE_ENV=test` / `JEST_WORKER_ID` 会让它不 listen 且导出 server=null，
 *     因此这里显式清掉这两个变量。
 *   - `CI=1` 可以阻止它自动打开 API Explorer（浏览器），子进程里必须设。
 *   - QR 相关路由均为 GET，`needsSecret` 只在 serverless 运行时才生效，本地 HTTP 无鉴权。
 */

import net from 'node:net';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

/** 候选端口：优先 19863，被占用则顺延。 */
const CANDIDATE_PORTS = [19863, 19864, 19865, 19866];

/** 二维码接口超时（毫秒）：上游要连 QQ 服务器，冷启动可能慢。 */
const HTTP_TIMEOUT_MS = 20000;

/** 探测端口是否可绑定；能绑就说明空闲。 */
function probePortFree(port) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => tester.close(() => resolve(true)));
    tester.listen(port, '127.0.0.1');
  });
}

/** 选第一个空闲端口；全部占用则抛错。 */
async function pickFreePort() {
  for (const port of CANDIDATE_PORTS) {
    // eslint-disable-next-line no-await-in-loop
    if (await probePortFree(port)) return port;
  }
  throw new Error(`没有空闲端口可用：${CANDIDATE_PORTS.join(', ')}`);
}

/** 带超时的简单 GET JSON，失败时把状态码与响应体前 200 字一起报出来。 */
async function getJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    const text = await res.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = { unparsed: text.slice(0, 200) };
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${url} -> ${JSON.stringify(body).slice(0, 200)}`);
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

/** 等 server 的 'listening'，绑不上时立刻失败（而不是永远挂着）。 */
function waitListening(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    const done = () => {
      server.off('error', onError);
      resolve();
    };
    if (server.listening) {
      done();
      return;
    }
    server.once('listening', done);
    // 兜底：10s 还没 listening 视为失败
    setTimeout(() => reject(new Error(`server 10s 内未监听端口 ${port}`)), 10000).unref();
  });
}

async function main() {
  // 1. 环境准备：必须在 import 之前
  const port = await pickFreePort();
  process.env.PORT = String(port);
  process.env.CI = '1'; // 阻止自动打开 API Explorer
  delete process.env.NODE_ENV; // 否则 isTestEnv=true → 不 listen
  delete process.env.JEST_WORKER_ID;

  const pkgPath = path.resolve(process.cwd(), 'node_modules/@yakult-green-tea/qq-music-api/dist/src/app.js');
  const startedAt = Date.now();

  // 兼容垫片：Node 18（= Electron 25 内置的 Node）没有 `globalThis.crypto`，
  // 包内 androidDevice.randomInt 直接调 `globalThis.crypto.getRandomValues` →
  // /login/qr/create 会以 502 + failureStage='mqtt-listener' 失败。
  // Node 19+ 自带，这里不覆盖；Node 18 补上 webcrypto 后实测可正常工作。
  if (!globalThis.crypto) {
    globalThis.crypto = (await import('node:crypto')).webcrypto;
    console.log(`[probe] crypto shim applied (node ${process.version} 无 globalThis.crypto)`);
  }

  // 2. 导入即启动（CJS 包，用 dynamic import 兼容 ESM 脚本）
  const mod = await import(pathToFileURL(pkgPath).href);
  const server = mod.server;
  if (!server) {
    throw new Error('导入后 server 为 null（说明进入了 test 运行时，未监听端口）');
  }
  await waitListening(server, port);
  const startupMs = Date.now() - startedAt;

  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`[probe] baseUrl = ${baseUrl}`);
  console.log(`[probe] startup = ${startupMs}ms`);
  console.log(`[probe] node = ${process.version}`);

  // 3. /login/qr/key
  const keyRes = await getJson(`${baseUrl}/login/qr/key`);
  const unikey = keyRes?.data?.unikey;
  if (!unikey) {
    throw new Error(`qr/key 未返回 unikey：${JSON.stringify(keyRes).slice(0, 200)}`);
  }
  console.log(`[probe] qr/key code=${keyRes.code} unikeyPrefix=${String(unikey).slice(0, 8)} len=${String(unikey).length}`);

  // 4. /login/qr/create
  const qrRes = await getJson(
    `${baseUrl}/login/qr/create?key=${encodeURIComponent(unikey)}`,
  );
  const qrimg = qrRes?.data?.qrimg;
  if (!qrimg) {
    throw new Error(`qr/create 未返回 qrimg：${JSON.stringify(qrRes).slice(0, 200)}`);
  }
  console.log(
    `[probe] qr/create code=${qrRes.code} dataUrlLen=${String(qrimg).length} prefix=${String(qrimg).slice(0, 22)}`,
  );

  // 5. 关闭服务
  await new Promise((resolve) => server.close(resolve));
  console.log('[probe] server closed, OK');

  // 6. 探针：server.close() 之后事件循环仍被占用（见下方 handles 输出）。
  //    原因：Node 19+ 的 http.globalAgent 默认 keepAlive=true，axios 的复用连接不会自己断开；
  //    子进程集成时必须显式 process.exit()（或由宿主 kill），否则进程挂住不退。
  server.closeAllConnections?.();
  await new Promise((resolve) => setTimeout(resolve, 300));
  const handles = process._getActiveHandles().map((h) => h?.constructor?.name ?? typeof h);
  console.log(`[probe] activeHandlesAfterClose = ${JSON.stringify(handles)}`);
  console.log('[probe] forceExit = true（子进程需由宿主显式结束）');
  process.exit(0);
}

main().catch((error) => {
  console.error('[probe][FAILED]', error?.stack ?? error);
  process.exitCode = 1;
  // 包本身导出的 server 是模块级变量，异常路径下无法优雅 close，直接退出进程
  setTimeout(() => process.exit(1), 200).unref();
});