#!/usr/bin/env node
/**
 * @file tools/probe-r2-enter.mjs
 * @description 进 Folia 模式并抓宿主 console / 异常（排查「点了卡片没反应」）。
 *
 *   node tools/probe-r2-enter.mjs
 */

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
            if (!message.id) {
                if (message.method === "Runtime.consoleAPICalled") {
                    const args = (message.params.args || []).map((arg) => String(arg.value ?? arg.description ?? arg.type));
                    this.events.push(`[console.${message.params.type}] ${args.join(" ").slice(0, 400)}`);
                } else if (message.method === "Runtime.exceptionThrown") {
                    const detail = message.params.exceptionDetails;
                    this.events.push(`[exception] ${detail.exception?.description ?? detail.text}`);
                }
                return;
            }
            const entry = this.pending.get(message.id);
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
            }, 60_000);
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
    const page = targets.find((item) => item.type === "page" && !item.url.startsWith("devtools://"));
    const host = new Cdp(page.webSocketDebuggerUrl);
    await host.ready;
    await host.send("Runtime.enable");
    await host.send("Page.enable");

    const before = await host.evaluate(`(() => ({ hash: location.hash, folia: document.querySelectorAll('.folia-mode').length }))()`);
    console.log("[before]", JSON.stringify(before));

    const clicked = await host.evaluate(`(() => {
        const btn = document.querySelector('.hero-card--folia');
        if (!btn) return 'no-card';
        btn.click();
        return 'clicked';
    })()`);
    console.log("[click]", clicked);

    for (let i = 0; i < 20; i += 1) {
        await sleep(500);
        const state = await host.evaluate(`(() => ({ folia: document.querySelectorAll('.folia-mode').length, wv: [...document.querySelectorAll('webview')].map(w => w.getAttribute('src')).slice(0, 3) }))()`);
        if (state.folia > 0) {
            console.log(`[t+${(i + 1) * 0.5}s]`, JSON.stringify(state));
            break;
        }
        if (i === 19) console.log("[timeout]", JSON.stringify(state));
    }

    console.log("\n[events]");
    for (const line of host.events.slice(-40)) console.log("  " + line);
    host.close();
};

await main();