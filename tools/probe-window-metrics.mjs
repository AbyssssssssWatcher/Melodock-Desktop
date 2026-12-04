#!/usr/bin/env node
/**
 * @file tools/probe-window-metrics.mjs
 * @description 量主窗口的「布局视口 / 截图尺寸 / 原生窗口矩形」三组数，判断是否有隐形边框。
 *
 *   node tools/probe-window-metrics.mjs [--port 9222] [--match main_window] [--shot tools-out/x.png]
 *
 * 输出里 `screenshot` 的宽高是**物理像素**（Page.captureScreenshot 不给缩放），
 * `layoutViewport` 是 CSS 像素；`devicePixelRatio` 在 Electron 里等于「CSS px → 物理 px」。
 * 若 screenshot.width ≈ innerWidth * dpr 且 < 原生窗口物理宽，说明内容区被系统留了一圈边。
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
const SHOT = argOf("--shot", "");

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

await call("Page.enable");
await call("Runtime.enable");

const metrics = await call("Page.getLayoutMetrics");
const viewport = await call("Runtime.evaluate", {
    expression: `({
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
        outerWidth: window.outerWidth,
        outerHeight: window.outerHeight,
        screenX: window.screenX,
        screenY: window.screenY,
        devicePixelRatio: window.devicePixelRatio,
    })`,
    returnByValue: true,
});

let shotInfo = null;
if (SHOT) {
    const shot = await call("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    const buffer = Buffer.from(shot.data, "base64");
    fs.writeFileSync(SHOT, buffer);
    // PNG 头里的宽高（大端，偏移 16）
    shotInfo = {
        file: SHOT,
        bytes: buffer.length,
        width: buffer.readUInt32BE(16),
        height: buffer.readUInt32BE(20),
    };
}

const vp = viewport.result.value;
const report = {
    layoutViewport: metrics.layoutViewport,
    cssViewport: metrics.cssLayoutViewport,
    visualViewport: metrics.visualViewport,
    viewport: vp,
    physicalFromCss: {
        width: Math.round(vp.innerWidth * vp.devicePixelRatio),
        height: Math.round(vp.innerHeight * vp.devicePixelRatio),
    },
    screenshot: shotInfo,
};

console.log(JSON.stringify(report, null, 2));
ws.close();