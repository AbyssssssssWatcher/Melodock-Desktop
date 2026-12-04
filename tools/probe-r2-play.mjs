#!/usr/bin/env node
/**
 * @file tools/probe-r2-play.mjs
 * @description
 * R2 验收：F 探索页 / 书库点歌在宿主模式下要真的让 MD 播起来（不再只跳播放页）。
 *
 * 用法：
 *   node tools/probe-r2-play.mjs --step look                    只打印墙上可见的块标题
 *   node tools/probe-r2-play.mjs --step find --text 私人         拖墙找标题里带「私人」的块，找到就停
 *   node tools/probe-r2-play.mjs --step click --text 私人        （先 find）点块标题 → 面板 → 点第 1 行歌
 *
 * 依赖：应用以 MELODOCK_DEBUG_PORT=9222 启动；Folia 处于 melo=player 表面（R2 的舞台）。
 */

import fs from "node:fs";
import path from "node:path";
import { WebSocket } from "ws";

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const args = process.argv.slice(2);
const argOf = (name, fallback = "") => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const STEP = argOf("--step", "look");
const TEXT = argOf("--text", "");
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
                    reject(new Error(`${method} timeout`));
                }
            }, 45_000);
        });
    }
    async evaluate(expression) {
        try {
            const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
            if (result.exceptionDetails) {
                return { __exception: result.exceptionDetails.exception?.description ?? result.exceptionDetails.text };
            }
            return result.result.value;
        } catch (error) {
            return { __error: String(error.message ?? error) };
        }
    }
    async drag(x0, y0, x1, y1, steps = 14) {
        await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x: x0, y: y0, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse" });
        for (let i = 1; i <= steps; i += 1) {
            const x = x0 + ((x1 - x0) * i) / steps;
            const y = y0 + ((y1 - y0) * i) / steps;
            await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1, pointerType: "mouse" });
            await sleep(20);
        }
        await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x1, y: y1, button: "left", buttons: 0, clickCount: 1, pointerType: "mouse" });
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
    for (let i = 0; i < 120; i += 1) {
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
    ad: window.ad ? { paused: window.ad.paused, currentTime: Number(window.ad.currentTime.toFixed(2)), srcHead: String(window.ad.currentSrc || window.ad.src || '').slice(0, 52) } : null,
}))()`);

const headingsOf = (guest) => guest.evaluate(`JSON.stringify([...document.querySelectorAll('[data-bravais-heading]')].map(el => ({
    key: el.getAttribute('data-bravais-heading'),
    text: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
})))`);

const main = async () => {
    const host = await connect((item) => item.type === "page" && String(item.url).includes("main_window"), "宿主页");
    const guest = await connect((item) => item.type === "webview" && String(item.url).includes("melo="), "Folia guest");

    console.log("[href]", await guest.evaluate("location.href"));

    if (STEP === "look") {
        console.log("[headings]", await headingsOf(guest));
        console.log("[host]", JSON.stringify(await hostState(host)));
        host.close();
        guest.close();
        return;
    }

    if (STEP === "shot") {
        const OUT = argOf("--out", ".shots/r2-play.png");
        await guest.send("Page.enable");
        const shot = await guest.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
        const outPath = path.resolve(OUT);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, Buffer.from(shot.data, "base64"));
        console.log("[shot]", outPath);
        console.log("[href]", await guest.evaluate("location.href"));
        console.log("[host]", JSON.stringify(await hostState(host)));
        host.close();
        guest.close();
        return;
    }

    // 书库页签：缝上的页签平时是收起的，先悬停缝把页签展开，再按真实鼠标点。
    if (STEP === "tab") {
        const KEY = argOf("--tab", "playlist");
        await guest.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 805, y: 500, pointerType: "mouse" });
        await sleep(1200);
        const rect = await guest.evaluate(`(() => {
            const el = document.querySelector('[data-bravais-tab=${JSON.stringify(KEY)}]');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };
        })()`);
        console.log("[tab-rect]", JSON.stringify(rect));
        if (rect && rect.w > 0 && rect.h > 0) {
            await guest.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y, pointerType: "mouse" });
            await sleep(300);
            await guest.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse" });
            await guest.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", buttons: 0, clickCount: 1, pointerType: "mouse" });
            await sleep(2500);
        }
        console.log("[tabs]", await guest.evaluate(`JSON.stringify([...document.querySelectorAll('[data-bravais-tab]')].map(el => el.getAttribute('data-bravais-tab') + (String(el.className).includes('is-active') ? '*' : '')))`));
        console.log("[kinds]", await guest.evaluate(`JSON.stringify([...new Set([...document.querySelectorAll('[data-bravais-slot]')].map(el => el.getAttribute('data-bravais-kind')))])`));
        console.log("[layer]", await guest.evaluate(`document.querySelector('[data-bravais-layer]')?.getAttribute('data-bravais-layer') ?? null`));
        host.close();
        guest.close();
        return;
    }

    // 在 guest 里记下所有 POST（/melo/play 的证据）
    await guest.evaluate(`(() => {
        if (!window.__r2Log) {
            window.__r2Log = { posts: [] };
            const rawFetch = window.fetch;
            window.fetch = function patchedFetch(input, init) {
                const url = typeof input === 'string' ? input : (input && input.url) || '';
                const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
                if (method === 'POST') {
                    let body = null;
                    try { body = JSON.parse(String(init && init.body)); } catch { body = String(init && init.body).slice(0, 120); }
                    window.__r2Log.posts.push({ url, body, at: Date.now() });
                }
                return rawFetch.apply(this, arguments);
            };
        }
        window.__r2Log.posts.length = 0;
        window.__r2Log.errors = [];
        window.addEventListener('error', (event) => window.__r2Log.errors.push(String(event.message || event.error)));
        window.addEventListener('unhandledrejection', (event) => window.__r2Log.errors.push('rejection: ' + String(event.reason)));
        return true;
    })()`);

    const findHeading = async () => {
        const raw = await headingsOf(guest);
        const list = typeof raw === "string" ? JSON.parse(raw) : [];
        return list.find((heading) => TEXT && heading.text.includes(TEXT)) ?? null;
    };

    let target = await findHeading();
    if (!target && STEP === "find") {
        const moves = [
            [1250, 950, 1250, 260],
            [1250, 950, 380, 950],
            [1250, 950, 380, 260],
            [1300, 300, 1300, 980],
        ];
        for (const [x0, y0, x1, y1] of moves) {
            await guest.drag(x0, y0, x1, y1);
            await sleep(1400);
            target = await findHeading();
            console.log("[drag]", `${x0},${y0} -> ${x1},${y1}`, target ? `FOUND ${target.key}` : "not yet");
            if (target) break;
        }
    }
    console.log("[target]", JSON.stringify(target));
    if (!target) {
        console.log("[headings]", await headingsOf(guest));
        host.close();
        guest.close();
        process.exit(3);
    }

    if (STEP !== "click") {
        host.close();
        guest.close();
        return;
    }

    const before = await hostState(host);
    const opened = await guest.evaluate(`(() => {
        const node = [...document.querySelectorAll('[data-bravais-heading]')].find(el => el.getAttribute('data-bravais-heading') === ${JSON.stringify(target.key)});
        if (!node) return false;
        (node.querySelector('article.bravais-tile-face') ?? node).click();
        return true;
    })()`);
    await sleep(1800);
    const panel = await guest.evaluate(`(() => {
        const root = document.querySelector('[data-bravais-explore-section]');
        if (!root) return { open: false };
        const rows = [...root.querySelectorAll('[data-bravais-explore-song]')];
        return { open: true, title: root.querySelector('[data-bravais-explore-section-title]')?.textContent?.trim() ?? null, rows: rows.length,
            first: rows.slice(0, 3).map(row => (row.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 34)) };
    })()`);
    console.log("[panel]", opened, JSON.stringify(panel));

    const clicked = await guest.evaluate(`(() => {
        const rows = [...(document.querySelector('[data-bravais-explore-section]')?.querySelectorAll('[data-bravais-explore-song]') ?? [])];
        if (!rows.length) return 'no-rows';
        rows[0].click();
        return (rows[0].textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
    })()`);
    console.log("[row-click]", clicked);

    for (let i = 0; i < 8; i += 1) {
        await sleep(1000);
        console.log(`[t+${i + 1}s]`, JSON.stringify(await hostState(host)));
    }
    console.log("[host/before]", JSON.stringify(before));
    console.log("[posts]", JSON.stringify(await guest.evaluate(`(window.__r2Log?.posts ?? []).filter(p => p.url.includes('/melo/')).map(p => ({ url: p.url.replace('http://127.0.0.1:9863', ''), ids: p.body?.ids?.length ?? null, index: p.body?.index ?? null }))`)));
    const lyrics = await guest.evaluate(`(() => {
        const root = document.querySelector('[data-folium-part]') || document.body;
        const text = (root.innerText || '').split('\\n').map(line => line.trim()).filter(Boolean);
        return { hash: location.hash, lines: text.slice(0, 14) };
    })()`);
    console.log("[lyrics]", JSON.stringify(lyrics));
    console.log("[errors]", JSON.stringify(await guest.evaluate(`(window.__r2Log?.errors ?? [])`)));

    host.close();
    guest.close();
};

await main();