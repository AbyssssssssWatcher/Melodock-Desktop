/**
 * @file tools/probe-folia-provider-pages.mjs
 * @description
 * P0-3 真机验证：未登录态下打开 Folia 资料库，逐页点开 **歌单 / 推荐 / 探索 / 专辑**，
 * 记录每页渲染出的条目数，并直接打 `/melo/provider/*` 统计每个 action 的真实条数。
 *
 * 判定的是「未登录时也不能是空白页」——QQ 数据层拿不到（needLogin）时由渲染层桥/
 * 公开新碟兜底接住。
 *
 * 用法（应用需以 `MELODOCK_DEBUG_PORT=9222` 启动）：
 * `node tools/probe-folia-provider-pages.mjs`
 */

import fs from "node:fs";
import path from "node:path";

const PORT = process.env.CDP_PORT ?? "9222";
const OUT_DIR = path.resolve(process.cwd(), "..", "tools-out");
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForTarget(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await response.json();
      const found = list.find(predicate);
      if (found?.webSocketDebuggerUrl) {
        return found;
      }
    } catch {
      // 还没起来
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
      const pending = message.id ? this.pending.get(message.id) : null;
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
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

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function evaluate(cdp, expression) {
  const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  }
  return result.result.value;
}

async function shot(cdp, name) {
  const result = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, name);
  fs.writeFileSync(file, Buffer.from(result.data, "base64"));
  return file;
}

/** 点 Folia 资料库里的竖排导航 */
async function clickNav(lib, label) {
  return evaluate(
    lib,
    `(() => {
        const nodes = [...document.querySelectorAll("button, [role='button'], [class*='nav'], a, div, span")];
        const el = nodes.find((node) => (node.textContent || "").trim() === ${JSON.stringify(label)});
        if (!el) return false;
        el.click();
        return true;
    })()`,
  );
}

/** 统计当前页的可见卡片数（Folia 的卡片是背景图，不是 <img>，所以两种都数） */
const PAGE_STATS = `(() => {
    const text = (document.body.innerText || "").replace(/\\s+/g, " ").trim();
    const imgs = [...document.querySelectorAll("img")].filter((img) => img.getBoundingClientRect().width > 60).length;
    const bg = [...document.querySelectorAll("[style*='background-image']")].filter((node) => {
        const rect = node.getBoundingClientRect();
        return rect.width > 60 && rect.height > 60;
    }).length;
    return { textLen: text.length, cards: Math.max(imgs, bg), sample: text.slice(0, 260) };
})()`;

async function main() {
  const page = await waitForTarget(
    (item) => item.type === "page" && item.url && !item.url.startsWith("devtools://"),
    20_000,
    "主窗口",
  );
  const main = new Cdp(page.webSocketDebuggerUrl);
  await main.ready;
  await main.send("Runtime.enable");
  await main.send("Page.enable");
  await main.send("Page.bringToFront");

  // 进 Folia 模式（已在里面就先退出重进，保证状态干净）
  if (await evaluate(main, `Boolean(document.querySelector(".folia-mode"))`)) {
    await evaluate(main, `(() => { document.querySelector(".folia-mode--exit")?.click(); return true; })()`);
    await sleep(1500);
  }
  await evaluate(main, `(() => { location.hash = "#/main/home"; return location.hash; })()`);
  await sleep(1200);
  await evaluate(main, `(() => { document.querySelector(".hero-card--folia")?.click(); return true; })()`);
  await sleep(3000);

  // 打开资料库（按钮是异步的：先 await 快照、再挂 webview）
  const libraryButton = `[...document.querySelectorAll(".folia-mode--appearance-toggle")].find(
        (node) => (node.getAttribute("title") || "").startsWith("资料库"),
    )`;
  const wasOpen = await evaluate(
    main,
    `(() => { const el = ${libraryButton}; return el?.getAttribute("data-active") === "true"; })()`,
  );
  if (wasOpen) {
    await evaluate(main, `(() => { ${libraryButton}?.click(); return true; })()`);
    await sleep(2500);
  }
  await evaluate(main, `(() => { ${libraryButton}?.click(); return Boolean(${libraryButton}); })()`);

  const webview = await waitForTarget(
    (item) => item.type === "webview" && item.url.includes("melo=library"),
    60_000,
    "资料库 webview",
  );
  const origin = new URL(webview.url).origin;
  console.log(`[cdp] ${webview.url}`);

  const lib = new Cdp(webview.webSocketDebuggerUrl);
  await lib.ready;
  await lib.send("Runtime.enable");
  await lib.send("Page.enable");

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const ready = await evaluate(
      lib,
      `document.readyState === "complete" && Boolean(document.querySelector("#root")?.children.length)`,
    ).catch(() => false);
    if (ready) break;
    await sleep(1000);
  }
  await sleep(3000);

  // ---------- 1. provider 端点条数 ----------
  const counts = {};
  for (const action of ["playlists", "albums", "daily", "personalFm", "recommendedPlaylists", "explore"]) {
    counts[action] = await evaluate(
      lib,
      `fetch(${JSON.stringify(`${origin}/melo/provider/${action}`)}, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ limit: 20, offset: 0 }),
        }).then(async (response) => {
            const data = await response.json();
            if (Array.isArray(data)) return { status: response.status, items: data.length };
            if (Array.isArray(data?.items)) return { status: response.status, items: data.items.length, hasMore: data.hasMore };
            if (Array.isArray(data?.sections)) return { status: response.status, sections: data.sections.map((s) => (s?.items?.length ?? 0)) };
            return { status: response.status, shape: Object.keys(data ?? {}) };
        })`,
    );
  }
  console.log("[provider counts]", JSON.stringify(counts, null, 2));

  // ---------- 2. 逐页点开 ----------
  const pages = ["歌单", "推荐", "探索", "专辑"];
  const pageStats = {};
  for (const label of pages) {
    const clicked = await clickNav(lib, label);
    await sleep(6000);
    const stats = await evaluate(lib, PAGE_STATS);
    pageStats[label] = { clicked, ...stats };
    const file = await shot(lib, `folia-page-${label}-${STAMP}.png`);
    console.log(`[page] ${label} clicked=${clicked} textLen=${stats.textLen} cards=${stats.cards} shot=${file}`);
    console.log(`        sample: ${stats.sample.slice(0, 160)}`);
  }

  // ---------- 3. 结论 ----------
  const problems = [];
  for (const label of pages) {
    const stats = pageStats[label];
    if (!stats.clicked) problems.push(`${label}：导航点不到`);
    // 判据用「正文量」：Folia 卡片是背景图 + 文字，文本量能稳定反映「有内容」
    else if (stats.textLen < 200) problems.push(`${label}：页面没有内容（textLen=${stats.textLen}）`);
  }

  console.log(`PROBE_RESULT: ${problems.length ? "FAIL" : "OK"}`);
  if (problems.length) console.log("[problems]", problems);

  lib.close();
  main.close();
  process.exitCode = problems.length ? 2 : 0;
}

main().catch((error) => {
  console.error(`[fatal] ${error.message}`);
  process.exit(1);
});