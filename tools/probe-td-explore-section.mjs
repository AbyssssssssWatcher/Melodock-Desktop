/**
 * @file tools/probe-td-explore-section.mjs
 * @description
 * T-D 真机验收（用户反馈 ②③④）：
 *
 * ② 探索页「最近播放」来自 MD 本地历史 —— 在资料库页面里直接问 `/melo/provider/explore`，
 *    看第一栏是不是 `recent` / 「最近播放」且有条目；同时确认 Folia 自己那栏已不再重复出现。
 * ③ 刷新按钮在顶栏窗口按钮那一排 —— 量 `.folia-mode--lib-refresh` 与四颗窗口按钮的矩形：
 *    同一行（top/cy 差 < 4px）、在它们左边、资料库一关就消失、冷却里显示秒数。
 * ④ 歌曲块标题磁贴可点开 + 「播放全部」——
 *    点一张 `[data-bravais-heading]` 的标题磁贴 → 出现面板（标题 / 副标题 / 行 / 播放全部）；
 *    点「播放全部」→ MD `window.ad` 真的出声且歌名换成本块第一首；
 *    再点面板里另一行 → 又换一首（切歌）。
 *
 * 前置：应用以 `MELODOCK_DEBUG_PORT=9222` 启动。
 * 用法：`node tools/probe-td-explore-section.mjs`
 */

import fs from "node:fs";
import path from "node:path";

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const OUT = path.resolve(process.cwd(), "..", "tools-out");
const STAMP = Date.now().toString().slice(-6);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForTarget(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
            const found = list.find(predicate);
            if (found?.webSocketDebuggerUrl) return found;
        } catch {
            // 端口还没起来，继续等
        }
        await sleep(500);
    }
    throw new Error(`等不到 ${label}`);
}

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
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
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

/** MD 播放器状态：`window.ad`（宿主唯一的声源）+ mediaSession 元数据 */
const MD_STATE = `(() => {
    const ad = window.ad;
    const meta = navigator.mediaSession?.metadata;
    return {
        paused: ad?.paused ?? null,
        currentTime: typeof ad?.currentTime === "number" ? Number(ad.currentTime.toFixed(2)) : null,
        readyState: ad?.readyState ?? null,
        mediaTitle: meta?.title ?? null,
        mediaArtist: meta?.artist ?? null,
    };
})()`;

/** Folia 页面里的 <audio>：必须一直 paused=true / src=""（声音只能来自 MD） */
const FOLIA_AUDIO = `(() => [...document.querySelectorAll("audio")].map((a) => ({ src: a.src, paused: a.paused })))()`;

/** 探索页的标题磁贴（`data-bravais-heading` 是这次新加的钩子） */
const HEADINGS = `(() => [...document.querySelectorAll("[data-bravais-heading]")].map((node) => {
    const face = node.querySelector("article.bravais-tile-face") ?? node;
    const rect = face.getBoundingClientRect();
    return {
        key: node.getAttribute("data-bravais-heading"),
        label: (face.getAttribute("aria-label") || "").trim(),
        x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width),
        cursor: getComputedStyle(face).cursor,
        visible: rect.width > 40 && rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth,
    };
}))()`;

/** 顶栏：刷新按钮与四颗窗口按钮是不是同一排 */
const TOPBAR = `(() => {
    const rect = (node) => { const r = node.getBoundingClientRect(); return { x: Math.round(r.x), cy: Math.round(r.y + r.height / 2), h: Math.round(r.height) }; };
    const refresh = document.querySelector(".folia-mode--lib-refresh");
    const wins = [...document.querySelectorAll(".folia-mode--win")].filter((node) => node !== refresh);
    const row = [...document.querySelectorAll(".folia-mode--top > *")];
    return {
        hasRefresh: Boolean(refresh),
        refresh: refresh ? rect(refresh) : null,
        refreshState: refresh ? refresh.getAttribute("data-folia-library-refresh") : null,
        refreshDisabled: refresh ? refresh.disabled : null,
        refreshTitle: refresh ? refresh.getAttribute("title") : null,
        refreshText: refresh ? (refresh.textContent || "").trim() : null,
        windows: wins.map(rect),
        sameRow: refresh ? wins.every((node) => Math.abs(rect(node).cy - rect(refresh).cy) < 4) : false,
        refreshBeforeWindows: refresh ? wins.every((node) => rect(node).x > rect(refresh).x) : false,
        rowOrder: row.map((node) => (node.className || "").toString().split(" ").filter(Boolean).slice(-1)[0] || node.tagName),
        rowTops: row.map((node) => Math.round(node.getBoundingClientRect().y)),
    };
})()`;

async function shot(cdp, name) {
    const result = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(OUT, { recursive: true });
    const file = path.join(OUT, name);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
    console.log(`[shot] ${file}`);
    return file;
}

