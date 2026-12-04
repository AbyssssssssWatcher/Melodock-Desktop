#!/usr/bin/env node
/**
 * @file tools/probe-f-queue-library.mjs
 * @description 书库页（`?melo=library`）右下角队列浮岛的验收探针：
 *   1. 打开墙面工具面板 → 队列格 → 读「播放队列 · N 首」、行数、只读标记、前两行的队列 id；
 *   2. 点第 N 行 → 读 MD 的歌名是否变化（切歌）；
 *   3. 截一张宿主窗口（整屏含 webview）；
 *   4. `--player-panel`：改读播放页（`melo=player`）右侧面板的队列页，做回归对照。
 *
 * 用法：node tools/probe-f-queue-library.mjs [--click-row 2] [--shot name.png]
 *       node tools/probe-f-queue-library.mjs --inspect
 *       node tools/probe-f-queue-library.mjs --player-panel
 *
 * 前提：MeloDock 已开着（MELODOCK_DEBUG_PORT=9222），Folia 模式下打开了资料库。
 */

import fs from "node:fs";
import path from "node:path";

const MD_PORT = process.env.MD_PORT ?? "9222";
const OUT = path.resolve(process.cwd(), "tools-out");

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] ?? fallback : fallback;
};
const clickRow = Number(argOf("--click-row", "2"));
const shotName = argOf("--shot", "f-queue-library.png");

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
                if (this.pending.has(id)) {
                    this.pending.delete(id);
                    reject(new Error(`${method} timeout`));
                }
            }, 20_000);
        });
    }

    async evaluate(expression) {
        const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        }
        return result.result.value;
    }

    close() {
        try {
            this.ws.close();
        } catch {
            /* ignore */
        }
    }
}

const findPage = async (port, pick) => {
    for (let attempt = 0; attempt < 60; attempt += 1) {
        try {
            const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
            const found = list.find(pick);
            if (found?.webSocketDebuggerUrl) return found;
        } catch {
            /* ignore */
        }
        await sleep(500);
    }
    throw new Error(`等不到 ${port} 的页面`);
};

/**
 * 在某个 webview 里执行一段代码。宿主收不到 webview 的 DOM，只能走 executeJavaScript。
 * @param {Cdp} cdp 宿主页
 * @param {string} selector webview 元素选择器
 * @param {string} code 要在客人页里执行的表达式（必须自己返回可序列化的值）
 */
const guest = (cdp, selector, code) => cdp.evaluate(
    "(async () => {"
    + "  const view = document.querySelector(" + JSON.stringify(selector) + ");"
    + "  if (!view || !view.executeJavaScript) return { error: 'no-webview' };"
    + "  return await view.executeJavaScript(" + JSON.stringify(code) + ", true);"
    + "})()",
);

const LIBRARY = ".folia-mode--library-webview";
const STAGE = ".folia-mode--webview";

const readIsland = `(() => {
    const island = document.querySelector('[data-queue-island]');
    if (!island) return { open: false };
    const heading = island.querySelector('.lattice-tools-island-heading');
    const empty = island.querySelector('.lattice-tools-island-empty');
    const rows = [...island.querySelectorAll('[data-queue-row]')];
    return {
        open: true,
        heading: heading ? heading.textContent.trim() : null,
        empty: empty ? empty.textContent.trim() : null,
        renderedRows: rows.length,
        first: rows[0] ? rows[0].getAttribute('data-queue-key') : null,
        third: rows[2] ? rows[2].getAttribute('data-queue-key') : null,
        readOnly: island.getAttribute('data-queue-readonly'),
    };
})()`;

const openWallPanel = `(() => {
    if (document.querySelector('[data-queue-island]')) return { opened: true, already: true };
    const toggle = document.querySelector('.lattice-tools button[aria-label="墙面工具"]')
        || document.querySelector('.lattice-tools button');
    toggle?.click();
    return { opened: Boolean(document.querySelector('[data-queue-island]')), toggled: Boolean(toggle) };
})()`;

const clickQueueQuick = `(() => {
    if (document.querySelector('[data-queue-island]')) return { opened: true, already: true };
    const quick = document.querySelector('[data-wall-tools-quick="queue"]');
    quick?.click();
    return { opened: Boolean(document.querySelector('[data-queue-island]')), quick: Boolean(quick) };
})()`;

const clickRowCode = (row) => `(() => {
    const node = document.querySelector('[data-queue-row="${row}"] .lattice-tools-island-song');
    if (!node) return false;
    node.click();
    return true;
})()`;

