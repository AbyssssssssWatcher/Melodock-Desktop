#!/usr/bin/env node
/**
 * @file tools/probe-folia-queue-acceptance3.mjs
 * @description F 播放队列验收（正式 res/folia 产物 + 独立 Electron 壳 + 真实 MeloDock 播放）。
 *
 *   1. 打开面板 → 队列页签，读「播放队列 N」/ 首屏行 / 当前曲高亮；
 *   2. MeloDock 详情页点「下一首」→ 高亮跟着变；
 *   3. MeloDock 暂停 → 队列内容不变；
 *   4. 重载 Folia 页面（= 先开 F 再播）→ 队列仍在（连接即补发）；
 *   5. MeloDock 侧栏「我喜欢」→ 播放全部 → F 队列整批更新；
 *   6. 截图存档。
 */

import fs from "node:fs";
import path from "node:path";

const FOLIA_PORT = process.env.CDP_PORT ?? "9333";
const MD_PORT = process.env.MD_PORT ?? "9222";
const OUT = path.resolve(process.cwd(), "..", "tools-out");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log(...args);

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
            const message = JSON.parse(event.data);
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
                if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`${method} timeout`)); }
            }, 20_000);
        });
    }
    async evaluate(expression) {
        const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        return result.result.value;
    }
    close() { try { this.ws.close(); } catch { /* ignore */ } }
}

const clickAt = async (cdp, x, y) => {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
    await sleep(100);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await sleep(70);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
};

const rectOf = (selector) => `(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return null;
    const r = node.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
})()`;

const READ_QUEUE = `(() => {
    const surface = document.querySelector('[data-testid="unified-panel-surface"]');
    const rows = [...document.querySelectorAll('[data-active]')];
    const names = rows.map((row) => (row.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 40));
    const text = surface ? (surface.textContent || '').replace(/\\s+/g, ' ') : '';
    const countMatch = text.match(/\\u64ad\\u653e\\u961f\\u5217\\s*(\\d+)/);
    return {
        surface: Boolean(surface),
        total: countMatch ? Number(countMatch[1]) : null,
        rows: rows.length,
        activeIndex: rows.findIndex((row) => row.getAttribute('data-active') === 'true'),
        active: names[rows.findIndex((row) => row.getAttribute('data-active') === 'true')] ?? null,
        head: names.slice(0, 3),
        tail: names.slice(-2),
        hasStageHint: text.includes('\\u672c\\u5730\\u5355\\u9879\\u8f93\\u5165'),
    };
})()`;

const openQueueTab = async (cdp) => {
    const surface = await cdp.evaluate(`Boolean(document.querySelector('[data-testid="unified-panel-surface"]'))`);
    if (!surface) {
        const toggle = await cdp.evaluate(rectOf('[data-testid="panel-toggle"] button'));
        if (!toggle) throw new Error("找不到面板开关");
        await clickAt(cdp, toggle.x, toggle.y);
        await sleep(1200);
    }
    await cdp.evaluate(`document.querySelector('[data-ponder-panel-tab-button="queue"]')?.click()`);
    await sleep(1200);
};

const mdState = (cdp) => cdp.evaluate(`(() => {
    const ad = window.ad;
    const meta = navigator.mediaSession?.metadata;
    return {
        paused: ad?.paused ?? null,
        currentTime: typeof ad?.currentTime === 'number' ? Number(ad.currentTime.toFixed(2)) : null,
        title: meta?.title ?? null,
        hash: location.hash,
    };
})()`);

