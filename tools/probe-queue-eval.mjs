#!/usr/bin/env node
/**
 * @file tools/probe-queue-eval.mjs
 * @description 通用 CDP eval 探针：按 URL 片段选 target，执行任意表达式。
 *
 *   node tools/probe-queue-eval.mjs --match "main_window" --expr "location.href"
 *   node tools/probe-queue-eval.mjs --match "melo=player" --expr-file .tmp-expr.js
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
const MATCH = argOf("--match", "melo=");
const TYPE = argOf("--type", "");
const EXPR_FILE = argOf("--expr-file", "");
const EXPR = EXPR_FILE ? fs.readFileSync(EXPR_FILE, "utf8") : argOf("--expr", "location.href");

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const target = targets.find((t) => String(t.url).includes(MATCH) && (!TYPE || t.type === TYPE));
if (!target) {
    console.error(`no target matching ${MATCH}${TYPE ? ` (type=${TYPE})` : ""}; have: ${targets.map((t) => `${t.type} ${t.url}`).join(" | ")}`);
    process.exit(1);
}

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
const result = await call("Runtime.evaluate", { expression: EXPR, awaitPromise: true, returnByValue: true });
if (result.exceptionDetails) {
    console.error("EXCEPTION:", result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    process.exit(2);
}
console.log(typeof result.result?.value === "string" ? result.result.value : JSON.stringify(result.result?.value, null, 2));
ws.close();