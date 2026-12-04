#!/usr/bin/env node
/**
 * @file tools/probe-r2-fm.mjs
 * @description
 * R2 验收第 ② 条：**私人FM 块**里的歌，在播放页（舞台开着）点下去也要 MD 真播。
 *
 * 走用户在墙上能看到的那条路：点「电台 私人FM」标题磁贴 → 打开这个块的面板 → 点里面一首。
 *
 *   node tools/probe-r2-fm.mjs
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
            }, 45_000);
        });
    }
    async evaluate(expression) {
        try {
            const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
            if (result.exceptionDetails) return { __exception: result.exceptionDetails.exception?.description ?? result.exceptionDetails.text };
            return result.result.value;
        } catch (error) {
            return { __error: String(error.message ?? error) };
        }
    }
    close() {
        try {
            this.ws.close();
        } catch {
            // ignore
        }
    }
}

const connect = async (predicate, label) => {
    for (let i = 0; i < 160; i += 1) {
        const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
        const found = targets.find((item) => item.webSocketDebuggerUrl && predicate(item));
        if (found) {
            const cdp = new Cdp(found.webSocketDebuggerUrl);
            await cdp.ready;
            await cdp.send("Runtime.enable");
            return cdp;
        }
        await sleep(500);
    }
    throw new Error(`等不到 ${label}`);
};

const hostState = async (host) => host.evaluate(`(() => ({
    now: (document.querySelector('.folia-mode--now')?.textContent || '').slice(0, 60),
    ad: window.ad ? { paused: window.ad.paused, currentTime: Number(window.ad.currentTime.toFixed(2)), srcHead: String(window.ad.currentSrc || window.ad.src || '').slice(0, 44) } : null,
}))()`);

const main = async () => {
    const host = await connect((item) => item.type === "page" && String(item.url).includes("main_window"), "宿主页");
    const guest = await connect((item) => item.type === "webview" && String(item.url).includes("melo=player"), "guest");

    await guest.evaluate(`(() => {
        if (!window.__r2Log) {
            window.__r2Log = { posts: [] };
            const rawFetch = window.fetch;
            window.fetch = function patchedFetch(input, init) {
                const url = typeof input === 'string' ? input : (input && input.url) || '';
                const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
                if (method === 'POST') window.__r2Log.posts.push({ url, at: Date.now() });
                return rawFetch.apply(this, arguments);
            };
        }
        window.__r2Log.posts.length = 0;
        return true;
    })()`);

    // 回书库 → 探索页签
    for (let i = 0; i < 4; i += 1) {
        const href = await guest.evaluate(`location.href`);
        console.log(`[step] ${href}`);
        if (String(href).includes("#home") || String(href).endsWith("melo=player&lang=zh-CN")) break;
        await guest.evaluate(`(() => (typeof window.__meloBack === 'function' ? window.__meloBack() : 'no-back'))()`);
        await sleep(1800);
    }
    await sleep(2000);
    await guest.evaluate(`(() => { const tab = document.querySelector('[data-bravais-tab="explore"]'); if (tab && !tab.classList.contains('is-active')) tab.click(); return true; })()`);
    await sleep(4500);

    const headings = await guest.evaluate(`(() => [...document.querySelectorAll('[data-bravais-heading]')].map(el => ({ key: el.getAttribute('data-bravais-heading'), text: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40) })))()`);
    console.log("[headings]", JSON.stringify(headings));

    const radio = (headings ?? []).find((heading) => heading.key === "heading:radio") ?? (headings ?? [])[0];
    const opened = await guest.evaluate(`(() => {
        const node = document.querySelector('[data-bravais-heading=${JSON.stringify(radio?.key ?? "")}]');
        if (!node) return false;
        (node.querySelector('article.bravais-tile-face') ?? node).click();
        return true;
    })()`);
    await sleep(1600);
    const panel = await guest.evaluate(`(() => {
        const root = document.querySelector('[data-bravais-explore-section]');
        if (!root) return { open: false };
        const rows = [...root.querySelectorAll('[data-bravais-explore-song]')];
        return { open: true, key: root.getAttribute('data-bravais-explore-section'), title: root.querySelector('[data-bravais-explore-section-title]')?.textContent?.trim() ?? null, rows: rows.length, first: rows.slice(0, 3).map(r => (r.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40)) };
    })()`);
    console.log("[panel]", opened, JSON.stringify(panel));

    const before = await hostState(host);
    const rowClick = await guest.evaluate(`(() => {
        const root = document.querySelector('[data-bravais-explore-section]');
        const rows = [...(root?.querySelectorAll('[data-bravais-explore-song]') ?? [])];
        if (rows.length < 2) return 'not-enough-rows';
        rows[1].click();
        return (rows[1].textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
    })()`);
    console.log("[row-click]", rowClick);

    for (let i = 0; i < 6; i += 1) {
        await sleep(1000);
        console.log(`[t+${i + 1}s]`, JSON.stringify(await hostState(host)));
    }
    console.log("[host/before]", JSON.stringify(before));
    console.log("[posts]", JSON.stringify(await guest.evaluate(`(window.__r2Log?.posts ?? []).map(p => p.url.replace('http://127.0.0.1:9863', ''))`)));

    host.close();
    guest.close();
};

await main();