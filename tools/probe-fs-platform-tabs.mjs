/**
 * @file tools/probe-fs-platform-tabs.mjs
 * @description
 * F-2 验收探针：搜索页平台筛选改成「MeloDock 那一行」的位置与样式（大字 / 下划线页签），去掉「全部」，
 * 只保留平台名，且原来那排平台胶囊不再存在。
 *
 * 证据：
 * 1. 搜索框下方那一行是 `.search-source` 平台页签（字体 / 下划线宽度 / 选中态），不是「MeloDock」；
 * 2. `.search-platforms` 不存在、页面上没有「全部」；
 * 3. 点「QQ音乐」→ 抓 `POST /melo/provider/search` 的请求体带 `platform:"tx"`，结果封面域名变成 QQ 的；
 * 4. 分类导航（01 单曲 … 04 歌单）不变，点「专辑」仍能切换。
 *
 * 前置：应用以 `MELODOCK_DEBUG_PORT=9222` 启动，`res/folia` 已同步新产物。
 * 用法：`node tools/probe-fs-platform-tabs.mjs`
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
        } catch { /* ignore */ }
        await sleep(500);
    }
    throw new Error(`等不到 ${label}`);
}

class Cdp {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.nextId = 1;
        this.pending = new Map();
        this.listeners = new Map();
        this.ready = new Promise((resolve, reject) => {
            this.ws.addEventListener("open", () => resolve(), { once: true });
            this.ws.addEventListener("error", (error) => reject(error), { once: true });
        });
        this.ws.addEventListener("message", (event) => {
            let message;
            try { message = JSON.parse(event.data); } catch { return; }
            const entry = message.id ? this.pending.get(message.id) : null;
            if (entry) {
                this.pending.delete(message.id);
                if (message.error) entry.reject(new Error(message.error.message));
                else entry.resolve(message.result);
                return;
            }
            const handlers = this.listeners.get(message.method) ?? [];
            handlers.forEach((handler) => handler(message.params ?? {}));
        });
    }
    on(method, handler) {
        const list = this.listeners.get(method) ?? [];
        list.push(handler);
        this.listeners.set(method, list);
    }
    send(method, params = {}) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
            setTimeout(() => {
                if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`${method} 超时`)); }
            }, 60000);
        });
    }
    async evaluate(expression) {
        const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        }
        return result.result.value;
    }
    close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function shot(cdp, name) {
    const result = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(OUT, { recursive: true });
    const file = path.join(OUT, name);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
    log(`[shot] ${file}`);
    return file;
}

async function waitFor(cdp, expression, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        last = await cdp.evaluate(expression).catch(() => false);
        if (last) return true;
        await sleep(600);
    }
    throw new Error(`等不到 ${label}（最后：${JSON.stringify(last)}）`);
}

/** 搜索页那一行与分类导航的度量 */
const HEADER_METRICS = `(() => {
    const read = (sel) => [...document.querySelectorAll(sel)].map((el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const mark = el.querySelector(".search-source-mark");
        return {
            text: (el.innerText || "").replace(/\\s+/g, " ").trim(),
            cls: el.className,
            fontSize: cs.fontSize,
            fontWeight: cs.fontWeight,
            letterSpacing: cs.letterSpacing,
            color: cs.color,
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
            mark: mark ? { textUnderlineWidth: Math.round(mark.getBoundingClientRect().width), height: Math.round(mark.getBoundingClientRect().height) } : null,
        };
    });
    const input = document.querySelector(".search-field input");
    return {
        searchFieldY: input ? Math.round(input.getBoundingClientRect().bottom) : null,
        platformTabs: read(".search-sources .search-source"),
        kinds: read(".search-kinds .search-kind").map((item) => ({ text: item.text, fontSize: item.fontSize, rect: item.rect })),
        oldChips: document.querySelectorAll(".search-platforms").length,
        hasAllLabel: (document.body.innerText || "").replace(/\\s+/g, " ").includes("全部"),
        metaLine: [...document.querySelectorAll(".search-meta span")].map((n) => (n.innerText || "").trim()),
        rowCount: document.querySelectorAll(".search-row").length,
        coverHosts: [...new Set([...document.querySelectorAll(".search-row-cover img")]
            .map((img) => { try { return new URL(img.src).host; } catch { return ""; } })
            .filter(Boolean))],
        titles: [...document.querySelectorAll(".search-row")].slice(0, 6)
            .map((row) => (row.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 60)),
    };
})()`;

const clickPlatform = (label) => `(() => {
    const button = [...document.querySelectorAll(".search-sources .search-source")]
        .find((node) => (node.innerText || "").trim() === ${JSON.stringify(label)});
    if (!button) return "no-tab";
    button.click();
    return "clicked";
})()`;

