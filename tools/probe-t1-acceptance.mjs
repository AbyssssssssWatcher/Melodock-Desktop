/**
 * @file tools/probe-t1-acceptance.mjs
 * @description
 * T1 三个数据 bug 的**真机 UI 验收**（MD 侧）。应用需带调试端口启动：
 * `MELODOCK_DEBUG_PORT=9222 npm start`。
 *
 * 覆盖：
 * 1. 首页平台筛选切「网易云」→「电台」区每条 `SongTile` 的 `<img src>` 非空（bug ①）；
 * 2. 切「酷狗」→ 点「猜你喜欢」第一张歌单 → 等路由 `/main/musicsheet/kg/<id>` →
 *    统计 `music-list` 曲目数（bug ②，不能一直 loading）；
 * 3. 返回首页 → 点「收藏歌单」第一张 → 统计曲目数（bug ③）；
 * 4. 截图留档到 `../tools-out/t1-*.png`。
 *
 * 用法：`node tools/probe-t1-acceptance.mjs [--port 9222]`
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const PORT = process.env.CDP_PORT ?? "9222";
const OUT_DIR = path.resolve(process.cwd(), "..", "tools-out");
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 极简 CDP 客户端（单 target）。
 *
 * @param wsUrl target 的 webSocketDebuggerUrl
 */
class Cdp {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.nextId = 1;
        this.pending = new Map();
        this.ready = new Promise((resolve, reject) => {
            this.ws.addEventListener("open", () => resolve(), { once: true });
            this.ws.addEventListener("error", reject, { once: true });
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
                pending.reject(new Error(`${message.error.message} (code ${message.error.code})`));
            } else {
                pending.resolve(message.result);
            }
        });
    }

    async send(method, params = {}) {
        await this.ready;
        const id = this.nextId;
        this.nextId += 1;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    /**
     * 在页面里求值（awaitPromise + returnByValue）。
     *
     * @param expression JS 表达式
     */
    async evaluate(expression) {
        const result = await this.send("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
        });
        if (result.exceptionDetails) {
            throw new Error(
                `页面求值异常：${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`,
            );
        }
        return result.result?.value;
    }

    /** 截图（PNG 落盘） */
    async screenshot(name) {
        const shot = await this.send("Page.captureScreenshot", { format: "png" });
        const file = path.join(OUT_DIR, `t1-${STAMP}-${name}.png`);
        fs.mkdirSync(OUT_DIR, { recursive: true });
        fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
        return file;
    }

    close() {
        try {
            this.ws.close();
        } catch {
            // ignore
        }
    }
}

/** 等主窗口 target */
async function waitForMainTarget(timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
            const list = await response.json();
            const page = list.find(
                (item) =>
                    item.type === "page" &&
                    typeof item.url === "string" &&
                    item.url.includes("/main_window"),
            );
            if (page?.webSocketDebuggerUrl) {
                return page;
            }
        } catch {
            // 应用还没起来
        }
        await sleep(500);
    }
    throw new Error(`等不到主窗口 target（CDP ${PORT}）`);
}

/** 轮询直到表达式返回真值 */
async function waitUntil(cdp, expression, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = await cdp.evaluate(expression).catch(() => null);
        if (value) {
            return value;
        }
        await sleep(400);
    }
    throw new Error(`等待超时：${label}`);
}

const report = { stamp: STAMP, steps: [] };
const cdp = new Cdp((await waitForMainTarget()).webSocketDebuggerUrl);

