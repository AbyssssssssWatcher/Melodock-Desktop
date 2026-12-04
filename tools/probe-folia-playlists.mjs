#!/usr/bin/env node
/**
 * @file tools/probe-folia-playlists.mjs
 * @description
 * 验证「虚拟歌单（每日推荐 / 刷歌推荐）真的进了 Folia 资料库」。
 *
 * 走真实入口：主页 Folia 卡片 → 资料库按钮 → 等 webview 加载；
 * 再直接打主进程的 Subsonic 端点，核对 `getPlaylists` / `getPlaylist` 的返回，
 * 最后分别截主窗口与资料库 webview 两张图。
 *
 * ## 用法
 *
 * ```bash
 * node tools/probe-folia-playlists.mjs
 * ```
 *
 * 退出码：0 全部通过；1 连不上 / 入口找不到；2 数据不符合预期。
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const PORT = process.env.CDP_PORT ?? "9222";
const OUT_DIR = path.resolve(process.cwd(), "..", "tools-out");
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询 `/json/list` 直到出现指定条件的 target */
async function waitForTarget(predicate, timeoutMs = 30_000, label = "target") {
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
            // 端口还没起来
        }
        await sleep(500);
    }
    throw new Error(`等不到 ${label}`);
}

/** 极薄 CDP 客户端 */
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
            }, 30_000);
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

/** 页面内求值 */
async function evaluate(cdp, expression) {
    const result = await cdp.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
    });
    if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
}

/** 截图 */
async function shot(cdp, name) {
    const result = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const file = path.join(OUT_DIR, name);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
    console.log(`[shot] ${file}`);
    return file;
}

/** 在资料库页面里找装有歌单名的元素 */
const LIST_EXPR = `(() => {
    const text = document.body.innerText || "";
    return {
        hasDaily: text.includes("每日推荐"),
        hasShuffle: text.includes("刷歌推荐"),
        sample: text.replace(/\\s+/g, " ").slice(0, 600),
    };
})()`;