const clickKind = (label) => `(() => {
    const tab = [...document.querySelectorAll(".search-kinds .search-kind")]
        .find((node) => (node.querySelector(".search-kind-label")?.textContent || "").trim() === ${JSON.stringify(label)});
    if (!tab) return "no-tab";
    tab.click();
    return "clicked";
})()`;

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

    if (!(await mainCdp.evaluate(`Boolean(document.querySelector(".folia-mode"))`))) {
        await mainCdp.evaluate(`(() => { location.hash = "#/main/home"; return true; })()`);
        await sleep(1200);
        await mainCdp.evaluate(`(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
        await sleep(4000);
    }

    const toggleLibrary = `(() => {
        const node = [...document.querySelectorAll(".folia-mode--appearance-toggle")]
            .find((item) => (item.getAttribute("title") || "").startsWith("资料库"));
        if (!node) return "no-toggle";
        node.click();
        return "clicked";
    })()`;
    // 关一次再开：重新挂载的 webview 会重新拉 index.html 与带 hash 的产物，
    // 比在 CDP 里 reload guest 稳（后者会让宿主把整个资料库卸掉）。
    if (await mainCdp.evaluate(`Boolean(document.querySelector("webview[src*='melo=library']"))`)) {
        log("[library] 先卸掉旧 webview", await mainCdp.evaluate(toggleLibrary));
        await sleep(1500);
    }
    log("[library] 打开资料库", await mainCdp.evaluate(toggleLibrary));
    await sleep(3000);

    const webview = await waitForTarget(
        (item) => item.type === "webview" && item.url.includes("melo=library"),
        120_000,
        "资料库 webview",
    );
    const lib = new Cdp(webview.webSocketDebuggerUrl);
    await lib.ready;
    await lib.send("Runtime.enable");
    await lib.send("Page.enable");
    await lib.send("Network.enable");

    // 抓宿主的搜索请求，确认平台筛选真的进了请求体。
    const searchRequests = [];
    lib.on("Network.requestWillBeSent", (params) => {
        const url = params.request?.url ?? "";
        if (!url.includes("/melo/provider/search")) return;
        let platform = null;
        try { platform = JSON.parse(params.request.postData ?? "{}").platform ?? null; } catch { /* ignore */ }
        searchRequests.push({ platform, method: params.request.method });
    });

    await waitFor(
        lib,
        `document.readyState === "complete" && Boolean(document.querySelector("#root")?.children.length)`,
        60_000,
        "资料库挂载",
    );
    await sleep(1500);

    await lib.evaluate(`(() => { location.hash = ""; return true; })()`);
    await sleep(1500);
    const opened = await lib.evaluate(`(() => {
        const tool = document.querySelector('[data-bravais-seam-action="search"]');
        if (!tool) return "no-tool";
        tool.click();
        return "clicked";
    })()`);
    if (opened !== "clicked") throw new Error(`打开搜索失败：${opened}`);
    await sleep(1200);
    await lib.evaluate(`(() => {
        const input = document.querySelector('input[name="bravais-search"]');
        if (!input) return false;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, "周杰伦");
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.form?.requestSubmit();
        return true;
    })()`);
    await waitFor(lib, `document.querySelectorAll(".search-row").length > 1`, 45_000, "搜索结果");

    // ---- 验收 1 / 2 / 4：那一行 + 没有胶囊 + 分类导航 ----
    const first = await lib.evaluate(HEADER_METRICS);
    log("[default]", JSON.stringify(first, null, 2));
    await shot(lib, "fs-1-platform-tabs-wy.png");
    if (first.platformTabs.length !== 3) {
        throw new Error(`平台页签应为 3 个，实际 ${first.platformTabs.length}`);
    }
    if (first.platformTabs.some((tab) => tab.text === "全部")) {
        throw new Error("平台页签里还有「全部」");
    }
    if (first.oldChips !== 0) {
        throw new Error("旧平台胶囊那一行还在");
    }
    if (first.kinds.length < 4) {
        throw new Error(`分类导航缺了：${first.kinds.map((k) => k.text).join(" / ")}`);
    }

    // ---- 验收 3：点「QQ音乐」→ 请求带 platform=tx，结果换成 QQ 的封面 ----
    const before = searchRequests.length;
    const clicked = await lib.evaluate(clickPlatform("QQ音乐"));
    if (clicked !== "clicked") throw new Error(`点不到「QQ音乐」：${clicked}`);
    await sleep(900);
    await waitFor(lib, `document.querySelectorAll(".search-row").length > 0`, 45_000, "QQ 平台结果");
    await sleep(1200);
    const qq = await lib.evaluate(HEADER_METRICS);
    log("[qq tab]", JSON.stringify({
        tabs: qq.platformTabs,
        coverHosts: qq.coverHosts,
        titles: qq.titles,
        rowCount: qq.rowCount,
        meta: qq.metaLine,
    }, null, 2));
    await shot(lib, "fs-2-platform-tabs-tx.png");
    log("[search requests]", JSON.stringify(searchRequests.slice(before), null, 2));

    const newRequests = searchRequests.slice(before);
    if (!newRequests.some((item) => item.platform === "tx")) {
        throw new Error(`切到 QQ音乐后没有带 platform=tx 的搜索请求（抓到：${JSON.stringify(newRequests)}）`);
    }

    // ---- 验收 4：分类导航还能用 ----
    const kindClicked = await lib.evaluate(clickKind("专辑"));
    if (kindClicked !== "clicked") throw new Error(`切分类失败：${kindClicked}`);
    await sleep(1500);
    const afterKind = await lib.evaluate(`(() => ({
        activeKind: (document.querySelector(".search-kind.is-active .search-kind-label")?.textContent || "").trim(),
        activePlatform: (document.querySelector(".search-sources .search-source.is-active")?.innerText || "").trim(),
        chips: document.querySelectorAll(".search-platforms").length,
        rowCount: document.querySelectorAll(".search-row").length,
    }))()`);
    log("[after kind]", JSON.stringify(afterKind));
    await shot(lib, "fs-3-album-kind.png");
    if (afterKind.activePlatform !== "QQ音乐") throw new Error("切分类后平台筛选丢了");
    if (afterKind.chips !== 0) throw new Error("切分类后旧胶囊又出现了");

    // ---- 回到单曲，补一张三平台页签清楚点的截图 ----
    await lib.evaluate(clickKind("单曲"));
    await sleep(1500);
    await shot(lib, "fs-4-song-kind.png");

    mainCdp.close();
    lib.close();
    log("[ok] F-2 验收证据完成");
};

main().catch((error) => {
    console.error("[fail]", error);
    process.exitCode = 1;
});