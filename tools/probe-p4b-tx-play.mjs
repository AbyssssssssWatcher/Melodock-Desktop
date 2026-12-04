/**
 * @file tools/probe-p4b-tx-play.mjs
 * @description
 * P4-b 定位用探针：在 Folia 资料库打开一个 QQ 歌单 → 点一首歌，采集「断点在哪一环」的证据：
 *
 * 1. 资料库 webview 内部发到宿主的 POST（`/melo/play` / `/melo/command` / `/melo/provider/*`）；
 * 2. 资料库 webview 自己的 `<audio>` 状态（Folia 是否在自播）；
 * 3. 主窗口 `window.ad`（MeloDock 的播放器）的 src / paused / currentTime。
 *
 * 用法（应用需 `MELODOCK_DEBUG_PORT=9222` 启动）：`node tools/probe-p4b-tx-play.mjs`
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
      // 端口还没起来，继续等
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
  return file;
}

/** 在 webview 里装 fetch 探针（记录发往宿主的请求） */
const INSTALL_FETCH_SPY = `(() => {
    if (window.__meloFetchSpy) return "already";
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

const MD_AUDIO = `(() => {
    const ad = window.ad;
    return { src: ad?.src ?? null, paused: ad?.paused ?? null, currentTime: ad?.currentTime ?? null,
             duration: ad?.duration ?? null, readyState: ad?.readyState ?? null };
})()`;

const FOLIA_AUDIO = `(() => [...document.querySelectorAll("audio")].map((a) => ({
    src: a.src, paused: a.paused, currentTime: a.currentTime, muted: a.muted,
})))()`;

const main = async () => {
  const page = await waitForTarget((item) => item.type === "page" && !item.url.startsWith("devtools://"), 20_000, "主窗口");
  const mainCdp = new Cdp(page.webSocketDebuggerUrl);
  await mainCdp.ready;
  await mainCdp.send("Runtime.enable");
  await mainCdp.send("Page.enable");

  if (!(await mainCdp.evaluate(`Boolean(document.querySelector(".folia-mode"))`))) {
    await mainCdp.evaluate(`(() => { location.hash = "#/main/home"; return location.hash; })()`);
    await sleep(1200);
    await mainCdp.evaluate(`(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
    await sleep(3500);
  }

  const toggle = `[...document.querySelectorAll(".folia-mode--appearance-toggle")].find((node) => (node.getAttribute("title") || "").startsWith("资料库"))`;
  if ((await mainCdp.evaluate(`(() => Boolean(document.querySelector("webview[src*='melo=library']")))()`)) !== true) {
    await mainCdp.evaluate(`(() => { ${toggle}?.click(); return true; })()`);
  }

  const webview = await waitForTarget((item) => item.type === "webview" && item.url.includes("melo=library"), 60_000, "资料库 webview");
  const lib = new Cdp(webview.webSocketDebuggerUrl);
  await lib.ready;
  await lib.send("Runtime.enable");
  await lib.send("Page.enable");

  for (let i = 0; i < 30; i += 1) {
    const ready = await lib.evaluate(`document.readyState === "complete" && Boolean(document.querySelector("#root")?.children.length)`).catch(() => false);
    if (ready) break;
    await sleep(1000);
  }
  await sleep(3000);
  console.log("[spy]", await lib.evaluate(INSTALL_FETCH_SPY));

  // 1) 点开一个歌单卡片（卡片标题是数字 disstid）
  const clickedCard = await lib.evaluate(`(() => {
      const nodes = [...document.querySelectorAll("*")];
      const card = nodes
          .filter((node) => node.children.length === 0 && /^\\d{6,}$/.test((node.textContent || "").trim()))
          .map((node) => node.closest("[role='button'], button, a, [class*='card'], [class*='Card']") ?? node.parentElement)
          .find(Boolean);
      if (!card) return { ok: false };
      const label = (card.textContent || "").trim().slice(0, 60);
      card.click();
      return { ok: true, label };
  })()`);
  console.log("[click card]", JSON.stringify(clickedCard));
  await sleep(6000);
  console.log("[tracks text]", JSON.stringify(await lib.evaluate(`(document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 300)`)));
  await shot(lib, "p4b-1-tracks.png");

  // 2) 点第一行的歌曲行
  const clickedRow = await lib.evaluate(`(() => {
      const nodes = [...document.querySelectorAll("*")];
      const dur = nodes.filter((node) => node.children.length === 0 && /^\\d{1,2}:\\d{2}$/.test((node.textContent || "").trim()));
      if (!dur.length) return { ok: false, reason: "no duration cell" };
      const row = dur[0].closest("[role='row'], [class*='row'], [class*='Row'], [class*='track'], li, button") ?? dur[0].parentElement?.parentElement;
      if (!row) return { ok: false, reason: "no row" };
      const label = (row.textContent || "").trim().slice(0, 100);
      row.click();
      return { ok: true, label };
  })()`);
  console.log("[click row]", JSON.stringify(clickedRow));
  await sleep(5000);

  console.log("[spy log]", JSON.stringify(await lib.evaluate(`window.__meloFetchLog ?? []`)));
  console.log("[md audio]", JSON.stringify(await mainCdp.evaluate(MD_AUDIO)));
  console.log("[folia audio]", JSON.stringify(await lib.evaluate(FOLIA_AUDIO)));

  await sleep(3000);
  console.log("[md audio +3s]", JSON.stringify(await mainCdp.evaluate(MD_AUDIO)));
  console.log("[spy log +3s]", JSON.stringify(await lib.evaluate(`window.__meloFetchLog ?? []`)));

  await shot(mainCdp, "p4b-2-main.png");
  await shot(lib, "p4b-3-library.png");

  mainCdp.close();
  lib.close();
  process.exit(0);
};

main().catch((error) => {
  console.error("[probe][FAILED]", error?.stack ?? error);
  process.exit(1);
});