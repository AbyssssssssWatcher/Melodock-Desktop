#!/usr/bin/env node
/**
 * @file tools/probe-folia-categories.mjs
 * @description
 * 验证「资料库改成宿主在线 provider」的骨架：
 * 1. `/melo/provider/*` 端点能正常返回（不是 404 / 不是 Subsonic 形状）；
 * 2. Folia 资料库出现五个分类（歌单 / 推荐 / 探索 / 专辑 / 本地），且**没有 Navi**；
 * 3. 截图留档。
 *
 * ```bash
 * node tools/probe-folia-categories.mjs
 * ```
 *
 * 退出码：0 通过；1 连不上 / 入口找不到；2 分类不符合预期。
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

async function main() {
    const page = await waitForTarget(
        (item) => item.type === "page" && item.url && !item.url.startsWith("devtools://"),
        20_000,
        "主窗口",
    );
    const main = new Cdp(page.webSocketDebuggerUrl);
    await main.ready;
    await main.send("Runtime.enable");
    await main.send("Page.enable");
    await main.send("Page.bringToFront");

    if (await evaluate(main, `Boolean(document.querySelector(".folia-mode"))`)) {
        await evaluate(main, `(() => { document.querySelector(".folia-mode--exit")?.click(); return true; })()`);
        await sleep(1500);
    }
    await evaluate(main, `(() => { location.hash = "#/main/home"; return location.hash; })()`);
    await sleep(1200);
    await evaluate(main, `(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
    await sleep(3000);

    // 打开资料库（按钮是异步的：先 await 快照/准备，再挂载 webview）
    // 先确保它处于关闭态，否则这次点击是「关闭」，随后 waitForTarget 会抓到正在卸载的旧页面。
    const libraryButtonExpr = `[...document.querySelectorAll(".folia-mode--appearance-toggle")].find(
        (node) => (node.getAttribute("title") || "").startsWith("资料库"),
    )`;
    const wasOpen = await evaluate(
        main,
        `(() => { const el = ${libraryButtonExpr}; return el?.getAttribute("data-active") === "true"; })()`,
    );
    if (wasOpen) {
        console.log("[step] 资料库已打开，先关掉");
        await evaluate(main, `(() => { ${libraryButtonExpr}?.click(); return true; })()`);
        await sleep(2500);
    }

    await evaluate(main, `(() => { ${libraryButtonExpr}?.click(); return Boolean(${libraryButtonExpr}); })()`);

    const webview = await waitForTarget(
        (item) => item.type === "webview" && item.url.includes("melo=library"),
        60_000,
        "资料库 webview",
    );
    console.log(`[cdp] ${webview.url}`);
    const origin = new URL(webview.url).origin;

    const lib = new Cdp(webview.webSocketDebuggerUrl);
    await lib.ready;
    await lib.send("Runtime.enable");
    await lib.send("Page.enable");

    // 等页面真正起来再打接口（webview 刚挂载时 fetch 会 Failed to fetch）
    for (let attempt = 0; attempt < 20; attempt += 1) {
        const ready = await evaluate(
            lib,
            `document.readyState === "complete" && Boolean(document.querySelector("#root")?.children.length)`,
        ).catch(() => false);
        if (ready) {
            break;
        }
        await sleep(1000);
    }
    await sleep(2500);

    // 1. provider 端点：必须是新形状（items 数组），不能是 Subsonic 的 subsonic-response
    const endpoints = {};
    for (const action of ["playlists", "albums", "daily", "personalFm", "recommendedPlaylists", "explore"]) {
        let result = null;
        for (let attempt = 0; attempt < 3 && !result; attempt += 1) {
            result = await evaluate(
                lib,
                `fetch(${JSON.stringify(`${origin}/melo/provider/${action}`)}, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ limit: 10, offset: 0 }),
                }).then(async (response) => ({ status: response.status, text: (await response.text()).slice(0, 200) }))`,
            ).catch(async () => {
                await sleep(1500);
                return null;
            });
        }
        endpoints[action] = result ?? { status: 0, text: "fetch failed" };
    }
    console.log("[provider]", JSON.stringify(endpoints, null, 2));

    await sleep(9000);
    const boot = await evaluate(
        lib,
        `(() => ({
            surface: document.documentElement.dataset.meloSurface ?? null,
            navidromeEnabled: localStorage.getItem("navidrome_enabled"),
            activeProvider: localStorage.getItem("active_online_provider_id"),
            homeTab: localStorage.getItem("last_home_view_tab"),
            bundle: [...document.querySelectorAll("script[src]")].map((node) => node.getAttribute("src")).filter(Boolean).slice(0, 6),
        }))()`,
    );
    console.log("[boot]", JSON.stringify(boot, null, 2));

    const text = await evaluate(
        lib,
        `({ len: (document.body.innerText || "").length, sample: (document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 800) })`,
    );
    console.log("[ui]", JSON.stringify(text, null, 2));

    await shot(lib, `folia-categories-${STAMP}.png`);
    await shot(main, `folia-categories-main-${STAMP}.png`);

    const problems = [];
    for (const [action, result] of Object.entries(endpoints)) {
        if (result.status !== 200) {
            problems.push(`/melo/provider/${action} 返回 ${result.status}`);
            continue;
        }
        if (result.text.includes("subsonic-response")) {
            problems.push(`/melo/provider/${action} 返回的是 Subsonic 形状`);
        }
    }

    const body = text.sample;
    for (const label of ["歌单", "推荐", "探索", "专辑", "本地"]) {
        if (!body.includes(label)) {
            problems.push(`资料库没有出现「${label}」分类`);
        }
    }
    if (body.includes("Navi")) {
        problems.push("资料库仍然有 Navi 分类");
    }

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