/**
 * @file tools/folia-spike/verify-playback.mjs
 * @description
 * 验证「资料库点歌 → MeloDock 播」这条回传链路：
 *
 * 1. 从宿主 Subsonic 端点取一张歌单的前几首（id 就是渲染进程推来的快照 id）；
 * 2. `POST /melo/play`，模拟资料库页里的点播；
 * 3. 回读主窗口底部播放条、以及舞台 webview 里显示的曲目，确认三边一致。
 *
 * 运行：`node tools/folia-spike/verify-playback.mjs`
 */

import WebSocket from "ws";

const DEBUG_PORT = process.env.MELODOCK_DEBUG_PORT || "9222";
const HOST = process.env.FOLIA_HOST || "127.0.0.1:9863";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const listTargets = async () => (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();

const connect = async (target) => {
    const socket = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
    await new Promise((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
    });
    let seq = 0;
    const pending = new Map();
    socket.on("message", (raw) => {
        const message = JSON.parse(raw.toString());
        if (message.id && pending.has(message.id)) {
            const { resolve, reject } = pending.get(message.id);
            pending.delete(message.id);
            if (message.error) reject(new Error(JSON.stringify(message.error)));
            else resolve(message.result);
        }
    });
    const send = (method, params = {}) =>
        new Promise((resolve, reject) => {
            const id = ++seq;
            pending.set(id, { resolve, reject });
            socket.send(JSON.stringify({ id, method, params }));
        });
    return { send, close: () => socket.close() };
};

const evaluate = async (client, expression) => {
    const result = await client.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text || "evaluate failed");
    return result.result.value;
};

const subsonic = async (method, params = {}) => {
    const query = new URLSearchParams({ u: "melodock", t: "x", s: "y", v: "1.16.1", c: "Folia", f: "json", ...params });
    const response = await fetch(`http://${HOST}/rest/${method}?${query}`);
    return (await response.json())["subsonic-response"];
};

const main = async () => {
    const albums = (await subsonic("getAlbumList2", { type: "alphabeticalByName", size: "50" })).albumList2.album;
    const album = albums[0];
    console.log("[album]", album.name, album.songCount);

    const detail = (await subsonic("getAlbum", { id: album.id })).album;
    const songs = detail.song.slice(0, 3);
    console.log("[songs]", songs.map((song) => `${song.id}:${song.title}`));

    const response = await fetch(`http://${HOST}/melo/play`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: songs.map((song) => song.id), index: 1 }),
    });
    console.log("[play]", response.status, await response.text());
    await sleep(5000);

    const targets = await listTargets();
    const mainWindow = targets.find((target) => target.type === "page");
    const client = await connect(mainWindow);
    await client.send("Runtime.enable");
    const barText = await evaluate(
        client,
        `(() => {
            const bar = document.querySelector(".music-bar") || document.querySelector("[class*=music-bar]");
            return bar ? bar.innerText.replace(/\\n+/g, " | ").slice(0, 120) : document.body.innerText.slice(0, 120);
        })()`,
    );
    console.log("[main-window-bar]", barText);
    client.close();

    const stage = targets.find((target) => target.type === "webview" && target.url.includes("obsSource=now-playing"));
    if (stage) {
        const guest = await connect(stage);
        await guest.send("Runtime.enable");
        const text = await evaluate(guest, `document.body.innerText.replace(/\\n+/g, " | ").slice(0, 160)`);
        console.log("[stage]", text);
        guest.close();
    } else {
        console.log("[stage] 没有舞台 target");
    }
};

main().catch((error) => {
    console.error("[verify-playback] failed:", error);
    process.exitCode = 1;
});
