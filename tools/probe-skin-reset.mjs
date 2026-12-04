#!/usr/bin/env node
/**
 * @file tools/probe-skin-reset.mjs
 * @description 皮肤面板「恢复默认」对玻璃四参数的同步性验证。
 *
 * 背景：面板里大部分滑杆用 `useAppConfig` 读配置，而皮肤的配置广播**只发给主窗口**
 * （见 renderer-skin/pages/index.tsx 的 `useSkinField` 注释）。所以「恢复默认」把
 * config 写成 8 之后，滑杆自己可能还停在用户拖到的 20 —— UI 与真实值不一致。
 *
 * 用法：
 *   node tools/probe-skin-reset.mjs
 */

import process from "node:process";
import WebSocket from "ws";

const PORT = 9222;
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
        const d = res.exceptionDetails;
        throw new Error(d.exception?.description || d.text || "eval 抛错");
    }
    return res.result?.value;
}

/** 读「模糊强度」行（玻璃四参数里的第一行）当前 UI 值与真实 config */
const READ = `(() => {
    const rows = [...document.querySelectorAll(".skin-row")];
    const row = rows.find((r) =>
        r.querySelector(".skin-row--label")?.textContent?.trim() === "模糊强度",
    );
    const cfg = window["@shared/app-config"];
    return {
        uiValue: row?.querySelector("input")?.value ?? null,
        uiText: row?.querySelector(".skin-row--value")?.textContent?.trim() ?? null,
        cfgGlassBlur: cfg?.getConfig?.("theme.glassBlur") ?? null,
        chips: [...document.querySelectorAll(".skin-option")].map((b) => b.dataset.active),
    };
})()`;

async function main() {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const target = list.find((t) => t.type === "page" && /skin/i.test(t.url + t.title));
    if (!target) {
        throw new Error("皮肤窗口没打开");
    }
    const cdp = await connect(target.webSocketDebuggerUrl);

    // 1. 把「模糊强度」拖到 20（模拟用户调过参数）
    await evaluate(
        cdp,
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
            setter.call(input, "20");
            input.dispatchEvent(new Event("input", { bubbles: true }));
            return input.value;
        })()`,
    );
    await sleep(500);
    console.log("[1] 拖到 20 之后：", JSON.stringify(await evaluate(cdp, READ)));

    // 2. 点「恢复默认」
    await evaluate(
        cdp,
        `(() => {
            document.querySelector(".skin-footer .skin-btn")?.click();
            return true;
        })()`,
    );
    await sleep(800);
    const after = await evaluate(cdp, READ);
    console.log("[2] 点恢复默认之后：", JSON.stringify(after));

    if (after.cfgGlassBlur === 8 && after.uiValue !== "8") {
        console.log("[结论] BUG 复现：配置已回到 8，但滑杆仍停在", after.uiValue);
    } else if (after.cfgGlassBlur === 8 && after.uiValue === "8") {
        console.log("[结论] 同步正常：配置与滑杆都回到 8");
    } else {
        console.log("[结论] 其它状态，需人工看：", JSON.stringify(after));
    }

    cdp.close();
}

main().catch((e) => {
    console.error(`[probe] 失败：${e.stack || e.message}`);
    process.exit(1);
});