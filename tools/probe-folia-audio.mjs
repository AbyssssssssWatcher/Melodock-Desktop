/**
 * @file tools/probe-folia-audio.mjs
 * @description
 * 验证 Folia 页面**能不能真的加载**音频代理地址 `/melo/audio/<id>`。
 *
 * 为什么要单独验：代理返回 200 / 有字节，只证明主进程能取到数据；Folia 播不出来
 * 还可能是 Content-Type、CORS、CSP、Range 语义的问题。这里在**资料库 webview 里**
 * 用 `<audio>` 实际加载一遍，读 `duration` / `readyState`（不是听声音，CI 里也能跑）。
 *
 * 前置：应用已启动并带 `MELODOCK_DEBUG_PORT=9222`，Folia 模式可从首页卡片进入。
 *
 * 用法：`node tools/probe-folia-audio.mjs [sheetId]`
 */

import fs from "node:fs";
import path from "node:path";

const PORT = process.env.CDP_PORT ?? "9222";
const OUT_DIR = path.resolve(process.cwd(), "..", "tools-out");
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const SHEET = process.argv[2] ?? "sheet:favorite";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForTarget(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
            const list = await response.json();
            const hit = list.find(predicate);
            if (hit) {
                return hit;
            }
        } catch {
            // CDP 还没起来
        }
        await sleep(500);
    }
    throw new Error(`等待 ${label} 超时`);
}

class Cdp {
    constructor(url) {
        this.nextId = 1;
        this.pending = new Map();
        this.ws = new WebSocket(url);
        this.ready = new Promise((resolve, reject) => {
            this.ws.addEventListener("open", () => resolve());
            this.ws.addEventListener("error", (event) => reject(event.error ?? new Error("ws error")));
        });
        this.ws.addEventListener("message", (event) => {
            const message = JSON.parse(event.data);
            const pending = this.pending.get(message.id);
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
            }, 90_000);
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

/** 资料库卡片墙截图（便于人工复核） */
async function shot(cdp, name) {
    const result = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const file = path.join(OUT_DIR, name);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
    console.log(`[shot] ${file}`);
}

/** 打开资料库（不在 Folia 模式就先进 Folia） */
async function openLibrary(main) {
    const buttonExpr = `[...document.querySelectorAll(".folia-mode--appearance-toggle")].find(
        (node) => (node.getAttribute("title") || "").startsWith("资料库"),
    )`;
    if (!(await evaluate(main, `Boolean(document.querySelector(".folia-mode"))`))) {
        await evaluate(main, `(() => { location.hash = "#/main/home"; return location.hash; })()`);
        await sleep(1200);
        await evaluate(main, `(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
        await sleep(3000);
    }
    await evaluate(main, `(() => { ${buttonExpr}?.click(); return true; })()`);
    return waitForTarget((item) => item.type === "webview" && item.url.includes("melo=library"), 60_000, "资料库 webview");
}

/** 取歌单前几首的 id */
async function fetchIds() {
    const response = await fetch("http://127.0.0.1:9863/melo/provider/playlistTracks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: SHEET, limit: 5, offset: 0 }),
    });
    const body = await response.json();
    return (body.items ?? []).map((item) => ({ id: item.id, name: item.name }));
}

/** 在页面上用 `<audio>` 实测一段 */
const audioExpr = (url) => `(async () => {
    const el = document.createElement("audio");
    el.preload = "metadata";
    el.src = ${JSON.stringify(url)};
    const outcome = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ ok: false, reason: "timeout" }), 20000);
        el.addEventListener("loadedmetadata", () => {
            clearTimeout(timer);
            resolve({ ok: true, duration: Number(el.duration.toFixed(2)), readyState: el.readyState });
        });
        el.addEventListener("error", () => {
            clearTimeout(timer);
            resolve({ ok: false, reason: "media-error", code: el.error?.code ?? null, message: el.error?.message ?? "" });
        });
    });
    el.removeAttribute("src");
    el.load();
    return outcome;
})()`;

async function main() {
    const page = await waitForTarget(
        (item) => item.type === "page" && item.url && !item.url.startsWith("devtools://"),
        20_000,
        "主窗口",
    );
    const main = new Cdp(page.webSocketDebuggerUrl);
    await main.ready;
    await main.send("Runtime.enable");
    await main.send("Page.bringToFront");

    const webview = await openLibrary(main);
    const lib = new Cdp(webview.webSocketDebuggerUrl);
    await lib.ready;
    await lib.send("Runtime.enable");
    await sleep(2000);

    const origin = new URL(webview.url).origin;
    const ids = await fetchIds();
    console.log(`[ids] ${ids.length} 首（${SHEET}）`);

    const results = [];
    for (const item of ids) {
        const url = `${origin}/melo/audio/${encodeURIComponent(item.id)}`;
        let outcome;
        try {
            outcome = await evaluate(lib, audioExpr(url));
        } catch (error) {
            outcome = { ok: false, reason: `evaluate-error: ${error.message}` };
        }
        results.push({ id: item.id, name: item.name, ...outcome });
        console.log(`[audio] ${item.name} -> ${JSON.stringify(outcome)}`);
    }

    await shot(lib, `folia-audio-${STAMP}.png`);

    const ok = results.filter((item) => item.ok && Number(item.duration) > 0).length;
    console.log(`[summary] 可加载 ${ok}/${results.length}`);
    console.log(ok > 0 ? "PROBE_RESULT: OK" : "PROBE_RESULT: FAIL");

    lib.close();
    main.close();
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});