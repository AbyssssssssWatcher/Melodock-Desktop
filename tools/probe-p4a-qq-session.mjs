/**
 * @file tools/probe-p4a-qq-session.mjs
 * @description
 * P4-a 真机验收探针：
 * 1. 读主窗口首页文本（四区是否有真实 QQ 数据）；
 * 2. 打 `/melo/provider/*` 统计条数（登录后应拿到**账号**收藏/日推/FM）；
 * 3. `--logout`：通过渲染层调 `@shared/platform-auth.logout("tx")`，再复核四区回落 + 401；
 * 4. `--restore` 不在本脚本（凭证备份/恢复走文件复制，见回报）。
 *
 * 用法（应用需 `MELODOCK_DEBUG_PORT=9222` 启动）：
 * `node tools/probe-p4a-qq-session.mjs`、`node tools/probe-p4a-qq-session.mjs --logout`
 */

import process from "node:process";

const CDP_PORT = process.env.CDP_PORT ?? "9222";
const FOLIA_PORT = process.env.FOLIA_PORT ?? "9863";
const ACTIONS = ["playlists", "albums", "daily", "personalFm", "recommendedPlaylists", "explore"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 连主窗口 */
async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  const page = list.find((item) => item.type === "page");
  if (!page) {
    throw new Error("找不到主窗口 target");
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let id = 1;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const entry = message.id && pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message));
    else entry.resolve(message.result);
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const next = id++;
      pending.set(next, { resolve, reject });
      ws.send(JSON.stringify({ id: next, method, params }));
    });
  await send("Runtime.enable");
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
  };
  return { evaluate, close: () => ws.close(), url: page.url };
}

/** 首页四区文本 */
async function readHome(evaluate) {
  return evaluate(
    `(() => {
        const text = (document.body.innerText || "").replace(/\\s+/g, " ").trim();
        return { hash: location.hash, length: text.length, sample: text.slice(0, 700) };
    })()`,
  );
}

/** provider 条数 */
async function readProviderCounts() {
  const counts = {};
  for (const action of ACTIONS) {
    try {
      const response = await fetch(`http://127.0.0.1:${FOLIA_PORT}/melo/provider/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ limit: 20, offset: 0 }),
      });
      const body = await response.json();
      if (Array.isArray(body)) {
        counts[action] = { status: response.status, items: body.length, firstId: body[0]?.id };
      } else if (Array.isArray(body?.items)) {
        counts[action] = { status: response.status, items: body.items.length, firstId: body.items[0]?.id };
      } else if (Array.isArray(body?.sections)) {
        counts[action] = { status: response.status, sections: body.sections.map((section) => section.items?.length ?? 0) };
      } else {
        counts[action] = { status: response.status, shape: Object.keys(body ?? {}) };
      }
    } catch (error) {
      counts[action] = { error: String(error) };
    }
  }
  return counts;
}

const main = async () => {
  const cdp = await connect();
  console.log(`[cdp] ${cdp.url}`);

  // 应用可能恢复在 Folia 模式里：先退出，否则首页四区根本不在 DOM 里
  const inFolia = await cdp.evaluate(`Boolean(document.querySelector(".folia-mode"))`);
  if (inFolia) {
    await cdp.evaluate(`(() => { document.querySelector(".folia-mode--exit")?.click(); return true; })()`);
    await sleep(2500);
    await cdp.evaluate(`(() => { location.hash = "#/main/home"; return location.hash; })()`);
    await sleep(1500);
  }

  const before = await readHome(cdp.evaluate);
  console.log("[home]", JSON.stringify(before, null, 1));
  console.log("[provider]", JSON.stringify(await readProviderCounts(), null, 1));

  if (process.argv.includes("--logout")) {
    console.log("[step] 通过渲染层登出 tx …");
    const result = await cdp.evaluate(
      `window["@shared/platform-auth"].logout("tx").then((account) => ({ status: account?.status ?? null }))`,
    );
    console.log("[logout]", JSON.stringify(result));
    await sleep(4000);

    const after = await readHome(cdp.evaluate);
    console.log("[home after logout]", JSON.stringify(after, null, 1));
    console.log("[provider after logout]", JSON.stringify(await readProviderCounts(), null, 1));
  }

  cdp.close();
  process.exit(0);
};

main().catch((error) => {
  console.error("[probe][FAILED]", error?.stack ?? error);
  process.exit(1);
});