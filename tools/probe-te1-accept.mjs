/**
 * @file tools/probe-te1-accept.mjs
 * @description
 * T-E1 真机验收（6 条）+「等待外部输入」卡片实查。
 *
 * | 步骤 | 判据 |
 * | --- | --- |
 * | A 进 F | 舞台 `?melo=player`、`__meloBack` 已挂、页面上**没有**空态卡片 |
 * | B 播放页点左上返回 | 落书库（bravais 可见、layer 以 home: 开头） |
 * | C 书库点左上返回 | 回播放页（hash #player / bravais 不可见） |
 * | D 播放页右键 | 与点左上返回同效果（回书库） |
 * | E 书库点歌单 → 进详情 → 左上返回 | 详情 layer 不是 home:*，返回后回到 home:* |
 * | F 右上角退出 | `.folia-mode` 消失（回 MeloDock） |
 *
 * 墙的点击判定在 pointer 序列上（`useWallPointerPan` 用拖动距离区分点与拖），
 * 左上返回又是「鼠标进 120 热区才显示」的隐藏式按钮，所以在 guest 自己的 CDP target 上
 * 发**真实鼠标事件**（Input.dispatchMouseEvent）。
 *
 * 用法：`node tools/probe-te1-accept.mjs`（应用需带 MELODOCK_DEBUG_PORT=9222 启动）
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
    async move(x, y) {
        await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", clickCount: 0 });
    }
    async click(x, y, button = "left") {
        await this.move(x, y);
        await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons: button === "left" ? 1 : 2, clickCount: 1 });
        await sleep(60);
        await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount: 1 });
    }
    close() { try { this.ws.close(); } catch { /* ignore */ } }
}

