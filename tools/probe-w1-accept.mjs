#!/usr/bin/env node
/**
 * @file tools/probe-w1-accept.mjs
 * @description W-1 窗口修复的验收探针（真机）：
 *
 *  1. 打印主窗口的 `innerWidth/innerHeight/outerWidth/outerHeight/screenX/screenY`
 *     —— 边框与内容是否重合（`outer - inner === 0`）；
 *  2. 截图 `w1-1-home.png`（首页 / 正常尺寸）；
 *  3. 把布局视口压到最小宽 1120 再截 `w1-2-musicbar-1120.png`，
 *     并量播放条三段（信息 / 控制 / 右侧工具）是否互相挤、控制键之间还有多少间隙；
 *  4. 截图 `w1-3-musicbar-1120-crop.png`（只截播放条区域，便于看按钮）。
 *
 * 跑完会清掉 Emulation 覆盖，不影响真实窗口。
 *
 * 用法：node tools/probe-w1-accept.mjs
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { WebSocket } from "ws";

const PORT = 9222;
const MATCH = "main_window";
const OUT_DIR = path.join(process.cwd(), "tools-out");

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const target = targets.find((t) => t.type === "page" && String(t.url).includes(MATCH));
if (!target) {
    console.error("no main_window target");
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

const shoot = async (file, clip) => {
    const shot = await call("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
        ...(clip ? { clip: { ...clip, scale: 1 } } : {}),
    });
    const buffer = Buffer.from(shot.data, "base64");
    fs.writeFileSync(path.join(OUT_DIR, file), buffer);
    return { file, width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
};

const BAR_METRICS = `(() => {
    const q = (sel) => document.querySelector(sel);
    const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width), top: Math.round(r.top), bottom: Math.round(r.bottom) };
    };
    const controller = q(".music-controller");
    let minButtonGap = null;
    if (controller) {
        const buttons = [...controller.querySelectorAll(".controller-btn")].map((el) => el.getBoundingClientRect());
        if (buttons.length > 1) {
            minButtonGap = Infinity;
            for (let i = 1; i < buttons.length; i += 1) {
                minButtonGap = Math.min(minButtonGap, Math.round(buttons[i].left - buttons[i - 1].right));
            }
        }
    }
    return {
        innerWidth,
        info: rect(q(".music-info-outer-container")),
        center: rect(q(".music-bar--center")),
        extra: rect(q(".music-extra")),
        controller: rect(controller),
        slider: rect(q(".music-bar--slider")),
        minButtonGap,
        controllerOverflow: !!(controller && q(".music-bar--center") && (
            controller.getBoundingClientRect().left < q(".music-bar--center").getBoundingClientRect().left
            || controller.getBoundingClientRect().right > q(".music-bar--center").getBoundingClientRect().right
        )),
        barBox: rect(q(".music-bar-container")),
    };
})()`;

await call("Page.enable");
await call("Runtime.enable");

const viewport = await evaluate(`({
    innerWidth, innerHeight, outerWidth, outerHeight,
    screenX, screenY, dpr: devicePixelRatio,
    outerMinusInnerWidth: outerWidth - innerWidth,
    outerMinusInnerHeight: outerHeight - innerHeight,
})`);

const shotHome = await shoot("w1-1-home.png");

// —— 最小宽度下的播放条 ——
await call("Emulation.setDeviceMetricsOverride", { width: 1120, height: 900, deviceScaleFactor: 1.25, mobile: false });
await new Promise((resolve) => setTimeout(resolve, 400));
const barAtMin = await evaluate(BAR_METRICS);
const shotMin = await shoot("w1-2-musicbar-1120.png");
const barClip = barAtMin.barBox
    ? { x: barAtMin.barBox.x, y: barAtMin.barBox.top, width: barAtMin.barBox.w, height: barAtMin.barBox.bottom - barAtMin.barBox.top }
    : null;
const shotCrop = barClip ? await shoot("w1-3-musicbar-1120-crop.png", barClip) : null;

await call("Emulation.clearDeviceMetricsOverride");

console.log(JSON.stringify({ viewport, shotHome, barAtMin, shotMin, shotCrop }, null, 2));
ws.close();