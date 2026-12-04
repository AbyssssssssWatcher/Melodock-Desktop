/**
 * @file tools/probe-td-section-row.mjs
 * @description
 * T-D 补充验收（用户反馈 ④）：面板里**点一首**（不是「播放全部」）→ MD 播的就是这一首。
 *
 * 为什么要单独一条：按「播放全部」之后 Folia 会切到播放视图（这是它的既有行为，用户反馈 ④ 说的
 * 「只进播放页」就是它），探索墙与面板都收掉了。要验「点块里某一首」必须先把资料库/探索页重新打开。
 *
 * 步骤：进 F 模式 → 开资料库 → 探索页签 → 点「新歌推荐」标题磁贴 → 记第 3 行的歌名 →
 * 点它 → 等 7 秒 → MD `window.ad` / mediaSession 的歌名必须变成那一首。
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

const MD_STATE = `(() => {
    const ad = window.ad;
    const meta = navigator.mediaSession?.metadata;
    return { paused: ad?.paused ?? null, currentTime: typeof ad?.currentTime === "number" ? Number(ad.currentTime.toFixed(2)) : null, mediaTitle: meta?.title ?? null, mediaArtist: meta?.artist ?? null };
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

    if (!(await host.evaluate(`Boolean(document.querySelector(".folia-mode"))`))) {
        await host.evaluate(`(() => { location.hash = "#/main/home"; return true; })()`);
        await sleep(1500);
        await host.evaluate(`(() => { (document.querySelector(".folia-entry-btn") ?? document.querySelector(".hero-card--folia"))?.click(); return true; })()`);
        await sleep(5000);
    }
    if (!(await host.evaluate(`Boolean(document.querySelector("webview[src*='melo=library']"))`))) {
        await host.evaluate(`(() => {
            [...document.querySelectorAll(".folia-mode--appearance-toggle")].find((node) => (node.getAttribute("title") || "").startsWith("资料库"))?.click();
            return true;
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

    // 回到探索页签（上一轮播放把它切走了）
    await lib.evaluate(`(() => {
        const nodes = [...document.querySelectorAll("button, [role='button'], [class*='nav'], a, div, span")];
        nodes.find((node) => (node.textContent || "").trim() === "探索")?.click();
        return true;
    })()`);
    await sleep(6000);

    const opened = await lib.evaluate(`(() => {
        const node = document.querySelector('[data-bravais-heading="heading:new"]');
        if (!node) return false;
        (node.querySelector("article.bravais-tile-face") ?? node).click();
        return true;
    })()`);
    await sleep(1200);
    const row = await lib.evaluate(`(() => {
        const rows = [...document.querySelectorAll("[data-bravais-explore-section] [data-bravais-explore-song]")];
        const target = rows[2];
        return target ? { text: (target.textContent || "").replace(/\\s+/g, " ").trim(), title: target.querySelector(".bravais-list-text strong")?.textContent?.trim() ?? null } : null;
    })()`);
    const before = await host.evaluate(MD_STATE);
    const clicked = await lib.evaluate(`(() => {
        const rows = [...document.querySelectorAll("[data-bravais-explore-section] [data-bravais-explore-song]")];
        if (!rows[2]) return false;
        rows[2].click();
        return true;
    })()`);
    await shot(host, `td-4-row-clicked-${STAMP}.png`);
    await sleep(8000);
    const after = await host.evaluate(MD_STATE);
    console.log("[row play]", JSON.stringify({ opened, clicked, row, before, after }));
    console.log(`PROBE_RESULT: ${clicked && row?.title && after.mediaTitle === row.title ? "OK" : "CHECK"}`);

    host.close();
    lib.close();
};

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exitCode = 1;
});