const mdClick = (cdp, selector) => cdp.evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return false;
    node.click();
    return true;
})()`);

const findPage = async (port, pick = (item) => item.type === "page") => {
    for (let i = 0; i < 60; i += 1) {
        try {
            const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
            const found = list.find(pick);
            if (found?.webSocketDebuggerUrl) return found;
        } catch {
            // ignore
        }
        await sleep(500);
    }
    throw new Error(`等不到 ${port} 的页面`);
};

const shot = async (cdp, file) => {
    try {
        const result = await cdp.send("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(path.join(OUT, file), Buffer.from(result.data, "base64"));
        log("[shot]", file);
    } catch (error) {
        log("[shot] failed:", error.message);
    }
};

const main = async () => {
    fs.mkdirSync(OUT, { recursive: true });

    const foliaPage = await findPage(FOLIA_PORT, (item) => item.type === "page" && item.url.includes("melo=player"));
    const fol = new Cdp(foliaPage.webSocketDebuggerUrl);
    await fol.ready;
    await fol.send("Runtime.enable");
    await fol.send("Page.enable");
    await sleep(2500);

    const mdPage = await findPage(MD_PORT, (item) => item.type === "page" && item.url.includes("main_window"));
    const md = new Cdp(mdPage.webSocketDebuggerUrl);
    await md.ready;
    await md.send("Runtime.enable");

    log("[1] MD 播放:", JSON.stringify(await mdState(md)));
    await openQueueTab(fol);
    const first = await fol.evaluate(READ_QUEUE);
    log("[1] F 队列:", JSON.stringify(first));
    await shot(fol, "queue-acc3-1-panel.png");

    // 2. MD 详情页 → 下一首
    const opened = await mdClick(md, ".open-detail");
    await sleep(1800);
    const nextClicked = await mdClick(md, '[title="下一首"]');
    await sleep(4500);
    log("[2] 打开详情:", opened, "| 下一首:", nextClicked, "| MD:", JSON.stringify(await mdState(md)));
    log("[2] F 队列:", JSON.stringify(await fol.evaluate(READ_QUEUE)));
    await shot(fol, "queue-acc3-2-next.png");

    // 3. 暂停
    const pauseClicked = await mdClick(md, '[title="暂停"], [title="播放"]');
    await sleep(2500);
    log("[3] 暂停:", pauseClicked, "| MD:", JSON.stringify(await mdState(md)));
    log("[3] F 队列:", JSON.stringify(await fol.evaluate(READ_QUEUE)));

    // 4. 重载 Folia（先开 F 再播）
    await fol.send("Page.reload");
    await sleep(9000);
    await openQueueTab(fol);
    log("[4] 重载后 F 队列:", JSON.stringify(await fol.evaluate(READ_QUEUE)));
    await shot(fol, "queue-acc3-4-after-reload.png");

    // 5. 换歌单：侧栏「我喜欢」→ 播放全部
    const backHome = await mdClick(md, '.open-detail');
    await sleep(800);
    const liked = await md.evaluate(`(() => {
        const node = [...document.querySelectorAll('[title="我喜欢"], [role="button"]')]
            .find((item) => (item.textContent || '').trim() === '我喜欢' || item.getAttribute('title') === '我喜欢');
        node?.click();
        return Boolean(node);
    })()`);
    await sleep(2500);
    const playAll = await md.evaluate(`(() => {
        const nodes = [...document.querySelectorAll('[title*="播放全部"], [aria-label*="播放全部"], [title*="播放所有"]')];
        const node = nodes.find((item) => item.getBoundingClientRect().width > 0) ?? nodes[0];
        node?.click();
        return { clicked: Boolean(node), titles: nodes.map((item) => item.getAttribute('title') || item.getAttribute('aria-label')).slice(0, 5) };
    })()`);
    await sleep(5000);
    log("[5] 返回:", backHome, "| 我喜欢:", liked, "| 播放全部:", JSON.stringify(playAll));
    log("[5] MD:", JSON.stringify(await mdState(md)));
    log("[5] F 队列:", JSON.stringify(await fol.evaluate(READ_QUEUE)));
    await shot(fol, "queue-acc3-5-playlist.png");

    md.close();
    fol.close();
};

main().then(() => process.exit(0), (error) => { console.error("[probe] failed", error); process.exit(1); });