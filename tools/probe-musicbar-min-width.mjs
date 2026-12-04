#!/usr/bin/env node
/**
 * @file tools/probe-musicbar-min-width.mjs
 * @description 扫窗口宽度，量播放条三段（信息 / 控制 / 右侧工具）什么时候开始互相挤压。
 *
 * 判据（任一成立即视为"挤"）：
 *  1. 相邻两段的 rect 交叠（info.right > center.left，或 center.right > extra.left）；
 *  2. 进度条 `.music-bar--slider` 宽度低于 120px（再窄就拖不动了）；
 *  3. 任一段的右边界溢出 `.music-bar-container`。
 *
 * 用 `Emulation.setDeviceMetricsOverride` 临时改布局视口，不动真实窗口；跑完会清掉。
 *
 * 用法：node tools/probe-musicbar-min-width.mjs [--match main_window]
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
const WIDTHS = [1024, 1050, 1100, 1160, 1200, 1240, 1280, 1360, 1440];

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

const MEASURE = `(() => {
    const q = (sel) => document.querySelector(sel);
    const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left), r: Math.round(r.right), w: Math.round(r.width) };
    };
    const bar = q(".music-bar-container");
    const info = q(".music-info-outer-container");
    const center = q(".music-bar--center");
    const extra = q(".music-extra");
    const slider = q(".music-bar--slider");
    const sidebar = q(".side-bar-container") || q("[class*=side-bar-container]");
    const controller = q(".music-controller");
    /** 控制键之间的最小间隙：负值 = 两个按钮压在一起 */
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
    const barEl = q(".music-bar--container-note") || bar;
    return {
        innerWidth,
        sidebar: rect(sidebar),
        bar: rect(bar),
        info: rect(info),
        center: rect(center),
        extra: rect(extra),
        slider: rect(slider),
        controller: rect(controller),
        controllerOverflow: controller && center
            ? Math.round(controller.getBoundingClientRect().left - center.getBoundingClientRect().left) < 0
                || controller.getBoundingClientRect().right > center.getBoundingClientRect().right
            : null,
        minButtonGap,
        note: barEl ? null : null,
    };
})()`;

const rows = [];
for (const width of WIDTHS) {
    // eslint-disable-next-line no-await-in-loop
    await call("Emulation.setDeviceMetricsOverride", {
        width,
        height: 912,
        deviceScaleFactor: 1.25,
        mobile: false,
    });
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 300));
    // eslint-disable-next-line no-await-in-loop
    const metrics = await evaluate(MEASURE);

    const infoCenterOverlap = metrics.info && metrics.center ? metrics.info.r - metrics.center.x : 0;
    const centerExtraOverlap = metrics.center && metrics.extra ? metrics.center.r - metrics.extra.x : 0;
    const overflowRight = metrics.bar && metrics.extra ? metrics.extra.r - metrics.bar.r : 0;

    rows.push({
        width,
        sidebar: metrics.sidebar?.w ?? null,
        info: metrics.info?.w ?? null,
        center: metrics.center?.w ?? null,
        extra: metrics.extra?.w ?? null,
        slider: metrics.slider?.w ?? null,
        controller: metrics.controller?.w ?? null,
        controllerOverflow: metrics.controllerOverflow,
        minButtonGap: metrics.minButtonGap,
        infoCenterOverlap,
        centerExtraOverlap,
        overflowRight,
        squeezed: infoCenterOverlap > 0 || centerExtraOverlap > 0 || overflowRight > 0
            || metrics.controllerOverflow === true
            || (typeof metrics.minButtonGap === "number" && metrics.minButtonGap < 0),
    });
}

await call("Emulation.clearDeviceMetricsOverride");

console.log(JSON.stringify(rows, null, 2));
ws.close();