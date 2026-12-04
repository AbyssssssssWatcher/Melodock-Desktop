#!/usr/bin/env node
/**
 * @file tools/probe-queue-ws.mjs
 * @description 抓 Folia webview 的 WebSocket 帧：先开启 Network 监听，再 reload 触发重连，
 * 观察 MD 的 handleConnection 补发里到底有没有 `queue` 事件。
 *
 *   node tools/probe-queue-ws.mjs --watch 6000
 */

import process from "node:process";
import { WebSocket } from "ws";

const args = process.argv.slice(2);
const argOf = (name, fallback = "") => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const PORT = argOf("--port", "9222");
const WATCH_MS = Number(argOf("--watch", "6000"));

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const target = targets.find((t) => String(t.url).includes("melo="));
if (!target) throw new Error("Folia webview target not found");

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

await call("Network.enable");
await call("Page.enable");
console.log(`reload ${target.url}`);
await call("Page.reload", { ignoreCache: true });

await new Promise((r) => setTimeout(r, WATCH_MS));

const frames = events.filter((e) => e.method === "Network.webSocketFrameReceived");
const sent = events.filter((e) => e.method === "Network.webSocketFrameSent");
console.log(`received=${frames.length} sent=${sent.length}`);

const summarize = (list, label) => {
    const kinds = new Map();
    for (const frame of list) {
        const data = frame.params?.response?.payloadData ?? "";
        let event = "?";
        try {
            const parsed = JSON.parse(data);
            event = String(parsed.event ?? parsed.type ?? Object.keys(parsed)[0] ?? "?");
        } catch {
            event = `non-json:${data.slice(0, 30)}`;
        }
        kinds.set(event, (kinds.get(event) ?? 0) + 1);
    }
    console.log(`${label} kinds=`, JSON.stringify(Object.fromEntries(kinds)));
};

summarize(frames, "received");
summarize(sent, "sent");

const queueFrames = frames.filter((f) => String(f.params?.response?.payloadData ?? "").includes("\"queue\""));
console.log(`queue frames=${queueFrames.length}`);
for (const frame of queueFrames.slice(0, 3)) {
    console.log("  QUEUE <-", String(frame.params?.response?.payloadData ?? "").slice(0, 500));
}
const sample = frames.slice(0, 4).map((f) => String(f.params?.response?.payloadData ?? "").slice(0, 220));
console.log("first frames:", JSON.stringify(sample, null, 2));

ws.close();