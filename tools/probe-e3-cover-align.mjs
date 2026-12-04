#!/usr/bin/env node
/**
 * @file tools/probe-e3-cover-align.mjs
 * @description
 * 验收「歌单 / 专辑封面水平对齐」：逐页读取 `getBoundingClientRect()`，
 * 计算同一行卡片封面 `top` 极差、封面尺寸是否一致、标题是否固定两行，并截图。
 *
 * 用法（先带 `MELODOCK_DEBUG_PORT=9222` 启动应用）：
 *   node tools/probe-e3-cover-align.mjs
 *
 * 产物：
 *   tools-out/e3-1-home-playlists.png
 *   tools-out/e3-2-home-albums.png
 *   tools-out/e3-3-recommend-sheets.png
 *   tools-out/e3-4-account-albums.png
 *   tools-out/e3-5-search-sheets.png
 *   tools-out/e3-6-home-narrow-900.png
 *   tools-out/e3-report.json
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { WebSocket } from "ws";

const PORT = "9222";
const OUT_DIR = path.resolve("tools-out");
const WAIT = 2200;

/** 页面内采样表达式：所有卡片网格一次收齐，路由不匹配的组为空数组 */
const SAMPLE_EXPR = `(() => {
    const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
            top: +r.top.toFixed(2),
            left: +r.left.toFixed(2),
            width: +r.width.toFixed(2),
            height: +r.height.toFixed(2),
        };
    };
    const sectionByTitle = (needle) =>
        [...document.querySelectorAll(".account-cards--section")].find((section) =>
            ((section.querySelector(".account-cards--title") || {}).textContent || "")
                .trim()
                .includes(needle),
        ) || null;
    const collect = (cardSelector, coverSelector, titleSelector, scope) => {
        const root = scope || document;
        return [...root.querySelectorAll(cardSelector)].map((card) => {
            const titleEl = card.querySelector(titleSelector);
            const titleStyle = titleEl ? getComputedStyle(titleEl) : null;
            const titleBox = titleEl ? titleEl.getBoundingClientRect() : null;
            const lineHeight = titleStyle ? parseFloat(titleStyle.lineHeight) : 0;
            return {
                title: (titleEl ? titleEl.textContent : "").trim().replace(/\\s+/g, " ").slice(0, 18),
                cover: rect(card.querySelector(coverSelector)),
                card: rect(card),
                titleHeight: titleBox ? +titleBox.height.toFixed(2) : null,
                titleLines: lineHeight ? Math.round(titleBox.height / lineHeight) : null,
                lineClamp: titleStyle ? titleStyle.webkitLineClamp : null,
                cardDisplay: getComputedStyle(card).display,
            };
        });
    };
    const sheetSection = sectionByTitle("收藏歌单");
    const albumSection = sectionByTitle("私藏专辑");
    return {
        route: location.hash,
        viewportWidth: window.innerWidth,
        homeSheets: sheetSection
            ? collect(
                  ".components--albumlike-item-container",
                  ".album-img-wrapper",
                  ".title",
                  sheetSection,
              )
            : [],
        homeAlbums: albumSection
            ? collect(
                  ".artist-view--album-card",
                  ".artist-view--album-cover",
                  ".artist-view--album-title",
                  albumSection,
              )
            : [],
        sheetPage: collect(
            ".recommend-sheet-card",
            ".recommend-sheet-card--cover",
            ".recommend-sheet-card--title",
        ),
        albumPage: collect(
            ".account-albums--container .artist-view--album-card",
            ".artist-view--album-cover",
            ".artist-view--album-title",
        ),
        searchSheets: collect(
            ".music-sheet-like-list--body .components--albumlike-item-container",
            ".album-img-wrapper",
            ".title",
        ),
        searchArtists: collect(
            ".search-result--artist-result-container .components--artist-item-container",
            ".artist-img-wrapper",
            ".title",
        ),
    };
})()`;

function connect(wsUrl) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        let seq = 0;
        const pending = new Map();
        ws.on("open", () => {
            resolve({
                send(method, params = {}) {
                    return new Promise((res, rej) => {
                        const id = (seq += 1);
                        pending.set(id, { res, rej });
                        ws.send(JSON.stringify({ id, method, params }));
                    });
                },
                close() {
                    ws.close();
                },
            });
        });
        ws.on("message", (raw) => {
            const msg = JSON.parse(String(raw));
            if (msg.id && pending.has(msg.id)) {
                const { res, rej } = pending.get(msg.id);
                pending.delete(msg.id);
                if (msg.error) {
                    rej(new Error(msg.error.message));
                } else {
                    res(msg.result);
                }
            }
        });
        ws.on("error", reject);
    });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 同一行 = `card.top` 取整到 1px 相同的卡片；返回该行封面 top 极差 */