async function main() {
    const page = await waitForTarget(
        (item) => item.type === "page" && item.url && !item.url.startsWith("devtools://"),
        20_000,
        "主窗口 page",
    );
    console.log(`[cdp] 主窗口：${page.url}`);
    const main = new Cdp(page.webSocketDebuggerUrl);
    await main.ready;
    await main.send("Runtime.enable");
    await main.send("Page.enable");
    await main.send("Page.bringToFront");

    // 1. 如果已经在 Folia 模式，先退出（模式是 store 状态，改 hash 退不出去）
    if (await evaluate(main, `Boolean(document.querySelector(".folia-mode"))`)) {
        console.log("[step] 已在 Folia 模式，先退出");
        await evaluate(
            main,
            `(() => { document.querySelector(".folia-mode--exit")?.click(); return true; })()`,
        );
        await sleep(1500);
    }

    // 2. 回到主页并点 Folia 卡片
    await evaluate(main, `(() => { location.hash = "#/main/home"; return location.hash; })()`);
    await sleep(1500);
    const entered = await evaluate(
        main,
        `(() => {
            const el = document.querySelector(".hero-card--folia");
            if (!el) return { ok: false };
            el.click();
            return { ok: true };
        })()`,
    );
    if (!entered.ok) {
        throw new Error("找不到主页 Folia 卡片（.hero-card--folia）");
    }
    console.log("[step] 已点击 Folia 卡片");

    await sleep(3000);
    const inMode = await evaluate(main, `Boolean(document.querySelector(".folia-mode"))`);
    console.log("[step] Folia 模式：", inMode);

    // 2. 点「资料库」
    const opened = await evaluate(
        main,
        `(() => {
            const el = [...document.querySelectorAll(".folia-mode--appearance-toggle")].find(
                (node) => (node.getAttribute("title") || "").startsWith("资料库"),
            );
            if (!el) return { ok: false };
            el.click();
            return { ok: true };
        })()`,
    );
    console.log("[step] 点资料库：", opened);
    if (!opened.ok) {
        throw new Error("找不到资料库按钮");
    }

    // 3. 等资料库 webview 出现，从它的 URL 拿端口
    const webview = await waitForTarget(
        (item) => item.type === "webview" && item.url.includes("melo=library"),
        40_000,
        "资料库 webview",
    );
    const origin = new URL(webview.url).origin;
    console.log(`[cdp] 资料库 webview：${webview.url}`);

    // 4. 在资料库 webview 里同源请求（主窗口是 localhost:3000，跨源会被 CORS 挡）
    const lib = new Cdp(webview.webSocketDebuggerUrl);
    await lib.ready;
    await lib.send("Runtime.enable");
    await lib.send("Page.enable");

    const query = "u=melodock&p=x&v=1.16.1&c=melo&f=json";
    const rawList = await evaluate(
        lib,
        `fetch(${JSON.stringify(`${origin}/rest/getPlaylists?${query}`)})
            .then(async (r) => ({ status: r.status, text: (await r.text()).slice(0, 1500) }))`,
    );
    console.log("[data] getPlaylists 原始返回：", JSON.stringify(rawList));

    const list = await evaluate(
        lib,
        `fetch(${JSON.stringify(`${origin}/rest/getPlaylists?${query}`)})
            .then((r) => r.json())
            .then((body) => body["subsonic-response"]?.playlists?.playlist ?? [])
            .then((items) => items.map((item) => ({ id: item.id, name: item.name, songCount: item.songCount })))`,
    );
    console.log("[data] getPlaylists：", JSON.stringify(list, null, 2));

    const detail = await evaluate(
        lib,
        `fetch(${JSON.stringify(`${origin}/rest/getPlaylist?${query}&id=pl:daily`)})
            .then((r) => r.json())
            .then((body) => {
                const playlist = body["subsonic-response"]?.playlist;
                return {
                    name: playlist?.name,
                    songCount: playlist?.songCount,
                    entries: (playlist?.entry ?? []).length,
                    first: (playlist?.entry ?? []).slice(0, 3).map((song) => song.title),
                };
            })`,
    );
    console.log("[data] getPlaylist(pl:daily)：", JSON.stringify(detail));

    // 5. 强制落到「歌单」分区再重新打开。
    //    Folia 用 localStorage 记住上次停在哪个 section（默认可能是「最近播放」或本地），
    //    虚拟歌单只在「歌单」分区里，停在别处会看不见。
    await evaluate(lib, `(() => { localStorage.setItem("folia_navidrome_last_section", "playlists"); return true; })()`);
    lib.close();
    await evaluate(
        main,
        `(() => {
            const el = [...document.querySelectorAll(".folia-mode--appearance-toggle")].find(
                (node) => (node.getAttribute("title") || "").startsWith("资料库"),
            );
            el?.click();
            return Boolean(el);
        })()`,
    );
    await sleep(1500);
    await evaluate(
        main,
        `(() => {
            const el = [...document.querySelectorAll(".folia-mode--appearance-toggle")].find(
                (node) => (node.getAttribute("title") || "").startsWith("资料库"),
            );
            el?.click();
            return Boolean(el);
        })()`,
    );

    const webview2 = await waitForTarget(
        (item) => item.type === "webview" && item.url.includes("melo=library") && item.id !== webview.id,
        40_000,
        "重建后的资料库 webview",
    );
    console.log(`[cdp] 重建后：${webview2.url}`);
    const lib2 = new Cdp(webview2.webSocketDebuggerUrl);
    await lib2.ready;
    await lib2.send("Runtime.enable");
    await lib2.send("Page.enable");

    await sleep(9000);
    const ui = await evaluate(lib2, LIST_EXPR);
    console.log("[ui] 资料库可见文本：", JSON.stringify(ui, null, 2));

    await shot(lib2, `folia-lib-${STAMP}.png`);
    await shot(main, `folia-mode-${STAMP}.png`);

    const problems = [];
    const ids = list.map((item) => item.id);
    if (!ids.includes("pl:daily")) problems.push("getPlaylists 里没有 pl:daily");
    if (!ids.includes("pl:shuffle")) problems.push("getPlaylists 里没有 pl:shuffle");
    if (!detail?.entries) problems.push("pl:daily 没有曲目");
    if (!ui.hasDaily) problems.push("资料库页面没有显示「每日推荐」");
    if (!ui.hasShuffle) problems.push("资料库页面没有显示「刷歌推荐」");

    console.log(`PROBE_RESULT: ${problems.length ? "FAIL" : "OK"}`);
    if (problems.length) {
        console.log("[problems]", problems);
    }
    lib.close();
    main.close();
    process.exitCode = problems.length ? 2 : 0;
}

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exit(1);
});