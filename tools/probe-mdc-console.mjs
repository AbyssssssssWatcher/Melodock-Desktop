#!/usr/bin/env node
/**
 * @file tools/probe-mdc-console.mjs
 * @description 抓 CSP / 媒体加载相关的控制台日志（Log + Runtime 两个域）。
 */

import process from "node:process";
import WebSocket from "ws";

const port = process.argv.includes("--port")
    ? process.argv[process.argv.indexOf("--port") + 1]
    : "9222";

const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const target = list.find((t) => t.type === "page" && !t.url.startsWith("devtools"));
const ws = new WebSocket(target.webSocketDebuggerUrl);
const entries = [];
let id = 0;

ws.on("open", async () => {
    const send = (method, params = {}) =>
        new Promise((resolve) => {
            const msgId = ++id;
            const onMessage = (raw) => {
                const msg = JSON.parse(raw.toString());
                if (msg.id === msgId) {
                    ws.off("message", onMessage);
                    resolve(msg.result);
                }
            };
            ws.on("message", onMessage);
            ws.send(JSON.stringify({ id: msgId, method, params }));
        });

    ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.method === "Log.entryAdded") {
            entries.push({ kind: "log", ...msg.params.entry });
        }
        if (msg.method === "Runtime.consoleAPICalled") {
            entries.push({
                kind: "console",
                level: msg.params.type,
                text: (msg.params.args ?? []).map((a) => a.value ?? a.description).join(" "),
            });
        }
    });

    await send("Log.enable");
    await send("Runtime.enable");
    await send("Runtime.evaluate", {
        expression: `(async () => {
            const a = document.createElement("audio");
            a.muted = true;
            a.src = "melodock-cache://local/" + encodeURIComponent("wy:18611643:super");
            document.body.appendChild(a);
            await new Promise((r) => setTimeout(r, 2500));
            a.remove();
            return a.error ? a.error.message : "no-error";
        })()`,
        awaitPromise: true,
        returnByValue: true,
    });
    await new Promise((r) => setTimeout(r, 800));
    console.log(JSON.stringify(entries, null, 2));
    ws.close();
});