/**
 * @file tools/probe-te1-detail.mjs
 * @description
 * 调试「书库 → 歌单详情」这一步在宿主 webview 里怎么做（T-E1 验收 E 项）。
 *
 * 只读 + 点击，不写任何业务状态。输出：
 * - 可见的 `.bravais-tile[data-library-card]` 有哪些、rect 多大
 * - 点第一张之后：`.is-expanded` 数量、`[data-bravais-action]` 清单、hash
 */

const CDP_PORT = process.env.CDP_PORT ?? "9222";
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
            let message;
            try { message = JSON.parse(event.data); } catch { return; }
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
            setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`${method} 超时`)); } }, 60_000);
        });
    }
    async evaluate(expression) {
        const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        return result.result.value;
    }
    close() { try { this.ws.close(); } catch { /* ignore */ } }
}

const guestEval = (code) => `(async () => {
    const view = Array.from(document.querySelectorAll("webview")).find(v => (v.getAttribute("src") || "").includes("melo=player"));
    if (!view) return { error: "no stage webview" };
    try { return await view.executeJavaScript(${JSON.stringify(code)}, true); }
    catch (error) { return { error: String(error && error.message ? error.message : error) }; }
})()`;

const TILES = `(() => {
    const all = Array.from(document.querySelectorAll(".bravais-tile[data-library-card]"));
    const viewport = { w: window.innerWidth, h: window.innerHeight };
    const items = all.map((el, index) => {
        const r = el.getBoundingClientRect();
        return {
            index,
            card: el.getAttribute("data-library-card"),
            expanded: el.classList.contains("is-expanded"),
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
            inViewport: r.x >= 0 && r.y >= 0 && r.right <= viewport.w && r.bottom <= viewport.h && r.width > 60 && r.height > 60,
        };
    });
    return { viewport, total: all.length, items: items.slice(0, 12) };
})()`;

const AFTER = `(() => {
    const expanded = Array.from(document.querySelectorAll(".bravais-tile.is-expanded"));
    const actions = Array.from(document.querySelectorAll("[data-bravais-action]")).map(el => ({
        action: el.getAttribute("data-bravais-action"),
        className: el.className,
        rect: (() => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; })(),
    }));
    return {
        hash: location.hash,
        expanded: expanded.length,
        expandedCards: expanded.map(el => el.getAttribute("data-library-card")),
        actions,
        layer: document.querySelector("[data-bravais-layer]")?.getAttribute("data-bravais-layer") ?? null,
    };
})()`;

const main = async () => {
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const page = list.find((item) => item.type === "page" && item.url.includes("main_window"));
    const host = new Cdp(page.webSocketDebuggerUrl);
    await host.ready;
    await host.send("Runtime.enable");

    // 确保在 F 模式
    if (!(await host.evaluate(`Boolean(document.querySelector(".folia-mode--webview"))`))) {
        await host.evaluate(`(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
        for (let i = 0; i < 100; i += 1) {
            if (await host.evaluate(`Boolean(document.querySelector(".folia-mode--webview"))`)) break;
            await sleep(300);
        }
        await sleep(4000);
    }
    // 回到书库（若在播放页）
    const view = await host.evaluate(guestEval(`(() => document.querySelector(".bravais-root") ? "library" : "player")()`));
    if (view !== "library") {
        await host.evaluate(guestEval(`(() => { window.__meloBack?.(); return true; })()`));
        await sleep(1500);
    }

    const tiles = await host.evaluate(guestEval(TILES));
    console.log("[tiles]", JSON.stringify({
        viewport: tiles.viewport,
        total: tiles.total,
        sample: tiles.items.map((item) => ({ index: item.index, card: item.card, rect: item.rect, inViewport: item.inViewport })),
    }));

    await host.evaluate(guestEval(`(() => { window.dispatchEvent(new Event("resize")); return true; })()`));
    await sleep(700);
    const afterResize = await host.evaluate(guestEval(TILES));
    console.log("[after resize]", JSON.stringify({
        total: afterResize.total,
        sample: afterResize.items.map((item) => ({ index: item.index, rect: item.rect, inViewport: item.inViewport })),
    }));

    const click = await host.evaluate(guestEval(`(() => {
        const all = Array.from(document.querySelectorAll(".bravais-tile[data-library-card]"));
        // 取中心点落在视口里的那一张（墙可能整体偏左上，完全在视口内的卡不一定有）
        const target = all.find(el => {
            const r = el.getBoundingClientRect();
            const cx = r.x + r.width / 2;
            const cy = r.y + r.height / 2;
            return r.width > 40 && r.height > 40 && cx > 0 && cx < window.innerWidth && cy > 0 && cy < window.innerHeight;
        });
        if (!target) return { clicked: false };
        const r = target.getBoundingClientRect();
        const cx = r.x + r.width / 2;
        const cy = r.y + r.height / 2;
        // 墙的点击走 pointerdown / pointerup / click（拖动判定在 pointer 序列上）：只调 click() 不算一次点
        const base = { bubbles: true, cancelable: true, clientX: cx, clientY: cy, pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0 };
        target.dispatchEvent(new PointerEvent("pointerdown", { ...base, buttons: 1 }));
        target.dispatchEvent(new PointerEvent("pointerup", { ...base, buttons: 0 }));
        target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
        return { clicked: true, card: target.getAttribute("data-library-card"), rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } };
    })()`));
    console.log("[click]", JSON.stringify(click));
    await sleep(600);
    const after600 = await host.evaluate(guestEval(AFTER));
    console.log("[after 600ms]", JSON.stringify({
        hash: after600.hash,
        expanded: after600.expanded,
        expandedCards: after600.expandedCards,
        layer: after600.layer,
        visibleActions: after600.actions.filter((a) => a.rect.w > 0 && a.rect.h > 0).map((a) => a.action),
        actionCounts: after600.actions.reduce((acc, a) => { acc[a.action] = (acc[a.action] ?? 0) + 1; return acc; }, {}),
    }));
    await sleep(1000);
    const after1600 = await host.evaluate(guestEval(AFTER));
    console.log("[after 1600ms]", JSON.stringify({
        hash: after1600.hash,
        expanded: after1600.expanded,
        expandedCards: after1600.expandedCards,
        layer: after1600.layer,
        visibleActions: after1600.actions.filter((a) => a.rect.w > 0 && a.rect.h > 0).map((a) => a.action),
    }));

    host.close();
};

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exitCode = 1;
});