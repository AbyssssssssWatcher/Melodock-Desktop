#!/usr/bin/env node
/**
 * @file tools/probe-r2-state.mjs
 * @description
 * R2 诊断：进 Folia 模式后把三个表面（player / library / settings）的 guest 状态打出来 ——
 * URL、`document.documentElement.dataset.meloSurface`、localStorage 里的舞台开关、
 * 以及 player 表面当前是不是 stage 上下文（正文有没有可视化层）。
 *
 *   node tools/probe-r2-state.mjs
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

const listTargets = async () => (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json());

const GUEST_PROBE = `(() => ({
    href: location.href,
    surface: document.documentElement.dataset.meloSurface ?? null,
    stageFlag: localStorage.getItem('enable_now_playing_stage'),
    playercapFlag: localStorage.getItem('enable_playercap_stage'),
    visualizer: Boolean(document.querySelector('[data-testid="player-visual-surface"]')),
    emptyStateText: (document.body.innerText || '').slice(0, 160),
}))()`;

const main = async () => {
    const targets = await listTargets();
    const page = targets.find((item) => item.type === "page" && !item.url.startsWith("devtools://"));
    if (!page) throw new Error("没有主窗口 target");
    const host = new Cdp(page.webSocketDebuggerUrl);
    await host.ready;
    await host.send("Runtime.enable");

    const inFolia = await host.evaluate(`Boolean(document.querySelector('.folia-mode'))`);
    console.log("[folia-mode]", inFolia);
    if (!inFolia) {
        await host.evaluate(`(() => { location.hash = '#/main/home'; return true; })()`);
        await sleep(1500);
        await host.evaluate(`(() => { (document.querySelector('.folia-entry-btn') ?? document.querySelector('.hero-card--folia'))?.click(); return true; })()`);
        for (let i = 0; i < 80; i += 1) {
            if (await host.evaluate(`Boolean(document.querySelector('.folia-mode webview[src]'))`)) break;
            await sleep(250);
        }
        await sleep(4000);
    }

    const layout = await host.evaluate(`(() => ({
        webviews: [...document.querySelectorAll('.folia-mode webview')].map(w => ({ src: w.getAttribute('src'), partition: w.getAttribute('partition') })),
        stage: document.querySelector('.folia-mode')?.getAttribute('data-stage') ?? null,
    }))()`);
    console.log("[webviews]", JSON.stringify(layout, null, 2));

    const after = await listTargets();
    for (const target of after.filter((item) => item.type !== "page" || !item.url.startsWith("devtools://"))) {
        console.log(`\n[target] ${target.type} ${target.url}`);
    }

    // 客人页（webview）常常不在 /json/list 里：用宿主页的 webview.executeJavaScript 直接读
    const guests = await host.evaluate(`(async () => {
        const out = [];
        for (const w of [...document.querySelectorAll('.folia-mode webview')]) {
            const src = w.getAttribute('src') || '';
            try {
                const state = await w.executeJavaScript(${JSON.stringify(GUEST_PROBE)}, true);
                out.push({ src, state });
            } catch (error) {
                out.push({ src, error: String(error && error.message || error) });
            }
        }
        return out;
    })()`);
    console.log("[guests]", JSON.stringify(guests, null, 2));

    host.close();
};

await main();