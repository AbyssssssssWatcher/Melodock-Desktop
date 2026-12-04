#!/usr/bin/env node
/**
 * @file tools/probe-folia-navidrome-calls.mjs
 * @description
 * 在资料库 webview 里注入 fetch 探针，重载后记录 Folia **自己**发出的 `/rest/*` 请求
 * （端点名、状态码、`getPlaylists` 返回了几张、响应长度）。
 *
 * 用来回答：页面渲染的 6 张歌单，到底是它请求到了 6 张，还是拿到 8 张但前端丢了两张。
 *
 * ```bash
 * node tools/probe-folia-navidrome-calls.mjs
 * ```
 */

import process from "node:process";

const PORT = process.env.CDP_PORT ?? "9222";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PROBE = `(() => {
    if (window.__navCalls) return;
    const original = window.fetch;
    window.__navCalls = [];
    window.fetch = function (input, init) {
        const url = typeof input === "string" ? input : (input && input.url) || "";
        const promise = original.call(this, input, init);
        if (url.includes("/rest/")) {
            const name = url.split("/rest/")[1]?.split("?")[0] ?? "";
            promise.then(async (response) => {
                let count = null;
                let length = 0;
                try {
                    const text = await response.clone().text();
                    length = text.length;
                    try {
                        const body = JSON.parse(text);
                        const playlists = body?.["subsonic-response"]?.playlists?.playlist;
                        if (Array.isArray(playlists)) count = playlists.length;
                    } catch {
                        // 不是 JSON
                    }
                } catch {
                    // 读响应失败
                }
                window.__navCalls.push({ name, status: response.status, count, length });
            }, (error) => {
                window.__navCalls.push({ name, error: String(error) });
            });
        }
        return promise;
    };
})();`;

async function waitForTarget(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
            const list = await response.json();
            const found = list.find((item) => item.type === "webview" && item.url.includes("melo=library"));
            if (found?.webSocketDebuggerUrl) {
                return found;
            }
        } catch {
            // ignore
        }
        await sleep(500);
    }
    throw new Error("等不到资料库 webview（先手动打开资料库）");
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
    const target = await waitForTarget(20_000);
    console.log(`[cdp] ${target.url}`);

    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: PROBE });
    console.log("[step] 探针已注入，重载页面");

    await cdp.send("Page.reload", { ignoreCache: true });
    cdp.close();
    await sleep(14_000);

    // reload 之后 webview 的 target 会重建，旧连接已经失效 —— 重新取一次。
    const after = await waitForTarget(30_000);
    console.log(`[cdp] 重载后：${after.url}`);
    const fresh = new Cdp(after.webSocketDebuggerUrl);
    await fresh.ready;
    await fresh.send("Runtime.enable");

    const calls = await evaluate(fresh, `window.__navCalls ?? null`);
    console.log("[calls]", JSON.stringify(calls, null, 2));

    const text = await evaluate(
        fresh,
        `({ len: (document.body.innerText || "").length, sample: (document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 400) })`,
    );
    console.log("[text]", JSON.stringify(text, null, 2));

    fresh.close();
}

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exit(1);
});