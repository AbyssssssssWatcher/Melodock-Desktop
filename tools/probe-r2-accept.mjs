#!/usr/bin/env node
/**
 * @file tools/probe-r2-accept.mjs
 * @description
 * R2 真机验收：F 探索页（私人FM / 最近播放）点歌 → MeloDock 是否真的切歌出声、播放页是否画得出可视化。
 *
 * 全部真机操作，不 mock：
 *   1. 宿主首页 F 卡 → 进 Folia 模式（已在模式里就跳过）；
 *   2. 直连 `melo=player` 的 webview target（客人页 = 播放页 / 书库）；
 *   3. 客人页里装 fetch 记录器（抓 `POST /melo/play`）；
 *   4. 切到「探索」页签 → 点一张歌曲磁贴 → 点聚焦卡上的「播放」；
 *   5. 读宿主 `window.ad`（currentTime / paused / src）、顶栏曲目、客人页 href 与舞台开关。
 *
 *   node tools/probe-r2-accept.mjs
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
            }, 60_000);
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

const connectGuest = async () => {
    for (let i = 0; i < 160; i += 1) {
        const targets = await listTargets();
        const guest = targets.find((item) => item.type === "webview" && String(item.url).includes("melo=player") && item.webSocketDebuggerUrl);
        if (guest) {
            const cdp = new Cdp(guest.webSocketDebuggerUrl);
            await cdp.ready;
            await cdp.send("Runtime.enable");
            return cdp;
        }
        await sleep(500);
    }
    throw new Error("等不到 melo=player 的 webview target");
};

const connectHost = async () => {
    for (let i = 0; i < 160; i += 1) {
        const targets = await listTargets();
        const page = targets.find((item) => item.type === "page" && String(item.url).includes("main_window"));
        if (page?.webSocketDebuggerUrl) {
            const cdp = new Cdp(page.webSocketDebuggerUrl);
            await cdp.ready;
            await cdp.send("Runtime.enable");
            return cdp;
        }
        await sleep(500);
    }
    throw new Error("等不到宿主页 target");
};

const waitFor = async (cdp, expression, label, timeoutMs = 25_000) => {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
        last = await cdp.evaluate(expression);
        if (last && !last.__error && !last.__exception) return last;
        await sleep(400);
    }
    throw new Error(`等不到 ${label}：${JSON.stringify(last)}`);
};

const hostState = async (host) => host.evaluate(`(() => ({
    hash: location.hash,
    folia: document.querySelectorAll('.folia-mode').length,
    now: (document.querySelector('.folia-mode--now')?.textContent || '').slice(0, 60),
    ad: window.ad ? {
        paused: window.ad.paused,
        currentTime: Number(window.ad.currentTime.toFixed(2)),
        srcHead: String(window.ad.currentSrc || window.ad.src || '').slice(0, 52),
    } : null,
}))()`);

const guestState = async (guest) => guest.evaluate(`(() => ({
    href: location.href,
    stageFlag: localStorage.getItem('enable_now_playing_stage'),
    visualizer: Boolean(document.querySelector('[data-testid="player-visual-surface"]')),
    canvases: document.querySelectorAll('canvas').length,
    bodyHead: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 180),
    posts: (window.__r2Log?.posts ?? []).map(p => p.url.replace('http://127.0.0.1:9863', '')),
}))()`);

/** 在客人页里点「探索」页签并按 section 挑一张歌曲磁贴 → 点聚焦卡的播放键。 */
const playFromExplore = async (guest, sectionHint) => {
    await guest.evaluate(`(() => {
        const tab = document.querySelector('[data-bravais-tab="explore"]');
        if (tab && !tab.classList.contains('is-active')) tab.click();
        return true;
    })()`);
    await sleep(5000);

    const picked = await guest.evaluate(`(() => {
        const hint = ${JSON.stringify(sectionHint)};
        const tiles = [...document.querySelectorAll('.bravais-tile[data-bravais-kind="track"]')];
        const tile = hint && hint !== 'first'
            ? tiles.find(t => (t.getAttribute('aria-label') || t.textContent || '').includes(hint)) ?? tiles[0]
            : tiles[0];
        if (!tile) return { ok: false, tiles: tiles.length };
        const label = tile.getAttribute('aria-label') || (tile.textContent || '').trim().slice(0, 40);
        (tile.querySelector('article.bravais-tile-face') ?? tile).click();
        return { ok: true, tiles: tiles.length, label };
    })()`);
    await sleep(1500);
    const played = await guest.evaluate(`(() => {
        const button = document.querySelector('[data-bravais-action="play"]');
        if (!button) return 'no-play-button';
        button.click();
        return 'play-clicked';
    })()`);
    return { picked, played };
};

const main = async () => {
    const host = await connectHost();
    const guest = await connectGuest();
    console.log("[guest/attach]", JSON.stringify(await guestState(guest)));

    await guest.evaluate(`(() => {
        if (!window.__r2Log) {
            window.__r2Log = { posts: [], at: Date.now() };
            const rawFetch = window.fetch;
            window.fetch = function patchedFetch(input, init) {
                const url = typeof input === 'string' ? input : (input && input.url) || '';
                const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
                if (method === 'POST') window.__r2Log.posts.push({ url, at: Date.now() - window.__r2Log.at });
                return rawFetch.apply(this, arguments);
            };
        }
        window.__r2Log.posts.length = 0;
        return true;
    })()`);

    const before = await hostState(host);
    console.log("[host/before]", JSON.stringify(before));

    const result = await playFromExplore(guest, "first");
    console.log("[play]", JSON.stringify(result));

    for (let i = 0; i < 8; i += 1) {
        await sleep(1000);
        console.log(`[t+${i + 1}s]`, JSON.stringify(await hostState(host)));
    }
    console.log("[guest/after]", JSON.stringify(await guestState(guest)));

    await guest.screenshot(`${OUT_DIR}/player-${STAMP}.png`);
    console.log("[shot]", `${OUT_DIR}/player-${STAMP}.png`);

    host.close();
    guest.close();
};

await main();
