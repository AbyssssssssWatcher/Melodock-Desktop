/**
 * @file tools/probe-p4b-acceptance.mjs
 * @description
 * P4-b 真机验收（一条脚本跑完 6 条证据）：
 *
 * 1. F 资料库 → 收藏歌单 → 点 QQ 音乐的歌 → MD 出声（currentTime 前后值 + 歌名）；
 * 2. 同时 F 侧 `<audio>` 必须 `paused=true` / `src=""`（声音只能来自 MD）；
 * 3. 连点 3 首 tx 歌，采集渲染层控制台报错（不允许「空标题 item」/`reading 'code'`）；
 * 4. `sheet:<id>/song/tx::<mid>` 外壳 id 也能播（本地歌单里的 tx 曲目）；
 * 5. 退出 Folia 打开 MD 播放页截图（封面 + 歌词）；
 * 6. 反向验证一首 wy 歌（`sheet:<id>/song/wy::<id>`）没被新代码弄坏。
 *
 * ## 为什么用「单击磁贴 + 聚焦卡立即播放」而不是双击
 *
 * Folia 的双击要「第一下与第二下落在同一张卡、且显示同一项」（`wallDoubleClick.ts`），
 * 而第一下会推层 / 展开聚焦卡把墙移动掉，固定坐标双击在详情页里几乎必然打不中。
 * 单击 = `handlers.activate`（展开聚焦卡），再点聚焦卡上的 `[data-bravais-action="play"]`
 * （title「立即播放」）就是真实用户路径。
 *
 * 前置：应用以 `MELODOCK_DEBUG_PORT=9222` 启动。
 * 用法：`node tools/probe-p4b-acceptance.mjs`
 */

import fs from "node:fs";
import path from "node:path";

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const OUT = path.resolve(process.cwd(), "..", "tools-out");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 等一个 CDP target 出现 */
async function waitForTarget(predicate, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
            const found = list.find(predicate);
            if (found?.webSocketDebuggerUrl) return found;
        } catch {
            // 端口还没起来，继续等
        }
        await sleep(500);
    }
    throw new Error(`等不到 ${label}`);
}

/** 极简 CDP 客户端（顺手记录控制台报错） */
class Cdp {
    constructor(wsUrl) {
        this.ws = new WebSocket(wsUrl);
        this.nextId = 1;
        this.pending = new Map();
        this.consoleErrors = [];
        this.ready = new Promise((resolve, reject) => {
            this.ws.addEventListener("open", () => resolve(), { once: true });
            this.ws.addEventListener("error", (error) => reject(error), { once: true });
        });
        this.ws.addEventListener("message", (event) => {
            let message;
            try {
                message = JSON.parse(event.data);
            } catch {
                return;
            }
            const entry = message.id ? this.pending.get(message.id) : null;
            if (entry) {
                this.pending.delete(message.id);
                if (message.error) entry.reject(new Error(message.error.message));
                else entry.resolve(message.result);
                return;
            }
            if (message.method === "Runtime.consoleAPICalled" && message.params?.type === "error") {
                const text = (message.params.args ?? [])
                    .map((arg) => arg.value ?? arg.description ?? "")
                    .join(" ");
                this.consoleErrors.push(text.slice(0, 400));
            } else if (message.method === "Runtime.exceptionThrown") {
                const detail = message.params?.exceptionDetails;
                this.consoleErrors.push(
                    String(detail?.exception?.description ?? detail?.text ?? "exception").slice(0, 400),
                );
            }
        });
    }

    send(method, params = {}) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, method, params }));
            setTimeout(() => {
                if (this.pending.has(id)) {
                    this.pending.delete(id);
                    reject(new Error(`${method} 超时`));
                }
            }, 60_000);
        });
    }

    async evaluate(expression) {
        const result = await this.send("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true,
        });
        if (result.exceptionDetails) {
            throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
        }
        return result.result.value;
    }

    close() {
        try {
            this.ws.close();
        } catch {
            // ignore
        }
    }
}

