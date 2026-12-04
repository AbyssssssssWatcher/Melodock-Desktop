#!/usr/bin/env node
/**
 * @file tools/probe-renderer-errors.mjs
 * @description 打开主窗口的 Runtime 监听，reload 后收集异常与 console 错误。
 *
 *   node tools/probe-renderer-errors.mjs --watch 8000
 */

import process from "node:process";
import { WebSocket } from "ws";

const args = process.argv.slice(2);
const argOf = (name, fallback = "") => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const PORT = argOf("--port", "9222");
const MATCH = argOf("--match", "main_window");
const WATCH_MS = Number(argOf("--watch", "8000"));

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const target = targets.find((t) => String(t.url).includes(MATCH));
if (!target) throw new Error("target not found");

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
});

let seq = 0;
const pending = new Map();
const events = [];
ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
        return;
    }
    events.push(msg);
});
const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = (seq += 1);
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
});

await call("Runtime.enable");
await call("Log.enable");
await call("Page.enable");
await call("Page.reload", { ignoreCache: false });
await new Promise((r) => setTimeout(r, WATCH_MS));

for (const msg of events) {
    if (msg.method === "Runtime.exceptionThrown") {
        console.log("EXCEPTION:", msg.params.exceptionDetails?.exception?.description?.slice(0, 600) ?? msg.params.exceptionDetails?.text);
    }
    if (msg.method === "Runtime.consoleAPICalled" && ["error", "warning"].includes(msg.params.type)) {
        const text = msg.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 400);
        console.log(`CONSOLE.${msg.params.type}:`, text);
    }
    if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error") {
        console.log("LOG.ERROR:", String(msg.params.entry.text).slice(0, 400));
    }
}

ws.close();