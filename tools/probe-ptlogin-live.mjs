#!/usr/bin/env node
/**
 * @file tools/probe-ptlogin-live.mjs
 * @description
 * 「手机 QQ 扫码」（ptlogin 通道）的**真机端到端**探针：走真实 UI 链路，不直接调 IPC。
 *
 * 链路：侧栏品牌块 → 添加账号 → 选 QQ 行 → 切「手机 QQ 扫码」→ 出码 → 用户手机扫
 * → 轮询二维码状态 → 主进程换票 → 账号面板出现昵称。
 *
 * 之所以要走 UI 而不是直接 `PlatformAuth.startQrLogin("tx","qq")`：`method` 参数要经过
 * 渲染层 → preload → 主进程 → provider 四段，任何一段漏传都会退化成微信码，
 * 而微信码用手机 QQ 扫会报「不是有效的二维码」。只调 IPC 验不出这个问题。
 *
 * ## 用法
 *
 * 1. 带调试端口启动应用：`MELODOCK_DEBUG_PORT=9222 npm start`
 * 2. 跑本脚本（**扫码期间脚本会一直等**）：
 *    ```bash
 *    node tools/probe-ptlogin-live.mjs
 *    ```
 * 3. 脚本出码后会打印 `SCAN_NOW`，此时用手机 QQ 扫窗口里的二维码并确认。
 *
 * ## 环境变量
 *
 * | 变量 | 说明 | 默认 |
 * |---|---|---|
 * | `CDP_PORT` | CDP 端口 | `9222` |
 * | `SCAN_WAIT_MS` | 出码后最多等多久（含扫码与确认） | `180000` |
 *
 * ## 退出码
 *
 * - `0` 登录成功（账号已落库）
 * - `1` 连不上 / UI 元素找不到 / 出码失败
 * - `3` 等到超时或二维码过期
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const PORT = process.env.CDP_PORT ?? "9222";
const SCAN_WAIT_MS = Number(process.env.SCAN_WAIT_MS ?? 180_000);
const OUT_DIR = path.resolve(process.cwd(), "..", "tools-out");
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询 `/json/list` 直到拿到主窗口 target */
async function waitForTarget(port, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    let lastError = "";
    while (Date.now() < deadline) {
        try {
            const response = await fetch(`http://127.0.0.1:${port}/json/list`);
            const list = await response.json();
            const page = list.find((item) => item.type === "page" && item.url && !item.url.startsWith("devtools://"));
            if (page?.webSocketDebuggerUrl) {
                return page;
            }
            lastError = `没有可用的 page（共 ${list.length} 条 target）`;
        } catch (error) {
            lastError = error?.message ?? String(error);
        }
        await sleep(500);
    }
    throw new Error(`连不上 CDP ${port}：${lastError}\n是否忘了带 MELODOCK_DEBUG_PORT 启动？`);
}

/** 极薄的 CDP 客户端（与 cdp-shot.mjs 同构，只实现 request / 事件） */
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
                pending.reject(new Error(`${message.error.message} (code ${message.error.code})`));
            } else {
                pending.resolve(message.result);
            }
        });
    }

    send(method, params = {}) {
        const id = this.nextId;
        this.nextId += 1;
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

/** 在页面里求值（await Promise，按值返回） */
async function evaluate(cdp, expression) {
    const result = await cdp.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
    });
    if (result.exceptionDetails) {
        const detail = result.exceptionDetails;
        throw new Error(detail.exception?.description ?? detail.text ?? "页面内求值抛错");
    }
    return result.result.value;
}

/** 点击第一个匹配（可带文本过滤）的元素；返回是否点到 */
function clickScript(selector, textIncludes) {
    return `(() => {
        const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})];
        const el = ${
            textIncludes
                ? `nodes.find((node) => (node.textContent || "").includes(${JSON.stringify(textIncludes)}))`
                : "nodes[0]"
        };
        if (!el) {
            return { ok: false, count: nodes.length };
        }
        el.scrollIntoView({ block: "center" });
        el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, view: window }));
        el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true, view: window }));
        el.click();
        return { ok: true, text: (el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 40) };
    })()`;
}

