/**
 * @file tools/probe-td-folia-misc.mjs
 * @description
 * T-D 复核的 F 侧两条（用户反馈 ①⑤）：
 *
 * ⑤ 左上角返回按钮不闪退 + 右键返回：
 *    - 宿主顶栏让位到 `left: 132px`（Folia 左上角 120×120 热区之上没有 `-webkit-app-region: drag`，
 *      鼠标事件才会进 webview）—— 量顶栏的 left 与 app-region；
 *    - 在客人页里发一次 contextmenu → Folia 的 index.html 打 `POST /melo/command {name:"back-to-md"}`
 *      → 主进程转宿主 → F 模式退出（`.folia-mode` 消失）。
 * ① 「等待外部输入」卡片：宿主模式下判据恒为 false（stageEmptyStateModel 的 hosted 早退），
 *    真机上客人页正文里不该出现那句提示 —— 顺手把舞台页正文打出来。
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

const TOPBAR = `(() => {
    const top = document.querySelector(".folia-mode--top");
    if (!top) return { mode: false };
    const style = getComputedStyle(top);
    const rect = top.getBoundingClientRect();
    return {
        mode: true,
        left: style.left,
        appRegion: style.getPropertyValue("-webkit-app-region"),
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
        // Folia 左上角的返回热区是 120×120：这一块必须落在 webview 上（宿主顶栏从 132px 才开始）
        topLeftBelongsToWebview: Math.round(rect.x) >= 120,
    };
})()`;

const main = async () => {
    const page = await waitForTarget((item) => item.type === "page" && !item.url.startsWith("devtools://"), 90_000, "主窗口");
    const host = new Cdp(page.webSocketDebuggerUrl);
    await host.ready;
    await host.send("Runtime.enable");
    await host.send("Page.enable");

    if (!(await host.evaluate(`Boolean(document.querySelector(".folia-mode"))`))) {
        await host.evaluate(`(() => { location.hash = "#/main/home"; return true; })()`);
        await sleep(1500);
        await host.evaluate(`(() => { (document.querySelector(".folia-entry-btn") ?? document.querySelector(".hero-card--folia"))?.click(); return true; })()`);
        for (let i = 0; i < 80; i += 1) {
            if (await host.evaluate(`Boolean(document.querySelector(".folia-mode webview[src]"))`)) break;
            await sleep(250);
        }
        await sleep(4000);
    }

    console.log("[topbar]", JSON.stringify(await host.evaluate(TOPBAR)));

    // 舞台客人页：① 正文里不该有「等待外部输入」那句
    const stage = await waitForTarget((item) => item.type === "webview" && item.url.includes("melo=player"), 120_000, "舞台 webview");
    const guest = new Cdp(stage.webSocketDebuggerUrl);
    await guest.ready;
    await guest.send("Runtime.enable");
    await sleep(2000);
    const text = await guest.evaluate(`(document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 200)`);
    const hints = await guest.evaluate(`(() => {
        const body = document.body.innerText || "";
        return { hasWaiting: body.includes("等待"), hasExternal: body.includes("外部输入"), hasNowPlayingWait: body.includes("Now Playing"), textLen: body.length };
    })()`);
    console.log("[stage text]", JSON.stringify(hints), text.slice(0, 120));

    // ⑤ 右键返回：客人页发 contextmenu → POST /melo/command
    const hooks = await guest.evaluate(`(() => {
        window.__meloFetchLog = [];
        if (!window.__meloFetchPatched) {
            window.__meloFetchPatched = true;
            const original = window.fetch.bind(window);
            window.fetch = (...args) => {
                try { window.__meloFetchLog.push({ url: String(args[0]), body: args[1]?.body ? String(args[1].body) : null }); } catch { /* ignore */ }
                return original(...args);
            };
        }
        document.body.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 400, clientY: 300 }));
        return true;
    })()`);
    await sleep(1500);
    const fetchLog = await guest.evaluate(`JSON.stringify(window.__meloFetchLog)`);
    const modeAfter = await host.evaluate(`Boolean(document.querySelector(".folia-mode"))`);
    console.log("[right click]", JSON.stringify({ hooks, fetchLog: JSON.parse(fetchLog), modeAfter }));

    guest.close();
    host.close();
};

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exitCode = 1;
});