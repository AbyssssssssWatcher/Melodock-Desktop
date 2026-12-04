/**
 * @file tools/probe-p4b-cards.mjs
 * @description
 * P4-b 验收（第 3、4 条）：
 * 1. 在 Folia 歌单详情里**双击 3 张不同歌曲卡片**（bravais 的原生手势：双击磁贴直接播放），
 *    每次核对 `/melo/play` 的 id / index + MeloDock 播放器真的换了歌
 *    （`window.ad` 的 src、`navigator.mediaSession.metadata` 的标题/歌手/封面）；
 * 2. 再手工发一条 `sheet:` 外壳的 tx 歌点播，核对同样能播。
 *
 * 用法：`node tools/probe-p4b-cards.mjs`
 */

import fs from "node:fs";
import path from "node:path";

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const OUT = path.resolve(process.cwd(), "..", "tools-out");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForTarget(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const found = list.find(predicate);
      if (found?.webSocketDebuggerUrl) return found;
    } catch {
      // 端口未就绪
    }
    await sleep(500);
  }
  throw new Error(`等不到 ${label}`);
}

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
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
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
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
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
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
}

const MD_STATE = `(() => {
    const ad = window.ad;
    const meta = navigator.mediaSession?.metadata;
    return {
        paused: ad?.paused ?? null,
        currentTime: typeof ad?.currentTime === "number" ? Number(ad.currentTime.toFixed(2)) : null,
        duration: typeof ad?.duration === "number" ? Number(ad.duration.toFixed(2)) : null,
        srcFile: ad?.src ? String(ad.src).split("?")[0].slice(-28) : null,
        mediaTitle: meta?.title ?? null,
        mediaArtist: meta?.artist ?? null,
        mediaAlbum: meta?.album ?? null,
        artwork: meta?.artwork?.[0]?.src ? "has-artwork" : null,
    };
})()`;

/** 视口内可见的歌曲卡片（带中心坐标） */
const VISIBLE_CARDS = `(() => {
    const cards = [...document.querySelectorAll("article.bravais-tile-face")];
    const vw = innerWidth;
    const vh = innerHeight;
    return cards
        .map((card) => {
            const rect = card.getBoundingClientRect();
            return {
                label: card.getAttribute("aria-label") || "",
                x: Math.round(rect.x + rect.width / 2),
                y: Math.round(rect.y + rect.height / 2),
                ok: rect.x > 20 && rect.y > 20 && rect.right < vw - 20 && rect.bottom < vh - 20,
            };
        })
        .filter((card) => card.ok);
})()`;

const READ_POSTS = `(() => (window.__meloFetchLog ?? []).filter((e) => e.url.includes("/melo/play")))()`;
const CLEAR_POSTS = `(() => { if (window.__meloFetchLog) window.__meloFetchLog.length = 0; return true; })()`;

/** 真实鼠标双击（bravais 的原生「直接播放」手势） */
async function doubleClick(cdp, x, y) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await sleep(250);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  await sleep(70);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 2 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 2 });
}

const main = async () => {
  const page = await waitForTarget((item) => item.type === "page" && !item.url.startsWith("devtools://"), 60_000, "主窗口");
  const mainCdp = new Cdp(page.webSocketDebuggerUrl);
  await mainCdp.ready;
  await mainCdp.send("Runtime.enable");
  await mainCdp.send("Page.enable");

  const webview = await waitForTarget((item) => item.type === "webview" && item.url.includes("melo=library"), 60_000, "资料库 webview");
  const lib = new Cdp(webview.webSocketDebuggerUrl);
  await lib.ready;
  await lib.send("Runtime.enable");
  await lib.send("Page.enable");
  await sleep(1500);

  const cards = await lib.evaluate(VISIBLE_CARDS);
  console.log("[visible cards]", JSON.stringify(cards.map((card) => card.label).slice(0, 8)));

  const picks = [];
  for (const card of cards) {
    if (picks.length >= 3) break;
    if (picks.some((picked) => picked.label === card.label)) continue;
    picks.push(card);
  }
  if (picks.length < 3) {
    console.log("[warn] 视口里不足 3 张卡，实际验证", picks.length);
  }

  for (let index = 0; index < picks.length; index += 1) {
    const card = picks[index];
    await lib.evaluate(CLEAR_POSTS);
    await doubleClick(lib, card.x, card.y);
    await sleep(5000);
    const posts = await lib.evaluate(READ_POSTS);
    let body = null;
    try {
      body = posts[0] ? JSON.parse(posts[0].body) : null;
    } catch {
      body = null;
    }
    const playedId = body?.ids?.[body?.index ?? 0] ?? null;
    console.log(`[song ${index}] card=${card.label} posts=${posts.length} index=${body?.index ?? null} id=${playedId}`);
    console.log(`[song ${index} md]`, JSON.stringify(await mainCdp.evaluate(MD_STATE)));
    await sleep(2500);
    console.log(`[song ${index} md +2.5s]`, JSON.stringify(await mainCdp.evaluate(MD_STATE)));
    console.log(`[song ${index} folia audio]`, JSON.stringify(await lib.evaluate(`[...document.querySelectorAll("audio")].map((a) => ({ src: a.src, paused: a.paused }))`)));
    if (index === 1) await shot(mainCdp, "p4b-song-2-md.png");
  }

  // ---- 第 4 条：sheet: 外壳的 tx 歌 ----
  const sheetId = process.env.SHEET_ID ?? "lHx4sJ7qS4wDEj-0DOBHO";
  const sheetSong = process.env.SHEET_SONG ?? "000MCGCE2vTNt8";
  const outerId = `sheet:${sheetId}/song/tx::${sheetSong}`;
  await lib.evaluate(CLEAR_POSTS);
  const status = await lib.evaluate(`(async () => {
      const response = await fetch("/melo/play", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: [${JSON.stringify(outerId)}], index: 0 }),
      });
      return response.status;
  })()`);
  console.log("[sheet] POST", status, outerId);
  await sleep(6000);
  console.log("[sheet md]", JSON.stringify(await mainCdp.evaluate(MD_STATE)));
  await sleep(2500);
  console.log("[sheet md +2.5s]", JSON.stringify(await mainCdp.evaluate(MD_STATE)));
  console.log("[sheet folia audio]", JSON.stringify(await lib.evaluate(`[...document.querySelectorAll("audio")].map((a) => ({ src: a.src, paused: a.paused }))`)));
  await shot(mainCdp, "p4b-sheet-md.png");

  mainCdp.close();
  lib.close();
  process.exit(0);
};

main().catch((error) => {
  console.error("[probe][FAILED]", error?.stack ?? error);
  process.exit(1);
});