/** 登录窗这一刻的状态快照 */
const STATE_EXPR = `(() => {
    const one = (selector) => document.querySelector(selector);
    const text = (selector) => {
        const el = one(selector);
        return el ? (el.textContent || "").trim().replace(/\\s+/g, " ") : "";
    };
    return {
        open: Boolean(one(".modal--platform-auth-container")),
        headline: text(".platform-auth--headline"),
        note: text(".platform-auth--note"),
        rows: [...document.querySelectorAll(".platform-auth--row")].map((el) =>
            (el.textContent || "").trim().replace(/\\s+/g, " "),
        ),
        methods: [...document.querySelectorAll(".platform-auth--method")].map((el) => ({
            label: (el.textContent || "").trim(),
            active: el.getAttribute("data-active") === "true",
        })),
        qrIsImage: Boolean(one(".platform-auth--qr-image")),
        qrIsCanvas: Boolean(one(".platform-auth--tile canvas")),
    };
})()`;

/** 截图存进 `tools-out/`，返回路径 */
async function shot(cdp, name) {
    const result = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const file = path.join(OUT_DIR, name);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
    console.log(`[shot] ${file}`);
    return file;
}

/** 等到某个条件成立（每 400ms 查一次） */
async function waitUntil(cdp, check, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
        last = await check();
        if (last) {
            return last;
        }
        await sleep(400);
    }
    throw new Error(`等待超时：${label}`);
}

