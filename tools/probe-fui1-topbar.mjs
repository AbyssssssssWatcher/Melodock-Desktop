/**
 * @file tools/probe-fui1-topbar.mjs
 * @description
 * F-UI1 真机验收：F 模式顶栏「删左侧整块 + 删资料库 / 外观按钮」之后的样子。
 *
 * | 步骤 | 判据 |
 * | --- | --- |
 * | A 进 F | `.folia-mode` 出现、舞台 `melo=player` 加载完 |
 * | B 顶栏结构 | `.folia-mode--back / --brand / --now / --origin / --appearance-toggle` 计数全为 0 |
 * | C 保留下来的按钮 | 穿透 / 全屏 / 最小化 / 最大化 / 关闭 / 退出（6 颗），刷新按钮此时不出现 |
 * | D 位置与拖窗 | 顶栏 `left >= 132`、`justify-content: flex-end`、`-webkit-app-region: drag` |
 * | E 左上角 | 60,60 命中 webview（宿主没有覆盖 Folia 自己的返回热区） |
 * | F 拖动窗口 | 在顶栏空白处按住拖动，`window.screenX/Y` 变化 |
 * | G 右键返回 | 顶栏空白处右键 → 舞台页 `__meloBack()` 跑到书库（layer 变化 / hash 变化） |
 * | H 退出 | 点右上角圆形退出 → `.folia-mode` 消失 |
 *
 * 前置：应用以 `MELODOCK_DEBUG_PORT=9222` 启动。
 * 用法：`node tools/probe-fui1-topbar.mjs`
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = resolve(HERE, "..", "tools-out");
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const CDP_PORT = process.env.CDP_PORT ?? "9222";
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

class Cdp {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.nextId = 1;
        this.pending = new Map();
        this.ready = new Promise((resolvePromise, reject) => {
            this.ws.addEventListener("open", () => resolvePromise(), { once: true });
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
            if (!entry) {
                return;
            }
            this.pending.delete(message.id);
            if (message.error) {
                entry.reject(new Error(message.error.message));
            } else {
                entry.resolve(message.result);
            }
        });
    }

    send(method, params = {}) {
        const id = this.nextId++;
        return new Promise((resolvePromise, reject) => {
            this.pending.set(id, { resolve: resolvePromise, reject });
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
        const result = await this.send("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true,
        });
        if (result.exceptionDetails) {
            throw new Error(
                result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
            );
        }
        return result.result.value;
    }

    async move(x, y) {
        await this.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x,
            y,
            button: "none",
            clickCount: 0,
        });
    }

    async click(x, y, button = "left") {
        await this.move(x, y);
        await this.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x,
            y,
            button,
            buttons: button === "left" ? 1 : 2,
            clickCount: 1,
        });
        await sleep(60);
        await this.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x,
            y,
            button,
            buttons: 0,
            clickCount: 1,
        });
    }

    async drag(from, to) {
        await this.move(from.x, from.y);
        await this.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: from.x,
            y: from.y,
            button: "left",
            buttons: 1,
            clickCount: 1,
        });
        await sleep(120);
        for (let step = 1; step <= 6; step += 1) {
            await this.move(
                from.x + ((to.x - from.x) * step) / 6,
                from.y + ((to.y - from.y) * step) / 6,
            );
            await sleep(60);
        }
        await this.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: to.x,
            y: to.y,
            button: "left",
            buttons: 0,
            clickCount: 1,
        });
    }

    close() {
        try {
            this.ws.close();
        } catch {
            /* ignore */
        }
    }
}

