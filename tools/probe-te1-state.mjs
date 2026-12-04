/**
 * @file tools/probe-te1-state.mjs
 * @description
 * T-E1 实查探针：进 F 播放页，打印
 *
 * - 舞台 webview 的 `location.search`（`?melo=` 是否还在）
 * - `document.documentElement.dataset.meloSurface`
 * - 「等待外部输入」卡片的真实 DOM（className + rect + 父容器 className）
 * - 页面上所有可见 webview 的 src（宿主侧）
 *
 * 只读，不改任何状态。可重复跑：`node tools/probe-te1-state.mjs`
 */

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForTarget(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
            const found = list.find(predicate);
            if (found?.webSocketDebuggerUrl) return found;
        } catch {
            // 端口还没起来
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
        const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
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

/** 在宿主页面里对某个 `<webview>` 求值（webview 的 executeJavaScript 走自己的上下文） */
const inWebview = (index, code) => `(async () => {
    const view = document.querySelectorAll("webview")[${index}];
    if (!view) return { error: "no webview #${index}" };
    try {
        return await view.executeJavaScript(${JSON.stringify(code)}, true);
    } catch (error) {
        return { error: String(error && error.message ? error.message : error) };
    }
})()`;

const STATE_CODE = `(() => {
    const body = document.body.innerText || "";
    const surface = document.documentElement.dataset.meloSurface ?? null;
    const texts = ["等待外部输入", "请在本机启动", "STAGE", "now-playing"];
    const hit = texts.filter(text => body.includes(text));
    // 卡片：找 innerText 含「STAGE」且不超过 3 层子树的最外层 div
    let card = null;
    if (hit.length) {
        const candidates = Array.from(document.querySelectorAll("div")).filter(el => {
            const text = (el.innerText || "");
            return text.includes("STAGE") && text.length < 200;
        });
        const el = candidates.sort((a, b) => b.innerText.length - a.innerText.length)[0] || null;
        if (el) {
            const rect = el.getBoundingClientRect();
            card = {
                className: el.className,
                innerText: (el.innerText || "").replace(/\\s+/g, " ").slice(0, 160),
                rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
                parentClassName: el.parentElement ? el.parentElement.className : null,
                parentTag: el.parentElement ? el.parentElement.tagName : null,
            };
        }
    }
    return {
        href: location.href,
        search: location.search,
        hash: location.hash,
        surface,
        hasMeloParam: new URLSearchParams(location.search).has("melo"),
        meloValue: new URLSearchParams(location.search).get("melo"),
        bodyTextHit: hit,
        card,
        bodyTextHead: body.replace(/\\s+/g, " ").slice(0, 240),
    };
})()`;

const BACK_CODE = `(() => {
    const surface = document.documentElement.dataset.meloSurface ?? null;
    const view = (() => {
        const store = window.__zustandDebug?.useAppViewStore;
        return store ? store.getState().view : null;
    })();
    return { surface, view, hasBackHandler: typeof window.__meloBack === "function" };
})()`;

const main = async () => {
    const page = await waitForTarget((item) => item.type === "page" && item.url.includes("main_window"), 90_000, "主窗口");
    const host = new Cdp(page.webSocketDebuggerUrl);
    await host.ready;
    await host.send("Runtime.enable");
    await host.send("Page.enable");

    if (!(await host.evaluate(`Boolean(document.querySelector(".folia-mode"))`))) {
        await host.evaluate(`(() => { location.hash = "#/main/home"; return true; })()`);
        await sleep(2500);
        const entry = await host.evaluate(`(() => {
            const card = document.querySelector(".hero-card--folia");
            return { found: Boolean(card), hash: location.hash, title: card ? card.getAttribute("title") : null };
        })()`);
        console.log("[enter]", JSON.stringify(entry));
        await host.evaluate(`(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
        for (let i = 0; i < 80; i += 1) {
            if (await host.evaluate(`Boolean(document.querySelector(".folia-mode"))`)) break;
            await sleep(250);
        }
        await sleep(5000);
    }
    console.log("[mode]", JSON.stringify(await host.evaluate(`(() => ({ mode: Boolean(document.querySelector(".folia-mode")), hash: location.hash, webviews: document.querySelectorAll("webview").length }))()`)));

    const webviews = await host.evaluate(`Array.from(document.querySelectorAll("webview")).map((view, index) => ({ index, src: view.getAttribute("src"), className: view.className }))`);
    console.log("[host webviews]", JSON.stringify(webviews, null, 2));

    for (const view of webviews) {
        const state = await host.evaluate(inWebview(view.index, STATE_CODE));
        console.log(`[guest #${view.index} state]`, JSON.stringify(state, null, 2));
        const back = await host.evaluate(inWebview(view.index, BACK_CODE));
        console.log(`[guest #${view.index} back]`, JSON.stringify(back));
    }

    host.close();
};

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exitCode = 1;
});