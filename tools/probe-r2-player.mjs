#!/usr/bin/env node
/**
 * @file tools/probe-r2-player.mjs
 * @description R2 验收第 3 条：从书库回播放页，确认可视化歌词在画（body 里有歌词行 + canvas + 截图）。
 *
 *   node tools/probe-r2-player.mjs
 */

import fs from "node:fs";

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const OUT_DIR = "tools-out/r2-accept";
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
fs.mkdirSync(OUT_DIR, { recursive: true });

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
            }, 45_000);
        });
    }
    async evaluate(expression) {
        const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        return result.result.value;
    }
    async screenshot(filePath) {
        await this.send("Page.enable");
        const shot = await this.send("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(filePath, Buffer.from(shot.data, "base64"));
    }
    close() {
        try {
            this.ws.close();
        } catch {
            // ignore
        }
    }
}

const main = async () => {
    const targets = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const target = targets.find((item) => item.type === "webview" && String(item.url).includes("melo=player"));
    if (!target) throw new Error("没有 melo=player 的 guest target");
    const guest = new Cdp(target.webSocketDebuggerUrl);
    await guest.ready;
    await guest.send("Runtime.enable");

    const back = await guest.evaluate(`(() => ({ href: location.href, handled: typeof window.__meloBack === 'function' ? window.__meloBack() : 'no-back' }))()`);
    console.log("[back]", JSON.stringify(back));
    await sleep(4000);

    const state = await guest.evaluate(`(() => ({
        href: location.href,
        visualizer: Boolean(document.querySelector('[data-testid="player-visual-surface"]')),
        canvases: document.querySelectorAll('canvas').length,
        lyricish: [...document.querySelectorAll('p, span, div')].filter(el => el.children.length === 0 && (el.textContent || '').trim().length > 1 && (el.textContent || '').trim().length < 40).map(el => (el.textContent || '').trim()).slice(0, 24),
        bodyHead: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 200),
    }))()`);
    console.log("[player]", JSON.stringify(state, null, 2));

    await sleep(1500);
    await guest.screenshot(`${OUT_DIR}/player-visualizer-${STAMP}.png`);
    console.log("[shot]", `${OUT_DIR}/player-visualizer-${STAMP}.png`);
    guest.close();
};

await main();