const mdState = (cdp) => cdp.evaluate(`(() => {
    const ad = window.ad;
    const meta = navigator.mediaSession && navigator.mediaSession.metadata;
    return {
        paused: ad ? ad.paused : null,
        time: typeof ad?.currentTime === 'number' ? Number(ad.currentTime.toFixed(2)) : null,
        title: meta ? meta.title : null,
        artist: meta ? meta.artist : null,
    };
})()`);

const main = async () => {
    fs.mkdirSync(OUT, { recursive: true });
    const mdPage = await findPage(MD_PORT, (item) => item.type === "page" && item.url.includes("main_window"));
    const cdp = new Cdp(mdPage.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");

    if (args.includes("--inspect")) {
        const dump = await guest(cdp, LIBRARY, `(() => ({
            ready: document.readyState,
            surface: document.documentElement.dataset.meloSurface || null,
            latticeTools: document.querySelectorAll('.lattice-tools').length,
            buttons: [...document.querySelectorAll('.lattice-tools button')].slice(0, 10).map((node) => ({
                cls: String(node.className || '').slice(0, 60),
                label: node.getAttribute('aria-label') || node.getAttribute('title') || null,
                quick: node.getAttribute('data-wall-tools-quick') || null,
                expanded: node.getAttribute('aria-expanded'),
            })),
            bodyText: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 200),
        }))()`);
        console.log("[inspect]", JSON.stringify(dump, null, 2));
        cdp.close();
        return;
    }

    if (args.includes("--player-panel")) {
        if (args.includes("--close-library")) {
            await cdp.evaluate("(() => { const n = [...document.querySelectorAll('[title]')].find((x) => (x.getAttribute('title') || '').indexOf('资料库') === 0); n?.click(); return Boolean(n); })()");
            await sleep(1500);
        }
        const hasSurface = await guest(cdp, STAGE, "Boolean(document.querySelector('[data-testid=\"unified-panel-surface\"]'))");
        if (!hasSurface) {
            await guest(cdp, STAGE, "(() => { document.querySelector('[data-testid=\"panel-toggle\"] button')?.click(); return true; })()");
            await sleep(1200);
        }
        await guest(cdp, STAGE, "(() => { document.querySelector('[data-ponder-panel-tab-button=\"queue\"]')?.click(); return true; })()");
        await sleep(1200);
        const measured = await guest(cdp, STAGE, `(() => {
            const surface = document.querySelector('[data-testid="unified-panel-surface"]');
            const text = surface ? (surface.textContent || '').replace(/\\s+/g, ' ') : '';
            return {
                surface: Boolean(surface),
                head: text.slice(0, 100),
                rows: surface ? surface.querySelectorAll('[data-active]').length : 0,
            };
        })()`);
        console.log("[player-panel]", JSON.stringify(measured));
        const playerShot = path.join(OUT, argOf("--shot", "f-queue-player-panel.png"));
        const playerImage = await cdp.send("Page.captureScreenshot", { format: "png" });
        fs.writeFileSync(playerShot, Buffer.from(playerImage.data, "base64"));
        console.log("[player-panel] 截图:", playerShot);
        cdp.close();
        return;
    }

    console.log("[0] MD:", JSON.stringify(await mdState(cdp)));
    console.log("[1] 打开面板:", JSON.stringify(await guest(cdp, LIBRARY, openWallPanel)));
    await sleep(500);
    console.log("[2] 展开浮岛:", JSON.stringify(await guest(cdp, LIBRARY, clickQueueQuick)));
    await sleep(1200);
    console.log("[3] 浮岛:", JSON.stringify(await guest(cdp, LIBRARY, readIsland)));

    const beforeSong = await mdState(cdp);
    console.log("[4] 点第 " + (clickRow + 1) + " 行:", JSON.stringify(await guest(cdp, LIBRARY, clickRowCode(clickRow))));
    await sleep(5000);
    const afterSong = await mdState(cdp);
    console.log("[5] 点前:", JSON.stringify(beforeSong));
    console.log("[5] 点后:", JSON.stringify(afterSong));
    console.log("[5] 浮岛（点后）:", JSON.stringify(await guest(cdp, LIBRARY, readIsland)));

    const shot = path.join(OUT, shotName);
    const result = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(shot, Buffer.from(result.data, "base64"));
    console.log("[6] 截图:", shot);

    cdp.close();
};

main().then(() => process.exit(0), (error) => {
    console.error("[probe] failed", error);
    process.exit(1);
});