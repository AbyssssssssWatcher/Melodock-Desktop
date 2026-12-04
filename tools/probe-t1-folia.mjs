/**
 * @file tools/probe-t1-folia.mjs
 * @description
 * T1 三个数据 bug 的 **F 资料库侧**验收（Folia webview）。
 *
 * 应用需带调试端口启动：`MELODOCK_DEBUG_PORT=9222 npm start`，并已登录 wy / kg。
 *
 * 步骤：
 * 1. 主窗口回首页 → 点 `hero-card--folia` 进入 Folia 模式，等 webview target；
 * 2. 在 **Folia 页面自己的上下文**里 `POST /melo/provider/<action>`（Folia 的
 *    `melodockTransport` 就是这套同源请求），逐项核对 F 真实消费的数据：
 *    - `playlists`：kg 收藏歌单（含 `playlist:kg:*`）；
 *    - `playlistTracks(playlist:kg:<id>)`：曲目数（bug ②/③ 在 F 侧不空）；
 *    - `recommendedPlaylists`：kg 猜你喜欢歌单；
 *    - `explore`：wy 电台歌曲的 `coverUrl` 非空（bug ①）；
 * 3. 截图 F 资料库（UI 证据）。
 *
 * 用法：`node tools/probe-t1-folia.mjs [--port 9222]`
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const PORT = process.env.CDP_PORT ?? "9222";
const OUT_DIR = path.resolve(process.cwd(), "..", "tools-out");
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class Cdp {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.nextId = 1;
        this.pending = new Map();
        this.ready = new Promise((resolve, reject) => {
            this.ws.addEventListener("open", () => resolve(), { once: true });
            this.ws.addEventListener("error", reject, { once: true });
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
                pending.reject(new Error(`${message.error.message} (code ${message.error.code})`));
            } else {
                pending.resolve(message.result);
            }
        });
    }

    async send(method, params = {}) {
        await this.ready;
        const id = this.nextId;
        this.nextId += 1;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    async evaluate(expression) {
        const result = await this.send("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true,
            userGesture: true,
        });
        if (result.exceptionDetails) {
            throw new Error(
                `页面求值异常：${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`,
            );
        }
        return result.result?.value;
    }

    async screenshot(name) {
        const shot = await this.send("Page.captureScreenshot", { format: "png" });
        fs.mkdirSync(OUT_DIR, { recursive: true });
        const file = path.join(OUT_DIR, `t1-folia-${STAMP}-${name}.png`);
        fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
        return file;
    }

    close() {
        try {
            this.ws.close();
        } catch {
            // ignore
        }
    }
}

async function listTargets() {
    try {
        return await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    } catch {
        return [];
    }
}

async function waitForMainTarget(timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const page = (await listTargets()).find(
            (item) =>
                item.type === "page" &&
                typeof item.url === "string" &&
                item.url.includes("/main_window"),
        );
        if (page?.webSocketDebuggerUrl) {
            return page;
        }
        await sleep(500);
    }
    throw new Error("等不到主窗口 target");
}

/**
 * 等 Folia **资料库** webview target。
 *
 * Folia 的各个表面都是主进程 HTTP 服务托管的页面（`127.0.0.1:<port>/?melo=library...`），
 * 在 CDP 里是**独立 target**，且 Electron 把 `<webview>` 标成 `type: "webview"`（不是 `page`）。
 * 播放表面是 `melo=player`，资料库表面是 `melo=library` —— 只认后者。
 *
 * @param timeoutMs 超时
 */
async function waitForFoliaTarget(timeoutMs = 90_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const page = (await listTargets()).find(
            (item) =>
                (item.type === "webview" || item.type === "page") &&
                typeof item.url === "string" &&
                /^http:\/\/127\.0\.0\.1:\d+\//.test(item.url) &&
                item.url.includes("melo=library"),
        );
        if (page?.webSocketDebuggerUrl) {
            return page;
        }
        await sleep(500);
    }
    throw new Error("等不到 Folia 资料库 webview target");
}

const report = { stamp: STAMP, steps: [] };
const main = new Cdp((await waitForMainTarget()).webSocketDebuggerUrl);

/** 在 Folia 页面里请求宿主 provider 接口（与 melodockTransport 同一套） */
const requestProvider = (action, params = {}) => `
    (async () => {
        const url = location.origin + '/melo/provider/${action}';
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(${JSON.stringify(params)}),
        });
        return { status: response.status, url, body: await response.json() };
    })()
`;

