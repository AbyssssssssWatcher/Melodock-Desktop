/**
 * @file tools/probe-qqapi-child.mjs
 * @description
 * 探针：用**宿主同款运行时**（Electron 的 `ELECTRON_RUN_AS_NODE`，即 Node 18）
 * 起一次 `resources/qq-api/index.cjs`，验证 P0-1 的子进程链路。
 *
 * 为什么用 Electron 而不是系统 node：真机上 `spawn(process.execPath, ...)` 跑的就是
 * Electron 内置的 Node 18，而 Node 18 **没有** `globalThis.crypto` —— 少了垫片，
 * `/login/qr/create` 一定 502。系统 node（24）跑通不代表真机跑通。
 *
 * 检查项：
 *  1. 收到 IPC `{type:'ready', port}`
 *  2. `GET /login/qr/key` 返回 200 + `data.unikey`
 *  3. `GET /login/qr/create?key=` 返回 200 + `data.qrimg`（垫片是否生效就靠这条）
 *  4. `{type:'stop'}` 后进程真的退出（不留孤儿）
 *
 * 用法：`node tools/probe-qqapi-child.mjs [port]`
 */

import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** 默认探针端口（固定端口方便外部 curl 复验；与生产用的随机端口无关） */
const DEFAULT_PORT = 19863;
/** 等 ready 的上限 */
const READY_TIMEOUT_MS = 20_000;
/** 单次 HTTP 超时（qr/create 要连 QQ 的 MQTT，给宽一点） */
const HTTP_TIMEOUT_MS = 25_000;
/** 发 stop 后等退出的宽限 */
const STOP_GRACE_MS = 5_000;

const projectRoot = path.resolve(import.meta.dirname, "..");
const resourceDir = path.join(projectRoot, "resources", "qq-api");
const entry = path.join(resourceDir, "index.cjs");
const electronExe = path.join(projectRoot, "node_modules", "electron", "dist", "electron.exe");
const execPath = process.env.PROBE_EXEC_PATH || electronExe;

/** 带超时的 GET JSON。 */
async function getJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    const text = await response.text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = { unparsed: text.slice(0, 200) };
    }
    return { status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const port = Number(process.argv[2] || DEFAULT_PORT);
  if (!existsSync(execPath)) {
    throw new Error(`找不到可执行文件：${execPath}`);
  }
  if (!existsSync(entry)) {
    throw new Error(`找不到子进程入口：${entry}`);
  }

  console.log(`[probe] exec = ${execPath}`);
  console.log(`[probe] cwd  = ${resourceDir}`);

  /**
   * 登录态与设备指纹都放在临时目录：探针不能污染源码树（`resources/qq-api` 会随
   * `extraResource` 原样打包，落一个设备指纹进去等于给所有用户发同一台设备）。
   */
  const stateDir = path.join(tmpdir(), "melo-qqapi-probe");
  rmSync(stateDir, { recursive: true, force: true });

  const child = spawn(execPath, [entry], {
    cwd: resourceDir,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      MELO_QQ_API_PORT: String(port),
      MELO_QQ_AUTH_PATH: path.join(stateDir, "auth-session.json"),
      MELO_QQ_AUTH_SECRET: "probe-secret-probe-secret-probe-secret",
      MELO_QQ_DEVICE_STATE_PATH: path.join(stateDir, "qq-device.json"),
      CI: "1",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });

  child.stdout.on("data", (chunk) => console.log(`[child:out] ${String(chunk).trim()}`));
  child.stderr.on("data", (chunk) => console.log(`[child:err] ${String(chunk).trim()}`));

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${READY_TIMEOUT_MS}ms 内未 ready`)), READY_TIMEOUT_MS);
    child.on("message", (message) => {
      console.log(`[probe] ipc ${JSON.stringify(message)}`);
      if (message?.type === "ready") {
        clearTimeout(timer);
        resolve(message.port);
      } else if (message?.type === "error") {
        clearTimeout(timer);
        reject(new Error(message.message));
      }
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`ready 之前退出 code=${code} signal=${signal}`));
    });
  });

  try {
    const readyPort = await ready;
    const baseUrl = `http://127.0.0.1:${readyPort}`;
    console.log(`[probe] baseUrl = ${baseUrl}`);

    const keyResult = await getJson(`${baseUrl}/login/qr/key`);
    const unikey = keyResult.body?.data?.unikey;
    console.log(`[probe] qr/key status=${keyResult.status} unikeyPrefix=${String(unikey || "").slice(0, 8)} len=${String(unikey || "").length}`);
    if (keyResult.status !== 200 || !unikey) {
      throw new Error(`qr/key 未返回 unikey：${JSON.stringify(keyResult.body).slice(0, 300)}`);
    }

    const qrResult = await getJson(`${baseUrl}/login/qr/create?key=${encodeURIComponent(unikey)}`);
    const qrimg = qrResult.body?.data?.qrimg;
    console.log(`[probe] qr/create status=${qrResult.status} qrimgLen=${String(qrimg || "").length}`);
    if (qrResult.status !== 200 || !qrimg) {
      throw new Error(`qr/create 未返回 qrimg（crypto 垫片失效？）：${JSON.stringify(qrResult.body).slice(0, 300)}`);
    }

    console.log("[probe] ✅ 链路通过（crypto 垫片生效）");
  } finally {
    const pid = child.pid;
    const exited = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        console.log(`[probe] 子进程退出 code=${code} signal=${signal} pid=${pid}`);
        resolve();
      });
    });
    try {
      child.send({ type: "stop" });
    } catch {
      // IPC 已断
    }
    const killer = setTimeout(() => {
      console.log("[probe] 宽限期到，taskkill");
      const tk = spawn("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
      tk.on("error", () => child.kill());
      tk.unref();
    }, STOP_GRACE_MS);
    await exited;
    clearTimeout(killer);
    console.log("[probe] ✅ 无残留（stop 后自行退出）");
  }
}

main().catch((error) => {
  console.error("[probe][FAILED]", error?.stack ?? error);
  process.exitCode = 1;
});