#!/usr/bin/env node
/**
 * @file tools/probe-r2-explore.mjs
 * @description
 * R2 诊断第二步：打开资料库 webview，输出它的 DOM 概要（页签 / 歌曲磁贴），
 * 方便定位「探索页点歌」的真机路径。
 *
 *   node tools/probe-r2-explore.mjs
 */

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

    const openLibrary = await host.evaluate(`(() => {
        const button = [...document.querySelectorAll('.folia-mode--top button')].find(b => (b.getAttribute('title') || '').startsWith('资料库'));
        if (!button) return 'no-button';
        button.click();
        return 'clicked';
    })()`);
    console.log("[open-library]", openLibrary);
    await sleep(8000);

    const state = await host.evaluate(`(async () => {
        const w = document.querySelector('.folia-mode--library-webview');
        if (!w) return { missing: true };
        try {
            return await w.executeJavaScript('(' + JSON.stringify((() => ({
                href: location.href,
                surface: document.documentElement.dataset.meloSurface ?? null,
                tabTexts: [...document.querySelectorAll('[data-bravais-seam-nav], .bravais-seam__item, button, [role="button"]')]
                    .map(el => (el.textContent || '').trim()).filter(t => t && t.length < 12).slice(0, 60),
            }))()) + ')', true);
        } catch (error) {
            return { error: String(error && error.message || error) };
        }
    })()`);
    console.log("[library-state]", JSON.stringify(state, null, 2));

    host.close();
};

await main();