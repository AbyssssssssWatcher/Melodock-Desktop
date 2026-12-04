#!/usr/bin/env node
/**
 * @file tools/probe-r2-guest.mjs
 * @description
 * R2 通用探针：在宿主页里对指定的 Folia webview 执行一段客人页脚本。
 *
 *   node tools/probe-r2-guest.mjs --expr-file .tmp-guest.js [--selector ".folia-mode--library-webview"]
 *
 * 客人页代码写在文件里，避免 PowerShell 的引号地狱。
 */

import fs from "node:fs";
import process from "node:process";

const CDP_PORT = process.env.CDP_PORT ?? "9222";

const args = process.argv.slice(2);
const argOf = (name, fallback = "") => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};

const EXPR_FILE = argOf("--expr-file");
const SELECTOR = argOf("--selector", ".folia-mode--library-webview");
if (!EXPR_FILE) {
    console.error("需要 --expr-file");
    process.exit(1);
}
const guestCode = fs.readFileSync(EXPR_FILE, "utf8");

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
            const entry = message.id ? this.pending.get(message.id) : null;
            if (!entry) return;
            this.pending.delete(message.id);
            if (message.error) entry.reject(new Error(message.error.message));
            else entry.resolve(message.result);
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
            }, 90_000);
        });
    }

    async evaluate(expression) {
        const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        }
        return result.result.value;
    }

    close() {
        try {
            this.ws.close();
        } catch {
            // ignore
        }
    }
}

const main = async () => {
    const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const page = targets.find((item) => item.type === "page" && String(item.url).includes("main_window"));
    if (!page) throw new Error("没有主窗口 target");
    const host = new Cdp(page.webSocketDebuggerUrl);
    await host.ready;
    await host.send("Runtime.enable");

    // 把客人页代码作为字符串交给 webview.executeJavaScript；用 JSON 编码一次，不经过任何二次解析。
    const codeLiteral = JSON.stringify(guestCode);
    const answer = await host.evaluate(`(async () => {
        const w = document.querySelector(${JSON.stringify(SELECTOR)});
        if (!w) return { __missing: ${JSON.stringify(SELECTOR)} };
        try {
            return await w.executeJavaScript(${codeLiteral}, true);
        } catch (error) {
            return { __error: String((error && error.message) || error) };
        }
    })()`);
    console.log(JSON.stringify(answer, null, 2));
    host.close();
    process.exit(0);
};

await main();

