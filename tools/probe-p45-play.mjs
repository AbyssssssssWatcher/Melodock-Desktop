/**
 * @file tools/probe-p45-play.mjs
 * @description 第 5 条需求：搜索结果点歌 → 宿主（MeloDock）出声，`window.ad.currentTime` 连续增长。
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

const main = async () => {
    const page = await waitForTarget(
        (item) => item.type === "page" && !item.url.startsWith("devtools://"),
        30_000,
        "主窗口",
    );
    const mainCdp = new Cdp(page.webSocketDebuggerUrl);
    await mainCdp.ready;
    await mainCdp.send("Runtime.enable");

    const webview = await waitForTarget(
        (item) => item.type === "webview" && item.url.includes("melo=library"),
        30_000,
        "资料库 webview",
    );
    const lib = new Cdp(webview.webSocketDebuggerUrl);
    await lib.ready;
    await lib.send("Runtime.enable");
    await lib.send("Page.enable");
    await sleep(600);

    for (let i = 0; i < 3; i += 1) {
        const hash = await lib.evaluate(`location.hash`);
        if (hash.startsWith("#search/")) break;
        await lib.evaluate(`(() => { history.back(); return true; })()`);
        await sleep(1200);
    }
    log("[hash]", await lib.evaluate(`location.hash`));

    await lib.evaluate(`(() => {
        const tab = [...document.querySelectorAll(".search-kinds button.search-kind")]
            .find((node) => (node.querySelector(".search-kind-label")?.textContent || "").trim() === "单曲");
        if (tab) tab.click();
        return true;
    })()`);
    for (let i = 0; i < 20; i += 1) {
        await sleep(1000);
        if ((await lib.evaluate(`document.querySelectorAll(".search-row").length`)) > 1) break;
    }

    const label = await lib.evaluate(`(() => {
        const row = document.querySelectorAll(".search-row")[1];
        if (!row) return "no-row";
        const text = (row.innerText || "").replace(/\\s+/g, " ").slice(0, 80);
        const play = row.querySelector("button[aria-label*='播放']") ?? row.querySelector("button");
        if (!play) return "no-play-button";
        play.click();
        return text;
    })()`);
    log("[clicked]", JSON.stringify(label));

    const before = await mainCdp.evaluate(MD_STATE);
    await sleep(2500);
    const first = await mainCdp.evaluate(MD_STATE);
    await sleep(3500);
    const second = await mainCdp.evaluate(MD_STATE);

    log("[md before]", JSON.stringify(before));
    log("[md t1]", JSON.stringify(first));
    log("[md t2]", JSON.stringify(second));

    const grew = first.currentTime !== null && second.currentTime !== null
        && second.currentTime > first.currentTime + 1;
    log("[currentTime grew]", grew, "paused=", second.paused);

    const shot = await mainCdp.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(OUT, { recursive: true });
    const file = path.join(OUT, "p45-5-md-playing.png");
    fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
    log(`[shot] ${file}`);

    if (!grew) {
        process.exitCode = 2;
    }
    mainCdp.close();
    lib.close();
};

main().catch((error) => {
    console.error("[fail]", error);
    process.exitCode = 1;
});