/**
 * @file tools/probe-te1-detail2.mjs
 * @description
 * T-E1 验收 E 项：「书库点一张歌单 → 进详情 → 左上返回 → 回书库」。
 *
 * 墙的点击判定在 pointer 序列上（`useWallPointerPan` 用拖动距离区分点与拖），
 * 所以在 guest 自己的 CDP target 上用 **真实鼠标事件**（Input.dispatchMouseEvent）点，
 * 而不是 `element.click()`。
 *
 * 前置：应用带 MELODOCK_DEBUG_PORT=9222 启动，且已在 F 模式。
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
    async click(x, y) {
        await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", clickCount: 0 });
        await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
        await sleep(60);
        await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
    }
    close() { try { this.ws.close(); } catch { /* ignore */ } }
}

const STATE = `(() => {
    const expanded = Array.from(document.querySelectorAll(".bravais-tile.is-expanded"));
    return {
        hash: location.hash,
        layer: document.querySelector("[data-bravais-layer]")?.getAttribute("data-bravais-layer") ?? null,
        expanded: expanded.length,
        enterButtons: Array.from(document.querySelectorAll("[data-bravais-action='enter']")).map(el => {
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };
        }).filter(b => b.w > 0 && b.h > 0),
    };
})()`;

const main = async () => {
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const guestTarget = list.find((item) => item.type === "webview" && item.url.includes("melo=player"));
    if (!guestTarget) throw new Error("没有 melo=player 的 webview target（先进 F）");
    const guest = new Cdp(guestTarget.webSocketDebuggerUrl);
    await guest.ready;
    await guest.send("Runtime.enable");

    // 回到书库根层（可能在播放页，也可能停在上一次留下的详情页）
    let initial = await guest.evaluate(STATE);
    if (!initial.layer?.startsWith("home")) {
        await guest.evaluate(`(() => { window.__meloBack?.(); return true; })()`);
        await sleep(1800);
        initial = await guest.evaluate(STATE);
        if (!initial.layer?.startsWith("home")) {
            await guest.evaluate(`(() => { window.__meloBack?.(); return true; })()`);
            await sleep(1800);
        }
    }
    console.log("[initial]", JSON.stringify(await guest.evaluate(STATE)));

    const tile = await guest.evaluate(`(() => {
        const all = Array.from(document.querySelectorAll(".bravais-tile[data-library-card]"));
        const target = all.find(el => {
            const r = el.getBoundingClientRect();
            const cx = r.x + r.width / 2;
            const cy = r.y + r.height / 2;
            return r.width > 40 && r.height > 40 && cx > 8 && cx < innerWidth - 8 && cy > 8 && cy < innerHeight - 8;
        });
        if (!target) return null;
        const r = target.getBoundingClientRect();
        return { card: target.getAttribute("data-library-card"), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };
    })()`);
    console.log("[tile]", JSON.stringify(tile));

    const out = {};
    if (tile) {
        await guest.click(tile.x, tile.y);
        await sleep(900);
        out.afterTileClick = await guest.evaluate(STATE);
        const enter = out.afterTileClick.enterButtons[0];
        if (enter) {
            await guest.click(enter.x, enter.y);
            await sleep(1600);
            out.afterEnter = await guest.evaluate(STATE);
        }
    }

    // 左上返回（真实点击 0~120 热区里的按钮）
    const backPoint = await guest.evaluate(`(() => {
        const b = Array.from(document.querySelectorAll("button")).find(el => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && r.x >= 0 && r.x < 120 && r.y >= 0 && r.y < 120;
        });
        if (!b) return null;
        const r = b.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), aria: b.getAttribute("aria-label"), className: b.className };
    })()`);
    console.log("[back button]", JSON.stringify(backPoint));
    if (backPoint) {
        // 左上返回是「隐藏式」按钮：鼠标进 120 热区才 is-revealed（concealed 时 pointer-events 不接）。
        await guest.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: backPoint.x, y: backPoint.y, button: "none", clickCount: 0 });
        await sleep(450);
        const revealed = await guest.evaluate(`(() => {
            const b = Array.from(document.querySelectorAll("button")).find(el => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0 && r.x >= 0 && r.x < 120 && r.y >= 0 && r.y < 120;
            });
            if (!b) return null;
            const st = getComputedStyle(b);
            return { className: b.className, pointerEvents: st.pointerEvents, opacity: st.opacity };
        })()`);
        console.log("[back revealed]", JSON.stringify(revealed));
        await guest.click(backPoint.x, backPoint.y);
        await sleep(1600);
        out.afterBack = await guest.evaluate(STATE);
    } else {
        await guest.evaluate(`(() => { window.__meloBack?.(); return true; })()`);
        await sleep(1600);
        out.afterBack = await guest.evaluate(STATE);
    }

    console.log(JSON.stringify(out, null, 2));
    console.log(
        out.afterEnter?.hash && out.afterEnter.hash !== "#home" && out.afterBack?.layer?.startsWith("home")
            ? "PROBE_RESULT: DETAIL_OK"
            : "PROBE_RESULT: DETAIL_FAILED",
    );
    guest.close();
};

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exitCode = 1;
});