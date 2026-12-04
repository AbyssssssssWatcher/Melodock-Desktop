#!/usr/bin/env node
/**
 * @file tools/probe-platform-filter.mjs
 * @description
 * 真机验收「首页平台筛选器重做（去『全部』+ 原生 app icon + Dock 弹簧放大）」。
 *
 * 覆盖 5 条验收项：
 * 1. 一排平台图标、无「全部」、未登录灰显（截图 + DOM 测量）；
 * 2. 鼠标横扫：图标逐个变大、邻居被挤开、上浮（3 帧截图 + 宽度实测）；
 * 3. 点平台 → 四区只出该平台 + 刷新后仍记得（localStorage 实测）；
 * 4. 点灰显平台 → 打开登录窗（截图）；
 * 5. 浅色 / 深色各一张截图。
 *
 * 用法（先带调试端口启动应用）：
 *   MELODOCK_DEBUG_PORT=9222 npm start
 *   node tools/probe-platform-filter.mjs [--port 9222] [--out tools-out/pf]
 *
 * 产物：`<out>-1-light.png` 等；证据 JSON 打印到 stdout。
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const args = { port: "9222", out: "tools-out/pf" };
for (let i = 2; i < process.argv.length; i += 1) {
    const key = process.argv[i];
    const value = process.argv[i + 1];
    if (key === "--port") {
        args.port = value;
        i += 1;
    } else if (key === "--out") {
        args.out = value;
        i += 1;
    }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 等主窗口 target 出现 */
async function waitForTarget(port, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const response = await fetch(`http://127.0.0.1:${port}/json/list`);
            const list = await response.json();
            const page = list.find(
                (item) =>
                    item.type === "page" && item.url && !item.url.startsWith("devtools://"),
            );
            if (page?.webSocketDebuggerUrl) {
                return page;
            }
        } catch {
            // 继续轮询
        }
        await sleep(400);
    }
    throw new Error(`连不上 CDP ${port}`);
}

/** 极简 CDP 客户端 */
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
            let msg;
            try {
                msg = JSON.parse(event.data);
            } catch {
                return;
            }
            if (!msg.id || !this.pending.has(msg.id)) {
                return;
            }
            const { resolve, reject } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) {
                reject(new Error(`${msg.error.message} (code ${msg.error.code})`));
            } else {
                resolve(msg.result);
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

/** 求值并取回 JS 值 */
async function evaluate(cdp, expression) {
    const result = await cdp.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
    });
    if (result.exceptionDetails) {
        const detail = result.exceptionDetails;
        throw new Error(detail.exception?.description ?? detail.text ?? "eval 抛异常");
    }
    return result.result?.value ?? null;
}

/**
 * 读筛选器当前状态。
 *
 * 返回每枚图标的：平台 key、是否登录、是否选中、title、图标行布局宽高、
 * 计算后的 opacity / 底色、logo 百分比宽度。
 */
