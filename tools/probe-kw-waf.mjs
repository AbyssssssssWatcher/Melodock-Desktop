/**
 * kw 收口探测：WAF 指纹 / 官方歌单语义
 *
 * 需确认三件事：
 *   1. "The request is illegal!" 的响应头指纹（判断是哪家 WAF）
 *   2. 无 www 子域是否绕过
 *   3. 430 到底是风控还是 isOfficial===0（从 JS 源码推断，要用官方歌单验证）
 *
 * 用法：`node tools/probe-kw-waf.mjs`
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log("\n──── KW-WAF 1. 非法请求的响应头");
  const r = await fetch(
    "https://www.kuwo.cn/api/www/playlist/playListInfo?pid=2358858706&pn=1&rn=20&httpsStatus=1",
    { headers: { "User-Agent": UA, Referer: "https://www.kuwo.cn/playlist_detail/2358858706" } }
  );
  console.log(`  status=${r.status}`);
  for (const [k, v] of r.headers) {
    if (/^(server|set-cookie|x-|cf-|waf|via|content-type|cache|vary|date)/i.test(k)) {
      console.log(`    ${k} = ${String(v).slice(0, 130)}`);
    }
  }
  console.log(`  body = ${(await r.text()).slice(0, 140)}`);

  console.log("\n──── KW-WAF 2. 无 www 子域");
  await sleep(1000);
  const r2 = await fetch(
    "https://kuwo.cn/api/www/playlist/playListInfo?pid=2358858706&pn=1&rn=20&httpsStatus=1",
    { headers: { "User-Agent": UA, Referer: "https://kuwo.cn/playlist_detail/2358858706" } }
  );
  console.log(`  [${r2.status}] ${(await r2.text()).slice(0, 160)}`);

  console.log("\n──── KW-WAF 3. 官方歌单 vs 用户歌单（验证 430 语义）");
  await sleep(1000);
  const home = await fetch("https://www.kuwo.cn/playlist/index", { headers: { "User-Agent": UA } });
  const homeHtml = await home.text();
  const ids = [...new Set([...homeHtml.matchAll(/playlist_detail\/(\d{6,12})/g)].map((m) => m[1]))].slice(0, 3);
  console.log(`  [${home.status}] playlist/index ${homeHtml.length}B，捡到 id: ${ids.join(", ") || "(无)"}`);
  for (const id of ids) {
    await sleep(2000);
    const p = await fetch(`https://www.kuwo.cn/playlist_detail/${id}`, { headers: { "User-Agent": UA } });
    const h = await p.text();
    const rid = (h.match(/(^|[{,\s])rid\s*:/g) ?? []).length;
    const isOfficial = /isOfficial\s*:\s*(\d)/.exec(h)?.[1] ?? "(无)";
    const title = /<title>([^<]{0,40})<\/title>/.exec(h)?.[1] ?? "";
    console.log(`  id=${id} status=${p.status} bytes=${h.length} rid=${rid} isOfficial=${isOfficial} title=${title}`);
  }
}

main().catch((e) => {
  console.error("探测失败", e);
  process.exitCode = 1;
});
