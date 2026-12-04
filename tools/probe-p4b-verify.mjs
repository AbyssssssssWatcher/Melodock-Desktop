/**
 * @file tools/probe-p4b-verify.mjs
 * @description
 * P4-b 验收探针：在 Folia 资料库打开 QQ 歌单 → 播放 → 采集：
 * 1. 资料库 webview 发往宿主的 `POST /melo/play`（id 形态）；
 * 2. 主窗口 `window.ad`（MeloDock 播放器）的 src / paused / currentTime 增长；
 * 3. 资料库自己的 `<audio>` 状态（必须 paused=true、src 为空 —— 声音只能来自 MD）。
 *
 * 用法：`node tools/probe-p4b-verify.mjs [步骤]`，步骤取值 `playall` / `song` / `both`。
 */

import fs from "node:fs";
import path from "node:path";

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const OUT = path.resolve(process.cwd(), "..", "tools-out");
const STEP = process.argv[2] ?? "both";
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

const MD_AUDIO = `(() => {
    const ad = window.ad;
    const bar = document.querySelector("[class*='player-bar'], [class*='playerBar'], [class*='bottom-bar']");
    return {
        src: ad?.src ? String(ad.src).slice(0, 120) : null,
        paused: ad?.paused ?? null,
        currentTime: ad?.currentTime ?? null,
        duration: ad?.duration ?? null,
        title: document.title,
        barText: (bar?.innerText ?? "").replace(/\\s+/g, " ").slice(0, 160) || null,
    };
})()`;

const FOLIA_AUDIO = `(() => [...document.querySelectorAll("audio")].map((a) => ({
    src: a.src, paused: a.paused, currentTime: a.currentTime,
})))()`;

/** 打开「收藏歌单」里第一张 QQ 歌单（卡片标题是纯数字 disstid） */
const OPEN_FIRST_PLAYLIST = `(() => {
    const leaves = [...document.querySelectorAll("*")].filter((node) => node.children.length === 0);
    const numeric = leaves.filter((node) => /^\\d{6,}$/.test((node.textContent || "").trim()));
    const card = numeric.map((node) => node.closest("[role='button'], button, a, [class*='card'], [class*='Card']") ?? node.parentElement).find(Boolean);
    if (!card) return { ok: false, numeric: numeric.length };
    card.click();
    return { ok: true, label: (card.textContent || "").trim().slice(0, 40) };
})()`;

const main = async () => {
  const page = await waitForTarget((item) => item.type === "page" && !item.url.startsWith("devtools://"), 60_000, "主窗口");
  const mainCdp = new Cdp(page.webSocketDebuggerUrl);
  await mainCdp.ready;
  await mainCdp.send("Runtime.enable");
  await mainCdp.send("Page.enable");

  if (!(await mainCdp.evaluate(`Boolean(document.querySelector(".folia-mode"))`))) {
    await mainCdp.evaluate(`(() => { location.hash = "#/main/home"; return location.hash; })()`);
    await sleep(1500);
    await mainCdp.evaluate(`(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
    await sleep(4000);
  }
  const toggle = `[...document.querySelectorAll(".folia-mode--appearance-toggle")].find((node) => (node.getAttribute("title") || "").startsWith("资料库"))`;
  if (!(await mainCdp.evaluate(`Boolean(document.querySelector("webview[src*='melo=library']"))`))) {
    await mainCdp.evaluate(`(() => { ${toggle}?.click(); return true; })()`);
  }

  const webview = await waitForTarget((item) => item.type === "webview" && item.url.includes("melo=library"), 90_000, "资料库 webview");
  const lib = new Cdp(webview.webSocketDebuggerUrl);
  await lib.ready;
  await lib.send("Runtime.enable");
  await lib.send("Page.enable");
  for (let i = 0; i < 40; i += 1) {
    const ready = await lib.evaluate(`document.readyState === "complete" && Boolean(document.querySelector("#root")?.children.length)`).catch(() => false);
    if (ready) break;
    await sleep(1000);
  }
  await sleep(3000);

  console.log("[md before]", JSON.stringify(await mainCdp.evaluate(MD_AUDIO)));

  const opened = await lib.evaluate(OPEN_FIRST_PLAYLIST);
  if (!opened.ok) {
    console.log("[open playlist][FAILED]", JSON.stringify(opened));
    await shot(lib, "p4b-fail-no-card.png");
    process.exit(2);
  }
  console.log("[open playlist]", JSON.stringify(opened));
  await sleep(7000);
  console.log("[detail text]", JSON.stringify(await lib.evaluate(`(document.body.innerText||"").replace(/\\s+/g," ").slice(0, 200)`)));
  await shot(lib, "p4b-verify-1-detail.png");

  console.log("[spy]", await lib.evaluate(SPY));

  if (STEP === "playall" || STEP === "both") {
    const clicked = await lib.evaluate(`(() => {
        const all = [...document.querySelectorAll("*")];
        const exact = all.filter((node) => (node.textContent || "").trim() === "播放全部");
        const target = exact[exact.length - 1];
        if (!target) return { ok: false };
        const button = target.closest("button, [role='button'], a") ?? target.parentElement;
        button.click();
        return { ok: true, cls: String(button.className).slice(0, 60) };
    })()`);
    console.log("[click playAll]", JSON.stringify(clicked));
    await sleep(6000);
    const log = await lib.evaluate(`window.__meloFetchLog ?? []`);
    console.log("[spy log]", JSON.stringify(log.filter((entry) => entry.url.includes("/melo/play"))));
    const audio = await mainCdp.evaluate(MD_AUDIO);
    console.log("[md audio]", JSON.stringify(audio));
    await sleep(3000);
    console.log("[md audio +3s]", JSON.stringify(await mainCdp.evaluate(MD_AUDIO)));
    console.log("[folia audio]", JSON.stringify(await lib.evaluate(FOLIA_AUDIO)));
    await shot(mainCdp, "p4b-verify-2-md-playing.png");
    await shot(lib, "p4b-verify-3-library.png");
  }

  mainCdp.close();
  lib.close();
  process.exit(0);
};

main().catch((error) => {
  console.error("[probe][FAILED]", error?.stack ?? error);
  process.exit(1);
});