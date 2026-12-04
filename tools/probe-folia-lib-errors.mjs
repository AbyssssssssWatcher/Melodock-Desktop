#!/usr/bin/env node
/**
 * @file tools/probe-folia-lib-errors.mjs
 * @description
 * 排查 Folia 资料库页（`?melo=library`）黑屏：重载页面并收集控制台错误 / 异常 / 关键 DOM 计数。
 *
 * ```bash
 * node tools/probe-folia-lib-errors.mjs
 * ```
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const PORT = process.env.CDP_PORT ?? "9222";
const OUT_DIR = path.resolve(process.cwd(), "..", "tools-out");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForTarget(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
            const list = await response.json();
            const found = list.find(predicate);
            if (found?.webSocketDebuggerUrl) {
                return found;
            }
        } catch {
            // ignore
        }
        await sleep(500);
    }
    throw new Error(`等不到 ${label}`);
}

class Cdp {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.nextId = 1;
        this.pending = new Map();
        this.events = [];
        this.ready = new Promise((resolve, reject) => {
            this.ws.addEventListener("open", () => resolve(), { once: true });
            this.ws.addEventListener("error", (error) => reject(error), { once: true });
        });
        this.ws.addEventListener("message", (event) => {
            let message;
            try {
                message = JSON.parse(event.data);
            } catch {
                return;
            }
            const pending = message.id ? this.pending.get(message.id) : null;
            if (pending) {
                this.pending.delete(message.id);
                if (message.error) {
                    pending.reject(new Error(message.error.message));
                } else {
                    pending.resolve(message.result);
                }
                return;
            }
            if (message.method) {
                this.events.push(message);
            }
        });
    }

    send(method, params = {}) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
            setTimeout(() => {
                if (this.pending.has(id)) {
                    this.pending.delete(id);
                    reject(new Error(`${method} 超时`));
                }
            }, 30_000);
        });
    }

    close() {
        try {
            this.ws.close();
        } catch {
            // ignore
        }
    }
}

async function evaluate(cdp, expression) {
    const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
}

async function main() {
    const target = await waitForTarget(
        (item) => item.type === "webview" && item.url.includes("melo=library"),
        20_000,
        "资料库 webview",
    );
    console.log(`[cdp] ${target.url}`);

    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Page.enable");

    // 先记一次当前状态（不重载）
    const before = await evaluate(
        cdp,
        `(() => ({
            url: location.href,
            rootChildren: document.getElementById("root")?.children.length ?? -1,
            canvases: document.querySelectorAll("canvas").length,
            textLen: (document.body.innerText || "").length,
            text: (document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 300),
            localStorage: Object.fromEntries(Object.entries(localStorage).filter(([key]) =>
                /navidrome|suite|melo|library/i.test(key))),
        }))()`,
    );
    console.log("[before]", JSON.stringify(before, null, 2));

    await cdp.send("Page.reload", { ignoreCache: false });
    console.log("[step] 已重载，等 12s");
    await sleep(12_000);

    const after = await evaluate(
        cdp,
        `(() => ({
            rootChildren: document.getElementById("root")?.children.length ?? -1,
            canvases: document.querySelectorAll("canvas").length,
            textLen: (document.body.innerText || "").length,
            text: (document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 300),
        }))()`,
    );
    console.log("[after]", JSON.stringify(after, null, 2));

    // 打印错误
    const problems = [];
    for (const event of cdp.events) {
        if (event.method === "Runtime.exceptionThrown") {
            const detail = event.params.exceptionDetails;
            problems.push(`EXCEPTION ${detail?.exception?.description ?? detail?.text ?? ""}`);
        }
        if (event.method === "Runtime.consoleAPICalled" && event.params.type === "error") {
            const text = (event.params.args ?? []).map((arg) => arg.value ?? arg.description ?? "").join(" ");
            problems.push(`CONSOLE ${text}`);
        }
        if (event.method === "Log.entryAdded" && event.params.entry?.level === "error") {
            problems.push(`LOG ${event.params.entry.text}`);
        }
    }
    console.log(`[errors] ${problems.length}`);
    for (const item of problems.slice(0, 20)) {
        console.log("  " + item.slice(0, 400));
    }

    const shotResult = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const file = path.join(OUT_DIR, "folia-lib-after-reload.png");
    fs.writeFileSync(file, Buffer.from(shotResult.data, "base64"));
    console.log(`[shot] ${file}`);

    cdp.close();
}

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exit(1);
});