#!/usr/bin/env node
/**
 * @file tools/probe-capture-image.mjs
 * @description 执行一个返回 dataURL 的表达式并保存为 PNG（用于 webview.capturePage）。
 *
 *   node tools/probe-capture-image.mjs --match main_window --expr-file x.js --out shot.png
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
const EXPR_FILE = argOf("--expr-file", "");
const OUT = argOf("--out", ".shots/capture.png");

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

await call("Runtime.enable");
const expr = fs.readFileSync(EXPR_FILE, "utf8");
const result = await call("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "eval failed");
const dataUrl = String(result.result?.value ?? "");
if (!dataUrl.startsWith("data:image")) throw new Error(`unexpected payload: ${dataUrl.slice(0, 80)}`);
fs.writeFileSync(OUT, Buffer.from(dataUrl.split(",")[1], "base64"));
console.log(`${OUT} (${Math.round(fs.statSync(OUT).size / 1024)} KB)`);
ws.close();