const targets = async () => (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();

const getHostTarget = async () => {
    for (let i = 0; i < 60; i += 1) {
        try {
            const list = await targets();
            const page = list.find((item) => item.url.includes("main_window"));
            if (page?.webSocketDebuggerUrl) return page;
        } catch { /* 端口还没起来 */ }
        await sleep(500);
    }
    throw new Error("等不到主窗口 target");
};

const getGuestTarget = async () => {
    for (let i = 0; i < 80; i += 1) {
        try {
            const list = await targets();
            const guest = list.find((item) => item.type === "webview" && item.url.includes("melo=player"));
            if (guest?.webSocketDebuggerUrl) return guest;
        } catch { /* ignore */ }
        await sleep(400);
    }
    throw new Error("等不到 melo=player 的 webview target");
};

const STATE = `(() => {
    const bravais = document.querySelector(".bravais-root");
    const rect = bravais ? bravais.getBoundingClientRect() : null;
    const style = bravais ? getComputedStyle(bravais) : null;
    const bravaisVisible = Boolean(bravais && rect.width > 0 && rect.height > 0 && Number(style.opacity) > 0.05 && style.display !== "none" && style.visibility !== "hidden");
    const body = document.body.innerText || "";
    const emptyCard = (() => {
        const el = Array.from(document.querySelectorAll("div")).find(d => (d.innerText || "").includes("等待外部输入") && (d.innerText || "").length < 220);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
            className: el.className,
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
            parentClassName: el.parentElement ? el.parentElement.className : null,
        };
    })();
    return {
        href: location.href,
        hash: location.hash,
        search: location.search,
        hasMelo: new URLSearchParams(location.search).has("melo"),
        melo: new URLSearchParams(location.search).get("melo"),
        surface: document.documentElement.dataset.meloSurface || null,
        hasBack: typeof window.__meloBack === "function",
        bravaisVisible,
        layer: document.querySelector("[data-bravais-layer]")?.getAttribute("data-bravais-layer") ?? null,
        hasEmptyCard: body.includes("等待外部输入") || body.includes("请在本机启动"),
        emptyCard,
        view: bravaisVisible ? "library" : "player",
        bodyHead: body.replace(/\\s+/g, " ").slice(0, 90),
    };
})()`;

/** 左上角返回按钮的中心点（Folia 自己的隐藏式按钮，0~120 热区里） */
const TOP_LEFT_BACK = `(() => {
    const b = Array.from(document.querySelectorAll("button")).find(el => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.x >= 0 && r.x < 120 && r.y >= 0 && r.y < 120;
    });
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), aria: b.getAttribute("aria-label"), className: b.className };
})()`;

/** 书库墙上第一张「中心点在视口里」的歌单卡 */
const VISIBLE_TILE = `(() => {
    const all = Array.from(document.querySelectorAll(".bravais-tile[data-library-card]"));
    const target = all.find(el => {
        const r = el.getBoundingClientRect();
        const cx = r.x + r.width / 2;
        const cy = r.y + r.height / 2;
        return r.width > 40 && r.height > 40 && cx > 8 && cx < innerWidth - 8 && cy > 8 && cy < innerHeight - 8;
    });
    if (!target) return null;
    const r = target.getBoundingClientRect();
    return { card: target.getAttribute("data-library-card"), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
})()`;

const main = async () => {
    const hostTarget = await getHostTarget();
    const host = new Cdp(hostTarget.webSocketDebuggerUrl);
    await host.ready;
    await host.send("Runtime.enable");

    const hostMode = () => host.evaluate(`(() => {
        const top = document.querySelector(".folia-mode--top");
        const back = document.querySelector(".folia-mode--back");
        const exit = document.querySelector(".folia-mode--exit");
        const rectOf = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
        return {
            mode: Boolean(document.querySelector(".folia-mode")),
            top: rectOf(top),
            back: rectOf(back),
            exit: rectOf(exit),
            backAria: back ? back.getAttribute("aria-label") : null,
        };
    })()`);

    const results = {};

    // 每次都从「首页 → F」起步：先退出可能残留的模式
    if ((await hostMode()).mode) {
        await host.evaluate(`(() => { document.querySelector(".folia-mode--exit")?.click(); return true; })()`);
        await sleep(1500);
    }
    await host.evaluate(`(() => { location.hash = "#/main/home"; return true; })()`);
    await sleep(2000);
    await host.evaluate(`(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
    for (let i = 0; i < 100; i += 1) {
        if (await host.evaluate(`Boolean(document.querySelector(".folia-mode--webview"))`)) break;
        await sleep(300);
    }
    await sleep(4500);

    results.host = await hostMode();
    const guestTarget = await getGuestTarget();
    const guest = new Cdp(guestTarget.webSocketDebuggerUrl);
    await guest.ready;
    await guest.send("Runtime.enable");

    results.A_enter = await guest.evaluate(STATE);

    const clickTopLeft = async () => {
        const point = await guest.evaluate(TOP_LEFT_BACK);
        if (!point) {
            await guest.evaluate(`(() => { window.__meloBack?.(); return true; })()`);
            return null;
        }
        await guest.move(point.x, point.y);
        await sleep(450);
        await guest.click(point.x, point.y);
        return point;
    };

    // B 播放页 → 左上返回 → 书库
    results.B_click = await clickTopLeft();
    await sleep(1700);
    results.B_after = await guest.evaluate(STATE);

    // C 书库 → 左上返回 → 播放页
    results.C_click = await clickTopLeft();
    await sleep(1700);
    results.C_after = await guest.evaluate(STATE);

    // D 播放页右键 → 与左上返回同效果（回书库）
    await guest.click(600, 420, "right");
    await sleep(1700);
    results.D_after = await guest.evaluate(STATE);

    // E 书库 → 点歌单卡（真实鼠标）→ 详情 → 左上返回 → 回书库
    results.E_tile = await guest.evaluate(VISIBLE_TILE);
    if (results.E_tile) {
        await guest.click(results.E_tile.x, results.E_tile.y);
        await sleep(1700);
        results.E_detail = await guest.evaluate(STATE);
        results.E_backClick = await clickTopLeft();
        await sleep(1700);
        results.E_after = await guest.evaluate(STATE);
    }

    guest.close();

    // F 右上角退出 → 回 MeloDock
    await host.evaluate(`(() => { document.querySelector(".folia-mode--exit")?.click(); return true; })()`);
    await sleep(1500);
    results.F_exited = await hostMode();

    // H 再进一次：确认「任何进入方式」都不会长出卡片
    await host.evaluate(`(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
    for (let i = 0; i < 100; i += 1) {
        if (await host.evaluate(`Boolean(document.querySelector(".folia-mode--webview"))`)) break;
        await sleep(300);
    }
    await sleep(4500);
    const guest2Target = await getGuestTarget();
    const guest2 = new Cdp(guest2Target.webSocketDebuggerUrl);
    await guest2.ready;
    await guest2.send("Runtime.enable");
    results.H_reenter = await guest2.evaluate(STATE);
    guest2.close();

    console.log(JSON.stringify(results, null, 2));

    const verdict = {
        A_no_empty_card: results.A_enter?.hasEmptyCard === false,
        A_melo_player: results.A_enter?.melo === "player" && results.A_enter?.hasMelo === true,
        A_back_bridge: results.A_enter?.hasBack === true,
        B_player_to_library: results.B_after?.layer?.startsWith("home") === true,
        C_library_to_player: results.C_after?.view === "player",
        D_right_click_same_as_back: results.D_after?.layer?.startsWith("home") === true,
        E_detail_entered: Boolean(results.E_detail?.layer) && results.E_detail.layer.startsWith("home") === false,
        E_detail_back_to_library: results.E_after?.layer?.startsWith("home") === true,
        F_exit_to_md: results.F_exited?.mode === false,
        H_reenter_no_card: results.H_reenter?.hasEmptyCard === false,
    };
    console.log("VERDICT", JSON.stringify(verdict, null, 2));
    console.log(Object.entries(verdict).every(([, ok]) => ok) ? "PROBE_RESULT: OK" : "PROBE_RESULT: SOME FAILED");

    host.close();
};

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exitCode = 1;
});