const targets = async () => (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();

const getHostTarget = async () => {
    for (let i = 0; i < 120; i += 1) {
        try {
            const list = await targets();
            const page = list.find((item) => item.url.includes("main_window"));
            if (page?.webSocketDebuggerUrl) {
                return page;
            }
        } catch {
            /* 端口还没起来 */
        }
        await sleep(1000);
    }
    throw new Error("等不到主窗口 target（9222）");
};

const connect = async (target) => {
    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.ready;
    return cdp;
};

const shot = async (cdp, name) => {
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
    const file = resolve(OUT_DIR, name);
    writeFileSync(file, Buffer.from(data, "base64"));
    return file;
};

const waitFor = async (cdp, expression, label, tries = 60, interval = 500) => {
    for (let i = 0; i < tries; i += 1) {
        if (await cdp.evaluate(`Boolean(${expression})`)) {
            return true;
        }
        await sleep(interval);
    }
    throw new Error(`等待超时：${label}`);
};

const TOP_STATE = `(() => {
    const top = document.querySelector(".folia-mode--top");
    if (!top) {
        return { hasTop: false };
    }
    const cs = getComputedStyle(top);
    const rect = top.getBoundingClientRect();
    const buttons = Array.from(top.querySelectorAll("button")).map((b) => {
        const r = b.getBoundingClientRect();
        return {
            cls: b.className,
            title: b.title,
            rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        };
    });
    const hit = (x, y) => {
        const el = document.elementFromPoint(x, y);
        return el ? String(el.className || el.tagName) : null;
    };
    return {
        hasTop: true,
        rect: {
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
        },
        justifyContent: cs.justifyContent,
        appRegion: cs.getPropertyValue("-webkit-app-region"),
        opacity: cs.opacity,
        topText: (top.innerText || "").trim(),
        counts: {
            back: document.querySelectorAll(".folia-mode--back").length,
            brand: document.querySelectorAll(".folia-mode--brand").length,
            now: document.querySelectorAll(".folia-mode--now").length,
            origin: document.querySelectorAll(".folia-mode--origin").length,
            appearanceToggle: document.querySelectorAll(".folia-mode--appearance-toggle").length,
            libRefresh: document.querySelectorAll(".folia-mode--lib-refresh").length,
            appearanceWebview: document.querySelectorAll(".folia-mode--appearance-webview").length,
            libraryWebview: document.querySelectorAll(".folia-mode--library-webview").length,
            exit: document.querySelectorAll(".folia-mode--exit").length,
        },
        buttons,
        hitTopLeft60: hit(60, 60),
        hitTopLeft110: hit(110, 40),
        hitDragArea: hit(Math.round(rect.left + 240), Math.round(rect.top + 24)),
        viewport: { width: window.innerWidth, height: window.innerHeight },
        screen: { x: window.screenX, y: window.screenY },
    };
})()`;

const STAGE_STATE = `(async () => {
    const view = document.querySelector(".folia-mode--stage webview");
    if (!view || typeof view.executeJavaScript !== "function") {
        return { hasWebview: false };
    }
    try {
        return {
            hasWebview: true,
            ...(await view.executeJavaScript(
                "(() => ({ back: typeof window.__meloBack, hash: location.hash, melo: new URLSearchParams(location.search).get('melo') }))()",
                true,
            )),
        };
    } catch (error) {
        return { hasWebview: true, error: String(error) };
    }
})()`;

const main = async () => {
    mkdirSync(OUT_DIR, { recursive: true });
    const report = { stamp: STAMP, steps: {} };
    const cdp = await connect(await getHostTarget());
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await waitFor(cdp, `document.readyState === "complete"`, "宿主页加载");

    // 已在 F 模式就先退出，保证从首页卡片进入
    if (await cdp.evaluate(`Boolean(document.querySelector(".folia-mode"))`)) {
        await cdp.evaluate(
            `(() => { document.querySelector(".folia-mode--exit")?.click(); return true; })()`,
        );
        await sleep(1200);
    }

    report.steps.A_enter = await cdp.evaluate(`(() => {
        const card = document.querySelector(".hero-card--folia");
        if (!card) return { clicked: false };
        card.click();
        return { clicked: true };
    })()`);
    await waitFor(cdp, `document.querySelector(".folia-mode")`, "进入 F 模式");
    await waitFor(
        cdp,
        `document.querySelector(".folia-mode--stage webview")`,
        "舞台 webview 挂载",
        90,
    );
    await sleep(4000);

    // 鼠标移到顶栏，让它从 0.42 提到 1（截图才看得清）
    const before = await cdp.evaluate(TOP_STATE);
    await cdp.move(Math.round(before.viewport.width / 2), 24);
    await sleep(500);
    report.steps.B_topBeforeHover = before;
    report.steps.B_topHover = await cdp.evaluate(TOP_STATE);
    report.steps.B_shot = await shot(cdp, `fui1-1-topbar-${STAMP}.png`);

    // 舞台页状态（`__meloBack` 是否挂了）
    report.steps.C_stageBefore = await cdp.evaluate(STAGE_STATE);

    // 拖窗：在顶栏空白区按下拖动，看窗口坐标变化
    const top = report.steps.B_topHover;
    const dragX = Math.round(top.rect.left + 260);
    const dragY = Math.round(top.rect.top + 24);
    const screenBefore = await cdp.evaluate(`({ x: window.screenX, y: window.screenY })`);
    await cdp.drag({ x: dragX, y: dragY }, { x: dragX + 80, y: dragY + 50 });
    await sleep(600);
    const screenAfter = await cdp.evaluate(`({ x: window.screenX, y: window.screenY })`);
    report.steps.D_drag = {
        from: { x: dragX, y: dragY },
        screenBefore,
        screenAfter,
        moved: screenBefore.x !== screenAfter.x || screenBefore.y !== screenAfter.y,
        delta: { x: screenAfter.x - screenBefore.x, y: screenAfter.y - screenBefore.y },
    };

    // 右键返回：顶栏空白处右键（宿主 onContextMenu → runMeloBack → 舞台页 __meloBack）
    await cdp.click(dragX, dragY, "right");
    await sleep(1600);
    report.steps.E_rightClickBack = {
        after: await cdp.evaluate(STAGE_STATE),
        foliaModeStillThere: await cdp.evaluate(`Boolean(document.querySelector(".folia-mode"))`),
    };
    report.steps.E_shot = await shot(cdp, `fui1-2-after-rightclick-${STAMP}.png`);

    // 退出 F
    await cdp.evaluate(
        `(() => { const b = document.querySelector(".folia-mode--exit"); if (!b) return false; b.click(); return true; })()`,
    );
    await sleep(1200);
    report.steps.F_exit = {
        foliaModeGone: !(await cdp.evaluate(`Boolean(document.querySelector(".folia-mode"))`)),
        shot: await shot(cdp, `fui1-3-after-exit-${STAMP}.png`),
    };

    report.steps.G_reference = {
        // 上一版（本批改动前）的探针钩子：这些类名现在应当彻底消失
        removedClassProbe: [
            ".folia-mode--back",
            ".folia-mode--brand",
            ".folia-mode--now",
            ".folia-mode--origin",
            ".folia-mode--appearance-toggle",
        ],
    };

    writeFileSync(resolve(OUT_DIR, `fui1-report-${STAMP}.json`), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    cdp.close();
};

main().catch((error) => {
    console.error("PROBE_FAILED:", error);
    process.exit(1);
});