const READ_STATE = `(() => {
    const row = document.querySelector(".platform-filter");
    if (!row) return { found: false };
    const rowStyle = getComputedStyle(row);
    const rowRect = row.getBoundingClientRect();
    const items = [...row.querySelectorAll(".platform-filter--item")].map((node) => {
        const tile = node.querySelector(".platform-filter--tile");
        const logo = node.querySelector(".platform-filter--logo");
        const rect = node.getBoundingClientRect();
        return {
            platform: node.dataset.platform,
            loggedIn: node.dataset.loggedIn === "true",
            selected: node.dataset.selected === "true",
            pressed: node.getAttribute("aria-pressed"),
            title: node.title,
            width: Number(rect.width.toFixed(2)),
            height: Number(rect.height.toFixed(2)),
            left: Number(rect.left.toFixed(2)),
            top: Number(rect.top.toFixed(2)),
            transform: getComputedStyle(node).transform,
            opacity: getComputedStyle(node).opacity,
            tileBg: tile ? getComputedStyle(tile).backgroundColor : null,
            tileRadius: tile ? getComputedStyle(tile).borderTopLeftRadius : null,
            tileShadow: tile ? getComputedStyle(tile).boxShadow : null,
            logoWidth: logo ? getComputedStyle(logo).width : null,
            logoIsSvg: logo ? logo.tagName.toLowerCase() : null,
        };
    });
    return {
        found: true,
        rowWidth: Number(rowRect.width.toFixed(2)),
        rowLeft: Number(rowRect.left.toFixed(2)),
        rowHeight: Number(rowRect.height.toFixed(2)),
        rowOverflow: rowStyle.overflow,
        rowGap: rowStyle.gap,
        rowCenterX: Number((rowRect.left + rowRect.width / 2).toFixed(2)),
        items,
        allTilePresent: !!document.querySelector(".platform-filter--tile-all"),
        textAllPresent: (row.textContent || "").includes("全部"),
        storage: {
            home: localStorage.getItem("melodock.home.accountPlatform"),
            albums: localStorage.getItem("melodock.home.accountAlbumsPlatform"),
        },
        theme: document.documentElement.dataset.theme,
        sectionPlatforms: [...document.querySelectorAll(".account-cards .platform-icon[data-platform]")]
            .map((node) => node.dataset.platform)
            .filter((value, index, all) => all.indexOf(value) === index),
        sectionBadgeCount: document.querySelectorAll(".account-cards .platform-icon[data-platform]").length,
    };
})()`;

/**
 * 等筛选器真的挂上（主题切换 / 页面重载后偶发一次闪断，直接查 DOM 会拿到空）。
 *
 * @param cdp CDP 连接
 * @param timeoutMs 最长等待
 * @returns 就绪后的状态；超时返回最后一次读到的状态
 */
async function waitForFilter(cdp, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    let state = null;
    while (Date.now() < deadline) {
        state = await evaluate(cdp, READ_STATE);
        if (state?.found && state.items.length > 0) {
            return state;
        }
        await sleep(500);
    }
    return state;
}

/** 截图 */
async function shot(cdp, filePath) {
    const result = await cdp.send("Page.captureScreenshot", { format: "png" });
    const outPath = path.resolve(filePath);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from(result.data, "base64"));
    console.log(`[shot] ${outPath}`);
    return outPath;
}

/** 发一次真实鼠标移动 */
async function moveMouse(cdp, x, y) {
    await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x,
        y,
        button: "none",
        buttons: 0,
    });
}

/** 点某个坐标 */
async function clickAt(cdp, x, y) {
    await cdp.send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button: "left",
        buttons: 1,
        clickCount: 1,
    });
    await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button: "left",
        buttons: 0,
        clickCount: 1,
    });
}

/** 把指针移出窗口内容区（触发 pointerleave） */
async function leaveRow(cdp, x, y) {
    await moveMouse(cdp, x, y);
    await sleep(500);
}

