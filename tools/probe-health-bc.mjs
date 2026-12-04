/**
 * @file tools/probe-health-bc.mjs
 * @description
 * 健康检查的 B / C 两条取证脚本（只读，不改任何配置）：
 *
 * | 项 | 采集内容 |
 * | --- | --- |
 * | B 透镜玻璃 | 顶栏 / 播放条的 computed `backdrop-filter`、`data-lens-ready`、遮罩长度、`<feImage>` 宽高 |
 * | B 截图 | 顶栏与播放条各一张（整数 clip，避免 CDP 取到 undefined 像素） |
 * | C 封面对齐 | 首页「收藏歌单」前 3 张卡的 `getBoundingClientRect().top` |
 *
 * 用法：`node tools/probe-health-bc.mjs`（应用需带 MELODOCK_DEBUG_PORT=9222 启动）
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "tools-out", "health-bc");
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
            try { message = JSON.parse(event.data); } catch { return; }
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
            setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`${method} 超时`)); } }, 60_000);
        });
    }
    async evaluate(expression) {
        const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        return result.result.value;
    }
    close() { try { this.ws.close(); } catch { /* ignore */ } }
}

const targets = async () => (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();

const getHostTarget = async () => {
    for (let i = 0; i < 60; i += 1) {
        try {
            const page = (await targets()).find((item) => item.url.includes("main_window"));
            if (page?.webSocketDebuggerUrl) return page;
        } catch { /* 端口还没起来 */ }
        await sleep(500);
    }
    throw new Error("等不到主窗口 target");
};

/** 截图（clip 必须取整，否则 CDP 会取到 undefined 像素） */
const shot = async (cdp, name, clip) => {
    const rounded = {
        x: Math.round(clip.x), y: Math.round(clip.y),
        width: Math.round(clip.width), height: Math.round(clip.height),
        scale: 1,
    };
    const result = await cdp.send("Page.captureScreenshot", { format: "png", clip: rounded, captureBeyondViewport: false });
    writeFileSync(join(OUT_DIR, name), Buffer.from(result.data, "base64"));
    return rounded;
};

const main = async () => {
    mkdirSync(OUT_DIR, { recursive: true });
    const hostTarget = await getHostTarget();
    const cdp = new Cdp(hostTarget.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");

    // 0. 若停在 F 模式，先退出（不含任何配置写入）
    const inFolia = await cdp.evaluate(`Boolean(document.querySelector(".folia-mode"))`);
    if (inFolia) {
        await cdp.evaluate(`(() => { document.querySelector(".folia-mode--exit")?.click(); return true; })()`);
        await sleep(1500);
    }
    await cdp.evaluate(`(() => { location.hash = "#/main/home"; return true; })()`);
    await sleep(2500);

    // B. 玻璃状态 + 几何
    const glass = JSON.parse(await cdp.evaluate(`(() => {
        const H = document.querySelector(".header-container");
        const B = document.querySelector(".music-bar-container");
        const before = (el) => (el ? getComputedStyle(el, "::before") : null);
        const rectOf = (el) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
        };
        const root = document.documentElement;
        return JSON.stringify({
            effect: root.dataset.chromeEffect ?? null,
            headerFilter: before(H) ? before(H).getPropertyValue("backdrop-filter") : null,
            barFilter: before(B) ? before(B).getPropertyValue("backdrop-filter") : null,
            headerMask: (before(H)?.getPropertyValue("-webkit-mask-image") || "").length,
            barMask: (before(B)?.getPropertyValue("-webkit-mask-image") || "").length,
            filterIds: Array.from(document.querySelectorAll("filter")).map((f) => f.id),
            hasTurbulence: Boolean(document.querySelector('feTurbulence')),
            /* feDisplacementMap 的 scale = 折射强度（refraction），不是 CSS 变量 */
            scale: document.querySelector("#md-liquid-glass feDisplacementMap")?.getAttribute("scale") ?? null,
            baseFrequency:
                document.querySelector("#md-liquid-glass feTurbulence")?.getAttribute("baseFrequency") ?? null,
            vars: {
                blur: getComputedStyle(root).getPropertyValue("--md-glass-blur").trim(),
                paperHeader: getComputedStyle(root).getPropertyValue("--md-glass-paper-header").trim(),
                paperBar: getComputedStyle(root).getPropertyValue("--md-glass-paper-bar").trim(),
            },
            header: rectOf(H),
            bar: rectOf(B),
            dpr: devicePixelRatio,
        });
    })()`));

    const shots = {};
    if (glass.header) shots.header = await shot(cdp, "1-header.png", glass.header);
    if (glass.bar) shots.bar = await shot(cdp, "2-music-bar.png", glass.bar);

    // C. 首页「收藏歌单」前 3 张卡的 top（按小节标题定位，不依赖 grid 出现顺序）
    const covers = JSON.parse(await cdp.evaluate(`(() => {
        const sections = Array.from(document.querySelectorAll(".account-cards--section"));
        const target = sections.find((el) => (el.querySelector(".account-cards--title")?.innerText || "").trim() === "收藏歌单") ?? null;
        const grid = target ? target.querySelector(".account-cards--grid") : null;
        if (!grid) {
            return JSON.stringify({ found: false, titles: sections.map((el) => (el.querySelector(".account-cards--title")?.innerText || "").trim()) });
        }
        const cards = Array.from(grid.children).slice(0, 3).map((el) => {
            const r = el.getBoundingClientRect();
            const cover = el.querySelector("img, .music-sheetlike-item--cover, [class*='cover']");
            const cr = cover ? cover.getBoundingClientRect() : null;
            return {
                top: r.top,
                bottom: r.bottom,
                height: r.height,
                coverTop: cr ? cr.top : null,
                coverHeight: cr ? cr.height : null,
                text: (el.innerText || "").split("\\n")[0]?.slice(0, 18) ?? null,
            };
        });
        return JSON.stringify({
            found: true,
            gridCount: sections.length,
            sectionTitle: grid.closest(".account-cards--section")?.querySelector(".account-cards--title")?.innerText ?? null,
            cards,
        });
    })()`));

    const report = { glass, shots, covers };
    writeFileSync(join(OUT_DIR, "report.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));

    const tops = covers.found ? covers.cards.map((c) => Math.round(c.top * 100) / 100) : [];
    console.log("=== SUMMARY ===");
    console.log(`effect=${glass.effect} turbulence=${glass.hasTurbulence}`);
    console.log(`headerFilter=${glass.headerFilter}`);
    console.log(`barFilter=${glass.barFilter}`);
    console.log(`coverTops=${JSON.stringify(tops)} aligned=${new Set(tops).size <= 1}`);

    cdp.close();
};

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exitCode = 1;
});