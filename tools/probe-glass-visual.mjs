#!/usr/bin/env node
/**
 * @file tools/probe-glass-visual.mjs
 * @description 「原模糊 vs 玻璃折射」的可视化证据 + blur 实时变化的两张对比图。
 *
 * 与 `probe-chrome-effect.mjs` 的分工：
 * - 那个探针量的是**条纹测试垫上的像素差**（证明滤镜真参与合成）；
 * - 这个探针把首页滚到「卡片贴在顶栏下面」，再用真实 UI 操作（点胶囊 / 拖滑杆）
 *   拍出人眼能直接比较的顶栏与播放条 —— 验收截图用。
 *
 * 用法：
 *   node tools/probe-glass-visual.mjs
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import WebSocket from "ws";
import sharp from "sharp";

const PORT = 9222;
const OUT = path.resolve(process.cwd(), "tools-out/accept");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(wsUrl) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        let id = 0;
        const pending = new Map();
        ws.on("open", () => {
            resolve({
                send(method, params = {}) {
                    return new Promise((res, rej) => {
                        const msgId = ++id;
                        pending.set(msgId, { res, rej });
                        ws.send(JSON.stringify({ id: msgId, method, params }));
                    });
                },
                close() {
                    ws.close();
                },
            });
        });
        ws.on("message", (raw) => {
            const msg = JSON.parse(raw.toString());
            if (msg.id && pending.has(msg.id)) {
                const { res, rej } = pending.get(msg.id);
                pending.delete(msg.id);
                if (msg.error) {
                    rej(new Error(msg.error.message));
                } else {
                    res(msg.result);
                }
            }
        });
        ws.on("error", reject);
    });
}

async function evaluate(cdp, expression) {
    const res = await cdp.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
    });
    if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
}

async function listTargets() {
    return (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
}

/**
 * 轮询直到表达式返回真值。
 *
 * 皮肤窗口的 target 在 `did-finish-load` 时就出现在 `/json/list` 里，但 React 的
 * 首次挂载还要晚几十到几百毫秒 —— 少了这一步，`chips[1].click()` 会在
 * "Cannot read properties of undefined" 上炸掉。
 */
async function waitFor(cdp, expression, timeout = 10000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
        if (await evaluate(cdp, expression)) {
            return true;
        }
        await sleep(200);
    }
    throw new Error(`等待超时：${expression}`);
}

/** 截一块区域并存盘，返回 buffer（用于后面算像素差） */
async function shot(cdp, name, clip) {
    const res = await cdp.send("Page.captureScreenshot", {
        format: "png",
        clip: { ...clip, scale: 1 },
        captureBeyondViewport: false,
    });
    const buf = Buffer.from(res.data, "base64");
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, name), buf);
    console.log("  →", name);
    return buf;
}

/** 两张同尺寸 PNG 的平均通道差 + 变化像素占比（阈值 8/255） */
async function pixelDiff(a, b) {
    const [ra, rb] = await Promise.all([
        sharp(a).raw().toBuffer({ resolveWithObject: true }),
        sharp(b).raw().toBuffer({ resolveWithObject: true }),
    ]);
    const len = Math.min(ra.data.length, rb.data.length);
    let sum = 0;
    let changed = 0;
    const px = ra.info.channels;
    for (let i = 0; i < len; i += px) {
        let d = 0;
        for (let c = 0; c < Math.min(px, 3); c += 1) {
            d += Math.abs(ra.data[i + c] - rb.data[i + c]);
        }
        d /= Math.min(px, 3);
        sum += d;
        if (d > 8) {
            changed += 1;
        }
    }
    const total = Math.floor(len / px);
    return {
        meanDiff: Number((sum / total).toFixed(3)),
        changedRatio: Number((changed / total).toFixed(4)),
        width: ra.info.width,
        height: ra.info.height,
    };
}

