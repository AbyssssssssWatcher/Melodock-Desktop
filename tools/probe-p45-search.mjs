/**
 * @file tools/probe-p45-search.mjs
 * @description
 * 第 5 条需求真机验收（一条脚本跑完 4 条证据）：
 *
 * 1. 搜索「周杰伦」出结果；点第 2 首 → 主窗口 `window.ad.currentTime` 增长；
 * 2. 点搜索结果里的歌手名 → 歌手页（热门歌曲 / 专辑）；
 * 3. 切搜索的「专辑」分页 → 点一张专辑 → 专辑页有曲目；
 * 4. 资料库五分类（歌单 / 推荐 / 探索 / 专辑 / 本地）都还能打开。
 *
 * 前置：应用以 `MELODOCK_DEBUG_PORT=9222` 启动。
 * 用法：`node tools/probe-p45-search.mjs`
 */

import fs from "node:fs";
import path from "node:path";

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const OUT = path.resolve(process.cwd(), "..", "tools-out");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log(...args);

async function waitForTarget(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
            const found = list.find(predicate);
            if (found?.webSocketDebuggerUrl) return found;
        } catch {
            // ignore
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
        this.errors = [];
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
            if (entry) {
                this.pending.delete(message.id);
                if (message.error) entry.reject(new Error(message.error.message));
                else entry.resolve(message.result);
                return;
            }
            if (message.method === "Runtime.consoleAPICalled" && message.params?.type === "error") {
                this.errors.push((message.params.args ?? [])
                    .map((arg) => arg.value ?? arg.description ?? "")
                    .join(" ")
                    .slice(0, 300));
            }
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
        const result = await this.send("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true,
        });
        if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        }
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

async function shot(cdp, name) {
    const result = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(OUT, { recursive: true });
    const file = path.join(OUT, name);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
    log(`[shot] ${file}`);
    return file;
}

const MD_STATE = `(() => {
    const ad = window.ad;
    const meta = navigator.mediaSession?.metadata;
    return {
        paused: ad?.paused ?? null,
        currentTime: typeof ad?.currentTime === "number" ? Number(ad.currentTime.toFixed(2)) : null,
        duration: typeof ad?.duration === "number" ? Number(ad.duration.toFixed(2)) : null,
        title: meta?.title ?? null,
        artist: meta?.artist ?? null,
    };
})()`;

const BODY = `(document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 300)`;
const TAB_LABELS = `(() => [...document.querySelectorAll("[role='tab']")]
    .map((node) => (node.innerText || "").replace(/\\s+/g, " ").trim())
    .filter(Boolean))()`;

/** 等一个条件成立（页内表达式） */
async function waitFor(cdp, expression, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = await cdp.evaluate(expression).catch(() => false);
        if (value) return true;
        await sleep(700);
    }
    throw new Error(`等不到 ${label}`);
}

const openSearchAndType = async (lib, query) => {
    await lib.evaluate(`(() => { location.hash = ""; return true; })()`);
    await sleep(1200);
    const opened = await lib.evaluate(`(() => {
        const tool = document.querySelector('[data-bravais-seam-action="search"]');
        if (!tool) return "no-tool";
        tool.click();
        return "clicked";
    })()`);
    if (opened !== "clicked") throw new Error(`打开搜索失败：${opened}`);
    await sleep(1000);
    await lib.evaluate(`(() => {
        const input = document.querySelector('input[name="bravais-search"]');
        if (!input) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, ${JSON.stringify("周杰伦")});
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.form?.requestSubmit();
        return true;
    })()`);
    await waitFor(lib, `document.querySelectorAll(".search-row").length > 1`, 40_000, "搜索结果");
};

const selectKind = async (lib, label) => {
    const result = await lib.evaluate(`(() => {
        const tab = [...document.querySelectorAll(".search-kinds button.search-kind")]
            .find((node) => (node.querySelector(".search-kind-label")?.textContent || "").trim() === ${JSON.stringify(label)});
        if (!tab) return "no-tab";
        tab.click();
        return "clicked";
    })()`);
    if (result !== "clicked") throw new Error(`切换搜索分页失败：${label} / ${result}`);
    await sleep(1200);
};

