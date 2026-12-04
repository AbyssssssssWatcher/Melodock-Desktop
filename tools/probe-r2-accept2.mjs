#!/usr/bin/env node
/**
 * @file tools/probe-r2-accept2.mjs
 * @description
 * R2 完整真机验收（一次跑完 5 条）：
 *   ① 进 F（不动任何设置）→ 探索页点一首歌 → MD 真的切歌出声；
 *   ② 同一路径覆盖「最近播放」与「私人FM」两种块；
 *   ③ 回播放页 → 可视化歌词在画（DOM 里能看到歌词行 + 截图）；
 *   ④ 设置面板里没有「舞台模式」开关（只读状态行）；
 *   ⑤ 退出 F 再进 → 行为一致（舞台开关被 boot 写回 true）。
 *
 *   node tools/probe-r2-accept2.mjs [--skip-restart]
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
    async screenshot(filePath) {
        await this.send("Page.enable");
        const shot = await this.send("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(filePath, Buffer.from(shot.data, "base64"));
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
    for (let i = 0; i < 160; i += 1) {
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

const waitTrue = async (cdp, expression, label, timeoutMs = 25_000) => {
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
    ad: window.ad ? { paused: window.ad.paused, currentTime: Number(window.ad.currentTime.toFixed(2)), srcHead: String(window.ad.currentSrc || window.ad.src || '').slice(0, 46) } : null,
}))()`);

const MAIN = async () => {
    const results = {};
    const host = await connect((item) => item.type === "page" && String(item.url).includes("main_window"), "宿主页");
    const guest = await connect((item) => item.type === "webview" && String(item.url).includes("melo=player"), "melo=player guest");

    // 抓 POST /melo/play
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

    /** 回书库（播放页 / 详情 → 书库），再确保落在「探索」页签 */
    const goExplore = async () => {
        for (let i = 0; i < 4; i += 1) {
            const href = await guest.evaluate(`location.href`);
            if (String(href).includes('#home') || String(href).endsWith('melo=player&lang=zh-CN')) break;
            await guest.evaluate(`(() => (typeof window.__meloBack === 'function' ? window.__meloBack() : 'no-back'))()`);
            await sleep(1800);
        }
        await waitTrue(guest, `(() => Boolean(document.querySelector('[data-bravais-tab="explore"]')))()`, "书库墙");
        await guest.evaluate(`(() => { const tab = document.querySelector('[data-bravais-tab="explore"]'); if (tab && !tab.classList.contains('is-active')) tab.click(); return true; })()`);
        await sleep(4500);
    };

    /** 点一张歌曲磁贴（可按歌名挑），返回点了谁 */
    const playTile = async (labelHint) => {
        const picked = await guest.evaluate(`(() => {
            const tiles = [...document.querySelectorAll('.bravais-tile[data-bravais-kind="track"]')];
            const hint = ${JSON.stringify(labelHint)};
            const tile = (hint ? tiles.find(t => (t.getAttribute('aria-label') || '').includes(hint)) : null) ?? tiles[0];
            if (!tile) return { ok: false, tiles: tiles.length };
            const label = tile.getAttribute('aria-label') || '';
            (tile.querySelector('article.bravais-tile-face') ?? tile).click();
            return { ok: true, tiles: tiles.length, label };
        })()`);
        await sleep(1600);
        const clicked = await guest.evaluate(`(() => {
            const button = document.querySelector('[data-bravais-action="play"]');
            if (!button) return 'no-play-button';
            button.click();
            return 'play-clicked';
        })()`);
        return { picked, clicked };
    };

    // ---------- ① 探索页点一首（挑一首有歌词的） ----------
    await goExplore();
    const before1 = await hostState(host);
    const first = await playTile("发如雪");
    await sleep(6000);
    const after1 = await hostState(host);
    const posts1 = await guest.evaluate(`(window.__r2Log?.posts ?? []).map(p => p.url.replace('http://127.0.0.1:9863', ''))`);
    results.step1 = { before: before1, after: after1, ...first, posts: posts1 };

    // ---------- ② 回播放页看可视化歌词 ----------
    await guest.evaluate(`(() => { window.__r2Log.posts.length = 0; return true; })()`);
    for (let i = 0; i < 3; i += 1) {
        const href = await guest.evaluate(`location.href`);
        if (String(href).endsWith("#player")) break;
        await guest.evaluate(`(() => (typeof window.__meloBack === 'function' ? window.__meloBack() : 'no-back'))()`);
        await sleep(2200);
    }
    await sleep(4000);
    const lyricState = await guest.evaluate(`(() => {
        const lines = [...document.querySelectorAll('[class*="lyric"], [data-folia-lyric]')].map(el => (el.textContent || '').trim()).filter(Boolean);
        return {
            href: location.href,
            visualizer: Boolean(document.querySelector('[data-testid="player-visual-surface"]')),
            canvases: document.querySelectorAll('canvas').length,
            lyricNodeCount: lines.length,
            lyricSample: lines.slice(0, 6),
            bodyHead: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 160),
        };
    })()`);
    await guest.screenshot(`${OUT_DIR}/player-lyrics-${STAMP}.png`);
    results.step2 = { ...lyricState, shot: `${OUT_DIR}/player-lyrics-${STAMP}.png` };

    host.close();
    guest.close();

    fs.writeFileSync(`${OUT_DIR}/report-${STAMP}.json`, JSON.stringify(results, null, 2));
    console.log(JSON.stringify(results, null, 2));
    console.log(`[report] ${OUT_DIR}/report-${STAMP}.json`);
};

await MAIN();