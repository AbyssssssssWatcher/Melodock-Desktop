/**
 * kw csrf 最后一试：csrf 头是否有可能是 Hm_Iuvt_ 会话 cookie 的值
 *
 * 依据：非法响应头里只有 `server: nginx`，无 WAF 指纹 → 是应用层 csrf 校验，不是 JS 挑战。
 * 只要猜中 csrf 的来源就能解锁 /api/www/playlist/playListInfo（支持 pn/rn 翻页）。
 *
 * 用法：`node tools/probe-kw-csrf.mjs`
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PID = "2358858706";

async function call(label, headers) {
  const url = `https://www.kuwo.cn/api/www/playlist/playListInfo?pid=${PID}&pn=1&rn=20&httpsStatus=1`;
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    const ok = json?.data?.musicList;
    console.log(
      `  [${res.status}] ${label} → ${ok ? `★OK total=${json.data.total} list=${ok.length}` : text.slice(0, 100)}`
    );
    if (ok?.[0]) console.log(`      首曲: ${JSON.stringify(ok[0]).slice(0, 300)}`);
    return Boolean(ok);
  } catch (e) {
    console.log(`  [ERR] ${label} ${e.message}`);
    return false;
  }
}

async function main() {
  console.log("\n──── 取会话 cookie");
  const page = await fetch(`https://www.kuwo.cn/playlist_detail/${PID}`, { headers: { "User-Agent": UA } });
  const html = await page.text();
  const cookies = page.headers.getSetCookie?.() ?? [];
  const sess = cookies.map((c) => c.split(";")[0]);
  const sessName = sess[0]?.split("=")[0] ?? "";
  const sessValue = sess[0]?.split("=")[1] ?? "";
  console.log(`  set-cookie: ${sess.join(" | ") || "(无)"}`);
  console.log(`  命中 __NUXT__: ${html.includes("__NUXT__")} / rid 数: ${(html.match(/(^|[{,\s])rid\s*:/g) ?? []).length}`);

  console.log("\n──── csrf 组合尝试");
  const combos = [
    ["cookie 原样", { Cookie: sess.join("; ") }],
    ["csrf=会话值", { Cookie: sess.join("; "), csrf: sessValue }],
    ["kw_token=会话值 + csrf=会话值", { Cookie: `${sessName}=${sessValue}; kw_token=${sessValue}`, csrf: sessValue }],
    ["仅 kw_token=会话值", { Cookie: `kw_token=${sessValue}` }],
    ["csrf=空串", { Cookie: sess.join("; "), csrf: "" }],
    ["csrf=会话名", { Cookie: sess.join("; "), csrf: sessName }],
  ];
  let ok = false;
  for (const [label, headers] of combos) {
    if (ok) break;
    ok = await call(label, { Referer: `https://www.kuwo.cn/playlist_detail/${PID}`, ...headers });
    await sleep(1200);
  }
  console.log(`\n  结论：${ok ? "★ 解锁成功" : "全部失败 —— 无 csrf token 来源，纯 HTTP 客户端不可行"}`);
}

main().catch((e) => {
  console.error("探测失败", e);
  process.exitCode = 1;
});
