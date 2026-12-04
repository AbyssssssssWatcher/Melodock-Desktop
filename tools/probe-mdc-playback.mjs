#!/usr/bin/env node
/**
 * @file tools/probe-mdc-playback.mjs
 * @description 在真机渲染进程里直测 `melodock-cache://` 协议：fetch 头 / Range / `<audio>` 解码。
 *
 * 用法：
 *   node tools/probe-mdc-playback.mjs --key "wy:18611643:super"
 *   node tools/probe-mdc-playback.mjs --key "wy:18611643:super" --port 9222
 */

import process from "node:process";
import WebSocket from "ws";

function parseArgs(argv) {
    const args = { port: "9222", key: "", match: "" };
    for (let i = 0; i < argv.length; i += 1) {
        const take = () => {
            i += 1;
            return argv[i] ?? "";
        };
        switch (argv[i]) {
            case "--port":
                args.port = take();
                break;
            case "--key":
                args.key = take();
                break;
            case "--match":
                args.match = take();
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

const HEX = (arr) => Array.from(arr).map((b) => b.toString(16).padStart(2, "0")).join(" ");

/** 在页面里跑的探针主体 */
function buildExpression(key) {
    return `(async () => {
    const url = "melodock-cache://local/" + encodeURIComponent(${JSON.stringify(key)});
    const out = { key: ${JSON.stringify(key)}, url };

    const hex = (u8) => Array.from(u8).map((b) => b.toString(16).padStart(2, "0")).join(" ");

    // ① 全量 fetch
    try {
        const res = await fetch(url);
        const buf = new Uint8Array(await res.arrayBuffer());
        out.full = {
            status: res.status,
            headers: Object.fromEntries(res.headers),
            bytes: buf.length,
            first16: hex(buf.subarray(0, 16)),
            first32AfterMagic: hex(buf.subarray(0, 32)),
        };
    } catch (error) {
        out.full = { error: String(error) };
    }

    // ② Range: bytes=0-1 → 必须是 206 且 Content-Range 从音频第 0 字节开始
    try {
        const res = await fetch(url, { headers: { Range: "bytes=0-1" } });
        const buf = new Uint8Array(await res.arrayBuffer());
        out.range = {
            status: res.status,
            headers: Object.fromEntries(res.headers),
            bytes: buf.length,
            first16: hex(buf.subarray(0, 16)),
        };
    } catch (error) {
        out.range = { error: String(error) };
    }

    // ③ 真的建一个 <audio> 播它（和 track-player 同一套解码器）
    try {
        const audio = document.createElement("audio");
        audio.preload = "auto";
        audio.muted = true;
        audio.src = url;
        out.audio = await new Promise((resolve) => {
            const done = (state) => resolve({
                state,
                errorCode: audio.error ? audio.error.code : null,
                errorMessage: audio.error ? audio.error.message : null,
                currentSrc: audio.currentSrc,
                networkState: audio.networkState,
                readyState: audio.readyState,
                duration: Number.isFinite(audio.duration) ? audio.duration : null,
            });
            audio.addEventListener("loadedmetadata", () => done("loadedmetadata"), { once: true });
            audio.addEventListener("canplay", () => done("canplay"), { once: true });
            audio.addEventListener("error", () => done("error"), { once: true });
            setTimeout(() => done("timeout"), 6000);
        });
        out.audioCodec = audio.canPlayType("audio/mpeg");
        audio.removeAttribute("src");
        audio.load();
    } catch (error) {
        out.audio = { error: String(error) };
    }

    return out;
})()`;
}

async function main() {
    if (!args.key) {
        console.error("缺少 --key");
        process.exit(1);
    }
    const list = await (await fetch(`http://127.0.0.1:${args.port}/json/list`)).json();
    const target = list.find(
        (t) =>
            t.type === "page" &&
            !t.url.startsWith("devtools") &&
            (!args.match || `${t.url}${t.title}`.includes(args.match)),
    );
    if (!target) {
        console.error("[mdc] 找不到目标：", list.map((t) => `${t.type}:${t.url}`).join(", "));
        process.exit(1);
    }
    console.log(`[mdc] target=${target.url}`);
    const cdp = await connect(target.webSocketDebuggerUrl);
    const res = await cdp.send("Runtime.evaluate", {
        expression: buildExpression(args.key),
        returnByValue: true,
        awaitPromise: true,
    });
    if (res.exceptionDetails) {
        console.log("[mdc] 抛错：", res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    } else {
        console.log("[mdc] 结果：", JSON.stringify(res.result?.value, null, 2));
    }
    cdp.close();
}

void HEX;
main().catch((e) => {
    console.error(e.stack || e.message);
    process.exit(1);
});