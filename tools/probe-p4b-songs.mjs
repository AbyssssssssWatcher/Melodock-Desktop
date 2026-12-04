/**
 * @file tools/probe-p4b-songs.mjs
 * @description
 * P4-b 验收（第 3、4 条）：在 Folia 歌单详情里连点 3 首不同的歌，再手工验证
 * `sheet:` 外壳的 tx 歌。每次点击都记录：
 * - 资料库发往宿主的 `/melo/play`（id 形态 + index）；
 * - MeloDock 播放器 `window.ad` 的 src / currentTime；
 * - `navigator.mediaSession.metadata`（音频控制器会写，用来证明「播的是哪首歌」）。
 *
 * 用法：`node tools/probe-p4b-songs.mjs`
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

/** MD 侧播放状态（含 mediaSession 元数据） */
const MD_STATE = `(() => {
    const ad = window.ad;
    const meta = navigator.mediaSession?.metadata;
    return {
        paused: ad?.paused ?? null,
        currentTime: ad?.currentTime ?? null,
        duration: ad?.duration ?? null,
        src: ad?.src ? String(ad.src).replace(/vkey=[^&]+/, "vkey=***").slice(0, 110) : null,
        mediaTitle: meta?.title ?? null,
        mediaArtist: meta?.artist ?? null,
        mediaAlbum: meta?.album ?? null,
        mediaArtwork: meta?.artwork?.[0]?.src ? "has-artwork" : null,
    };
})()`;

const CLEAR_SPY = `(() => { if (window.__meloFetchLog) window.__meloFetchLog.length = 0; return true; })()`;
const READ_SPY = `(() => (window.__meloFetchLog ?? []).filter((entry) => entry.url.includes("/melo/play")))()`;

/** 点一张歌曲卡片（按歌名文本定位；卡片里有点击区） */
const clickSongCard = (titleText) => `(() => {
    const wanted = ${JSON.stringify(titleText)};
    const leaves = [...document.querySelectorAll("*")].filter((node) => node.children.length === 0);
    const leaf = leaves.find((node) => (node.textContent || "").trim() === wanted);
    if (!leaf) return { ok: false, reason: "找不到歌名文本", sample: leaves.slice(0, 0).length };
    const card = leaf.closest("[role='button'], button, a, [class*='card'], [class*='Card'], li") ?? leaf.parentElement?.parentElement;
    if (!card) return { ok: false, reason: "找不到卡片容器" };
    card.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    card.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    card.click();
    return { ok: true, tag: card.tagName, cls: String(card.className).slice(0, 70) };
})()`;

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
  await lib.evaluate(`(() => { if (window.__meloFetchLog) window.__meloFetchLog.length = 0; return true; })()`);

  const pageText = await lib.evaluate(`(document.body.innerText || "").replace(/\\s+/g, " ")`);
  console.log("[page text head]", JSON.stringify(pageText.slice(0, 160)));

  // 歌单详情页里的三首歌（取页面前三张卡片的歌名）
  const targets = await lib.evaluate(`(() => {
      const leaves = [...document.querySelectorAll("*")].filter((node) => node.children.length === 0);
      const names = leaves
          .map((node) => (node.textContent || "").trim())
          .filter((text) => text.length >= 2 && !/^\\d+$/.test(text) && !/^\\d+:\\d\\d$/.test(text));
      return names.slice(0, 40);
  })()`);
  console.log("[candidates]", JSON.stringify(targets.slice(0, 12)));

  const picks = [];
  for (const candidate of targets) {
    if (picks.length >= 3) break;
    if (picks.includes(candidate)) continue;
    if (candidate.length > 30) continue;
    picks.push(candidate);
  }
  console.log("[picks]", JSON.stringify(picks));

  for (let index = 0; index < picks.length; index += 1) {
    const title = picks[index];
    await lib.evaluate(CLEAR_SPY);
    const clicked = await lib.evaluate(clickSongCard(title));
    console.log(`[click ${index}]`, JSON.stringify(clicked));
    if (!clicked.ok) continue;
    await sleep(5500);
    const posts = await lib.evaluate(READ_SPY);
    const first = posts[0];
    let body = null;
    try {
      body = first ? JSON.parse(first.body) : null;
    } catch {
      body = null;
    }
    console.log(`[play ${index}]`, JSON.stringify({
      posts: posts.length,
      idSample: body?.ids?.slice(0, 2) ?? null,
      queueSize: body?.ids?.length ?? null,
      index: body?.index ?? null,
    }));
    console.log(`[md ${index}]`, JSON.stringify(await mainCdp.evaluate(MD_STATE)));
    await sleep(2500);
    console.log(`[md ${index} +2.5s]`, JSON.stringify(await mainCdp.evaluate(MD_STATE)));
  }

  await shot(mainCdp, "p4b-songs-md.png");

  // ---- 第 4 条：sheet: 外壳的 tx 歌（本地歌单里的 tx 曲目） ----
  const sheetId = process.env.SHEET_ID ?? "lHx4sJ7qS4wDEj-0DOBHO";
  const sheetSong = process.env.SHEET_SONG ?? "000rvzuy0pcw4a";
  const outerId = `sheet:${sheetId}/song/tx::${sheetSong}`;
  await lib.evaluate(CLEAR_SPY);
  const posted = await lib.evaluate(`(async () => {
      const response = await fetch("/melo/play", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: [${JSON.stringify(outerId)}], index: 0 }),
      });
      return response.status;
  })()`);
  console.log("[sheet: POST /melo/play]", posted, outerId);
  await sleep(7000);
  console.log("[sheet: md]", JSON.stringify(await mainCdp.evaluate(MD_STATE)));
  await sleep(2500);
  console.log("[sheet: md +2.5s]", JSON.stringify(await mainCdp.evaluate(MD_STATE)));
  console.log("[sheet: folia audio]", JSON.stringify(await lib.evaluate(`[...document.querySelectorAll("audio")].map((a) => ({ src: a.src, paused: a.paused }))`)));
  await shot(mainCdp, "p4b-sheet-md.png");

  mainCdp.close();
  lib.close();
  process.exit(0);
};

main().catch((error) => {
  console.error("[probe][FAILED]", error?.stack ?? error);
  process.exit(1);
});