const main = async () => {
    const page = await waitForTarget((item) => item.type === "page" && !item.url.startsWith("devtools://"), 90_000, "主窗口");
    const host = new Cdp(page.webSocketDebuggerUrl);
    await host.ready;
    await host.send("Runtime.enable");
    await host.send("Page.enable");

    // ---- 进 Folia 模式 ----
    if (!(await host.evaluate(`Boolean(document.querySelector(".folia-mode"))`))) {
        await host.evaluate(`(() => { location.hash = "#/main/home"; return true; })()`);
        await sleep(1500);
        await host.evaluate(`(() => {
            const entry = document.querySelector(".folia-entry-btn") ?? document.querySelector(".hero-card--folia");
            entry?.click();
            return Boolean(entry);
        })()`);
        for (let i = 0; i < 80; i += 1) {
            if (await host.evaluate(`Boolean(document.querySelector(".folia-mode webview[src]"))`)) break;
            await sleep(250);
        }
        await sleep(3000);
    }
    console.log("[mode] folia-mode =", await host.evaluate(`Boolean(document.querySelector(".folia-mode"))`));

    // ---- 打开资料库 ----
    if (!(await host.evaluate(`Boolean(document.querySelector("webview[src*='melo=library']"))`))) {
        await host.evaluate(`(() => {
            const button = [...document.querySelectorAll(".folia-mode--appearance-toggle")]
                .find((node) => (node.getAttribute("title") || "").startsWith("资料库"));
            button?.click();
            return Boolean(button);
        })()`);
    }
    const webview = await waitForTarget((item) => item.type === "webview" && item.url.includes("melo=library"), 120_000, "资料库 webview");
    const lib = new Cdp(webview.webSocketDebuggerUrl);
    await lib.ready;
    await lib.send("Runtime.enable");
    await lib.send("Page.enable");

    for (let i = 0; i < 40; i += 1) {
        const ready = await lib.evaluate(`document.readyState === "complete" && Boolean(document.querySelector("#root")?.children.length)`).catch(() => false);
        if (ready) break;
        await sleep(1000);
    }
    await sleep(2500);

    // ---- ③ 顶栏刷新按钮 ----
    const topbar = await host.evaluate(TOPBAR);
    console.log("[topbar]", JSON.stringify(topbar));
    await shot(host, `td-1-topbar-${STAMP}.png`);

    // ---- ② 探索页数据源 ----
    const explore = await lib.evaluate(`fetch("/melo/provider/explore", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ limit: 20, offset: 0 }) })
        .then((response) => response.json())
        .then((data) => (data.sections ?? []).map((section) => ({ id: section.id, title: section.title, items: (section.items ?? []).length, kind: (section.items ?? [])[0]?.kind ?? null })))`);
    console.log("[explore sections]", JSON.stringify(explore));

    // ---- 切到「探索」页签 ----
    const clicked = await lib.evaluate(`(() => {
        const nodes = [...document.querySelectorAll("button, [role='button'], [class*='nav'], a, div, span")];
        const el = nodes.find((node) => (node.textContent || "").trim() === "探索");
        if (!el) return false;
        el.click();
        return true;
    })()`);
    console.log("[explore tab] clicked =", clicked);
    await sleep(6000);
    const headings = await lib.evaluate(HEADINGS);
    console.log("[headings]", JSON.stringify(headings.slice(0, 8)));
    const wallText = await lib.evaluate(`(document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 300)`);
    console.log("[wall text]", wallText);

    // ---- ④-a 点标题磁贴放大（必须挑**歌曲块**：纯歌单块按设计不响应，见 bravaisExploreSectionStore） ----
    const SONG_BLOCKS = ["heading:recent", "heading:hot", "heading:new", "heading:radio"];
    const target = headings.find((heading) => SONG_BLOCKS.includes(heading.key)) ?? headings[0];
    const opened = await lib.evaluate(`(() => {
        const node = document.querySelector('[data-bravais-heading=${JSON.stringify(target?.key ?? "")}]');
        if (!node) return false;
        (node.querySelector("article.bravais-tile-face") ?? node).click();
        return true;
    })()`);
    await sleep(1200);
    const panel = await lib.evaluate(`(() => {
        const root = document.querySelector("[data-bravais-explore-section]");
        if (!root) return { open: false };
        const rows = [...root.querySelectorAll("[data-bravais-explore-song]")];
        return {
            open: true,
            key: root.getAttribute("data-bravais-explore-section"),
            title: root.querySelector("[data-bravais-explore-section-title]")?.textContent?.trim() ?? null,
            subtitle: root.querySelector(".bravais-seam-meta")?.textContent?.trim() ?? null,
            rows: rows.length,
            firstRows: rows.slice(0, 3).map((row) => (row.textContent || "").replace(/\\s+/g, " ").trim()),
            currentRows: rows.filter((row) => row.className.includes("is-current")).length,
            playAll: Boolean(root.querySelector('[data-bravais-action="play-section-all"]')),
            playAllText: root.querySelector('[data-bravais-action="play-section-all"]')?.textContent?.trim() ?? null,
        };
    })()`);
    console.log("[panel]", JSON.stringify({ opened, ...panel }));
    await shot(host, `td-2-section-panel-${STAMP}.png`);

    // ---- ④-b 播放全部 ----
    const before = await host.evaluate(MD_STATE);
    await lib.evaluate(`(() => {
        const root = document.querySelector("[data-bravais-explore-section]");
        root?.querySelector('[data-bravais-action="play-section-all"]')?.click();
        return true;
    })()`);
    await sleep(6000);
    const afterAll = await host.evaluate(MD_STATE);
    const foliaAudioAll = await lib.evaluate(FOLIA_AUDIO);
    const currentRow = await lib.evaluate(`(() => {
        const row = document.querySelector("[data-bravais-explore-section] [data-bravais-explore-song].is-current");
        return row ? (row.textContent || "").replace(/\\s+/g, " ").trim() : null;
    })()`);
    console.log("[play all]", JSON.stringify({ before, after: afterAll, foliaAudio: foliaAudioAll, currentRow }));

    // ---- ④-c 面板还在吗？再点面板里第 2 行：切歌 ----
    const panelAfterAll = await lib.evaluate(`Boolean(document.querySelector("[data-bravais-explore-section]"))`);
    if (!panelAfterAll) {
        await lib.evaluate(`(() => {
            const node = document.querySelector('[data-bravais-heading=${JSON.stringify(target?.key ?? "")}]');
            (node?.querySelector("article.bravais-tile-face") ?? node)?.click();
            return true;
        })()`);
        await sleep(1200);
    }
    const rowLabel = await lib.evaluate(`(() => {
        const rows = [...document.querySelectorAll("[data-bravais-explore-section] [data-bravais-explore-song]")];
        return rows[1] ? (rows[1].textContent || "").replace(/\\s+/g, " ").trim() : null;
    })()`);
    const beforeRow = await host.evaluate(MD_STATE);
    const switched = await lib.evaluate(`(() => {
        const rows = [...document.querySelectorAll("[data-bravais-explore-section] [data-bravais-explore-song]")];
        if (!rows[1]) return false;
        rows[1].click();
        return true;
    })()`);
    await sleep(7000);
    const afterRow = await host.evaluate(MD_STATE);
    const currentRowAfter = await lib.evaluate(`(() => {
        const row = document.querySelector("[data-bravais-explore-section] [data-bravais-explore-song].is-current");
        return row ? (row.textContent || "").replace(/\\s+/g, " ").trim() : null;
    })()`);
    console.log("[play row 2]", JSON.stringify({ panelKept: panelAfterAll, rowLabel, switched, before: beforeRow, after: afterRow, currentRow: currentRowAfter }));
    await shot(host, `td-3-playing-${STAMP}.png`);

    // ---- ④-d 墙上的歌曲磁贴：点一首 → 真的播并切歌 ----
    const wallTile = await lib.evaluate(`(() => {
        const node = document.querySelector("[data-library-entry]");
        if (!node) return null;
        const face = node.querySelector("article.bravais-tile-face") ?? node;
        return { label: (face.getAttribute("aria-label") || "").trim() };
    })()`);
    const beforeTile = await host.evaluate(MD_STATE);
    const tileClicked = await lib.evaluate(`(() => {
        const node = document.querySelector("[data-library-entry]");
        (node?.querySelector("article.bravais-tile-face") ?? node)?.click();
        return true;
    })()`);
    await sleep(2500);
    const focusPlay = await lib.evaluate(`(() => {
        const button = document.querySelector('[data-bravais-action="play"]');
        if (!button) return false;
        button.click();
        return true;
    })()`);
    await sleep(7000);
    const afterTile = await host.evaluate(MD_STATE);
    console.log("[wall song tile]", JSON.stringify({ wallTile, tileClicked, focusPlay, before: beforeTile, after: afterTile }));

    // ---- 关上资料库：刷新按钮应当消失 ----
    await host.evaluate(`(() => {
        const button = [...document.querySelectorAll(".folia-mode--appearance-toggle")]
            .find((node) => (node.getAttribute("title") || "").startsWith("资料库"));
        button?.click();
        return true;
    })()`);
    await sleep(1500);
    console.log("[topbar after library closed]", JSON.stringify(await host.evaluate(TOPBAR)));

    host.close();
    lib.close();
};

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exitCode = 1;
});