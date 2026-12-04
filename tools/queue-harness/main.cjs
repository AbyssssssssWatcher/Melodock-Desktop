/**
 * @file tools/queue-harness/main.cjs
 * @description 诊断用最小 Electron 壳：只加载 MeloDock 托管版 Folia 播放页（`?melo=player`），
 *   用于在 MD 渲染进程被其它改动频繁热重载的情况下，单独验证 F 侧队列链路。
 *
 * 运行：node_modules\electron\dist\electron.exe tools\queue-harness\main.cjs
 * 调试端口：9333（CDP /json/list）
 */

const path = require("node:path");
const { app, BrowserWindow } = require("electron");

app.commandLine.appendSwitch("remote-debugging-port", process.env.HARNESS_DEBUG_PORT || "9333");
app.commandLine.appendSwitch("disable-http-cache");

const PAGE_URL =
    process.env.HARNESS_FOLIA_URL ||
    "http://127.0.0.1:9863/index.html?melo=player&lang=zh-CN#player";

app.whenReady().then(() => {
    const win = new BrowserWindow({
        width: 1440,
        height: 900,
        show: true,
        backgroundColor: "#000000",
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    win.loadURL(PAGE_URL).catch((error) => {
        console.error("[harness] load failed", error);
    });
});

app.on("window-all-closed", () => app.quit());