try {
    await main.evaluate(`location.hash = "#/main/home"`);
    await sleep(1500);
    const enteredByCard = await main.evaluate(`
        (() => {
            if (document.querySelector('.folia-mode')) { return 'already'; }
            const card = document.querySelector('.hero-card--folia');
            card?.click();
            return card ? 'clicked' : 'missing';
        })()
    `);
    report.steps.push({ step: "enter-folia", enteredByCard });
    await sleep(2000);

    // Folia 模式默认落在**播放表面**；资料库是顶部条里那个「资料库」按钮打开的第二块 webview
    const openedLibrary = await main.evaluate(`
        (() => {
            const button = [...document.querySelectorAll('.folia-mode--appearance-toggle')]
                .find((node) => String(node.title || '').includes('资料库'));
            if (!button) { return false; }
            button.click();
            return true;
        })()
    `);
    report.steps.push({ step: "open-library", openedLibrary });

    const foliaTarget = await waitForFoliaTarget();
    report.steps.push({ step: "folia-target", url: foliaTarget.url.slice(0, 140) });
    const folia = new Cdp(foliaTarget.webSocketDebuggerUrl);
    await folia.send("Page.enable");
    await folia.send("Runtime.enable");

    // 等 provider 页面真正就绪（http origin + 文档已导航完成）
    const ready = await (async () => {
        const deadline = Date.now() + 60_000;
        while (Date.now() < deadline) {
            const state = await folia
                .evaluate(
                    `JSON.stringify({ href: location.href, protocol: location.protocol, readyState: document.readyState, hasRoot: Boolean(document.querySelector('#root, #app, body > *')) })`,
                )
                .catch(() => null);
            if (state && JSON.parse(state).protocol === "http:") {
                return JSON.parse(state);
            }
            await sleep(600);
        }
        return null;
    })();
    report.steps.push({ step: "folia-ready", ready });

    // ── ③ kg 收藏歌单（F 歌单页） ──
    const playlists = await folia.evaluate(requestProvider("playlists", { offset: 0, limit: 200 }));
    const playlistItems = Array.isArray(playlists?.body?.items) ? playlists.body.items : [];
    const kgPlaylists = playlistItems.filter((item) =>
        String(item?.id ?? "").startsWith("playlist:kg:"),
    );
    report.steps.push({
        step: "folia-playlists",
        status: playlists.status,
        total: playlistItems.length,
        kg: kgPlaylists.length,
        kgSample: kgPlaylists.slice(0, 4).map((item) => ({ id: item.id, name: item.name })),
    });

    const firstKgId = (kgPlaylists.find((item) => item.id !== "playlist:kg:1") ?? kgPlaylists[0])?.id;
    if (firstKgId) {
        const tracks = await folia.evaluate(
            requestProvider("playlistTracks", { id: firstKgId, offset: 0, limit: 100 }),
        );
        const items = Array.isArray(tracks?.body?.items) ? tracks.body.items : [];
        report.steps.push({
            step: "folia-kg-tracks",
            id: firstKgId,
            status: tracks.status,
            rows: items.length,
            hasMore: tracks?.body?.hasMore === true,
            first: items.slice(0, 3).map((song) => ({
                name: song?.name,
                coverUrl: (song?.coverUrl ?? "").slice(0, 90),
            })),
        });
    }

    // ── ② kg 猜你喜欢（F 推荐页） ──
    const recommended = await folia.evaluate(requestProvider("recommendedPlaylists", { limit: 35 }));
    const recommendedItems = Array.isArray(recommended?.body) ? recommended.body : [];
    const kgRecommended = recommendedItems.filter((item) =>
        String(item?.id ?? "").startsWith("playlist:kg:"),
    );
    report.steps.push({
        step: "folia-recommended",
        status: recommended.status,
        total: recommendedItems.length,
        kg: kgRecommended.length,
        kgSample: kgRecommended.slice(0, 3).map((item) => ({ id: item.id, name: item.name })),
    });
    if (kgRecommended[0]?.id) {
        const tracks = await folia.evaluate(
            requestProvider("playlistTracks", { id: kgRecommended[0].id, offset: 0, limit: 100 }),
        );
        const items = Array.isArray(tracks?.body?.items) ? tracks.body.items : [];
        report.steps.push({
            step: "folia-kg-featured-tracks",
            id: kgRecommended[0].id,
            status: tracks.status,
            rows: items.length,
            hasMore: tracks?.body?.hasMore === true,
        });
    }

    // ── ① wy 电台封面（F 探索页） ──
    const explore = await folia.evaluate(requestProvider("explore", { limit: 30 }));
    const sections = Array.isArray(explore?.body?.sections) ? explore.body.sections : [];
    const radioSection = sections.find((section) => /radio|电台|私人\s*FM/i.test(String(section?.title ?? section?.id ?? "")));
    // explore 的条目是 `{ kind: "song", song: {...} }` 包装（与 `{ kind: "collection", collection }` 区分）
    const radioItems = Array.isArray(radioSection?.items) ? radioSection.items : [];
    const radioSongs = radioItems
        .map((item) => (item && item.kind === "song" ? item.song : item))
        .filter((song) => song && typeof song === "object");
    report.steps.push({
        step: "folia-explore-radio",
        status: explore.status,
        sectionTitles: sections.map((section) => section?.title),
        radioSongs: radioSongs.length,
        withCover: radioSongs.filter((song) => Boolean(song?.coverUrl)).length,
        sample: radioSongs.slice(0, 3).map((song) => ({
            name: song?.name,
            coverUrl: (song?.coverUrl ?? "").slice(0, 90),
        })),
    });

    report.steps.push({ step: "folia-shot", file: await folia.screenshot("library") });

    console.log(JSON.stringify(report, null, 2));
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, `t1-folia-${STAMP}.json`), JSON.stringify(report, null, 2));
    folia.close();
} catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    console.error("[probe] FAILED", report.error);
    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(path.join(OUT_DIR, `t1-folia-${STAMP}.json`), JSON.stringify(report, null, 2));
    process.exitCode = 1;
} finally {
    main.close();
}