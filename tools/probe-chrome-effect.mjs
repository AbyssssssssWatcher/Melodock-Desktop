#!/usr/bin/env node
/**
 * @file tools/probe-chrome-effect.mjs
 * @description 顶栏 / 播放条「原模糊 ↔ 玻璃折射」的运行时验收探针。
 *
 * 做三件事：
 * 1. 在**皮肤窗口里真实点按钮 / 拖滑杆**（不是直接写配置），验证 UI → 配置 → 主窗口
 *    这条链真的活着；
 * 2. 用 CDP 抓主窗口的顶栏横条 + 播放条横条，算**像素差**，量化「折射到底有没有变像素」；
 * 3. 把每一步的截图落到 `--out` 目录。
 *
 * 用法：
 *   node tools/probe-chrome-effect.mjs --out tools-out/skin
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import WebSocket from "ws";
import sharp from "sharp";

const args = { port: "9222", out: "tools-out/skin" };
for (let i = 2; i < process.argv.length; i += 1) {
    const key = process.argv[i];
    const value = process.argv[i + 1] ?? "";
    if (key === "--port") {
        args.port = value;
        i += 1;
    } else if (key === "--out") {
        args.out = value;
        i += 1;
    }
}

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

async function targets(port) {
    return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json());
}

async function evalIn(cdp, expression) {
    const res = await cdp.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
    });
    if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result?.value;
}

/** 截一小块（clip），返回 PNG Buffer */
async function shot(cdp, clip) {
    const res = await cdp.send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
        ...(clip ? { clip: { ...clip, scale: 1 } } : {}),
    });
    return Buffer.from(res.data, "base64");
}

/** 两张同尺寸 PNG → 像素差统计（均值差 / 改变像素占比） */
async function pixelDiff(bufA, bufB) {
    const a = await sharp(bufA).raw().toBuffer({ resolveWithObject: true });
    const b = await sharp(bufB).raw().toBuffer({ resolveWithObject: true });
    if (a.info.width !== b.info.width || a.info.height !== b.info.height) {
        throw new Error("两张图尺寸不同，无法比较");
    }
    const channels = a.info.channels;
    let sum = 0;
    let changed = 0;
    const total = a.info.width * a.info.height;
    for (let i = 0; i < a.data.length; i += channels) {
        let diff = 0;
        for (let c = 0; c < 3; c += 1) {
            diff += Math.abs(a.data[i + c] - b.data[i + c]);
        }
        diff /= 3;
        sum += diff;
        if (diff > 2) {
            changed += 1;
        }
    }
    return {
        meanDiff: Number((sum / total).toFixed(3)),
        changedRatio: Number((changed / total).toFixed(4)),
        width: a.info.width,
        height: a.info.height,
    };
}