async function main() {
    const target = await waitForTarget(args.port);
    console.log(`[cdp] ${target.url}`);
    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");

    const evidence = {};

    /* 1. 退出 Folia 模式（Esc）并回首页 */
    await cdp.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
    });
    await cdp.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
        nativeVirtualKeyCode: 27,
    });
    await sleep(1200);
    await evaluate(cdp, `location.hash = "#/main/home"; "ok"`);
    await sleep(5000);

    /* 2. 浅色主题 + 静止态 */
    await evaluate(
        cdp,
        `(window["@shared/app-config"]?.setConfig?.({ "theme.mode": "light" }), "ok")`,
    );
    await sleep(1500);
    await waitForFilter(cdp);
    evidence.originalStorage = await evaluate(
        cdp,
        `({
            home: localStorage.getItem("melodock.home.accountPlatform"),
            albums: localStorage.getItem("melodock.home.accountAlbumsPlatform"),
        })`,
    );
    evidence.resting = await evaluate(cdp, READ_STATE);
    await shot(cdp, `${args.out}-1-light-resting.png`);

    /* 3. 鼠标横扫：三段位置各截一帧 + 量宽度 */
    const row = evidence.resting;
    if (row && row.found && row.items.length) {
        const first = row.items[0];
        const last = row.items[row.items.length - 1];
        const y = first.top + first.height / 2;
        const sweepXs = [
            first.left + first.width / 2,
            row.rowLeft + row.rowWidth / 2,
            last.left + last.width / 2,
        ];
        evidence.sweep = [];
        for (let index = 0; index < sweepXs.length; index += 1) {
            const x = sweepXs[index];
            /* 从行左边缘外侧「扫」进去，让弹簧真的被带动 */
            const from = row.rowLeft - 40;
            for (let step = 0; step <= 8; step += 1) {
                await moveMouse(cdp, from + ((x - from) * step) / 8, y);
                await sleep(18);
            }
            await sleep(180);
            const state = await evaluate(cdp, READ_STATE);
            evidence.sweep.push({ x: Number(x.toFixed(1)), state });
            await shot(cdp, `${args.out}-2-sweep-${index + 1}.png`);
            await leaveRow(cdp, x, y + 260);
        }
        /* 指针离开后必须收敛回 46px */
        await sleep(900);
        evidence.afterLeave = await evaluate(cdp, READ_STATE);
        await shot(cdp, `${args.out}-2-sweep-4-restored.png`);
    }

    /*
     * 4. 点一个「已登录但不是当前选中」的平台 → 四区跟着切。
     *
     * 放在灰态之前：切主题 / 重载时这台机器偶发一次页面闪断（`self.location.reload is not a
     * function`），不能让闪断把最关键的一条证据挤掉。
     */
    await waitForFilter(cdp);
    const candidate = await evaluate(
        cdp,
        `(() => {
            const nodes = [...document.querySelectorAll('.platform-filter--item')];
            const node = nodes.find((item) => item.dataset.loggedIn === "true" && item.dataset.selected === "false")
                ?? nodes.find((item) => item.dataset.loggedIn === "true");
            if (!node) return null;
            node.scrollIntoView({ block: "center" });
            const rect = node.getBoundingClientRect();
            return { platform: node.dataset.platform, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        })()`,
    );
    evidence.clickTarget = candidate;
    if (candidate) {
        await sleep(300);
        await clickAt(cdp, candidate.x, candidate.y);
        await sleep(4500);
        evidence.afterSwitch = await evaluate(cdp, READ_STATE);
        await shot(cdp, `${args.out}-3-switched.png`);
    }

    /* 5. 点灰显平台 → 登录弹窗 */
    await waitForFilter(cdp);
    const unfollowed = await evaluate(
        cdp,
        `(() => {
            const node = document.querySelector('.platform-filter--item[data-logged-in="false"]');
            if (!node) return null;
            node.scrollIntoView({ block: "center" });
            const rect = node.getBoundingClientRect();
            return { platform: node.dataset.platform, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        })()`,
    );
    evidence.greyTile = unfollowed;
    if (unfollowed) {
        await sleep(300);
        await clickAt(cdp, unfollowed.x, unfollowed.y);
        await sleep(2500);
        evidence.loginModal = await evaluate(
            cdp,
            `(() => {
                const modal = document.querySelector(".modal--container, [class*='platform-auth'], [class*='platformauth']");
                return {
                    opened: !!modal,
                    text: (modal?.textContent ?? "").replace(/\\s+/g, " ").slice(0, 120),
                    chosen: document.querySelector("[class*='platform-auth--row'][data-active='true']")?.textContent ?? null,
                };
            })()`,
        );
        await shot(cdp, `${args.out}-4-grey-click-login.png`);
        /* 关掉弹窗（Esc 由 Modal 自己处理；不行就算了，下一步会重载页面） */
        await cdp.send("Input.dispatchKeyEvent", {
            type: "keyDown",
            key: "Escape",
            code: "Escape",
            windowsVirtualKeyCode: 27,
            nativeVirtualKeyCode: 27,
        });
        await cdp.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: "Escape",
            code: "Escape",
            windowsVirtualKeyCode: 27,
            nativeVirtualKeyCode: 27,
        });
        await sleep(800);
    } else {
        /*
         * 这台机器三个平台都已登录，灰态没法自然复现。
         * 退而求其次：把最后一枚临时改成「未登录」的 data 属性，只验**外观**（opacity .45）
         * 与视觉可读性；点击跳登录这条分支由代码走查 + `PlatformLoginPrompt` 的同一处
         * `showModal("PlatformAuth")` 佐证，**没有真机证据**。
         */
        await evaluate(
            cdp,
            `(() => {
                const node = document.querySelectorAll(".platform-filter--item")[2];
                if (!node) return "no-node";
                node.dataset.loggedIn = "false";
                node.title = node.title + " · 未登录，点它去登录";
                return "forced";
            })()`,
        );
        await sleep(600);
        evidence.forcedGrey = await evaluate(cdp, READ_STATE);
        await shot(cdp, `${args.out}-4-grey-forced.png`);
        await evaluate(
            cdp,
            `(() => {
                const node = document.querySelectorAll(".platform-filter--item")[2];
                if (node) node.dataset.loggedIn = "true";
                return "restored";
            })()`,
        );
        await sleep(400);
    }

    /* 6. 刷新页面 → 记忆仍在 */
    await cdp.send("Page.reload", { ignoreCache: false });
    await sleep(6000);
    await evaluate(cdp, `location.hash = "#/main/home"; "ok"`);
    await waitForFilter(cdp);
    evidence.afterReload = await evaluate(cdp, READ_STATE);
    await shot(cdp, `${args.out}-3-persisted-after-reload.png`);

    /* 7. 深色主题 */
    await evaluate(
        cdp,
        `(window["@shared/app-config"]?.setConfig?.({ "theme.mode": "dark" }), "ok")`,
    );
    await sleep(2500);
    await waitForFilter(cdp);
    evidence.dark = await evaluate(cdp, READ_STATE);
    await shot(cdp, `${args.out}-5-dark.png`);

    /* 恢复浅色，别把用户设置改坏 */
    await evaluate(
        cdp,
        `(window["@shared/app-config"]?.setConfig?.({ "theme.mode": "light" }), "ok")`,
    );
    await sleep(1200);

    /* 把筛选记忆还原成进来时的值，别留下验收污染 */
    const original = evidence.originalStorage;
    if (original?.home) {
        await evaluate(
            cdp,
            `(localStorage.setItem("melodock.home.accountPlatform", ${JSON.stringify(original.home)}), "ok")`,
        );
    }
    if (original?.albums) {
        await evaluate(
            cdp,
            `(localStorage.setItem("melodock.home.accountAlbumsPlatform", ${JSON.stringify(original.albums)}), "ok")`,
        );
    }
    await cdp.send("Page.reload", { ignoreCache: false });
    await sleep(5000);
    evidence.restored = await evaluate(
        cdp,
        `({
            home: localStorage.getItem("melodock.home.accountPlatform"),
            albums: localStorage.getItem("melodock.home.accountAlbumsPlatform"),
        })`,
    );

    cdp.close();
    /* 直接落盘：Windows 控制台按本地代码页转码，中文再读回来会变乱码，别让证据依赖 stdout */
    const evidencePath = path.resolve(`${args.out}-evidence.json`);
    fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
    fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2), "utf-8");
    console.log(`\n[probe] 证据 → ${evidencePath}`);
    console.log(JSON.stringify(evidence, null, 2));
}

main().catch((error) => {
    console.error(`[probe] 失败：${error?.message ?? error}`);
    process.exit(1);
});