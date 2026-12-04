/**
 * @file tools/probe-td-md-checks.mjs
 * @description
 * T-D 复核的 MD 侧三条（用户反馈 ⑦⑧⑨ + ①⑥ 的宿主侧痕迹）：
 *
 * ⑦ 首页平台筛选图标居中：`.platform-filter` 的横向中点与视口中点差 ≤ 2px；
 * ⑧ 原生平台 icon 在歌单 / 歌曲封面右上角：首页卡片上 `.platform-cover-badge[data-platform]` 的数量与位置；
 * ⑨ 排行榜 / 搜索 / 歌单漫游的筛选器与首页同款：三个页面上都有 `.platform-filter[data-*]`（同一份 rail.tsx）。
 *
 * 另外顺手量 ⑥ 的皮肤面板：设置里点「皮肤」入口，面板要能打开（不白屏），
 * 由 tools/probe-skin-panel.mjs 单独跑；这里只记入口存在。
 *
 * 前置：应用以 `MELODOCK_DEBUG_PORT=9222` 启动；已按真实账号登录（3 个平台）。
 */

import path from "node:path";
import fs from "node:fs";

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
            // 端口还没起来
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

/** 筛选条：中点相对视口中点的偏移（居中判据）与图标数 */
const FILTER = `(() => {
    const node = document.querySelector(".platform-filter");
    if (!node) return { present: false };
    const rect = node.getBoundingClientRect();
    return {
        present: true,
        items: node.querySelectorAll(".platform-filter--item").length,
        platforms: [...node.querySelectorAll(".platform-filter--item")].map((item) => item.getAttribute("data-platform")),
        centerOffset: Math.round((rect.x + rect.width / 2) - innerWidth / 2),
        rect: { x: Math.round(rect.x), w: Math.round(rect.width), h: Math.round(rect.height) },
        cursor: getComputedStyle(node).cursor,
    };
})()`;

/** 封面角标 */
const BADGES = `(() => {
    const nodes = [...document.querySelectorAll(".platform-cover-badge[data-platform]")];
    return {
        count: nodes.length,
        platforms: [...new Set(nodes.map((node) => node.getAttribute("data-platform")))],
        topRight: nodes.slice(0, 3).map((node) => {
            const badge = node.getBoundingClientRect();
            const cover = node.parentElement?.getBoundingClientRect();
            return cover ? {
                platform: node.getAttribute("data-platform"),
                fromRight: Math.round(cover.right - badge.right),
                fromTop: Math.round(badge.top - cover.top),
                size: { w: Math.round(badge.width), h: Math.round(badge.height) },
            } : null;
        }),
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

    // 退出 F 模式（还在的话）
    await host.evaluate(`(() => {
        if (document.querySelector(".folia-mode")) document.querySelector(".folia-mode--exit")?.click();
        return true;
    })()`);
    await sleep(1500);

    const goto = async (hash, waitMs) => {
        await host.evaluate(`(() => { location.hash = ${JSON.stringify(hash)}; return true; })()`);
        await sleep(waitMs);
    };

    // ⑦⑧ 首页
    await goto("#/main/home", 5000);
    const homeFilter = await host.evaluate(FILTER);
    const homeBadges = await host.evaluate(BADGES);
    console.log("[home filter]", JSON.stringify(homeFilter));
    console.log("[home badges]", JSON.stringify(homeBadges));
    await shot(host, `td-5-home-${STAMP}.png`);

    // ⑨ 排行榜
    await goto("#/main/toplist", 5000);
    const toplistFilter = await host.evaluate(FILTER);
    console.log("[toplist filter]", JSON.stringify(toplistFilter));
    await shot(host, `td-6-toplist-${STAMP}.png`);

    // ⑨ 歌单漫游（推荐歌单广场）
    await goto("#/main/recommend-sheets", 5000);
    const sheetFilter = await host.evaluate(FILTER);
    console.log("[recommend-sheets filter]", JSON.stringify(sheetFilter));
    await shot(host, `td-7-sheets-${STAMP}.png`);

    // ⑨ 搜索
    await goto("#/main/search/周杰伦", 6000);
    const searchFilter = await host.evaluate(FILTER);
    console.log("[search filter]", JSON.stringify(searchFilter));
    await shot(host, `td-8-search-${STAMP}.png`);

    host.close();
};

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exitCode = 1;
});