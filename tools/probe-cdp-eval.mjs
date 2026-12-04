#!/usr/bin/env node
/**
 * @file tools/probe-cdp-eval.mjs
 * @description 在指定 target（默认主窗口 page）里执行一段表达式并打印结果。
 *
 * 用法：
 *   node tools/probe-cdp-eval.mjs --expr "1+1"
 *   node tools/probe-cdp-eval.mjs --match "skin_window" --expr "document.title"
 */

import process from "node:process";
import WebSocket from "ws";

function parseArgs(argv) {
    const args = { port: "9222", match: "", expr: "", wait: "" };
    for (let i = 0; i < argv.length; i += 1) {
        const take = () => {
            i += 1;
            return argv[i] ?? "";
        };
        switch (argv[i]) {
            case "--port":
                args.port = take();
                break;
            case "--match":
                args.match = take();
                break;
            case "--expr":
                args.expr = take();
                break;
            case "--wait":
                args.wait = take();
                break;
            default:
                break;
        }
    }
    return args;
}

const args = parseArgs(process.argv.slice(2));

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

async function main() {
    const list = await (await fetch(`http://127.0.0.1:${args.port}/json/list`)).json();
    const target = list.find(
        (t) => t.type === "page" && (!args.match || `${t.url}${t.title}`.includes(args.match)),
    );
    if (!target) {
        console.error("[eval] 找不到目标：", list.map((t) => `${t.type}:${t.url}`).join(", "));
        process.exit(1);
    }
    console.log(`[eval] target=${target.url}`);
    const cdp = await connect(target.webSocketDebuggerUrl);
    if (args.wait) {
        await new Promise((r) => setTimeout(r, Number(args.wait)));
    }
    const res = await cdp.send("Runtime.evaluate", {
        expression: args.expr,
        returnByValue: true,
        awaitPromise: true,
    });
    if (res.exceptionDetails) {
        console.log("[eval] 抛错：", JSON.stringify(res.exceptionDetails.exception?.description || res.exceptionDetails.text));
    } else {
        console.log("[eval] 结果：", JSON.stringify(res.result?.value, null, 2));
    }
    cdp.close();
}

main().catch((e) => {
    console.error(e.stack || e.message);
    process.exit(1);
});