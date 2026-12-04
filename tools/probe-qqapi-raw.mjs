/**
 * @file tools/probe-qqapi-raw.mjs
 * @description
 * 真机探针：用**宿主同一份已落盘凭证**（`%APPDATA%\MeloDock\qq-api\`）起一个
 * `resources/qq-api/index.cjs` 子进程，从 IPC `session-imported` 里拿到 token，
 * 再按 `x-qq-session` 直调上游路由，把返回体字段**原样**打出来。
 *
 * 用途（P4-修 bug ②：收藏歌单名变成数字）：
 * 确认 `/user/playlist` 的 `playlist[]` 条目到底把名字放在哪个 key
 * （`dissname` / `name` / `title` / `dirname` …），而不是靠猜。
 *
 * 用法：`node tools/probe-qqapi-raw.mjs [路由]`，默认 `/user/playlist?favoriteOffset=0`。
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const PORT = Number(process.env.PROBE_PORT ?? 19865);
const ROUTE = process.argv[2] ?? "/user/playlist?favoriteOffset=0";
const READY_TIMEOUT_MS = 30_000;

const projectRoot = path.resolve(import.meta.dirname, "..");
const resourceDir = path.join(projectRoot, "resources", "qq-api");
const entry = path.join(resourceDir, "index.cjs");
const electronExe = path.join(projectRoot, "node_modules", "electron", "dist", "electron.exe");
const userData = process.env.APPDATA ? path.join(process.env.APPDATA, "MeloDock") : "";
const authDir = userData ? path.join(userData, "qq-api") : "";
const authPath = authDir ? path.join(authDir, "auth-session.json") : "";
const secretPath = authDir ? path.join(authDir, "session-secret.txt") : "";
const devicePath = authDir ? path.join(authDir, "qq-device.json") : "";

for (const [label, file] of [
    ["子进程入口", entry],
    ["Electron", electronExe],
    ["登录态文件", authPath],
    ["会话密钥", secretPath],
]) {
    if (!existsSync(file)) {
        throw new Error(`缺少${label}：${file}`);
    }
}

const secret = readFileSync(secretPath, "utf8").trim();

const child = spawn(electronExe, [entry], {
    cwd: resourceDir,
    env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        MELO_QQ_API_PORT: String(PORT),
        MELO_QQ_AUTH_PATH: authPath,
        MELO_QQ_AUTH_SECRET: secret,
        MELO_QQ_DEVICE_STATE_PATH: devicePath,
        CI: "1",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
});

child.stdout.on("data", (chunk) => process.stdout.write(`[child] ${String(chunk)}`));
child.stderr.on("data", (chunk) => process.stdout.write(`[child] ${String(chunk)}`));

/** 等 ready + session-imported（token 只走 IPC，不落日志） */
const handshake = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${READY_TIMEOUT_MS}ms 内未完成握手`)), READY_TIMEOUT_MS);
    let token = "";
    let ready = false;
    child.on("message", (message) => {
        if (message?.type === "ready") {
            ready = true;
            if (token) {
                clearTimeout(timer);
                resolve({ port: message.port, token });
            }
        } else if (message?.type === "session-imported") {
            token = String(message.token ?? "");
            if (ready) {
                clearTimeout(timer);
                resolve({ port: message.port ?? PORT, token });
            }
        } else if (message?.type === "session-import-failed") {
            clearTimeout(timer);
            reject(new Error(`会话导入失败：${message.message}`));
        }
    });
    child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`子进程提前退出 code=${code}`));
    });
});

const main = async () => {
    const { port, token } = await handshake;
    console.log(`[probe] port=${port} tokenLen=${token.length}`);
    const url = `http://127.0.0.1:${port}${ROUTE}`;
    const response = await fetch(url, { headers: token ? { "x-qq-session": token } : {} });
    const text = await response.text();
    console.log(`[probe] GET ${ROUTE} → ${response.status}`);
    let body;
    try {
        body = JSON.parse(text);
    } catch {
        console.log(text.slice(0, 400));
        return;
    }

    const list = body?.playlist ?? body?.items ?? null;
    if (Array.isArray(list)) {
        console.log(`[probe] playlist.length=${list.length} top-level keys=${JSON.stringify(Object.keys(body))}`);
        list.slice(0, 5).forEach((item, index) => {
            console.log(`--- item[${index}] keys=${JSON.stringify(Object.keys(item))}`);
            console.log(
                JSON.stringify({
                    dissid: item.dissid,
                    tid: item.tid,
                    dirId: item.dirId,
                    dirid: item.dirid,
                    dissname: item.dissname,
                    name: item.name,
                    title: item.title,
                    dirname: item.dirname,
                    songcnt: item.songcnt,
                    logo: item.logo,
                    creator: item.creator?.nick,
                }),
            );
        });
    } else {
        console.log(JSON.stringify(body).slice(0, 2000));
    }
};

main()
    .catch((error) => {
        console.error("[probe][FAILED]", error?.stack ?? error);
        process.exitCode = 1;
    })
    .finally(() => {
        const pid = child.pid;
        try {
            child.send({ type: "stop" });
        } catch {
            // IPC 已断
        }
        setTimeout(() => {
            spawn("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true }).unref();
        }, 3000).unref();
    });