function alignReport(cards) {
    const rows = new Map();
    for (const card of cards) {
        if (!card.card || !card.cover) {
            continue;
        }
        const key = Math.round(card.card.top);
        if (!rows.has(key)) {
            rows.set(key, []);
        }
        rows.get(key).push(card);
    }
    const result = [];
    for (const [top, row] of rows) {
        const coverTops = row.map((c) => c.cover.top);
        const coverWidths = row.map((c) => c.cover.width);
        result.push({
            rowTop: top,
            count: row.length,
            coverTopMin: Math.min(...coverTops),
            coverTopMax: Math.max(...coverTops),
            coverTopSpread: +(Math.max(...coverTops) - Math.min(...coverTops)).toFixed(2),
            coverWidthSpread: +(
                Math.max(...coverWidths) - Math.min(...coverWidths)
            ).toFixed(2),
            cardHeightSpread: +(
                Math.max(...row.map((c) => c.card.height)) -
                Math.min(...row.map((c) => c.card.height))
            ).toFixed(2),
            titleLines: [...new Set(row.map((c) => c.titleLines))].sort(),
            lineClamp: [...new Set(row.map((c) => c.lineClamp))].sort(),
            titles: row.map((c) => c.title),
        });
    }
    return result;
}

async function main() {
    fs.mkdirSync(OUT_DIR, { recursive: true });

    const targets = await (
        await fetch(`http://127.0.0.1:${PORT}/json/list`)
    ).json();
    const target = targets.find(
        (t) => t.type === "page" && String(t.url).includes("main_window"),
    );
    if (!target) {
        throw new Error(
            `找不到主窗口 target：${targets.map((t) => `${t.type} ${t.url}`).join(" | ")}`,
        );
    }

    const cdp = await connect(target.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");

    /** 页面内执行表达式 */
    const evaluate = async (expression) => {
        const result = await cdp.send("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true,
        });
        if (result.exceptionDetails) {
            throw new Error(
                result.exceptionDetails.exception?.description ??
                    result.exceptionDetails.text,
            );
        }
        return result.result ? result.result.value : undefined;
    };

    /** HashRouter 切路由（不重载页面，React 自己切） */
    const goto = async (route) => {
        await evaluate(
            `(() => { location.hash = ${JSON.stringify(`#${route}`)}; return location.hash; })()`,
        );
        await sleep(WAIT);
    };

    /** 滚动到元素（截图用；`block:'center'` 躲开顶栏与播放条） */
    const scrollTo = async (selector, index = 0) => {
        await evaluate(
            `(() => {
                const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}];
                if (el) el.scrollIntoView({ block: "center" });
                return !!el;
            })()`,
        );
        await sleep(600);
    };

    const shot = async (name) => {
        const result = await cdp.send("Page.captureScreenshot", {
            format: "png",
            captureBeyondViewport: false,
        });
        fs.writeFileSync(path.join(OUT_DIR, name), Buffer.from(result.data, "base64"));
        console.log(`[shot] ${name}`);
    };

    /** 轮询等待选择器出现（搜索页切 tab 后要发请求，固定 sleep 不够稳） */
    const waitFor = async (selector, timeout = 30000) => {
        const startedAt = Date.now();
        while (Date.now() - startedAt < timeout) {
            const found = await evaluate(
                `!!document.querySelector(${JSON.stringify(selector)})`,
            );
            if (found) {
                return true;
            }
            await sleep(400);
        }
        console.warn(`[waitFor] 超时：${selector}`);
        return false;
    };

    const sample = async () => {
        // 采样两次取后一次：tab 切换 / 数据到达时 React 会重建子树，
        // 单次采样可能正好落在卸载与重挂之间（表现为 0 张卡）。
        await evaluate(SAMPLE_EXPR);
        await sleep(600);
        return evaluate(SAMPLE_EXPR);
    };

    const report = {};

    // 每次验收从干净页面开始（避免上一次运行停在某个 tab、DOM 状态互相干扰）
    await cdp.send("Page.reload", { ignoreCache: false });
    await sleep(6000);

    // Folia 模式会顶掉整个主页外壳（首页不存在），先退出
    report.exitedFolia = await evaluate(`(() => {
        const exit = document.querySelector(".folia-mode--exit");
        if (exit) exit.click();
        return !!exit;
    })()`);
    if (report.exitedFolia) {
        await sleep(1200);
    }

    // ── 1. 首页「收藏歌单」+「私藏专辑」 ─────────────────────────────
    await goto("/main/home");
    // 账号卡片是异步取数（5 分钟缓存也可能在重取），等真实卡片出现再采样
    await waitFor(".account-cards--section .components--albumlike-item-container");
    await scrollTo(".account-cards--section", 1);
    report.home = await sample();
    await shot("e3-1-home-playlists.png");

    await scrollTo(".account-cards--section", 2);
    await shot("e3-2-home-albums.png");

    // ── 2. 歌单漫游（推荐歌单网格） ────────────────────────────────
    await goto("/main/recommend-sheets");
    await waitFor(".recommend-sheets--grid .recommend-sheet-card");
    await scrollTo(".recommend-sheets--grid");
    report.sheetPage = await sample();
    await shot("e3-3-recommend-sheets.png");

    // ── 3. 专辑页（账号收藏专辑网格） ──────────────────────────────
    await goto("/main/account-albums");
    await waitFor(".account-albums--container .artist-view--album-card");
    await scrollTo(".artist-view--album-grid");
    report.albumPage = await sample();
    await shot("e3-4-account-albums.png");

    /** 点搜索页某个 tab（文本匹配）；返回是否找到 */
    const clickSearchTab = (label) =>
        evaluate(`(() => {
            const tab = [...document.querySelectorAll(".tab-list-item")].find((el) =>
                (el.textContent || "").trim() === ${JSON.stringify(label)},
            );
            if (!tab) return false;
            tab.click();
            return true;
        })()`);

    // ── 4. 搜索结果「歌单」tab ─────────────────────────────────────
    await goto(`/main/search/${encodeURIComponent("周杰伦")}`);
    await sleep(1200);
    await waitFor(".tab-list-item");
    const clicked = await clickSearchTab("歌单");
    const sheetListSelector =
        ".music-sheet-like-list--body .components--albumlike-item-container";
    let sheetsReady = await waitFor(sheetListSelector);
    if (!sheetsReady) {
        // 搜索结果偶尔第一轮返回空（平台限流），再点一次 tab 触发重取
        await clickSearchTab("歌单");
        sheetsReady = await waitFor(sheetListSelector);
    }
    report.searchSheetsReady = sheetsReady;
    await scrollTo(".music-sheet-like-list--body");
    report.search = await sample();
    if (!report.search.searchSheets.length) {
        await clickSearchTab("歌单");
        await waitFor(sheetListSelector);
        await sleep(1600);
        report.search = await sample();
    }
    report.search.clickedTab = clicked;
    await shot("e3-5-search-sheets.png");

    // 搜索「专辑」tab：同一套 `MusicSheetlikeList` 卡片
    const clickedAlbum = await clickSearchTab("专辑");
    let albumsReady = await waitFor(sheetListSelector);
    if (!albumsReady) {
        await clickSearchTab("专辑");
        albumsReady = await waitFor(sheetListSelector);
    }
    report.searchAlbumsReady = albumsReady;
    await scrollTo(".music-sheet-like-list--body");
    report.searchAlbums = await sample();
    report.searchAlbums.clickedTab = clickedAlbum;
    await shot("e3-5b-search-albums.png");

    // 搜索「歌手」tab：`ArtistItem` 卡片
    const clickedArtist = await clickSearchTab("歌手");
    const artistSelector =
        ".search-result--artist-result-container .components--artist-item-container";
    const artistsReady = await waitFor(artistSelector);
    report.searchArtistsReady = artistsReady;
    await scrollTo(".search-result--artist-result-container .result-body");
    report.searchArtists = await sample();
    report.searchArtists.clickedTab = clickedArtist;
    await shot("e3-5c-search-artists.png");

    // ── 5. 窄窗口（900px）：对齐仍然成立 ──────────────────────────
    await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 900,
        height: 1000,
        deviceScaleFactor: 1,
        mobile: false,
    });
    await goto("/main/home");
    // 从搜索页切回首页会重新取「账号卡片」数据，等真实卡片出现再采样
    await waitFor(".account-cards--section .components--albumlike-item-container");
    await scrollTo(".account-cards--section", 1);
    await sleep(600);
    report.narrow = await sample();
    await shot("e3-6-home-narrow-900.png");
    await cdp.send("Emulation.clearDeviceMetricsOverride");

    // ── 汇总 ──────────────────────────────────────────────────────
    const summary = {
        homeSheets: alignReport(report.home.homeSheets),
        homeAlbums: alignReport(report.home.homeAlbums),
        sheetPage: alignReport(report.sheetPage.sheetPage),
        albumPage: alignReport(report.albumPage.albumPage),
        searchSheets: alignReport(report.search.searchSheets),
        searchAlbums: alignReport(report.searchAlbums.searchSheets),
        searchArtists: alignReport(report.searchArtists.searchArtists),
        narrowSheets: alignReport(report.narrow.homeSheets),
        narrowAlbums: alignReport(report.narrow.homeAlbums),
        viewportWidths: {
            normal: report.home.viewportWidth,
            narrow: report.narrow.viewportWidth,
        },
        searchTabClicked: report.search.clickedTab,
    };

    fs.writeFileSync(
        path.join(OUT_DIR, "e3-report.json"),
        JSON.stringify({ summary, raw: report }, null, 2),
    );
    console.log(JSON.stringify(summary, null, 2));

    cdp.close();
}

main().catch((error) => {
    console.error(error.stack || error.message);
    process.exit(1);
});