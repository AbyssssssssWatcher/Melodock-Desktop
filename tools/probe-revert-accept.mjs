/**
 * @file tools/probe-revert-accept.mjs
 * @description 「透镜玻璃回退」真机验收探针：4 条验收截图 + 像素量化。
 *
 * 流程（每一步都是真实 UI 操作，不直写配置）：
 * 1. 退出 Folia 模式、回首页，把 `.home-view-container` 滚到封面卡贴在顶栏下方；
 * 2. 皮肤窗口里点「玻璃折射」、把四参数归位（8 / 1.4 / 14 / 28）→ 截顶栏 + 播放条；
 * 3. 切「原模糊」→ 同样的两处再截一次；
 * 4. 量化：玻璃 vs 原模糊的像素差（证明折射真的改了像素）、玻璃顶栏 4x 放大图
 *    （人眼能看清「整条轻微起伏」而不是只有边缘带）。
 *
 * 用法：
 *   node tools/probe-revert-accept.mjs --out tools-out/revert-accept
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import WebSocket from "ws";
import sharp from "sharp";

const args = { port: "9222", out: "tools-out/revert-accept", scroll: "220" };
for (let i = 2; i < process.argv.length; i += 1) {
    const key = process.argv[i];
    const value = process.argv[i + 1] ?? "";
    if (key === "--port") {
        args.port = value;
        i += 1;
    } else if (key === "--out") {
        args.out = value;
        i += 1;
    } else if (key === "--scroll") {
        args.scroll = value;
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

async function shot(cdp, clip) {
    const res = await cdp.send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
        ...(clip ? { clip: { ...clip, scale: 1 } } : {}),
    });
    return Buffer.from(res.data, "base64");
}

async function pixelDiff(bufA, bufB) {
    const a = await sharp(bufA).raw().toBuffer({ resolveWithObject: true });
    const b = await sharp(bufB).raw().toBuffer({ resolveWithObject: true });
    if (a.info.width !== b.info.width || a.info.height !== b.info.height) {
        throw new Error("两张图尺寸不同，无法比较");
    }
    const channels = a.info.channels;
    const total = a.info.width * a.info.height;
    let sum = 0;
    let changed = 0;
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

    /** 皮肤窗口：不在就自己打开 */
    const ensureSkin = async () => {
        let target = (await targets(args.port)).find(
            (t) => t.type === "page" && t.url.includes("skin_window"),
        );
        if (!target) {
            await evalIn(main, `window["@shared/skin-window"].open()`);
            for (let i = 0; i < 20 && !target; i += 1) {
                await sleep(400);
                target = (await targets(args.port)).find(
                    (t) => t.type === "page" && t.url.includes("skin_window"),
                );
            }
        }
        if (!target) {
            throw new Error("皮肤窗口没能打开");
        }
        return connect(target.webSocketDebuggerUrl);
    };

    const clickEffect = async (index) => {
        const skin = await ensureSkin();
        await evalIn(
            skin,
            `(() => {
                const list = document.querySelectorAll(".skin-option");
                if (!list[${index}]) throw new Error("没有第 ${index} 个效果胶囊");
                list[${index}].click();
                return list.length;
            })()`,
        );
        skin.close();
        await sleep(900);
    };

    const setSlider = async (label, value) => {
        for (let attempt = 1; attempt <= 3; attempt += 1) {
            const target = (await targets(args.port)).find(
                (t) => t.type === "page" && t.url.includes("skin_window"),
            );
            if (!target) {
                throw new Error("皮肤窗口没打开");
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

    const readState = async () =>
        JSON.parse(
            await evalIn(
                main,
                `(() => {
                    const bf = (sel) => {
                        const el = document.querySelector(sel);
                        return el ? getComputedStyle(el, "::before").backdropFilter : null;
                    };
                    return JSON.stringify({
                        effect: document.documentElement.dataset.chromeEffect || "blur",
                        headerBefore: bf(".header-container"),
                        barBefore: bf(".music-bar-container"),
                        filterDefs: [...document.querySelectorAll("filter")].map((f) => ({
                            id: f.id,
                            nodes: [...f.children].map((n) => ({
                                tag: n.tagName,
                                scale: n.getAttribute("scale"),
                                baseFrequency: n.getAttribute("baseFrequency"),
                            })),
                        })),
                        lensReady:
                            document.querySelector(".header-container")?.dataset.lensReady ?? null,
                        lensMasks: document.querySelectorAll("feImage").length,
                    });
                })()`,
            ),
        );

    console.log("[0] 退出 Folia（如果被切进去）并回首页");
    await evalIn(
        main,
        `(() => { const b = document.querySelector(".folia-mode--exit"); if (b) b.click(); return true; })()`,
    );
    await sleep(1600);
    await evalIn(main, `location.hash = "#/main/home"`);
    await sleep(2400);

    console.log(`[1] 滚到 ${args.scroll}px，让封面卡贴到顶栏下面`);
    const scrollInfo = await evalIn(
        main,
        `(() => {
            const box = document.querySelector(".home-view-container");
            if (!box) return { ok: false };
            box.scrollTop = ${Number(args.scroll)};
            return { ok: true, scrollTop: box.scrollTop, scrollHeight: box.scrollHeight };
        })()`,
    );
    console.log("   ", JSON.stringify(scrollInfo));
    await sleep(900);

    const inner = JSON.parse(await evalIn(main, `JSON.stringify([window.innerWidth, window.innerHeight])`));
    const headerClip = { x: 140, y: 0, width: inner[0] - 150, height: 56 };
    const barClip = { x: 140, y: inner[1] - 140, width: inner[0] - 150, height: 140 };

    console.log("[2] 归位参数 → 玻璃折射");
    await setSlider("模糊强度", 8);
    await setSlider("饱和度", 1.4);
    await setSlider("折射强度", 14);
    await setSlider("纸色不透明度", 28);
    await clickEffect(1);
    const glassState = await readState();
    console.log("   ", JSON.stringify(glassState));
    const glassHeader = await shot(main, headerClip);
    save("1-glass-topbar.png", glassHeader);
    const glassBar = await shot(main, barClip);
    save("2-glass-playbar.png", glassBar);
    save("3-glass-main.png", await shot(main, null));

    console.log("[3] 切回原模糊");
    await clickEffect(0);
    const blurState = await readState();
    console.log("   ", JSON.stringify(blurState));
    const blurHeader = await shot(main, headerClip);
    save("4-blur-topbar.png", blurHeader);
    const blurBar = await shot(main, barClip);
    save("5-blur-playbar.png", blurBar);
    save("6-blur-main.png", await shot(main, null));

    console.log("[4] 量化");
    const headerDiff = await pixelDiff(blurHeader, glassHeader);
    const barDiff = await pixelDiff(blurBar, glassBar);
    console.log("    顶栏 玻璃 vs 原模糊：", JSON.stringify(headerDiff));
    console.log("    播放条 玻璃 vs 原模糊：", JSON.stringify(barDiff));

    // 放大：人眼确认「整条轻微起伏」而不是只在边缘
    const zoomPath = path.join(outDir, "7-glass-topbar-3x.png");
    await sharp(glassHeader)
        .resize({ width: (inner[0] - 150) * 3, kernel: "nearest" })
        .toFile(zoomPath);
    console.log(`  → ${zoomPath}`);

    const report = {
        scrollInfo,
        viewport: inner,
        glassState,
        blurState,
        diffs: { header: headerDiff, bar: barDiff },
    };
    fs.writeFileSync(path.join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    console.log("[report]", JSON.stringify(report.diffs));

    // 留在玻璃效果 + 默认参数
    await clickEffect(1);
    main.close();
}

main().catch((e) => {
    console.error(`[accept] 失败：${e.stack || e.message}`);
    process.exit(1);
});