const main = async () => {
    const page = await waitForTarget(
        (item) => item.type === "page" && !item.url.startsWith("devtools://"),
        60_000,
        "主窗口",
    );
    const mainCdp = new Cdp(page.webSocketDebuggerUrl);
    await mainCdp.ready;
    await mainCdp.send("Runtime.enable");
    await mainCdp.send("Page.enable");

    // ---- 进入 Folia 模式 + 资料库 ----
    if (!(await mainCdp.evaluate(`Boolean(document.querySelector(".folia-mode"))`))) {
        await mainCdp.evaluate(`(() => { location.hash = "#/main/home"; return true; })()`);
        await sleep(1500);
        await mainCdp.evaluate(`(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
        await sleep(4000);
    }
    if (!(await mainCdp.evaluate(`Boolean(document.querySelector("webview[src*='melo=library']"))`))) {
        await mainCdp.evaluate(`(() => {
            [...document.querySelectorAll(".folia-mode--appearance-toggle")]
                .find((node) => (node.getAttribute("title") || "").startsWith("资料库"))?.click();
            return true;
        })()`);
        await sleep(1500);
    } else {
        /**
         * 资料库已经开着时先卸掉再打开：上一次验证可能把它留在搜索页 / 专辑页，
         * 那会让「首页五分类」这一步读到搜索结果的分页 tab。重挂一次保证从首页开始。
         */
        await mainCdp.evaluate(`(() => {
            [...document.querySelectorAll(".folia-mode--appearance-toggle")]
                .find((node) => (node.getAttribute("title") || "").startsWith("资料库"))?.click();
            return true;
        })()`);
        await sleep(1200);
        await mainCdp.evaluate(`(() => {
            [...document.querySelectorAll(".folia-mode--appearance-toggle")]
                .find((node) => (node.getAttribute("title") || "").startsWith("资料库"))?.click();
            return true;
        })()`);
        await sleep(3000);
    }

    const webview = await waitForTarget(
        (item) => item.type === "webview" && item.url.includes("melo=library"),
        120_000,
        "资料库 webview",
    );
    const lib = new Cdp(webview.webSocketDebuggerUrl);
    await lib.ready;
    await lib.send("Runtime.enable");
    await lib.send("Page.enable");
    await waitFor(
        lib,
        `document.readyState === "complete" && Boolean(document.querySelector("#root")?.children.length)`,
        40_000,
        "资料库挂载",
    );
    await sleep(1500);

    // ---- 验收 4：五分类都在（进搜索前先在首页读） ----
    const categories = ["歌单", "推荐", "探索", "专辑", "本地"];
    const tabs = await lib.evaluate(TAB_LABELS);
    log("[home tabs]", JSON.stringify(tabs));
    const missing = categories.filter((name) => !tabs.includes(name));
    if (missing.length) {
        throw new Error(`资料库五分类缺了：${missing.join(" / ")}（实际：${tabs.join(" | ")}）`);
    }
    await shot(lib, "p45-1-home.png");

    // ---- 验收 1：搜索「周杰伦」 ----
    await openSearchAndType(lib, "周杰伦");
    log("[search body]", JSON.stringify(await lib.evaluate(BODY)));
    await shot(lib, "p45-2-search.png");

    // ---- 验收 2：点歌手名 → 歌手页 ----
    const artistClicked = await lib.evaluate(`(() => {
        const rows = [...document.querySelectorAll(".search-row")];
        for (const row of rows) {
            const target = [...row.querySelectorAll("button")]
                .find((button) => !button.disabled && (button.innerText || "").trim() === "周杰伦");
            if (target) { target.click(); return "clicked"; }
        }
        return "not-found";
    })()`);
    if (artistClicked !== "clicked") throw new Error("搜索结果里没有可点的歌手名");
    await waitFor(lib, `location.hash.includes("/artist/")`, 30_000, "歌手页");
    await sleep(5000);
    log("[artist hash]", await lib.evaluate(`location.hash`));
    log("[artist body]", JSON.stringify(await lib.evaluate(BODY)));
    await shot(lib, "p45-3-artist.png");

    // ---- 验收 3：搜索「专辑」分页 → 专辑页 ----
    await lib.evaluate(`(() => { history.back(); return true; })()`);
    await waitFor(lib, `location.hash.startsWith("#search/")`, 20_000, "回到搜索页");
    await selectKind(lib, "专辑");
    await waitFor(lib, `document.querySelectorAll("button.search-row").length > 0`, 40_000, "专辑搜索结果");
    const albumLabel = await lib.evaluate(`(() => {
        const row = document.querySelector("button.search-row");
        const label = (row.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 100);
        row.click();
        return label;
    })()`);
    log("[album clicked]", JSON.stringify(albumLabel));
    await waitFor(lib, `location.hash.includes("/album/")`, 30_000, "专辑页");
    await sleep(6000);
    log("[album hash]", await lib.evaluate(`location.hash`));
    log("[album body]", JSON.stringify(await lib.evaluate(BODY)));
    await shot(lib, "p45-4-album.png");

    // ---- 验收 1（点播）：回搜索 → 点第 2 首 → MD currentTime 增长 ----
    await lib.evaluate(`(() => { history.back(); return true; })()`);
    await waitFor(lib, `location.hash.startsWith("#search/")`, 20_000, "回到搜索页");
    await selectKind(lib, "单曲");
    await waitFor(lib, `document.querySelectorAll(".search-row").length > 1`, 40_000, "单曲搜索结果");
    const initial = await mainCdp.evaluate(MD_STATE);
    const playedLabel = await lib.evaluate(`(() => {
        // 挑一首**不是当前在播**的结果，才能证明「点了它才切歌」
        const current = ${JSON.stringify(initial?.title ?? "")};
        const rows = [...document.querySelectorAll(".search-row")];
        const row = rows.find((item) => {
            const title = [...item.querySelectorAll("button")]
                .map((button) => (button.innerText || "").trim())
                .find(Boolean) || "";
            return title && title !== current;
        }) ?? rows[1] ?? rows[0];
        if (!row) return "no-row";
        const text = (row.innerText || "").replace(/\\s+/g, " ").slice(0, 80);
        const play = row.querySelector("button[aria-label*='播放']") ?? row.querySelector("button");
        play.click();
        return text;
    })()`);
    log("[played]", JSON.stringify(playedLabel));

    const before = initial;
    await sleep(2500);
    const first = await mainCdp.evaluate(MD_STATE);
    await sleep(3500);
    const second = await mainCdp.evaluate(MD_STATE);
    log("[md before]", JSON.stringify(before));
    log("[md t1]", JSON.stringify(first));
    log("[md t2]", JSON.stringify(second));
    const grew = first.currentTime !== null && second.currentTime !== null
        && second.currentTime > first.currentTime + 1;
    const switched = Boolean(initial?.title) && Boolean(second.title) && second.title !== initial.title;
    log("[currentTime grew]", grew, "paused=", second.paused, "title switched=", switched);
    await shot(mainCdp, "p45-5-md-playing.png");
    if (!grew || !(second.paused === false)) {
        throw new Error("点搜索结果后宿主没有持续播放");
    }

    // ---- 五分类再读一次（没被搜索 / 歌手 / 专辑页弄坏） ----
    await lib.evaluate(`(() => { history.back(); return true; })()`);
    await sleep(1500);
    log("[tabs after]", JSON.stringify(await lib.evaluate(TAB_LABELS)));
    log("[lib errors]", JSON.stringify(lib.errors.slice(-5)));

    mainCdp.close();
    lib.close();
    log("[ok] 4 条验收证据完成");
};

main().catch((error) => {
    console.error("[fail]", error);
    process.exitCode = 1;
});