async function shot(cdp, name) {
    const result = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(OUT, { recursive: true });
    const file = path.join(OUT, name);
    fs.writeFileSync(file, Buffer.from(result.data, "base64"));
    console.log(`[shot] ${file}`);
    return file;
}

/** MD 播放器状态（audio + mediaSession 元数据） */
const MD_STATE = `(() => {
    const ad = window.ad;
    const meta = navigator.mediaSession?.metadata;
    return {
        paused: ad?.paused ?? null,
        currentTime: typeof ad?.currentTime === "number" ? Number(ad.currentTime.toFixed(2)) : null,
        duration: typeof ad?.duration === "number" ? Number(ad.duration.toFixed(2)) : null,
        readyState: ad?.readyState ?? null,
        src: ad?.src ? String(ad.src).replace(/vkey=[^&]+/, "vkey=***").slice(0, 90) : null,
        mediaTitle: meta?.title ?? null,
        mediaArtist: meta?.artist ?? null,
        mediaAlbum: meta?.album ?? null,
        mediaArtwork: meta?.artwork?.[0]?.src ? "has-artwork" : null,
    };
})()`;

const FOLIA_AUDIO = `(() => [...document.querySelectorAll("audio")].map((a) => ({
    src: a.src, paused: a.paused, muted: a.muted,
    currentTime: typeof a.currentTime === "number" ? Number(a.currentTime.toFixed(2)) : null,
})))()`;

const SPY = `(() => {
    if (window.__meloFetchSpy) { window.__meloFetchLog.length = 0; return "reset"; }
    const original = window.fetch;
    window.__meloFetchLog = [];
    window.fetch = function (input, init) {
        try {
            const url = typeof input === "string" ? input : input?.url;
            if (typeof url === "string" && url.includes("/melo/")) {
                window.__meloFetchLog.push({ url, method: init?.method ?? "GET", body: init?.body ?? null });
            }
        } catch { /* ignore */ }
        return original.apply(this, arguments);
    };
    window.__meloFetchSpy = true;
    return "installed";
})()`;

const CLEAR_SPY = `(() => { if (window.__meloFetchLog) window.__meloFetchLog.length = 0; return true; })()`;
const READ_PLAY = `(() => (window.__meloFetchLog ?? []).filter((e) => e.url.includes("/melo/play")))()`;

/** 歌单卡（wall）与曲目磁贴（detail）——用 Folia 自己写在节点上的 data 属性区分 */
const WALL_CARDS = `(() => [...document.querySelectorAll("[data-library-card]")]
    .map((node) => {
        const face = node.querySelector("article.bravais-tile-face") ?? node;
        const rect = face.getBoundingClientRect();
        return { label: (face.getAttribute("aria-label") || "").trim(), x: rect.x + rect.width / 2, y: rect.y + rect.height / 2,
                 visible: rect.width > 40 && rect.bottom > 0 && rect.top < innerHeight };
    })
    .filter((card) => card.label && card.visible))()`;

const TRACK_TILES = `(() => [...document.querySelectorAll("[data-library-entry]")]
    .map((node) => {
        const face = node.querySelector("article.bravais-tile-face") ?? node;
        const rect = face.getBoundingClientRect();
        return { label: (face.getAttribute("aria-label") || "").trim(), x: rect.x + rect.width / 2, y: rect.y + rect.height / 2,
                 visible: rect.width > 40 && rect.bottom > 0 && rect.top < innerHeight && rect.left < innerWidth && rect.right > 0 };
    })
    .filter((tile) => tile.label))()`;

const BODY_TEXT = `(document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 240)`;

