#!/usr/bin/env node
/**
 * @file tools/probe-shot-page.mjs
 * @description 截 CDP page target 的当前画面（Folia 模式下 webview 铺满窗口，等同截 F 播放页）。
 *
 *   node tools/probe-shot-page.mjs --match main_window --out .shots/x.png
 */

import fs from "node:fs";
import process from "node:process";
import { WebSocket } from "ws";

const args = process.argv.slice(2);
const argOf = (name, fallback = "") => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const PORT = argOf("--port", "9222");
const MATCH = argOf("--match", "main_window");
const OUT = argOf("--out", ".shots/page.png");

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const target = targets.find((t) => String(t.url).includes(MATCH));
if (!target) throw new Error("target not found");

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
});
let seq = 0;
const call = (method, params = {}) => new Promise((resolve, reject) => {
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

const shot = await call("Page.captureScreenshot", { format: "png" });
fs.writeFileSync(OUT, Buffer.from(shot.data, "base64"));
console.log(`${OUT} (${Math.round(fs.statSync(OUT).size / 1024)} KB)`);
ws.close();