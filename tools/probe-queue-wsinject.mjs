#!/usr/bin/env node
/**
 * @file tools/probe-queue-wsinject.mjs
 * @description 在指定 Folia webview 里注入 WebSocket 记录桩，然后 reload，
 * 抓「重连 + 补发」阶段的全部 WS 帧。用来判定 MD 到底有没有推 `queue`。
 *
 *   node tools/probe-queue-wsinject.mjs --match "melo=player" --watch 9000
 */

import process from "node:process";
import { WebSocket } from "ws";

const args = process.argv.slice(2);
const argOf = (name, fallback = "") => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const PORT = argOf("--port", "9222");
const MATCH = argOf("--match", "melo=player");
const WATCH_MS = Number(argOf("--watch", "9000"));

const INJECT = `(() => {
  const Native = window.WebSocket;
  if (!Native || window.__wsHooked) return;
  window.__wsHooked = true;
  window.__wsFrames = [];
  window.__wsEvents = [];
  const Wrapped = function (url, protocols) {
    const inst = protocols === undefined ? new Native(url) : new Native(url, protocols);
    window.__wsEvents.push('create:' + url);
    inst.addEventListener('open', () => window.__wsEvents.push('open:' + url));
    inst.addEventListener('close', () => window.__wsEvents.push('close:' + url));
    inst.addEventListener('error', () => window.__wsEvents.push('error:' + url));
    inst.addEventListener('message', (ev) => {
      const data = typeof ev.data === 'string' ? ev.data : '[binary]';
      window.__wsFrames.push(data.slice(0, 1000));
      if (window.__wsFrames.length > 300) window.__wsFrames.shift();
    });
    return inst;
  };
  Wrapped.prototype = Native.prototype;
  ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach((k) => {
    try { Object.defineProperty(Wrapped, k, { value: Native[k] }); } catch { /* ignore */ }
  });
  window.WebSocket = Wrapped;
})();`;

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const target = targets.find((t) => String(t.url).includes(MATCH) && t.type === "webview");
if (!target) {
    console.error(`no webview matching ${MATCH}; have: ${targets.map((t) => `${t.type} ${t.url}`).join(" | ")}`);
    process.exit(1);
}

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
});
let seq = 0;
const pending = new Map();
ws.on("message", (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
    }
});
const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = (seq += 1);
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
});
const evalIn = async (expression) => {
    const result = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? "eval failed");
    return result.result?.value;
};

await call("Page.enable");
await call("Runtime.enable");
await call("Page.addScriptToEvaluateOnNewDocument", { source: INJECT });
console.log("stub injected; reloading", target.url);
await evalIn("location.reload()");

await new Promise((r) => setTimeout(r, WATCH_MS));

const raw = await evalIn("JSON.stringify({url: location.href, events: window.__wsEvents, frames: window.__wsFrames})");
const parsed = JSON.parse(raw);
console.log("url:", parsed.url);
console.log("events:", JSON.stringify(parsed.events));
console.log("frames:", parsed.frames.length);

const kinds = {};
for (const frame of parsed.frames) {
    let event = "?";
    try {
        const json = JSON.parse(frame);
        event = String(json.event ?? json.type ?? Object.keys(json)[0] ?? "?");
    } catch {
        event = "non-json";
    }
    kinds[event] = (kinds[event] ?? 0) + 1;
}
console.log("frame kinds:", JSON.stringify(kinds));

const queueFrames = parsed.frames.filter((f) => f.includes("\"queue\""));
console.log("queue frames:", queueFrames.length);
for (const frame of queueFrames.slice(0, 3)) console.log("  QUEUE <-", frame.slice(0, 800));
console.log("first 3 frames:", JSON.stringify(parsed.frames.slice(0, 3), null, 2));

ws.close();