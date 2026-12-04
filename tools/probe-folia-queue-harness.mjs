#!/usr/bin/env node
/**
 * @file tools/probe-folia-queue-harness.mjs
 * @description 在独立 Electron 壳（tools/queue-harness）里验证托管版 Folia 的队列链路：
 *   挂 WS 钩子 → 重载 → 抓 `queue` 帧 → 开面板 → 队列页签 → 读行数 / 高亮。
 *
 * 用法：node tools/probe-folia-queue-harness.mjs [--port 9333]
 */

import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const portIndex = args.indexOf("--port");
const CDP_PORT = portIndex >= 0 ? args[portIndex + 1] : process.env.CDP_PORT ?? "9333";
const OUT = path.resolve(process.cwd(), "..", "tools-out");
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

const WS_HOOK = `(() => {
    const record = { urls: [], frames: [] };
    window.__meloWs = record;
    const Original = window.WebSocket;
    function Hooked(url, protocols) {
        const socket = protocols === undefined ? new Original(url) : new Original(url, protocols);
        record.urls.push(String(url));
        socket.addEventListener('message', (event) => {
            let payload = null;
            try { payload = JSON.parse(event.data); } catch { return; }
            const data = payload?.data;
            record.frames.push({
                event: payload?.event ?? null,
                length: Array.isArray(data) ? data.length : null,
                head: Array.isArray(data) ? data.slice(0, 2) : undefined,
            });
            if (record.frames.length > 600) record.frames.splice(0, record.frames.length - 600);
        });
        return socket;
    }
    Hooked.prototype = Original.prototype;
    Object.setPrototypeOf(Hooked, Original);
    window.WebSocket = Hooked;
})();`;

const READ_WS = `(() => {
    const record = window.__meloWs ?? { urls: [], frames: [] };
    const queues = record.frames.filter((frame) => frame.event === 'queue' || frame.event === 'Queue');
    return {
        urls: record.urls,
        eventCounts: record.frames.reduce((acc, frame) => { acc[frame.event] = (acc[frame.event] ?? 0) + 1; return acc; }, {}),
        queueFrames: queues.map((frame) => ({ length: frame.length, head: frame.head })),
    };
})()`;

const clickAt = async (cdp, x, y) => {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
    await sleep(120);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await sleep(80);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
};

const rectOf = (selector) => `(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return null;
    const r = node.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
})()`;

const QUEUE_DOM = `(() => {
    const rows = [...document.querySelectorAll('[data-active]')];
    const names = rows.map((row) => (row.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 60));
    return {
        rows: rows.length,
        activeIndex: rows.findIndex((row) => row.getAttribute('data-active') === 'true'),
        active: names[rows.findIndex((row) => row.getAttribute('data-active') === 'true')] ?? null,
        head: names.slice(0, 4),
        tail: names.slice(-2),
        panelText: (document.querySelector('[data-testid="unified-panel-surface"]')?.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 200),
    };
})()`;

const main = async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const page = list.find((item) => item.type === "page");
    if (!page) throw new Error("no page target");
    const cdp = new Cdp(page.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");

    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: WS_HOOK });
    await cdp.send("Page.reload");
    await sleep(9000);

    console.log("[ws]", JSON.stringify(await cdp.evaluate(READ_WS)));
    console.log("[state]", JSON.stringify(await cdp.evaluate(`(() => ({ hash: location.hash, mode: document.documentElement.dataset.meloSurface ?? null, title: document.title }))()`)));

    // 开面板 + 队列
    const toggle = await cdp.evaluate(rectOf('[data-testid="panel-toggle"] button'));
    console.log("[panel] toggle:", JSON.stringify(toggle));
    if (toggle) {
        await clickAt(cdp, toggle.x, toggle.y);
        await sleep(1400);
    }
    console.log("[panel] surface:", await cdp.evaluate(`Boolean(document.querySelector('[data-testid="unified-panel-surface"]'))`));
    const tab = await cdp.evaluate(rectOf('[data-ponder-panel-tab-button="queue"]'));
    console.log("[panel] queue tab:", JSON.stringify(tab));
    if (tab) {
        await clickAt(cdp, tab.x, tab.y);
        await sleep(1400);
    }
    console.log("[queue]", JSON.stringify(await cdp.evaluate(QUEUE_DOM)));

    try {
        const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
        const file = path.join(OUT, "queue-harness-panel.png");
        fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
        console.log("[shot]", file);
    } catch (error) {
        console.log("[shot] failed:", error.message);
    }

    cdp.close();
};

main().then(() => process.exit(0), (error) => { console.error("[probe] failed", error); process.exit(1); });