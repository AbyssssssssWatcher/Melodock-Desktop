#!/usr/bin/env node
/**
 * @file tools/probe-webview-eval.mjs
 * @description
 * 在 Folia 的某个 webview target（默认 `melo=library`）里执行一段表达式，打印结果。
 * 表达式长了用文件传（PowerShell 内联引号会把脚本吃掉）：
 *
 *   node tools/probe-webview-eval.mjs --file tmp-expr.js [--match "melo=library"]
 *
 * `tmp-expr.js` 里写一个表达式（可以是 IIFE / Promise）。
 */

import fs from "node:fs";

function parseArgs(argv) {
    const args = { port: "9222", match: "melo=library", file: "" };
    for (let i = 0; i < argv.length; i += 1) {
        const take = () => {
            i += 1;
            return argv[i] ?? "";
        };
        switch (argv[i]) {
            case "--port": args.port = take(); break;
            case "--match": args.match = take(); break;
            case "--file": args.file = take(); break;
            default: break;
        }
    }
    return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.file) {
    console.error("缺少 --file");
    process.exit(1);
}
const expression = fs.readFileSync(args.file, "utf8");

const list = await (await fetch(`http://127.0.0.1:${args.port}/json/list`)).json();
const target = list.find((item) => item.type === "webview" && item.url.includes(args.match))
    ?? list.find((item) => item.url && item.url.includes(args.match));
if (!target?.webSocketDebuggerUrl) {
    console.error("[eval] 找不到目标：", list.map((t) => `${t.type}:${t.url}`).join(", "));
    process.exit(1);
}
console.log(`[eval] target=${target.url}`);

const ws = new WebSocket(target.webSocketDebuggerUrl);
let nextId = 1;
const pending = new Map();
await new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", (event) => reject(event.error ?? new Error("ws error")), { once: true });
});
ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const slot = pending.get(message.id);
    if (!slot) return;
    pending.delete(message.id);
    if (message.error) slot.reject(new Error(message.error.message));
    else slot.resolve(message.result);
});

const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => {
        if (pending.has(id)) {
            pending.delete(id);
            reject(new Error(`${method} 超时`));
        }
    }, 90_000);
});

await send("Runtime.enable");
const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
if (result.exceptionDetails) {
    console.error("[eval] 抛错：", result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    process.exitCode = 1;
} else {
    console.log("[eval] 结果：", JSON.stringify(result.result?.value, null, 2));
}
ws.close();