/**
 * @file tools/probe-fd-three.mjs
 * @description
 * T-D 真机验收（F 侧三条：② ③ ④）。应用需以 `MELODOCK_DEBUG_PORT=9222` 启动。
 *
 * 验的五件事（与任务书的验收 1~5 对齐）：
 * 1. 探索页「最近播放」= MD 本地最近播放（前 3 首与 MD 侧栏那份一致）；
 * 2. 资料库刷新按钮在**顶栏窗口按钮那一排**（与全屏 / 最小化 / 最大化 / 关闭同排），按下进入 60 秒冷却；
 * 3. 点歌曲块的播放键 → MD 真的开始播（歌名 + `window.ad.currentTime` 增长 + src 变化）；
 * 4. 歌曲块的标题磁贴可点放大（出现面板）；
 * 5. 面板「播放全部」→ 整批播放，第一首就是该块第一首。
 *
 * 用法：`node tools/probe-fd-three.mjs`
 */

import fs from "node:fs";
import path from "node:path";

const PORT = process.env.CDP_PORT ?? "9222";
const OUT_DIR = path.resolve(process.cwd(), "..", "tools-out");
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForTarget(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
            const list = await response.json();
            const hit = list.find(predicate);
            if (hit?.webSocketDebuggerUrl) return hit;
        } catch {
            // CDP 还没起来
        }
        await sleep(500);
    }
    throw new Error(`等待 ${label} 超时`);
}

class Cdp {
    constructor(url) {
        this.nextId = 1;
        this.pending = new Map();
        this.ws = new WebSocket(url);
        this.ready = new Promise((resolve, reject) => {
            this.ws.addEventListener("open", () => resolve());
            this.ws.addEventListener("error", (event) => reject(event.error ?? new Error("ws error")));
        });
        this.ws.addEventListener("message", (event) => {
            const message = JSON.parse(event.data);
            const pending = this.pending.get(message.id);
            if (!pending) return;
            this.pending.delete(message.id);
            if (message.error) pending.reject(new Error(message.error.message));
            else pending.resolve(message.result);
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
            }, 90_000);
        });
    }

    close() {
        try {
            this.ws.close();
        } catch {
            // ignore
        }
    }
}

async function evaluate(cdp, expression) {
    const result = await cdp.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
    });
    if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
}

async function shot(cdp, name) {
    const result = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const file = path.join(OUT_DIR, name);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
    console.log(`[shot] ${file}`);
    return file;
}

/** 主窗口此刻的播放状态（`window.ad` 是 MeloDock 的播放元素）。 */
const PLAYER_STATE = `(() => {
    const ad = window.ad;
    return {
        src: ad ? String(ad.currentSrc || ad.src || "").slice(0, 140) : null,
        time: ad ? Number(ad.currentTime.toFixed(2)) : null,
        paused: ad ? Boolean(ad.paused) : null,
        bar: (document.querySelector(".music-bar-container")?.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 160),
    };
})()`;

/** 点 Folia 侧栏导航（竖排文字） */
const navClick = (label) => `(() => {
    const nodes = [...document.querySelectorAll("button, [role='button'], [class*='nav'], a, div, span")];
    const el = nodes.find((node) => (node.textContent || "").trim() === ${JSON.stringify(label)});
    if (!el) return false;
    el.click();
    return true;
})()`;

