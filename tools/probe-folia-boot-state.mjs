#!/usr/bin/env node
/**
 * @file tools/probe-folia-boot-state.mjs
 * @description 诊断 `?melo=library` 的 boot 是否生效：读 localStorage / dataset / 导航项文本。
 */

import process from "node:process";

const PORT = process.env.CDP_PORT ?? "9222";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
    throw new Error("等不到资料库 webview");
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
    const target = await waitForTarget(20_000);
    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Runtime.enable");

    const state = await evaluate(
        cdp,
        `(() => ({
            surface: document.documentElement.dataset.meloSurface ?? null,
            navidromeEnabled: localStorage.getItem("navidrome_enabled"),
            activeProvider: localStorage.getItem("active_online_provider_id"),
            homeTab: localStorage.getItem("last_home_view_tab"),
            navItems: [...document.querySelectorAll("[class*='nav'] [class*='label'], nav [role='tab']")]
                .map((node) => (node.textContent || "").trim())
                .filter(Boolean)
                .slice(0, 20),
            navText: (document.querySelector("[class*='rail'], [class*='Rail'], [class*='navRail']")?.innerText || "")
                .replace(/\\s+/g, " ")
                .slice(0, 300),
            providerNameShown: /MeloDock/.test(document.body.innerText || ""),
        }))()`,
    );
    console.log("[state]", JSON.stringify(state, null, 2));
    cdp.close();
}

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exit(1);
});