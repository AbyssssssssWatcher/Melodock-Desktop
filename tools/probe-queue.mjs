#!/usr/bin/env node
/**
 * @file tools/probe-queue.mjs
 * @description Folia 播放队列链路诊断：MD 推（musicQueue）→ WS `queue` 帧 → F 收（store）→ F 画（面板）。
 *
 * 用法（应用需带 MELODOCK_DEBUG_PORT=9222 启动）：
 *   node tools/probe-queue.mjs                 # 只看当前两端状态
 *   node tools/probe-queue.mjs --watch 8000    # 同时抓 8 秒 WS 帧
 *   node tools/probe-queue.mjs --shot out.png  # 顺带截图 F 窗口
 */

import fs from "node:fs";
import process from "node:process";
import { WebSocket } from "ws";

const args = process.argv.slice(2);
const argOf = (name, fallback = "") => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const PORT = argOf("--port", "9222");
const WATCH_MS = Number(argOf("--watch", "0"));
const SHOT = argOf("--shot", "");

const listTargets = async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
    return res.json();
};

/** 极简 CDP 客户端：一个 socket、递增 id、Promise 解析。 */
class Cdp {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.id = 0;
        this.pending = new Map();
        this.listeners = [];
        this.ready = new Promise((resolve, reject) => {
            this.ws.once("open", resolve);
            this.ws.once("error", reject);
        });
        this.ws.on("message", (raw) => {
            const msg = JSON.parse(String(raw));
            if (msg.id && this.pending.has(msg.id)) {
                const { resolve, reject } = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
                else resolve(msg.result);
                return;
            }
            for (const fn of this.listeners) fn(msg);
        });
    }

    send(method, params = {}) {
        const id = (this.id += 1);
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    onEvent(fn) {
        this.listeners.push(fn);
    }

    async eval(expression, awaitPromise = true) {
        const result = await this.send("Runtime.evaluate", {
            expression,
            awaitPromise,
            returnByValue: true,
        });
        if (result.exceptionDetails) {
            return { error: result.exceptionDetails.text, detail: result.exceptionDetails.exception?.description };
        }
        return result.result?.value;
    }

    close() {
        this.ws.close();
    }
}

const fStateExpr = `(() => {
    // 队列面板（UnifiedPanel → QueueTab）渲染出来的行；类名来自 Folia 源码，取包含语义的部分。
    const rows = Array.from(document.querySelectorAll('[class*="queue"], [class*="lattice"]')).slice(0, 200);
    const queueLike = Array.from(document.querySelectorAll('[class*="queueItem"], [class*="queue-item"], [class*="trackRow"], [class*="songRow"]'));
    const playing = Array.from(document.querySelectorAll('[class*="playing"], [class*="current"], [class*="active"]'))
        .filter(el => el.className && String(el.className).match(/queue|track|song|row/i));
    return {
        href: location.href,
        title: document.title,
        bodyTextLen: document.body?.innerText?.length ?? 0,
        queueLikeCount: queueLike.length,
        queueLikeClasses: queueLike.slice(0, 5).map(el => String(el.className).slice(0, 120)),
        playingLikeCount: playing.length,
        channel: (() => {
            try { return window.electron?.channel ?? null; } catch { return 'n/a'; }
        })(),
        audioEls: Array.from(document.querySelectorAll('audio')).map(a => ({ src: a.getAttribute('src'), paused: a.paused })),
    };
})()`;

const mdStateExpr = `(async () => {
    const bridge = window["@main/folia"];
    let status = null;
    try { status = bridge ? await bridge.status() : null; } catch (e) { status = { error: String(e) }; }
    // 主窗口里拿不到 track-player 的 store，但可以从播放条 DOM 判断队列是否存在。
    const bottom = document.querySelector('[class*="player-bar"], [class*="playbar"], footer');
    return {
        href: location.href,
        bridge: Boolean(bridge),
        status,
        playerText: bottom ? bottom.innerText.slice(0, 200) : null,
    };
})()`;

const main = async () => {
    const targets = await listTargets();
    const folia = targets.find((t) => String(t.url).includes("melo="));
    const page = targets.find((t) => t.type === "page");
    if (!folia) throw new Error(`没找到 Folia webview target；现有：${targets.map((t) => t.url).join(" | ")}`);

    const fCdp = new Cdp(folia.webSocketDebuggerUrl);
    await fCdp.ready;
    await fCdp.send("Runtime.enable");
    await fCdp.send("Network.enable");

    const frames = [];
    fCdp.onEvent((msg) => {
        if (msg.method === "Network.webSocketFrameReceived") {
            const data = msg.params?.response?.payloadData ?? "";
            frames.push(data.slice(0, 400));
        }
    });

    const fState = await fCdp.eval(fStateExpr);
    console.log("=== F (webview) state ===");
    console.log(JSON.stringify(fState, null, 2));

    if (page) {
        const mCdp = new Cdp(page.webSocketDebuggerUrl);
        await mCdp.ready;
        await mCdp.send("Runtime.enable");
        const mdState = await mCdp.eval(mdStateExpr);
        console.log("=== MD (main window) state ===");
        console.log(JSON.stringify(mdState, null, 2));
        mCdp.close();
    }

    if (WATCH_MS > 0) {
        console.log(`=== 抓 WebSocket 帧 ${WATCH_MS}ms ===`);
        await new Promise((r) => setTimeout(r, WATCH_MS));
        console.log(`frames=${frames.length}`);
        for (const frame of frames.slice(0, 20)) console.log("  <-", frame);
    }

    if (SHOT) {
        const shot = await fCdp.send("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(SHOT, Buffer.from(shot.data, "base64"));
        console.log(`screenshot -> ${SHOT}`);
    }

    fCdp.close();
};

main().catch((error) => {
    console.error("FAILED:", error);
    process.exit(1);
});