/** 打开资料库（不在 Folia 模式就先进 Folia） */
async function openLibrary(main) {
    const buttonExpr = `[...document.querySelectorAll(".folia-mode--appearance-toggle")].find(
        (node) => (node.getAttribute("title") || "").startsWith("资料库"),
    )`;
    if (!(await evaluate(main, `Boolean(document.querySelector(".folia-mode"))`))) {
        await evaluate(main, `(() => { location.hash = "#/main/home"; return location.hash; })()`);
        await sleep(1500);
        await evaluate(main, `(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
        await sleep(3500);
    }
    const already = await evaluate(main, `(() => Boolean(document.querySelector(".folia-mode--library-webview")))()`);
    if (already) return waitForTarget((item) => item.type === "webview" && item.url.includes("melo=library"), 30_000, "资料库 webview");
    await evaluate(main, `(() => { ${buttonExpr}?.click(); return true; })()`);
    return waitForTarget((item) => item.type === "webview" && item.url.includes("melo=library"), 60_000, "资料库 webview");
}

async function main() {
    const page = await waitForTarget(
        (item) => item.type === "page" && item.url && !item.url.startsWith("devtools://"),
        30_000,
        "主窗口",
    );
    const main = new Cdp(page.webSocketDebuggerUrl);
    await main.ready;
    await main.send("Runtime.enable");
    await main.send("Page.enable");
    await main.send("Page.bringToFront");

    // ---------- 0. MD 本地「最近播放」前 3 首（验收 1 的对照） ----------
    // Folia 模式会把整个主页替换掉（切路由也看不到最近播放页），先退出模式再读。
    if (await evaluate(main, `Boolean(document.querySelector(".folia-mode"))`)) {
        await evaluate(main, `(() => { document.querySelector(".folia-mode--exit")?.click(); return true; })()`);
        await sleep(1500);
    }
    await evaluate(main, `(() => { location.hash = "#/main/recently_play"; return location.hash; })()`);
    await sleep(3200);
    const mdRecent = await evaluate(
        main,
        `(() => {
            const rows = [...document.querySelectorAll("tr")]
                .map((row) => (row.innerText || "").replace(/\\s+/g, " ").trim())
                .filter((text) => /^\\d+\\s/.test(text));
            return rows.slice(0, 3);
        })()`,
    );
    console.log("[md-recent]", JSON.stringify(mdRecent));

    // ---------- 1. 进 Folia + 打开资料库 ----------
    const webview = await openLibrary(main);
    const origin = new URL(webview.url).origin;
    const lib = new Cdp(webview.webSocketDebuggerUrl);
    await lib.ready;
    await lib.send("Runtime.enable");
    await lib.send("Page.enable");
    await sleep(3000);

    // ---------- 2. 顶栏刷新按钮（③） ----------
    const topbar = await evaluate(
        main,
        `(() => {
            const btn = document.querySelector("[data-folia-library-refresh]");
            const wins = [...document.querySelectorAll(".folia-mode--win")];
            return {
                exists: Boolean(btn),
                state: btn?.getAttribute("data-folia-library-refresh") ?? null,
                title: btn?.getAttribute("title") ?? null,
                rowOrder: wins.map((node) => node.getAttribute("title")),
                isFirstInRow: Boolean(btn) && wins[0] === btn,
                inWinClass: btn?.classList.contains("folia-mode--win") ?? false,
            };
        })()`,
    );
    console.log("[topbar-refresh]", JSON.stringify(topbar));
    await shot(main, `fd3-1-topbar-refresh-${STAMP}.png`);

    if (topbar.exists) {
        await evaluate(main, `(() => { document.querySelector("[data-folia-library-refresh]")?.click(); return true; })()`);
        await sleep(2500);
        const cooling = await evaluate(
            main,
            `(() => {
                const btn = document.querySelector("[data-folia-library-refresh]");
                return { state: btn?.getAttribute("data-folia-library-refresh"), title: btn?.getAttribute("title"), disabled: btn?.disabled };
            })()`,
        );
        console.log("[topbar-refresh-after-click]", JSON.stringify(cooling));
        await shot(main, `fd3-2-topbar-refresh-cooling-${STAMP}.png`);
    }

    // ---------- 3. 探索页数据（②：最近播放来自 MD 本地历史） ----------
    const explore = await evaluate(
        lib,
        `fetch(${JSON.stringify(`${origin}/melo/provider/explore`)}, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ limit: 30 }),
        }).then((response) => response.json()).then((page) => ({
            sections: (page?.sections ?? []).map((section) => ({
                id: section.id,
                title: section.title,
                count: section.items?.length ?? 0,
                firstThree: (section.items ?? []).slice(0, 3).map((item) => item?.song?.name ?? item?.collection?.name ?? ""),
                firstThreeIds: (section.items ?? []).slice(0, 3).map((item) => item?.song?.id ?? ""),
            })),
        }))`,
    );
    console.log("[provider-explore]", JSON.stringify(explore, null, 2));

    // ---------- 4. 探索页 UI + 标题磁贴放大（④-2/3） ----------
    await evaluate(lib, navClick("探索"));
    await sleep(6000);
    await shot(lib, `fd3-3-explore-${STAMP}.png`);

    const headings = await evaluate(
        lib,
        `(() => [...document.querySelectorAll("[data-bravais-kind='heading']")].map((node) => ({
            text: (node.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 60),
            slot: node.getAttribute("data-bravais-slot"),
        })))()`,
    );
    console.log("[headings]", JSON.stringify(headings));
    await shot(lib, `fd3-4-headings-${STAMP}.png`);

    const headingTarget = (headings ?? []).find((item) => item.text.includes("最近播放")) ?? (headings ?? [])[0];
    let panel = null;
    if (headingTarget) {
        // 直接点标题磁贴（按文字找；DOM 上没有稳定的 key 选择器）
        await evaluate(
            lib,
            `(() => {
                const nodes = [...document.querySelectorAll("[data-bravais-kind='heading']")];
                const el = nodes.find((node) => (node.innerText || "").includes(${JSON.stringify(headingTarget.text.slice(0, 8))})) ?? nodes[0];
                el?.click();
                return Boolean(el);
            })()`,
        );
        await sleep(2000);
        panel = await evaluate(
            lib,
            `(() => {
                const root = document.querySelector("[data-bravais-explore-section]");
                if (!root) return null;
                const rows = [...root.querySelectorAll("[data-bravais-explore-song]")];
                return {
                    title: (root.querySelector("[data-bravais-explore-section-title]")?.textContent || "").trim(),
                    rows: rows.length,
                    firstThree: rows.slice(0, 3).map((row) => (row.querySelector("strong")?.textContent || "").trim()),
                    hasPlayAll: Boolean(root.querySelector("[data-bravais-action='play-section-all']")),
                };
            })()`,
        );
        console.log("[section-panel]", JSON.stringify(panel));
        await shot(lib, `fd3-5-section-panel-${STAMP}.png`);
    }

    // ---------- 5. 点一行播放（④-1：真的切歌） ----------
    const before = await evaluate(main, PLAYER_STATE);
    console.log("[player-before]", JSON.stringify(before));

    if (panel) {
        await evaluate(lib, `(() => { const row = document.querySelector("[data-bravais-explore-song]"); row?.click(); return Boolean(row); })()`);
        await sleep(4000);
        const afterClick = await evaluate(main, PLAYER_STATE);
        await sleep(4000);
        const afterGrow = await evaluate(main, PLAYER_STATE);
        console.log("[player-after-row-click]", JSON.stringify(afterClick));
        console.log("[player-after-row-click+4s]", JSON.stringify(afterGrow));
        await shot(lib, `fd3-6-row-playing-${STAMP}.png`);

        // ---------- 6. 播放全部（④-3） ----------
        await evaluate(lib, `(() => { document.querySelector("[data-bravais-action='close-explore-section']")?.click(); return true; })()`);
        await sleep(1200);
        await evaluate(
            lib,
            `(() => {
                const nodes = [...document.querySelectorAll("[data-bravais-kind='heading']")];
                const el = nodes.find((node) => (node.innerText || "").includes(${JSON.stringify(headingTarget?.text?.slice(0, 8) ?? "最近播放")})) ?? nodes[0];
                el?.click();
                return Boolean(el);
            })()`,
        );
        await sleep(2000);
        await evaluate(lib, `(() => { document.querySelector("[data-bravais-action='play-section-all']")?.click(); return true; })()`);
        await sleep(5000);
        const afterPlayAll = await evaluate(main, PLAYER_STATE);
        console.log("[player-after-play-all]", JSON.stringify(afterPlayAll));
        await shot(lib, `fd3-7-play-all-${STAMP}.png`);
    }

    lib.close();
    main.close();
    console.log("PROBE_RESULT: DONE");
}

main().catch((error) => {
    console.error("[fatal]", error.message);
    process.exitCode = 1;
});