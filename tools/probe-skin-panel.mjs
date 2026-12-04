#!/usr/bin/env node
/**
 * @file tools/probe-skin-panel.mjs
 * @description 皮肤设置窗口的「打开 + 抓 console + 截图」探针。
 *
 * 白屏排查专用：皮肤面板是独立 BrowserWindow，常驻 `/json/list` 里可能看不见
 * （窗口创建后是 hidden），所以流程是：
 *   1. 连主窗口 target，执行 `window["@shared/skin-window"].open()`；
 *   2. 轮询 `/json/list` 直到出现 title 为「皮肤设置」的 page target；
 *   3. 订阅 Runtime.consoleAPICalled / Runtime.exceptionThrown / Log.entryAdded，
 *      重新加载该 target，把首屏的报错原文打出来；
 *   4. 截一张全窗口图。
 *
 * 用法：
 *   node tools/probe-skin-panel.mjs --out tools-out/skin-panel.png
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import WebSocket from "ws";

function parseArgs(argv) {
    const args = {
        port: "9222",
        out: "",
        wait: "1800",
        eval: "",
        open: true,
        reload: true,
        width: "",
        height: "",
    };
    for (let i = 0; i < argv.length; i += 1) {
        const take = () => {
            i += 1;
            return argv[i] ?? "";
        };
        switch (argv[i]) {
            case "--port":
                args.port = take();
                break;
            case "--out":
                args.out = take();
                break;
            case "--wait":
                args.wait = take();
                break;
            case "--eval":
                args.eval = take();
                break;
            case "--width":
                args.width = take();
                break;
            case "--height":
                args.height = take();
                break;
            case "--no-open":
                args.open = false;
                break;
            case "--no-reload":
                args.reload = false;
                break;
            default:
                break;
        }
    }
    return args;
}

const args = parseArgs(process.argv.slice(2));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listTargets(port) {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    return res.json();
}

/** 极简 CDP 会话：send 返回 Promise，事件走 onEvent 回调 */
function connect(wsUrl) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        let id = 0;
        const pending = new Map();
        const listeners = new Set();

        ws.on("open", () => {
            resolve({
                ws,
                send(method, params = {}) {
                    return new Promise((res, rej) => {
                        const msgId = ++id;
                        pending.set(msgId, { res, rej });
                        ws.send(JSON.stringify({ id: msgId, method, params }));
                    });
                },
                onEvent(fn) {
                    listeners.add(fn);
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
                    rej(new Error(`${msg.error.message}`));
                } else {
                    res(msg.result);
                }
                return;
            }
            for (const fn of listeners) {
                fn(msg);
            }
        });
        ws.on("error", reject);
    });
}

function describeException(details) {
    const exception = details.exception;
    if (exception?.description) {
        return exception.description;
    }
    if (exception?.value !== undefined) {
        return String(exception.value);
    }
    return details.text || "(unknown exception)";
}

async function main() {
    const mainTarget = (await listTargets(args.port)).find((t) => t.type === "page");
    if (!mainTarget) {
        throw new Error("找不到主窗口 page target");
    }

    if (args.open) {
        const main = await connect(mainTarget.webSocketDebuggerUrl);
        const result = await main.send("Runtime.evaluate", {
            expression: `(() => {
                const bridge = window["@shared/skin-window"];
                if (!bridge?.open) return "no-bridge";
                bridge.open();
                return "opened";
            })()`,
            returnByValue: true,
        });
        console.log(`[probe] 触发打开：${result.result?.value}`);
        main.close();
        await sleep(1200);
    }

    let skinTarget = (await listTargets(args.port)).find(
        (t) => t.type === "page" && /skin|皮肤/i.test(t.url + t.title),
    );
    if (!skinTarget) {
        // 兜底：列出全部 target 帮助定位
        const all = await listTargets(args.port);
        console.log("[probe] 现有 target：");
        for (const t of all) {
            console.log(`  - ${t.type} | ${t.title} | ${t.url}`);
        }
        throw new Error("皮肤窗口 target 不存在");
    }
    console.log(`[probe] 皮肤 target：${skinTarget.url}`);

    const skin = await connect(skinTarget.webSocketDebuggerUrl);

    const logs = [];
    skin.onEvent((msg) => {
        if (msg.method === "Runtime.consoleAPICalled") {
            const text = (msg.params.args || [])
                .map((a) => a.value ?? a.description ?? a.unserializableValue ?? a.type)
                .join(" ");
            logs.push(`[console.${msg.params.type}] ${text}`);
        } else if (msg.method === "Runtime.exceptionThrown") {
            logs.push(`[exception] ${describeException(msg.params.exceptionDetails)}`);
        } else if (msg.method === "Log.entryAdded") {
            logs.push(`[log.${msg.params.entry.level}] ${msg.params.entry.text}`);
        }
    });

    await skin.send("Runtime.enable");
    await skin.send("Log.enable");
    await skin.send("Page.enable");

    if (args.reload) {
        await skin.send("Page.reload", { ignoreCache: true });
        await sleep(Number(args.wait));
    } else {
        await sleep(Number(args.wait));
    }

    if (args.eval) {
        try {
            const evalRes = await skin.send("Runtime.evaluate", {
                expression: args.eval,
                returnByValue: true,
                awaitPromise: true,
            });
            console.log(`[probe] eval: ${JSON.stringify(evalRes.result?.value)}`);
        } catch (e) {
            console.log(`[probe] eval 失败：${e.message}`);
        }
    }

    // 看 DOM 到底有没有画出来
    const dom = await skin.send("Runtime.evaluate", {
        expression: `(() => {
            const root = document.getElementById("root");
            const page = document.querySelector(".skin-page");
            return {
                bodyText: (document.body?.innerText || "").slice(0, 400),
                rootChildren: root ? root.children.length : -1,
                rootHtmlLen: root ? root.innerHTML.length : -1,
                pageExists: !!page,
                sectionCount: document.querySelectorAll(".skin-section").length,
                bg: getComputedStyle(document.body).backgroundColor,
            };
        })()`,
        returnByValue: true,
    });
    console.log("[probe] DOM 状态：", JSON.stringify(dom.result?.value, null, 2));

    if (args.out) {
        /**
         * `--width` / `--height` 用 `Emulation.setDeviceMetricsOverride` 把视口撑大，
         * 好在一张图里拍下整个面板（`.skin-page` 是 `height:100%` 的 flex 容器，
         * 不 override 就只能拍到窗口当前那一屏）。
         */
        if (args.width || args.height) {
            await skin.send("Emulation.setDeviceMetricsOverride", {
                width: Number(args.width || 420),
                height: Number(args.height || 1400),
                deviceScaleFactor: 1,
                mobile: false,
            });
            await sleep(400);
        }
        const shot = await skin.send("Page.captureScreenshot", { format: "png" });
        const outPath = path.resolve(process.cwd(), args.out);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, Buffer.from(shot.data, "base64"));
        console.log(`[probe] 截图：${outPath}`);
        if (args.width || args.height) {
            await skin.send("Emulation.clearDeviceMetricsOverride");
        }
    }

    console.log("[probe] 控制台：");
    if (logs.length === 0) {
        console.log("  (无输出)");
    } else {
        for (const line of logs) {
            console.log(`  ${line}`);
        }
    }

    skin.close();
}

main().catch((e) => {
    console.error(`[probe] 失败：${e.stack || e.message}`);
    process.exit(1);
});