async function main() {
    const mainTarget = (await listTargets()).find((t) => /main_window/.test(t.url));
    if (!mainTarget) {
        throw new Error("主窗口 target 不存在");
    }
    const main = await connect(mainTarget.webSocketDebuggerUrl);

    // 皮肤窗口没开就先开一个（真实点击入口等价于点侧栏的「换肤」）
    let skinTarget = (await listTargets()).find((t) => /skin_window/.test(t.url));
    if (!skinTarget) {
        await evaluate(
            main,
            `(() => { window["@shared/skin-window"]?.open?.(); return true; })()`,
        );
        for (let i = 0; i < 20 && !skinTarget; i += 1) {
            await sleep(400);
            skinTarget = (await listTargets()).find((t) => /skin_window/.test(t.url));
        }
    }
    if (!skinTarget) {
        throw new Error("皮肤窗口打不开");
    }
    const skin = await connect(skinTarget.webSocketDebuggerUrl);
    // React 首次挂载可能还没完成，等到两个胶囊都进 DOM 再操作
    await waitFor(skin, `document.querySelectorAll(".skin-option").length >= 2`);

    const state = () =>
        evaluate(
            main,
            `JSON.stringify({
                effect: document.documentElement.dataset.chromeEffect,
                glassBlur: getComputedStyle(document.documentElement).getPropertyValue("--md-glass-blur").trim(),
                paper: getComputedStyle(document.documentElement).getPropertyValue("--md-glass-paper-header").trim(),
                headerBg: getComputedStyle(document.querySelector(".header-container")).backgroundColor,
                headerFilter: getComputedStyle(document.querySelector(".header-container"), "::before").backdropFilter,
                barFilter: getComputedStyle(document.querySelector(".music-bar-container"), "::before").backdropFilter,
                scrollTop: document.querySelector(".home-view-container")?.scrollTop ?? null,
            })`,
        );

    const clickChip = (index) =>
        evaluate(
            skin,
            `(() => {
                const chips = document.querySelectorAll(".skin-option");
                chips[${index}].click();
                return chips[${index}].dataset.active;
            })()`,
        );

    const dragBlur = (value) =>
        evaluate(
            skin,
            `(() => {
                const rows = [...document.querySelectorAll(".skin-row")];
                const row = rows.find((r) =>
                    r.querySelector(".skin-row--label")?.textContent?.trim() === "模糊强度",
                );
                const input = row.querySelector("input");
                const setter = Object.getOwnPropertyDescriptor(
                    HTMLInputElement.prototype,
                    "value",
                ).set;
                setter.call(input, "${value}");
                input.dispatchEvent(new Event("input", { bubbles: true }));
                return input.value;
            })()`,
        );

    /** 滚动到「猜你喜欢」卡片贴住顶栏的位置，让顶栏背后有东西 */
    await evaluate(
        main,
        `(() => {
            const el = document.querySelector(".home-view-container");
            if (!el) return false;
            el.scrollTop = 560;
            return el.scrollTop;
        })()`,
    );
    await sleep(600);

    const viewport = JSON.parse(
        await evaluate(main, `JSON.stringify({ w: innerWidth, h: innerHeight })`),
    );
    const topbarClip = { x: 0, y: 0, width: viewport.w, height: 64 };
    const playbarClip = { x: 0, y: viewport.h - 130, width: viewport.w, height: 130 };

    // ---- 1. 原模糊（默认） ----
    await clickChip(0);
    await sleep(500);
    console.log("[1] 原模糊：", await state());
    const blurTop = await shot(main, "9-blur-topbar.png", topbarClip);
    const blurBar = await shot(main, "9-blur-playbar.png", playbarClip);

    // ---- 2. 玻璃折射（默认参数 8px） ----
    await clickChip(1);
    await sleep(500);
    console.log("[2] 玻璃 8px：", await state());
    const glassTop = await shot(main, "10-glass-topbar.png", topbarClip);
    const glassBar = await shot(main, "10-glass-playbar.png", playbarClip);

    // ---- 3. 模糊强度 2px vs 18px（实时生效） ----
    await dragBlur(2);
    await sleep(600);
    console.log("[3] 玻璃 2px：", await state());
    const blur2 = await shot(main, "11-glass-blur-2.png", topbarClip);

    await dragBlur(18);
    await sleep(600);
    console.log("[4] 玻璃 18px：", await state());
    const blur18 = await shot(main, "12-glass-blur-18.png", topbarClip);

    // ---- 4. 量化 ----
    console.log("[5] 原模糊 vs 玻璃（顶栏）：", JSON.stringify(await pixelDiff(blurTop, glassTop)));
    console.log("[6] 原模糊 vs 玻璃（播放条）：", JSON.stringify(await pixelDiff(blurBar, glassBar)));
    console.log("[7] blur 2 vs 18（顶栏）：", JSON.stringify(await pixelDiff(blur2, blur18)));

    // ---- 5. 回到默认：原模糊 + 默认参数 ----
    await dragBlur(8);
    await clickChip(0);
    await sleep(700);
    const final = JSON.parse(await state());
    console.log("[8] 收尾状态：", JSON.stringify(final));

    const full = await main.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(
        path.join(OUT, "13-final-default-blur.png"),
        Buffer.from(full.data, "base64"),
    );
    console.log("  → 13-final-default-blur.png");

    main.close();
    skin.close();
}

main().catch((e) => {
    console.error(`[probe] 失败：${e.stack || e.message}`);
    process.exit(1);
});