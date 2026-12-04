#!/usr/bin/env node
/**
 * @file tools/probe-folia-recommend.mjs
 * @description
 * 验证「推荐」：切到资料库的「推荐」页，读可见文本并截图；
 * 同时直接打 `/melo/provider/daily` 与 `/personalFm` 看条数。
 *
 * ```bash
 * node tools/probe-folia-recommend.mjs
 * ```
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const PORT = process.env.CDP_PORT ?? "9222";
const OUT_DIR = path.resolve(process.cwd(), "..", "tools-out");
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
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
            if (!pending) {
                return;
            }
            this.pending.delete(message.id);
            if (message.error) {
                pending.reject(new Error(message.error.message));
            } else {
                pending.resolve(message.result);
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
            }, 60_000);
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
    const origin = new URL(target.url).origin;
    const lib = new Cdp(target.webSocketDebuggerUrl);
    await lib.ready;
    await lib.send("Runtime.enable");
    await lib.send("Page.enable");

    // 直接问两个推荐端点
    const call = async (action) => {
        const result = await evaluate(
            lib,
            `fetch(${JSON.stringify(`${origin}/melo/provider/${action}`)}, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: "{}",
            }).then(async (response) => ({ status: response.status, json: await response.json() }))`,
        ).catch(() => ({ status: 0, json: null }));
        return {
            status: result.status,
            count: Array.isArray(result.json) ? result.json.length : -1,
            first: (Array.isArray(result.json) ? result.json : []).slice(0, 2).map((song) => song.name),
        };
    };
    console.log("[daily]", JSON.stringify(await call("daily")));
    console.log("[personalFm]", JSON.stringify(await call("personalFm")));

    // 点「推荐」导航（页面上是竖排文字按钮）
    const clicked = await evaluate(
        lib,
        `(() => {
            const nodes = [...document.querySelectorAll("button, [role='button'], [class*='nav'], a, div")];
            const el = nodes.find((node) => (node.textContent || "").trim() === "推荐");
            if (!el) return false;
            el.click();
            return true;
        })()`,
    );
    console.log("[step] 点击推荐：", clicked);
    await sleep(9000);

    const text = await evaluate(
        lib,
        `({ len: (document.body.innerText || "").length, sample: (document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 600) })`,
    );
    console.log("[ui]", JSON.stringify(text, null, 2));

    const shot = await lib.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const file = path.join(OUT_DIR, `folia-recommend-${STAMP}.png`);
    fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
    console.log(`[shot] ${file}`);

    lib.close();
}

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exit(1);
});