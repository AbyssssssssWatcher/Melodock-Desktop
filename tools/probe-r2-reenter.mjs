#!/usr/bin/env node
/**
 * @file tools/probe-r2-reenter.mjs
 * @description
 * R2 验收第 ⑤ 条：退出 F 再进（不动任何设置）→ 舞台是否照旧开着、探索页点歌是否照旧让 MD 真播。
 *
 *   node tools/probe-r2-reenter.mjs
 */

import fs from "node:fs";

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const OUT_DIR = "tools-out/r2-accept";
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
fs.mkdirSync(OUT_DIR, { recursive: true });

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

const listTargets = async () => (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json());

const connect = async (predicate, label) => {
    for (let i = 0; i < 200; i += 1) {
        const targets = await listTargets();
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

const waitTrue = async (cdp, expression, label, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        last = await cdp.evaluate(expression);
        if (last && !last.__error && !last.__exception) return last;
        await sleep(400);
    }
    throw new Error(`等不到 ${label}: ${JSON.stringify(last)}`);
};

const hostState = async (host) => host.evaluate(`(() => ({
    folia: document.querySelectorAll('.folia-mode').length,
    now: (document.querySelector('.folia-mode--now')?.textContent || '').slice(0, 60),
    ad: window.ad ? { paused: window.ad.paused, currentTime: Number(window.ad.currentTime.toFixed(2)), srcHead: String(window.ad.currentSrc || window.ad.src || '').slice(0, 44) } : null,
}))()`);

const main = async () => {
    const host = await connect((item) => item.type === "page" && String(item.url).includes("main_window"), "宿主页");

    // 关掉可能还开着的外观大棚
    if (await host.evaluate(`Boolean(document.querySelector('.folia-mode--appearance-webview'))`)) {
        await host.evaluate(`(() => { const b = [...document.querySelectorAll('.folia-mode--top button')].find(x => (x.getAttribute('title') || '').startsWith('外观设置')); b?.click(); return true; })()`);
        await sleep(2500);
    }

    // 退出 F 模式
    if (await host.evaluate(`Boolean(document.querySelector('.folia-mode'))`)) {
        await host.evaluate(`(() => { document.querySelector('.folia-mode--exit')?.click(); return true; })()`);
        await waitTrue(host, `(() => document.querySelectorAll('.folia-mode').length === 0)()`, "退出 Folia 模式", 20_000);
    }
    await sleep(2000);
    console.log("[exit]", JSON.stringify(await hostState(host)));

    // 重新进入（首页 F 卡）
    await host.evaluate(`(() => { location.hash = '#/main/home'; return true; })()`);
    await sleep(1500);
    await waitTrue(host, `(() => { const card = document.querySelector('.hero-card--folia'); if (!card) return false; card.click(); return true; })()`, "Folia 卡", 20_000);
    await waitTrue(host, `Boolean(document.querySelector('.folia-mode--webview'))`, "舞台 webview", 40_000);
    await sleep(4000);
    console.log("[re-enter]", JSON.stringify(await hostState(host)));

    const guest = await connect((item) => item.type === "webview" && String(item.url).includes("melo=player"), "melo=player guest");
    await waitTrue(guest, `(typeof window.__meloBack === 'function')`, "guest __meloBack", 30_000);
    const guestBoot = await guest.evaluate(`(() => ({ href: location.href, stageFlag: localStorage.getItem('enable_now_playing_stage'), visualizer: Boolean(document.querySelector('[data-testid="player-visual-surface"]')) }))()`);
    console.log("[guest/boot]", JSON.stringify(guestBoot));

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

    // 播放页 → 书库 → 探索
    for (let i = 0; i < 4; i += 1) {
        const href = await guest.evaluate(`location.href`);
        if (String(href).includes("#home") || String(href).endsWith("melo=player&lang=zh-CN")) break;
        await guest.evaluate(`(() => (typeof window.__meloBack === 'function' ? window.__meloBack() : 'no-back'))()`);
        await sleep(1800);
    }
    await waitTrue(guest, `(() => Boolean(document.querySelector('[data-bravais-tab="explore"]')))()`, "书库墙", 30_000);
    await guest.evaluate(`(() => { const tab = document.querySelector('[data-bravais-tab="explore"]'); if (tab && !tab.classList.contains('is-active')) tab.click(); return true; })()`);
    await sleep(4500);

    const before = await hostState(host);
    const clicked = await guest.evaluate(`(() => {
        const tiles = [...document.querySelectorAll('.bravais-tile[data-bravais-kind="track"]')];
        if (!tiles.length) return { ok: false };
        (tiles[0].querySelector('article.bravais-tile-face') ?? tiles[0]).click();
        return { ok: true, label: tiles[0].getAttribute('aria-label') || '' };
    })()`);
    await sleep(1600);
    const play = await guest.evaluate(`(() => { const b = document.querySelector('[data-bravais-action="play"]'); if (!b) return 'no-play-button'; b.click(); return 'play-clicked'; })()`);
    await sleep(6000);
    const after = await hostState(host);
    const posts = await guest.evaluate(`(window.__r2Log?.posts ?? []).map(p => p.url.replace('http://127.0.0.1:9863', ''))`);

    const report = { guestBoot, before, clicked, play, after, posts };
    fs.writeFileSync(`${OUT_DIR}/reenter-${STAMP}.json`, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    console.log(`[report] ${OUT_DIR}/reenter-${STAMP}.json`);

    host.close();
    guest.close();
    process.exit(0);
};

await main();