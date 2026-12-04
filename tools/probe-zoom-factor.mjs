#!/usr/bin/env node
/**
 * @file tools/probe-zoom-factor.mjs
 * @description 判断渲染层的「1.25 缩放」是页面缩放（page zoom）还是 CSS `zoom`。
 *
 * 做法：用 `Emulation.setDeviceMetricsOverride` 把布局视口强制设成 1000×800
 * （deviceScaleFactor=1），再读 `window.innerWidth`：
 *  - innerWidth === 1000 → 缩放来自窗口/系统，页面本身没有缩放；
 *  - innerWidth === 800  → 页面存在 1.25 倍缩放（page zoom 或根节点 CSS zoom）。
 *
 * 用完会 `clearDeviceMetricsOverride`，不影响运行中的窗口。
 *
 * 用法：node tools/probe-zoom-factor.mjs [--match main_window]
 */

import process from "node:process";
import { WebSocket } from "ws";

const args = process.argv.slice(2);
const argOf = (name, fallback = "") => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};

const MATCH = argOf("--match", "main_window");
const PORT = Number(argOf("--port", "9222"));

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const target = targets.find((t) => t.type === "page" && String(t.url).includes(MATCH));
if (!target) {
    console.error(`no page target matching ${MATCH}`);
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
    const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result?.value;
};

await call("Page.enable");
await call("Runtime.enable");

const before = await evaluate(`({
    innerWidth,
    innerHeight,
    outerWidth,
    outerHeight,
    dpr: devicePixelRatio,
    htmlZoom: getComputedStyle(document.documentElement).zoom,
    bodyZoom: getComputedStyle(document.body).zoom,
    rootW: document.documentElement.clientWidth,
    appW: (document.querySelector(".app-container") || document.body).getBoundingClientRect().width,
})`);

await call("Emulation.setDeviceMetricsOverride", {
    width: 1000,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
});
await new Promise((resolve) => setTimeout(resolve, 400));

const forced = await evaluate(`({
    innerWidth,
    innerHeight,
    dpr: devicePixelRatio,
    htmlZoom: getComputedStyle(document.documentElement).zoom,
    rootW: document.documentElement.clientWidth,
    appW: (document.querySelector(".app-container") || document.body).getBoundingClientRect().width,
})`);

await call("Emulation.clearDeviceMetricsOverride");

console.log(JSON.stringify({ before, forced }, null, 2));
ws.close();