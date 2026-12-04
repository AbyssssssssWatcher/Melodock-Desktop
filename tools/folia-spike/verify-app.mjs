/**
 * @file tools/folia-spike/verify-app.mjs
 * @description
 * 真机验收脚本：在跑起来的 MeloDock 主窗口里进 Folia 模式 → 打开资料库 →
 * 检查 Subsonic 端点是否已拿到渲染进程推来的曲库。
 *
 * 依赖：应用以 `MELODOCK_DEBUG_PORT=9222` 启动（见 `src/main/index.ts`）。
 * 运行：`node tools/folia-spike/verify-app.mjs`
 */

import WebSocket from "ws";

const DEBUG_PORT = process.env.MELODOCK_DEBUG_PORT || "9222";
const OUT_DIR = process.env.OUT_DIR || "D:/AI/Code/music-free/tools-out";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const listTargets = async () => {
    const response = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`);
    return response.json();
};

/** 连上一个页面 target，返回 send(method, params) */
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
    const result = await client.send("Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
    });
    if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.text || "evaluate failed");
    }
    return result.result.value;
};

const main = async () => {
    const targets = (await listTargets()).filter(
        (target) => target.type === "page" && !target.url.startsWith("devtools://"),
    );
    console.log(
        "[targets]",
        targets.map((target) => `${target.title} :: ${target.url.slice(0, 60)}`),
    );

    const mainWindow = targets.find((target) => target.url.includes("index.html")) || targets[0];
    if (!mainWindow) {
        throw new Error("没有找到主窗口 target");
    }

    const client = await connect(mainWindow);
    await client.send("Runtime.enable");

    // 1) 进 Folia 模式
    const entered = await evaluate(
        client,
        `(() => {
            const card = document.querySelector(".hero-card--folia");
            if (!card) return "no-card";
            card.click();
            return "clicked";
        })()`,
    );
    console.log("[enter-folia]", entered);
    await sleep(6000);

    const modeState = await evaluate(
        client,
        `(() => {
            const root = document.querySelector(".folia-mode");
            const stage = document.querySelector("webview.folia-mode--webview");
            return {
                mode: Boolean(root),
                stageUrl: stage && typeof stage.getURL === "function" ? stage.getURL() : null,
            };
        })()`,
    );
    console.log("[mode]", JSON.stringify(modeState));

    // 2) 打开资料库
    const opened = await evaluate(
        client,
        `(() => {
            const button = Array.from(document.querySelectorAll(".folia-mode--appearance-toggle"))
                .find((item) => (item.getAttribute("title") || "").startsWith("资料库"));
            if (!button) return "no-button";
            button.click();
            return "clicked";
        })()`,
    );
    console.log("[open-library]", opened);
    await sleep(9000);

    const libraryState = await evaluate(
        client,
        `(() => {
            const view = document.querySelector("webview.folia-mode--library-webview");
            return {
                mounted: Boolean(view),
                url: view && typeof view.getURL === "function" ? view.getURL() : null,
                rect: view ? view.getBoundingClientRect().toJSON() : null,
            };
        })()`,
    );
    console.log("[library]", JSON.stringify(libraryState));

    // 3) 主进程侧是否已收到曲库快照（直接从宿主端点读）
    const port = await evaluate(
        client,
        `window["@main/folia"].status().then((status) => status.port)`,
    );
    console.log("[port]", port);

    const albums = await fetch(
        `http://127.0.0.1:${port}/rest/getAlbumList2?type=alphabeticalByName&size=100&u=melodock&t=x&s=y&v=1.16.1&c=Folia&f=json`,
    ).then((response) => response.json());
    const list = albums["subsonic-response"]?.albumList2?.album || [];
    console.log("[albums]", list.length, list.slice(0, 5).map((item) => `${item.name}(${item.songCount})`));

    const playlists = await fetch(
        `http://127.0.0.1:${port}/rest/getPlaylists?u=melodock&t=x&s=y&v=1.16.1&c=Folia&f=json`,
    ).then((response) => response.json());
    console.log("[playlists]", (playlists["subsonic-response"]?.playlists?.playlist || []).length);

    if (list.length) {
        const detail = await fetch(
            `http://127.0.0.1:${port}/rest/getAlbum?id=${encodeURIComponent(list[0].id)}&u=melodock&t=x&s=y&v=1.16.1&c=Folia&f=json`,
        ).then((response) => response.json());
        const songs = detail["subsonic-response"]?.album?.song || [];
        console.log("[songs of first album]", songs.length, songs.slice(0, 3).map((song) => song.title));

        const coverStatus = await fetch(
            `http://127.0.0.1:${port}/rest/getCoverArt?id=${encodeURIComponent(list[0].id)}&u=melodock&t=x&s=y&v=1.16.1&c=Folia&f=json`,
        ).then((response) => `${response.status} ${response.headers.get("content-type")}`);
        console.log("[cover]", coverStatus);
    }

    // 4) 直接连资料库那个 webview 的调试目标看它自己的 DOM 与截图
    //    （宿主的 Page.captureScreenshot 只能拍到 webview 占位，看不到里面）
    const guests = (await listTargets()).filter(
        (target) => target.type === "webview" && target.url.includes("melo=library"),
    );
    if (!guests.length) {
        console.log("[guest] 资料库 webview 未出现在调试目标里（可能还没加载完）");
    } else {
        const guest = await connect(guests[0]);
        await guest.send("Runtime.enable");
        const state = await evaluate(
            guest,
            `(() => {
                const text = document.body.innerText.replace(/\\n+/g, " | ").slice(0, 200);
                return {
                    surface: document.documentElement.dataset.meloSurface || null,
                    navidromeEnabled: localStorage.getItem("navidrome_enabled"),
                    tab: localStorage.getItem("last_home_view_tab"),
                    suite: localStorage.getItem("library_suite"),
                    sw: Boolean(navigator.serviceWorker && navigator.serviceWorker.controller),
                    hasNavi: document.body.innerText.includes("Navi"),
                    text,
                };
            })()`,
        );
        console.log("[guest]", JSON.stringify(state, null, 2));

        const shot = await guest.send("Page.captureScreenshot", { format: "png" });
        const { writeFile } = await import("node:fs/promises");
        await writeFile(`${OUT_DIR}/app-library-guest.png`, Buffer.from(shot.data, "base64"));
        console.log("[shot]", `${OUT_DIR}/app-library-guest.png`);
        guest.close();
    }

    client.close();
};

main().catch((error) => {
    console.error("[verify] failed:", error);
    process.exitCode = 1;
});