async function main() {
    const list = await targets(args.port);
    const mainTarget = list.find((t) => t.type === "page" && t.url.includes("main_window"));
    const skinTarget = list.find((t) => t.type === "page" && t.url.includes("skin_window"));
    if (!mainTarget) {
        throw new Error("找不到主窗口 target");
    }
    const main = await connect(mainTarget.webSocketDebuggerUrl);
    await main.send("Page.enable");

    const outDir = path.resolve(process.cwd(), args.out);
    fs.mkdirSync(outDir, { recursive: true });
    const save = (name, buf) => {
        const full = path.join(outDir, name);
        fs.writeFileSync(full, buf);
        console.log(`  → ${full}`);
        return full;
    };

    /** 反馈：当前生效的效果 + 顶栏/播放条的计算值 */
    const readState = async () =>
        JSON.parse(
            await evalIn(
                main,
                `(() => {
                    const h = document.querySelector(".header-container");
                    const b = document.querySelector(".music-bar-container");
                    const cs = (el, p) => (el ? getComputedStyle(el).getPropertyValue(p) : null);
                    const bf = (el, p) => (el ? getComputedStyle(el, p).backdropFilter : null);
                    return JSON.stringify({
                        effect: document.documentElement.dataset.chromeEffect || "blur",
                        headerBg: cs(h, "background-color"),
                        headerBefore: bf(h, "::before"),
                        barBefore: bf(b, "::before"),
                        vars: {
                            blur: getComputedStyle(document.documentElement).getPropertyValue("--md-glass-blur").trim(),
                            saturate: getComputedStyle(document.documentElement).getPropertyValue("--md-glass-saturate").trim(),
                            paperHeader: getComputedStyle(document.documentElement).getPropertyValue("--md-glass-paper-header").trim(),
                            paperBar: getComputedStyle(document.documentElement).getPropertyValue("--md-glass-paper-bar").trim(),
                        },
                        scale: document.querySelector("#md-liquid-glass feDisplacementMap")?.getAttribute("scale") ?? null,
                    });
                })()`,
            ),
        );

    /** 皮肤窗口里：点效果胶囊（0=原模糊 1=玻璃） */
    const clickEffect = async (index) => {
        if (!skinTarget) {
            throw new Error("皮肤窗口没打开：先 node tools/probe-skin-panel.mjs --no-reload");
        }
        const skin = await connect(skinTarget.webSocketDebuggerUrl);
        await evalIn(skin, `document.querySelectorAll(".skin-option")[${index}].click()`);
        skin.close();
        await sleep(900);
    };

    /**
     * 皮肤窗口里拖滑杆：React 的 range 受控组件，直接改 value 不会触发 onChange，
     * 必须派发一个 input 事件并让 React 的 onChange 收到（`nativeSetter` 技巧）。
     *
     * 重试三次：HMR 打补丁的瞬间 React 会整树重挂，`querySelectorAll` 可能刚好落到
     * 半途（0 个 `.skin-row`）。这是探针健壮性问题，不是产品问题。
     */
    const setSlider = async (label, value) => {
        for (let attempt = 1; attempt <= 3; attempt += 1) {
            const list = await targets(args.port);
            const target = list.find((t) => t.type === "page" && t.url.includes("skin_window"));
            if (!target) {
                throw new Error("皮肤窗口没打开：先跑 tools/probe-skin-panel.mjs --no-open --no-reload");
            }
            const skin = await connect(target.webSocketDebuggerUrl);
            try {
                await evalIn(
                    skin,
                    `(() => {
                        const row = [...document.querySelectorAll(".skin-row")].find(
                            (r) =>
                                r.querySelector(".skin-row--label")?.textContent?.trim() ===
                                ${JSON.stringify(label)},
                        );
                        if (!row) throw new Error("找不到滑杆：" + ${JSON.stringify(label)});
                        const input = row.querySelector("input[type=range]");
                        const setter = Object.getOwnPropertyDescriptor(
                            window.HTMLInputElement.prototype,
                            "value",
                        ).set;
                        setter.call(input, String(${Number(value)}));
                        input.dispatchEvent(new Event("input", { bubbles: true }));
                        return input.value;
                    })()`,
                );
                skin.close();
                // 滑杆有 140ms 去抖 + 配置 IPC 往返
                await sleep(1000);
                return;
            } catch (e) {
                skin.close();
                if (attempt === 3) {
                    throw e;
                }
                await sleep(700);
            }
        }
    };

    const headerClip = { x: 260, y: 0, width: 700, height: 54 };

    /**
     * 准备场景：回首页 + 往下滚一段。
     *
     * 顶栏 / 播放条是 `position: absolute` 浮在内容之上的，**必须有内容从它后面经过**
     * 才看得见 `backdrop-filter` 的效果 —— 停在一条空背景上时，玻璃与原模糊都只是一片白。
     * 滚到 130px 左右时，首页推荐卡的封面正好卡在顶栏下面。
     */
    console.log("[0] 准备场景：首页 + 滚动 130px");
    await evalIn(main, `location.hash = "#/main/home"`);
    await sleep(2600);
    await evalIn(
        main,
        `(() => {
            const box = document.querySelector(".body-container");
            if (box) box.scrollTop = 130;
            return box ? box.scrollTop : -1;
        })()`,
    );
    await sleep(900);

    console.log("[1] 把玻璃参数归位（8 / 1.4 / 14 / 28），记录「原模糊」基线");
    // 先归位：上一次跑探针可能把滑杆留在中间值，否则「基线」是不可信的
    await setSlider("模糊强度", 8);
    await setSlider("饱和度", 1.4);
    await setSlider("折射强度", 14);
    await setSlider("纸色不透明度", 28);
    await clickEffect(0);
    const blurState = await readState();
    console.log("   ", JSON.stringify(blurState));
    const blurHeader = await shot(main, headerClip);
    save("2-blur-topbar.png", blurHeader);
    const blurFull = await shot(main, null);
    save("2-blur-main.png", blurFull);

    console.log("[2] 切到「玻璃折射」");
    await clickEffect(1);
    const glassState = await readState();
    console.log("   ", JSON.stringify(glassState));
    const glassHeader = await shot(main, headerClip);
    save("3-glass-topbar.png", glassHeader);
    save("3-glass-main.png", await shot(main, null));
    const glassBarClip = await shot(main, {
        x: 260,
        y: (await evalIn(main, "window.innerHeight")) - 160,
        width: 700,
        height: 150,
    });
    save("5-glass-playbar.png", glassBarClip);

    console.log("[3] 折射强度 0 vs 24 的像素差");
    /**
     * 真机上很难保证「顶栏正下方恰好是高对比内容」——首页滚到某个位置时，
     * 顶栏背后很可能是一块接近纯色的背景，此时 blur / 折射都只改动极少数像素，
     * 得出的 0.0x 数字会被误读成「参数没生效」。
     *
     * 所以这一步临时插一条满屏黑白竖条纹垫在顶栏**下面**（z-index 1999 < 顶栏的 2000）：
     * 条纹是最高频的内容，任何模糊或位移都会立刻改变大量像素。
     * 量完立刻移除，不影响后面的真实界面截图。
     */
    await evalIn(
        main,
        `(() => {
            document.getElementById("__probe_stripes")?.remove();
            const host = document.querySelector(".main-column") || document.body;
            const el = document.createElement("div");
            el.id = "__probe_stripes";
            /**
             * 必须挂进主内容列（顶栏的同一个层叠上下文）并把 z-index 压到 1999：
             * 挂到 body 上的话，它自成一层、直接盖在顶栏上面，
             * 这时两次截图完全相同、像素差是 0 —— 会得出「参数没生效」的错误结论。
             */
            el.style.cssText =
                "position:absolute;left:0;right:0;top:0;height:140px;z-index:1999;" +
                "pointer-events:none;background:repeating-linear-gradient(90deg,#000 0 8px,#fff 8px 16px);";
            host.appendChild(el);
            return host.className;
        })()`,
    );
    await sleep(400);

    await setSlider("模糊强度", 0);
    await setSlider("折射强度", 0);
    const refr0 = await shot(main, headerClip);
    save("4-stripes-refraction-0.png", refr0);
    await setSlider("折射强度", 24);
    const refr24 = await shot(main, headerClip);
    save("4-stripes-refraction-24.png", refr24);
    console.log("    折射 0 vs 24：", JSON.stringify(await pixelDiff(refr0, refr24)));

    console.log("[4] blur 滑杆实时生效：0px vs 14px（同样在条纹上量）");
    await setSlider("折射强度", 14);
    const blur0 = await shot(main, headerClip);
    save("4-stripes-blur-0.png", blur0);
    await setSlider("模糊强度", 14);
    const blur14 = await shot(main, headerClip);
    save("4-stripes-blur-14.png", blur14);
    console.log("    blur 0 vs 14：", JSON.stringify(await pixelDiff(blur0, blur14)));

    // 移除条纹，回到真实界面
    await evalIn(main, `document.getElementById("__probe_stripes")?.remove()`);
    await sleep(500);

    console.log("[5] 原模糊 vs 玻璃 的像素差");
    console.log("   ", JSON.stringify(await pixelDiff(blurHeader, glassHeader)));

    console.log("[6] 纸色滑杆：10% vs 90%");
    await setSlider("模糊强度", 8);
    await setSlider("纸色不透明度", 10);
    const paper10 = await shot(main, headerClip);
    save("6-paper-10.png", paper10);
    await setSlider("纸色不透明度", 90);
    const paper90 = await shot(main, headerClip);
    save("6-paper-90.png", paper90);
    console.log("    纸色 10 vs 90：", JSON.stringify(await pixelDiff(paper10, paper90)));

    console.log("[7] 恢复默认参数（8 / 1.4 / 14 / 28）并留在玻璃效果");
    await setSlider("纸色不透明度", 28);
    await setSlider("模糊强度", 8);

    console.log("[final] 主窗口与面板截图");
    save("7-final-glass-main.png", await shot(main, null));
    console.log("   最终状态：", JSON.stringify(await readState()));

    main.close();
}

main().catch((e) => {
    console.error(`[probe] 失败：${e.stack || e.message}`);
    process.exit(1);
});
