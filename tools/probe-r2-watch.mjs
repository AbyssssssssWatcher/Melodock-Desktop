#!/usr/bin/env node
/**
 * @file tools/probe-r2-watch.mjs
 * @description
 * R2 诊断第三步：进 Folia → 打开资料库 → 在资料库页里点「探索」，
 * 全程抓宿主页的 console / 异常，并每 500ms 采样一次宿主模式状态，
 * 看「点探索导致 Folia 模式退出」究竟是谁触发的。
 *
 *   node tools/probe-r2-watch.mjs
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
                    const args = (message.params.args || []).map((arg) => arg.value ?? arg.description ?? arg.type);
                    this.events.push(`[console.${message.params.type}] ${args.join(" ")}`);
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

const HOST_STATE = `(() => ({
    folia: document.querySelectorAll('.folia-mode').length,
    library: Boolean(document.querySelector('.folia-mode--library-webview')),
    stage: Boolean(document.querySelector('.folia-mode--webview')),
    hash: location.hash,
}))()`;

const main = async () => {
    const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const page = targets.find((item) => item.type === "page" && !item.url.startsWith("devtools://"));
    const host = new Cdp(page.webSocketDebuggerUrl);
    await host.ready;
    await host.send("Runtime.enable");

    if (!(await host.evaluate(`Boolean(document.querySelector('.folia-mode'))`))) {
        await host.evaluate(`(() => { location.hash = '#/main/home'; return true; })()`);
        await sleep(1200);
        await host.evaluate(`(() => { (document.querySelector('.folia-entry-btn') ?? document.querySelector('.hero-card--folia'))?.click(); return true; })()`);
        for (let i = 0; i < 80; i += 1) {
            if (await host.evaluate(`Boolean(document.querySelector('.folia-mode--webview'))`)) break;
            await sleep(250);
        }
        await sleep(3500);
    }
    console.log("[host-start]", JSON.stringify(await host.evaluate(HOST_STATE)));

    const opened = await host.evaluate(`(() => {
        const b = [...document.querySelectorAll('.folia-mode--top button')].find(x => (x.getAttribute('title') || '').startsWith('资料库'));
        if (!b) return 'no-button';
        b.click();
        return 'clicked';
    })()`);
    console.log("[open-library]", opened);
    for (let i = 0; i < 40; i += 1) {
        if (await host.evaluate(`Boolean(document.querySelector('.folia-mode--library-webview'))`)) break;
        await sleep(500);
    }
    await sleep(6000);
    console.log("[host-library]", JSON.stringify(await host.evaluate(HOST_STATE)));

    const guestState = await host.evaluate(`(async () => {
        const w = document.querySelector('.folia-mode--library-webview');
        if (!w) return { missing: true };
        try {
            return await w.executeJavaScript('(() => ({ href: location.href, text: (document.body.innerText || "").slice(0, 120) }))()', true);
        } catch (error) {
            return { error: String((error && error.message) || error) };
        }
    })()`);
    console.log("[guest-before]", JSON.stringify(guestState));

    const clicked = await host.evaluate(`(async () => {
        const w = document.querySelector('.folia-mode--library-webview');
        if (!w) return { missing: true };
        try {
            return await w.executeJavaScript('(() => { const nav = [...document.querySelectorAll("button, [role=button]")].find(el => (el.textContent || "").trim() === "探索"); if (!nav) return "no-nav"; nav.click(); return "clicked"; })()', true);
        } catch (error) {
            return { error: String((error && error.message) || error) };
        }
    })()`);
    console.log("[click-explore]", JSON.stringify(clicked));

    for (let i = 0; i < 12; i += 1) {
        await sleep(500);
        console.log(`[t+${(i + 1) * 0.5}s]`, JSON.stringify(await host.evaluate(HOST_STATE)));
    }

    console.log("\n[host-events]");
    for (const line of host.events.slice(-60)) console.log("  " + line);
    host.close();
};

await main();