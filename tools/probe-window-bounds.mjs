#!/usr/bin/env node
/**
 * @file tools/probe-window-bounds.mjs
 * @description 量主窗口「原生 bounds / 内容区 bounds」是否一致。
 *
 * 目的：排查「拖拽调整大小时，边框边界比显示内容大一圈」。
 *
 * 做法：
 *  1. 通过 CDP 找到主窗口 target，用 `Browser.getWindowForTarget` 拿**系统级**窗口 bounds
 *     （left/top/width/height，单位是 DIP）；
 *  2. 在渲染进程里读 `window.innerWidth/innerHeight`、`outerWidth/outerHeight`、
 *     `screenX/screenY` 与 `devicePixelRatio`；
 *  3. 打印差值 —— 差值为 0 说明窗口矩形与内容矩形完全重合；不为 0 就是那圈"多出来的边框"。
 *
 * 用法：
 *   node tools/probe-window-bounds.mjs [--port 9222] [--match main_window] [--json out.json]
 */

import fs from "node:fs";
import process from "node:process";
import { WebSocket } from "ws";

const args = process.argv.slice(2);
const argOf = (name, fallback = "") => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};

const PORT = Number(argOf("--port", "9222"));
const MATCH = argOf("--match", "main_window");
const OUT = argOf("--json", "");

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const target = targets.find((t) => t.type === "page" && String(t.url).includes(MATCH));
if (!target) {
    console.error(`no page target matching ${MATCH}; have: ${targets.map((t) => `${t.type} ${t.url}`).join(" | ")}`);
    process.exit(1);
}

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
});

let seq = 0;
const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
        const id = (seq += 1);
        const onMessage = (raw) => {
            const msg = JSON.parse(String(raw));
            if (msg.id !== id) return;
            ws.off("message", onMessage);
            if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
            else resolve(msg.result);
        };
        ws.on("message", onMessage);
        ws.send(JSON.stringify({ id, method, params }));
    });

const evaluate = async (expression) => {
    const result = await call("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
    });
    if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result?.value;
};

await call("Runtime.enable");

// 1. 系统级窗口 bounds（DIP）
//    注意：Electron 的 page target 上 Browser 域不一定可用（实测 25.x 报 -32601），
//    拿不到就把 cdp 段留空，仍有 renderer 的 inner/outer 与 screenX/Y 可对照。
const windowForTarget = await call("Browser.getWindowForTarget", { targetId: target.id }).catch(
    (error) => ({ error: String(error) }),
);

// 2. 渲染进程视角的尺寸
const viewport = await evaluate(`(() => ({
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    outerWidth: window.outerWidth,
    outerHeight: window.outerHeight,
    screenX: window.screenX,
    screenY: window.screenY,
    devicePixelRatio: window.devicePixelRatio,
    screenWidth: window.screen.width,
    screenHeight: window.screen.height,
    availWidth: window.screen.availWidth,
    availHeight: window.screen.availHeight,
}))()`);

// 3. 主进程侧 getBounds / getContentBounds（有机会拿到就走 IPC；拿不到只报 CDP 值）
const native = await evaluate(`(async () => {
    try {
        const api = window["@main/window-control"];
        if (!api || typeof api.getWindowMetrics !== "function") {
            return { supported: false };
        }
        return { supported: true, ...(await api.getWindowMetrics()) };
    } catch (error) {
        return { supported: false, error: String(error) };
    }
})()`);

const bounds = windowForTarget.bounds ?? null;
const report = {
    cdp: {
        windowId: windowForTarget.windowId ?? null,
        bounds,
        error: windowForTarget.error ?? null,
    },
    viewport,
    native,
    delta: bounds
        ? {
            width: bounds.width - viewport.innerWidth,
            height: bounds.height - viewport.innerHeight,
            left: viewport.screenX - bounds.left,
            top: viewport.screenY - bounds.top,
        }
        : {
            // 没有系统级 bounds 时，退化成「outer - inner」：frameless 窗口这两者应当相等，
            // 差值就是 Chromium 认为的「边框」厚度。
            width: viewport.outerWidth - viewport.innerWidth,
            height: viewport.outerHeight - viewport.innerHeight,
        },
};

console.log(JSON.stringify(report, null, 2));
if (OUT) {
    fs.writeFileSync(OUT, JSON.stringify(report, null, 2), "utf8");
    console.log(`\nwritten: ${OUT}`);
}
ws.close();