async function main() {
    const target = await waitForTarget(PORT);
    console.log(`[cdp] 已连接：${target.url}`);

    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");
    await cdp.send("Page.bringToFront");

    // 0. 退出 Folia 模式（同窗口模式，会把侧栏一起藏起来）
    const inFolia = await evaluate(cdp, `Boolean(document.querySelector(".folia-mode"))`);
    if (inFolia) {
        console.log("[step] 当前在 Folia 模式，先退出");
        await evaluate(cdp, clickScript(".folia-mode--exit"));
        await sleep(1200);
    }

    // 1. 回到主页（侧栏只在主页出现）
    const hasSideBar = await evaluate(cdp, `Boolean(document.querySelector(".side-bar--brand-inner"))`);
    if (!hasSideBar) {
        console.log("[step] 不在主页，切到 #/main/home");
        await evaluate(cdp, `(() => { location.hash = "#/main/home"; return location.hash; })()`);
        await sleep(2000);
    }

    // 1.5 关掉上一轮可能残留的登录窗：弹窗不卸载时 `activeMethod` 会被记住，
    //     再点平台行只会进「账号面板」（已登录时），不会重新出码。
    const leftover = await evaluate(cdp, `Boolean(document.querySelector(".modal--platform-auth-container"))`);
    if (leftover) {
        console.log("[step] 关闭残留的登录窗");
        await evaluate(cdp, clickScript(".platform-auth--close"));
        await sleep(700);
    }

    // 2. 展开品牌菜单 → 添加账号
    const brand = await evaluate(cdp, clickScript(".side-bar--brand-inner"));
    console.log("[step] 点品牌块：", brand);
    await sleep(600);
    const add = await evaluate(cdp, clickScript(".brand-menu--action", "添加账号"));
    console.log("[step] 点添加账号：", add);
    if (!add.ok) {
        await shot(cdp, `ptlogin-${STAMP}-no-menu.png`);
        throw new Error("没找到「添加账号」按钮");
    }

    // 3. 登录窗出现，先记录平台行（应该只有 QQ / 网易云 / 酷狗 三行）
    const opened = await waitUntil(cdp, async () => {
        const state = await evaluate(cdp, STATE_EXPR);
        return state.open ? state : null;
    }, 8000, "登录窗打开");
    console.log("[state] 平台行：", JSON.stringify(opened.rows, null, 2));
    await shot(cdp, `ptlogin-${STAMP}-1-modal.png`);

    // 4. 选 QQ 行
    const qqRow = await evaluate(cdp, clickScript(".platform-auth--row", "QQ"));
    console.log("[step] 点 QQ 行：", qqRow);
    if (!qqRow.ok) {
        throw new Error("没找到 QQ 平台行");
    }
    await sleep(1800);

    // 5. 切「手机 QQ 扫码」（默认是微信通道，必须切过来才是手机 QQ 能扫的码）
    const methods = (await evaluate(cdp, STATE_EXPR)).methods;
    console.log("[state] 登录方式：", JSON.stringify(methods));
    const ptloginMethod = methods.find((item) => item.label.includes("手机 QQ"));
    if (!ptloginMethod) {
        await shot(cdp, `ptlogin-${STAMP}-no-ptlogin-method.png`);
        throw new Error(`没有「手机 QQ 扫码」方式，实际只有：${methods.map((item) => item.label).join(" / ")}`);
    }
    if (!ptloginMethod.active) {
        const switched = await evaluate(cdp, clickScript(".platform-auth--method", "手机 QQ"));
        console.log("[step] 切手机 QQ 通道：", switched);
        await sleep(1600);
    }

    // 5.5 兜底：已登录的平台点行只会出「账号面板」，要再点一次主按钮才开始新会话。
    //     （胶囊已 active 时点它会被 `activeMethod === method.id` 挡掉，只能走主按钮。）
    let beforeQr = await evaluate(cdp, STATE_EXPR);
    if (!beforeQr.qrIsImage && !beforeQr.qrIsCanvas) {
        const primary = await evaluate(
            cdp,
            `(() => {
                const nodes = [...document.querySelectorAll(".platform-auth--button")];
                const el = nodes.find((node) => /重新登录|重新扫码|重试/.test(node.textContent || ""));
                if (!el) {
                    return { ok: false, texts: nodes.map((node) => (node.textContent || "").trim()) };
                }
                el.click();
                return { ok: true, text: (el.textContent || "").trim() };
            })()`,
        );
        console.log("[step] 兜底点主按钮：", JSON.stringify(primary));
        await sleep(1600);
    }

    // 6. 等出码（ptlogin 走 PNG，所以是 <img> 而不是 canvas）
    const shown = await waitUntil(cdp, async () => {
        const state = await evaluate(cdp, STATE_EXPR);
        if (state.headline.includes("失败")) {
            throw new Error(`出码失败：${state.note}`);
        }
        return state.qrIsImage && state.headline.includes("扫码") ? state : null;
    }, 15_000, "二维码出现");
    console.log("[state] 出码后：", JSON.stringify(shown, null, 2));
    await shot(cdp, `ptlogin-${STAMP}-2-qr.png`);
    console.log("SCAN_NOW 请用手机 QQ 扫描应用窗口里的二维码，并在手机上点「确认」");

    // 7. 轮询状态直到登录成功 / 明确失败 / 超时
    const deadline = Date.now() + SCAN_WAIT_MS;
    let lastSignature = "";
    let outcome = "TIMEOUT";
    while (Date.now() < deadline) {
        const state = await evaluate(cdp, STATE_EXPR);
        const signature = `${state.headline} | ${state.note}`;
        if (signature !== lastSignature) {
            lastSignature = signature;
            console.log(`[poll ${new Date().toISOString().slice(11, 19)}] ${signature}`);
        }
        if (state.headline.includes("已登录")) {
            outcome = "SUCCESS";
            break;
        }
        if (state.headline.includes("已失效") || state.headline.includes("取消")) {
            outcome = "EXPIRED";
            break;
        }
        if (state.headline.includes("失败")) {
            outcome = "ERROR";
            break;
        }
        await sleep(1500);
    }

    await shot(cdp, `ptlogin-${STAMP}-3-final.png`);

    // 8. 账号是否落库（UI 状态之外的第二重证据）
    const accounts = await evaluate(
        cdp,
        `window["@shared/platform-auth"].getAccounts().then((list) => list.map((item) => ({
            platform: item.platform,
            status: item.status,
            name: item.nickname || item.userId || "",
        })))`,
    ).catch((error) => {
        console.log(`[state] 读账号失败：${error.message}`);
        return null;
    });
    console.log("[state] 账号列表：", JSON.stringify(accounts, null, 2));

    console.log(`PROBE_RESULT: ${outcome}`);
    cdp.close();
    process.exitCode = outcome === "SUCCESS" ? 0 : outcome === "TIMEOUT" || outcome === "EXPIRED" ? 3 : 1;
}

main().catch((error) => {
    console.error(`[fatal] ${error.message}`);
    process.exitCode = 1;
});