/** 从 IndexedDB 里找一个含 tx / wy 曲目的本地歌单（给第 4、6 条用） */
const DB_PROBE = `(async () => {
    const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("musicSheetDB");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    const sheets = await new Promise((resolve, reject) => {
        const request = db.transaction("sheets", "readonly").objectStore("sheets").getAll();
        request.onsuccess = () => resolve(request.result ?? []);
        request.onerror = () => reject(request.error);
    });
    db.close();
    const pick = (platform) => {
        for (const sheet of sheets) {
            const hit = (sheet.musicList ?? []).find((item) => item && item.platform === platform && item.id);
            if (hit) return { sheetId: sheet.id, sheetTitle: sheet.title ?? "", songId: hit.id };
        }
        return null;
    };
    return { sheetCount: sheets.length, tx: pick("tx"), wy: pick("wy") };
})()`;

const main = async () => {
    const page = await waitForTarget(
        (item) => item.type === "page" && !item.url.startsWith("devtools://"),
        60_000,
        "主窗口",
    );
    const mainCdp = new Cdp(page.webSocketDebuggerUrl);
    await mainCdp.ready;
    await mainCdp.send("Runtime.enable");
    await mainCdp.send("Page.enable");

    // ---- 0) 本地歌单探针（第 4、6 条要用） ----
    const sheetProbe = await mainCdp.evaluate(DB_PROBE);
    console.log("[db]", JSON.stringify(sheetProbe));

    // ---- 进入 Folia 模式 + 资料库 ----
    if (!(await mainCdp.evaluate(`Boolean(document.querySelector(".folia-mode"))`))) {
        await mainCdp.evaluate(`(() => { location.hash = "#/main/home"; return true; })()`);
        await sleep(1500);
        await mainCdp.evaluate(`(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
        await sleep(4000);
    }
    if (!(await mainCdp.evaluate(`Boolean(document.querySelector("webview[src*='melo=library']"))`))) {
        await mainCdp.evaluate(`(() => {
            [...document.querySelectorAll(".folia-mode--appearance-toggle")]
                .find((node) => (node.getAttribute("title") || "").startsWith("资料库"))?.click();
            return true;
        })()`);
    }

    const webview = await waitForTarget(
        (item) => item.type === "webview" && item.url.includes("melo=library"),
        120_000,
        "资料库 webview",
    );
    const lib = new Cdp(webview.webSocketDebuggerUrl);
    await lib.ready;
    await lib.send("Runtime.enable");
    await lib.send("Page.enable");

    /** 等页面 root 挂载 */
    const waitReady = async () => {
        for (let i = 0; i < 40; i += 1) {
            const ready = await lib
                .evaluate(`document.readyState === "complete" && Boolean(document.querySelector("#root")?.children.length)`)
                .catch(() => false);
            if (ready) return true;
            await sleep(1000);
        }
        return false;
    };

    // 不 reload 页面：Page.reload 会让 webview 的 CDP 会话失效（Runtime.evaluate 超时）。
    // 直接按当前视图判断：详情页（有曲目磁贴）就不再打开歌单。
    const entryCount = await lib.evaluate(`document.querySelectorAll("[data-library-entry]").length`);
    console.log("[view]", entryCount > 0 ? "playlist detail" : "wall");
    await sleep(1200);

    console.log("[md before]", JSON.stringify(await mainCdp.evaluate(MD_STATE)));
    console.log("[wall text]", JSON.stringify(await lib.evaluate(BODY_TEXT)));
    console.log("[spy]", await lib.evaluate(SPY));

    // ---- 打开第一张 QQ 歌单（单击磁贴 = Folia 的 activate） ----
    const cards = await lib.evaluate(WALL_CARDS);
    console.log("[wall cards]", JSON.stringify(cards.map((card) => card.label).slice(0, 8)));
    let playlistLabel = "(已在歌单详情)";
    if (entryCount === 0) {
        if (!cards.length) {
            throw new Error("资料库歌单墙上没有可点的歌单");
        }
        playlistLabel = cards[0].label;
        const opened = await lib.evaluate(`(() => {
            const node = [...document.querySelectorAll("[data-library-card]")]
                .find((item) => item.getAttribute("data-library-card") && item.querySelector("article.bravais-tile-face"));
            const face = node?.querySelector("article.bravais-tile-face") ?? node;
            if (!face) return null;
            face.click();
            return face.getAttribute("aria-label");
        })()`);
        console.log("[open playlist]", JSON.stringify(opened), "clicked:", playlistLabel);
        await sleep(7000);
    }
    console.log("[detail text]", JSON.stringify(await lib.evaluate(BODY_TEXT)));
    await shot(lib, "p4b-acc-1-detail.png");

    // ---- 连点 3 首 tx 歌（单击磁贴 → 聚焦卡「立即播放」） ----
    const allTiles = await lib.evaluate(TRACK_TILES);
    const visibleTiles = allTiles.filter((tile) => tile.visible);
    const picks = [];
    for (const tile of visibleTiles.length >= 3 ? visibleTiles : allTiles) {
        if (picks.length >= 3) break;
        if (picks.some((item) => item.label === tile.label)) continue;
        picks.push(tile);
    }
    console.log("[track tiles]", JSON.stringify(allTiles.map((tile) => tile.label).slice(0, 10)));

    const played = [];
    for (let index = 0; index < picks.length; index += 1) {
        const tile = picks[index];
        await lib.evaluate(CLEAR_SPY);
        const before = await mainCdp.evaluate(MD_STATE);
        const activated = await lib.evaluate(`(() => {
            const label = ${JSON.stringify(tile.label)};
            const face = [...document.querySelectorAll("article.bravais-tile-face")]
                .find((node) => (node.getAttribute("aria-label") || "").trim() === label);
            if (!face) return false;
            face.click();
            return true;
        })()`);
        await sleep(1800);
        const playClicked = await lib.evaluate(`(() => {
            const button = document.querySelector('[data-bravais-action="play"]');
            if (!button) return null;
            const label = button.getAttribute("title");
            button.click();
            return label;
        })()`);
        await sleep(6000);
        const after = await mainCdp.evaluate(MD_STATE);
        const posts = await lib.evaluate(READ_PLAY);
        let body = null;
        try {
            body = posts.length ? JSON.parse(posts[posts.length - 1].body) : null;
        } catch {
            body = null;
        }
        const expectedTitle = tile.label.split(" · ")[0];
        played.push({
            tile: tile.label,
            activated,
            playButton: playClicked,
            posts: posts.length,
            id: body?.ids?.[body?.index ?? 0] ?? null,
            index: body?.index ?? null,
            queue: body?.ids?.length ?? null,
            expectedTitle,
            before,
            after,
            foliaAudio: await lib.evaluate(FOLIA_AUDIO),
        });
        console.log(
            `[tx song ${index + 1}] tile=${tile.label} play=${playClicked} posts=${posts.length} id=${body?.ids?.[body?.index ?? 0] ?? null} index=${body?.index ?? null} queue=${body?.ids?.length ?? null}`,
        );
        console.log(`[tx song ${index + 1} md before]`, JSON.stringify(before));
        console.log(`[tx song ${index + 1} md after ]`, JSON.stringify(after));
        console.log(`[tx song ${index + 1} folia audio]`, JSON.stringify(played[played.length - 1].foliaAudio));
        await shot(mainCdp, `p4b-acc-2-md-${index + 1}.png`);
        await sleep(800);
    }

    // ---- 第 4 条：sheet: 外壳的 tx 歌 ----
    let sheetTx = null;
    if (sheetProbe?.tx) {
        const outerId = `sheet:${sheetProbe.tx.sheetId}/song/tx::${sheetProbe.tx.songId}`;
        await lib.evaluate(CLEAR_SPY);
        const before = await mainCdp.evaluate(MD_STATE);
        const status = await lib.evaluate(`(async () => {
            const response = await fetch("/melo/play", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ids: [${JSON.stringify(outerId)}], index: 0 }),
            });
            return response.status;
        })()`);
        await sleep(6000);
        const after = await mainCdp.evaluate(MD_STATE);
        sheetTx = { outerId, status, before, after };
        console.log("[sheet tx] POST", status, outerId);
        console.log("[sheet tx md before]", JSON.stringify(before));
        console.log("[sheet tx md after ]", JSON.stringify(after));
        console.log("[sheet tx folia audio]", JSON.stringify(await lib.evaluate(FOLIA_AUDIO)));
        await shot(mainCdp, "p4b-acc-3-sheet-tx.png");
    } else {
        console.log("[sheet tx] 跳过：本地歌单里没有 tx 曲目");
    }

    // ---- 第 6 条：wy 歌（sheet: 外壳） ----
    let sheetWy = null;
    if (sheetProbe?.wy) {
        const outerId = `sheet:${sheetProbe.wy.sheetId}/song/wy::${sheetProbe.wy.songId}`;
        await lib.evaluate(CLEAR_SPY);
        const before = await mainCdp.evaluate(MD_STATE);
        const status = await lib.evaluate(`(async () => {
            const response = await fetch("/melo/play", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ids: [${JSON.stringify(outerId)}], index: 0 }),
            });
            return response.status;
        })()`);
        await sleep(6000);
        const after = await mainCdp.evaluate(MD_STATE);
        await sleep(2000);
        const later = await mainCdp.evaluate(MD_STATE);
        sheetWy = { outerId, status, before, after, later };
        console.log("[sheet wy] POST", status, outerId);
        console.log("[sheet wy md before]", JSON.stringify(before));
        console.log("[sheet wy md after ]", JSON.stringify(after));
        console.log("[sheet wy md +2s  ]", JSON.stringify(later));
        console.log("[sheet wy folia audio]", JSON.stringify(await lib.evaluate(FOLIA_AUDIO)));
        await shot(mainCdp, "p4b-acc-4-sheet-wy.png");
    } else {
        console.log("[sheet wy] 跳过：本地歌单里没有 wy 曲目");
    }

    // ---- 第 5 条：退出 Folia → MD 播放页（封面 + 歌词） ----
    await mainCdp.evaluate(`(() => { document.querySelector(".folia-mode--exit")?.click(); return true; })()`);
    await sleep(2500);
    const playerOpened = await mainCdp.evaluate(`(() => {
        const button = document.querySelector(".music-info-container .open-detail") ?? document.querySelector(".open-detail");
        if (!button) return false;
        button.click();
        return true;
    })()`);
    await sleep(4500);
    const playerInfo = await mainCdp.evaluate(`(() => {
        const root = document.querySelector(".music-detail--container");
        const cover = root?.querySelector("img")?.getAttribute("src") ?? null;
        return {
            playerOpened: Boolean(root),
            cover: cover ? cover.slice(0, 90) : null,
            lyricNodes: root ? root.querySelectorAll("[class*='lyric'] *").length : 0,
            lyricTextSample: (root?.innerText ?? "").replace(/\\s+/g, " ").slice(0, 200) || null,
        };
    })()`);
    console.log("[md player]", JSON.stringify({ openClicked: playerOpened, ...playerInfo }));
    await shot(mainCdp, "p4b-acc-5-md-player.png");

    const summary = {
        sheetProbe,
        playlist: playlistLabel,
        tracks: played,
        sheetTx,
        sheetWy,
        playerInfo,
        consoleErrors: { main: mainCdp.consoleErrors.slice(-15), library: lib.consoleErrors.slice(-15) },
    };
    console.log("[console errors: main]", JSON.stringify(summary.consoleErrors.main));
    console.log("[console errors: library]", JSON.stringify(summary.consoleErrors.library));
    fs.writeFileSync(path.join(OUT, "p4b-acc-summary.json"), JSON.stringify(summary, null, 2), "utf8");

    mainCdp.close();
    lib.close();
    process.exit(0);
};

main().catch((error) => {
    console.error("[probe][FAILED]", error?.stack ?? error);
    process.exit(1);
});