try {
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    // 保证在首页
    await waitUntil(
        cdp,
        `location.hash === "#/main/home"`,
        30_000,
        "路由回到首页",
    ).catch(async () => {
        await cdp.evaluate(`location.hash = "#/main/home"`);
        await sleep(1500);
    });

    /** 点某个平台 chip 并等数据刷新 */
    const selectPlatform = async (platform) => {
        await cdp.evaluate(
            `document.querySelector('.platform-filter--item[data-platform="${platform}"]')?.click()`,
        );
        await sleep(1200);
    };

    /** 读某个区块的歌曲封面情况 */
    const readSection = (title) => `
        (() => {
            const section = [...document.querySelectorAll('.account-cards--section')]
                .find((node) => node.querySelector('.account-cards--title')?.textContent?.includes(${JSON.stringify(title)}));
            if (!section) { return null; }
            const tiles = [...section.querySelectorAll('.song-tile')];
            const images = [...section.querySelectorAll('.song-tile img')];
            return {
                title: ${JSON.stringify(title)},
                tiles: tiles.length,
                images: images.length,
                nonEmptyArtwork: images.filter((img) => {
                    const src = img.getAttribute('src') || '';
                    return src && !src.startsWith('data:');
                }).length,
                sample: images.slice(0, 4).map((img) => (img.getAttribute('src') || '').slice(0, 90)),
                cards: section.querySelectorAll('.components--albumlike-item-container').length,
            };
        })()
    `;

    // ── ① wy 电台封面 ──
    await selectPlatform("wy");
    const wyRadio = await waitUntil(
        cdp,
        `(() => { const r = ${readSection("电台")}; return r && r.tiles > 0 ? r : null; })()`,
        60_000,
        "网易云电台数据",
    );
    report.steps.push({ step: "wy-radio-cover", ...wyRadio });
    report.steps.push({ step: "wy-home-shot", file: await cdp.screenshot("wy-home") });

    // ── ② kg 猜你喜欢点开 ──
    await selectPlatform("kg");
    const kgFeatured = await waitUntil(
        cdp,
        `(() => {
            const section = [...document.querySelectorAll('.account-cards--section')]
                .find((node) => node.querySelector('.account-cards--title')?.textContent?.includes('猜你喜欢'));
            const cards = section ? [...section.querySelectorAll('.components--albumlike-item-container')] : [];
            return cards.length ? { cards: cards.length } : null;
        })()`,
        60_000,
        "酷狗猜你喜欢卡片",
    );
    report.steps.push({ step: "kg-featured-cards", ...kgFeatured });

    // 点第一张卡片
    await cdp.evaluate(`
        (() => {
            const section = [...document.querySelectorAll('.account-cards--section')]
                .find((node) => node.querySelector('.account-cards--title')?.textContent?.includes('猜你喜欢'));
            const card = section?.querySelector('.components--albumlike-item-container');
            card?.click();
            return Boolean(card);
        })()
    `);
    const featuredRoute = await waitUntil(
        cdp,
        `location.hash.startsWith('#/main/musicsheet/kg/') ? location.hash : null`,
        30_000,
        "猜你喜欢歌单路由",
    );
    report.steps.push({ step: "kg-featured-route", route: featuredRoute });

    const featuredTracks = await waitUntil(
        cdp,
        `(() => {
            const items = document.querySelectorAll('.music-list .music-list-title, .music-list--item, .music-list-row');
            const titles = [...document.querySelectorAll('.music-list-title--text')].map((node) => node.textContent);
            if (!titles.length && !items.length) { return null; }
            return { rows: titles.length || items.length, first: titles.slice(0, 3) };
        })()`,
        60_000,
        "猜你喜欢曲目列表",
    );
    report.steps.push({ step: "kg-featured-tracks", ...featuredTracks });
    report.steps.push({ step: "kg-featured-shot", file: await cdp.screenshot("kg-featured") });

    // ── ③ kg 收藏歌单点开 ──
    await cdp.evaluate(`location.hash = "#/main/home"`);
    await sleep(1500);
    const kgPlaylists = await waitUntil(
        cdp,
        `(() => {
            const section = [...document.querySelectorAll('.account-cards--section')]
                .find((node) => node.querySelector('.account-cards--title')?.textContent?.includes('收藏歌单'));
            const cards = section ? [...section.querySelectorAll('.components--albumlike-item-container')] : [];
            return cards.length ? { cards: cards.length, titles: cards.slice(0, 4).map((c) => c.querySelector('.title')?.textContent) } : null;
        })()`,
        60_000,
        "酷狗收藏歌单卡片",
    );
    report.steps.push({ step: "kg-playlists-cards", ...kgPlaylists });

    // 优先点非「默认收藏」的第一张（count=0 的空系统列表会如实报错，不是本次 bug）
    const clickedPlaylist = await cdp.evaluate(`
        (() => {
            const section = [...document.querySelectorAll('.account-cards--section')]
                .find((node) => node.querySelector('.account-cards--title')?.textContent?.includes('收藏歌单'));
            const cards = section ? [...section.querySelectorAll('.components--albumlike-item-container')] : [];
            const target = cards.find((c) => !(c.querySelector('.title')?.textContent || '').includes('默认收藏')) ?? cards[0];
            target?.click();
            return target ? (target.querySelector('.title')?.textContent || '') : null;
        })()
    `);
    report.steps.push({ step: "kg-playlists-click", title: clickedPlaylist });

    const playlistRoute = await waitUntil(
        cdp,
        `location.hash.startsWith('#/main/musicsheet/kg/') ? location.hash : null`,
        30_000,
        "收藏歌单路由",
    );
    report.steps.push({ step: "kg-playlists-route", route: playlistRoute });

    const playlistTracks = await waitUntil(
        cdp,
        `(() => {
            const titles = [...document.querySelectorAll('.music-list-title--text')].map((node) => node.textContent);
            return titles.length ? { rows: titles.length, first: titles.slice(0, 3) } : null;
        })()`,
        60_000,
        "收藏歌单曲目列表",
    );
    report.steps.push({ step: "kg-playlists-tracks", ...playlistTracks });
    report.steps.push({ step: "kg-playlists-shot", file: await cdp.screenshot("kg-playlist") });

    console.log(JSON.stringify(report, null, 2));
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, `t1-acceptance-${STAMP}.json`), JSON.stringify(report, null, 2));
} catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    console.error("[probe] FAILED", report.error);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, `t1-acceptance-${STAMP}.json`), JSON.stringify(report, null, 2));
    process.exitCode = 1;
} finally {
    cdp.close();
}