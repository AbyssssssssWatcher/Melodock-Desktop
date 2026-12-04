#!/usr/bin/env node
/**
 * @file tools/probe-folia-collection.mjs
 * @description
 * 验证「收藏」：`/melo/provider/playlists` 是否返回 MeloDock 的歌单卡片，
 * `playlistTracks` 是否能取到曲目，资料库歌单页是否渲染出卡片。
 *
 * ```bash
 * node tools/probe-folia-collection.mjs
 * ```
 *
 * 退出码：0 通过；1 连不上/入口找不到；2 数据不符合预期。
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const PORT = process.env.CDP_PORT ?? "9222";
const OUT_DIR = path.resolve(process.cwd(), "..", "tools-out");
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForTarget(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
            const list = await response.json();
            const found = list.find(predicate);
            if (found?.webSocketDebuggerUrl) {
                return found;
            }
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
            const pending = message.id ? this.pending.get(message.id) : null;
            if (!pending) {
                return;
            }
            this.pending.delete(message.id);
            if (message.error) {
                pending.reject(new Error(message.error.message));
            } else {
                pending.resolve(message.result);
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

    close() {
        try {
            this.ws.close();
        } catch {
            // ignore
        }
    }
}

async function evaluate(cdp, expression) {
    const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
}

async function shot(cdp, name) {
    const result = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const file = path.join(OUT_DIR, name);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
    console.log(`[shot] ${file}`);
    return file;
}

/** 打开资料库并返回新的 webview target */
async function openLibrary(main) {
    const buttonExpr = `[...document.querySelectorAll(".folia-mode--appearance-toggle")].find(
        (node) => (node.getAttribute("title") || "").startsWith("资料库"),
    )`;
    if (await evaluate(main, `Boolean(document.querySelector(".folia-mode"))`)) {
        await evaluate(main, `(() => { document.querySelector(".folia-mode--exit")?.click(); return true; })()`);
        await sleep(1500);
    }
    await evaluate(main, `(() => { location.hash = "#/main/home"; return location.hash; })()`);
    await sleep(1200);
    await evaluate(main, `(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
    await sleep(3000);

    const wasOpen = await evaluate(main, `(() => { const el = ${buttonExpr}; return el?.getAttribute("data-active") === "true"; })()`);
    if (wasOpen) {
        await evaluate(main, `(() => { ${buttonExpr}?.click(); return true; })()`);
        await sleep(2500);
    }
    await evaluate(main, `(() => { ${buttonExpr}?.click(); return Boolean(${buttonExpr}); })()`);
    return waitForTarget((item) => item.type === "webview" && item.url.includes("melo=library"), 60_000, "资料库 webview");
}

async function main() {
    const page = await waitForTarget((item) => item.type === "page" && item.url && !item.url.startsWith("devtools://"), 20_000, "主窗口");
    const main = new Cdp(page.webSocketDebuggerUrl);
    await main.ready;
    await main.send("Runtime.enable");
    await main.send("Page.enable");
    await main.send("Page.bringToFront");

    const webview = await openLibrary(main);
    const origin = new URL(webview.url).origin;
    const lib = new Cdp(webview.webSocketDebuggerUrl);
    await lib.ready;
    await lib.send("Runtime.enable");
    await lib.send("Page.enable");

    for (let attempt = 0; attempt < 20; attempt += 1) {
        const ready = await evaluate(lib, `document.readyState === "complete" && Boolean(document.querySelector("#root")?.children.length)`).catch(() => false);
        if (ready) break;
        await sleep(1000);
    }
    await sleep(2000);

    const callProvider = async (action, body) => {
        const expression = `fetch(${JSON.stringify(`${origin}/melo/provider/${action}`)}, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: ${JSON.stringify(JSON.stringify(body))},
        }).then(async (response) => ({ status: response.status, json: await response.json() }))`;
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const result = await evaluate(lib, expression).catch(async () => {
                await sleep(1500);
                return null;
            });
            if (result) return result;
        }
        return { status: 0, json: null };
    };

    const playlists = await callProvider("playlists", { limit: 50, offset: 0 });
    console.log("[playlists]", JSON.stringify({
        status: playlists.status,
        count: Array.isArray(playlists.json?.items) ? playlists.json.items.length : -1,
        names: (playlists.json?.items ?? []).slice(0, 8).map((item) => `${item.id} | ${item.name}`),
    }, null, 2));

    let tracks = { status: 0, json: null };
    let tracksPlaylist = null;
    for (const item of playlists.json?.items ?? []) {
        const attempt = await callProvider("playlistTracks", { id: item.id, limit: 20, offset: 0 });
        const count = Array.isArray(attempt.json?.items) ? attempt.json.items.length : -1;
        console.log(`[tracks] ${item.name} -> ${count}`);
        if (count > 0 && !tracksPlaylist) {
            tracks = attempt;
            tracksPlaylist = item;
        }
    }
    console.log("[playlistTracks]", JSON.stringify({
        playlist: tracksPlaylist?.name,
        status: tracks.status,
        count: Array.isArray(tracks.json?.items) ? tracks.json.items.length : -1,
        first: (tracks.json?.items ?? []).slice(0, 3).map((item) => `${item.name} - ${(item.artists ?? []).join("/")}`),
    }, null, 2));

    await sleep(20000);
    const ui = await evaluate(
        lib,
        `({ len: (document.body.innerText || "").length, sample: (document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 500) })`,
    );
    console.log("[ui]", JSON.stringify(ui, null, 2));
    await shot(lib, `folia-collection-${STAMP}.png`);
    await shot(main, `folia-collection-main-${STAMP}.png`);

    const problems = [];
    if (playlists.status !== 200) problems.push(`playlists 状态 ${playlists.status}`);
    if (!Array.isArray(playlists.json?.items) || playlists.json.items.length === 0) problems.push("playlists 没有歌单");
    if (tracks.status !== 200) problems.push(`playlistTracks 状态 ${tracks.status}`);
    if (!Array.isArray(tracks.json?.items) || tracks.json.items.length === 0) problems.push("首个歌单没有曲目");
    if (!(ui.sample || "").includes("歌单")) problems.push("资料库页面没有「歌单」分类");

    console.log(`PROBE_RESULT: ${problems.length ? "FAIL" : "OK"}`);
    if (problems.length) console.log("[problems]", problems);

    lib.close();
    main.close();
    process.exitCode = problems.length ? 2 : 0;
}

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exit(1);
});




