/**
 * @file tools/probe-p4b-playall.mjs
 * @description
 * 最小复现：Folia 资料库「播放全部」是否真的把 `/melo/play` 打到宿主。
 * 只验证一件事：点「播放全部」后 webview 里的 fetch 探针有没有记录到 `POST /melo/play`。
 *
 * 用法：`node tools/probe-p4b-playall.mjs`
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

const SPY = `(() => {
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

const main = async () => {
  const page = await waitForTarget((item) => item.type === "page" && !item.url.startsWith("devtools://"), 20_000, "主窗口");
  const mainCdp = new Cdp(page.webSocketDebuggerUrl);
  await mainCdp.ready;
  await mainCdp.send("Runtime.enable");

  const webview = await waitForTarget((item) => item.type === "webview" && item.url.includes("melo=library"), 30_000, "资料库 webview");
  const lib = new Cdp(webview.webSocketDebuggerUrl);
  await lib.ready;
  await lib.send("Runtime.enable");
  await sleep(1500);
  console.log("[spy]", await lib.evaluate(SPY));

  const onDetail = await lib.evaluate(`Boolean([...document.querySelectorAll("*")].find((n) => n.children.length === 0 && /^书库/.test(n.textContent || "")))`);
  if (!onDetail) {
    const opened = await lib.evaluate(`(() => {
        const nodes = [...document.querySelectorAll("*")];
        const card = nodes
            .filter((node) => node.children.length === 0 && /^\\d{6,}$/.test((node.textContent || "").trim()))
            .map((node) => node.closest("[role='button'], button, a, [class*='card'], [class*='Card']") ?? node.parentElement)
            .find(Boolean);
        card?.click();
        return Boolean(card);
    })()`);
    console.log("[open card]", opened);
    await sleep(5000);
  }

  const clicked = await lib.evaluate(`(() => {
      const nodes = [...document.querySelectorAll("*")];
      const label = nodes.find((node) => node.children.length === 0 && /播放全部/.test(node.textContent || ""));
      if (!label) return { ok: false };
      const button = label.closest("button, [role='button'], a") ?? label.parentElement;
      button.click();
      return { ok: true, tag: button.tagName, cls: button.className };
  })()`);
  console.log("[click playAll]", JSON.stringify(clicked));
  await sleep(4000);

  const log = await lib.evaluate(`window.__meloFetchLog ?? []`);
  console.log("[spy log]", JSON.stringify(log));
  const playPosts = log.filter((entry) => entry.url.includes("/melo/play"));
  console.log("[melo/play count]", playPosts.length);

  console.log("[md audio]", JSON.stringify(await mainCdp.evaluate(`(() => {
      const ad = window.ad;
      return { src: ad?.src ?? null, paused: ad?.paused ?? null, currentTime: ad?.currentTime ?? null };
  })()`)));
  console.log("[folia audio]", JSON.stringify(await lib.evaluate(`[...document.querySelectorAll("audio")].map((a) => ({ src: a.src, paused: a.paused, currentTime: a.currentTime }))`)));

  const result = await lib.send("Page.captureScreenshot", { format: "png" });
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, "p4b-playall.png"), Buffer.from(result.data, "base64"));

  mainCdp.close();
  lib.close();
  process.exit(0);
};

main().catch((error) => {
  console.error("[probe][FAILED]", error?.stack ?? error);
  process.exit(1);
});