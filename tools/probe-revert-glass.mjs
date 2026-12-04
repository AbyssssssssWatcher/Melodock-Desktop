/**
 * @file tools/probe-revert-glass.mjs
 * @description 「透镜玻璃回退」的运行时核对探针（只读状态 + 截图）。
 *
 * 用途：确认主窗口里注册的是 `feTurbulence + feDisplacementMap` 那版滤镜
 * （`#md-liquid-glass`），并且**没有**上一轮透镜改造留下的
 * `#md-lens-header` / `#md-lens-bar` / `data-lens-ready` / `--md-lens-mask-*`。
 *
 * 用法：
 *   node tools/probe-revert-glass.mjs --out tools-out/revert
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import WebSocket from "ws";

const args = { port: "9222", out: "tools-out/revert", shot: "" };
for (let i = 2; i < process.argv.length; i += 1) {
    const key = process.argv[i];
    const value = process.argv[i + 1] ?? "";
    if (key === "--port") {
        args.port = value;
        i += 1;
    } else if (key === "--out") {
        args.out = value;
        i += 1;
    } else if (key === "--shot") {
        args.shot = value;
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

/** 读取运行时状态：滤镜定义 + 两条外壳的 computed backdrop-filter */
const READ_STATE = `(() => {
    const defs = [...document.querySelectorAll("filter")].map((f) => ({
        id: f.id,
        nodes: [...f.children].map((n) => ({
            tag: n.tagName,
            scale: n.getAttribute("scale"),
            baseFrequency: n.getAttribute("baseFrequency"),
            type: n.getAttribute("type"),
        })),
    }));
    const css = (sel, pseudo) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const style = getComputedStyle(el, pseudo || null);
        return {
            backdropFilter: style.backdropFilter || style.getPropertyValue("backdrop-filter"),
            maskImage: style.maskImage || style.getPropertyValue("-webkit-mask-image"),
            lensReady: el.dataset.lensReady ?? null,
            lensMaskHeader: el.style.getPropertyValue("--md-lens-mask-header") || null,
            lensMaskBar: el.style.getPropertyValue("--md-lens-mask-bar") || null,
        };
    };
    const root = getComputedStyle(document.documentElement);
    return {
        effect: document.documentElement.dataset.chromeEffect || "blur",
        defs,
        header: css(".header-container", "::before"),
        bar: css(".music-bar-container", "::before"),
        imageTags: document.querySelectorAll("feImage").length,
        vars: {
            blur: root.getPropertyValue("--md-glass-blur").trim(),
            saturate: root.getPropertyValue("--md-glass-saturate").trim(),
            paperHeader: root.getPropertyValue("--md-glass-paper-header").trim(),
            paperStuck: root.getPropertyValue("--md-glass-paper-header-stuck").trim(),
            paperBar: root.getPropertyValue("--md-glass-paper-bar").trim(),
        },
    };
})()`;

async function main() {
    const list = await (await fetch(`http://127.0.0.1:${args.port}/json/list`)).json();
    const target = list.find((t) => t.type === "page" && t.url.includes("main_window"));
    if (!target) {
        throw new Error("找不到主窗口 target");
    }
    const main = await connect(target.webSocketDebuggerUrl);
    await main.send("Page.enable");

    const outDir = path.resolve(process.cwd(), args.out);
    fs.mkdirSync(outDir, { recursive: true });

    const state = await evalIn(main, READ_STATE);
    console.log(JSON.stringify(state, null, 2));
    fs.writeFileSync(path.join(outDir, "state.json"), `${JSON.stringify(state, null, 2)}\n`);

    if (args.shot) {
        await sleep(300);
        const res = await main.send("Page.captureScreenshot", {
            format: "png",
            captureBeyondViewport: false,
        });
        fs.writeFileSync(path.join(outDir, args.shot), Buffer.from(res.data, "base64"));
        console.log(`→ ${path.join(outDir, args.shot)}`);
    }

    main.close();
}

main().catch((e) => {
    console.error(`[probe] 失败：${e.stack || e.message}`);
    process.exit(1);
});