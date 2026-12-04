/**
 * kw 歌单接口最后一击
 *
 * 已知：桌面页只 SSR 前 20 首；页面 JS 自己调的也是 /api/www/playlist/playListInfo；
 *       该接口要 csrf，而站点只发 WAF cookie（Hm_Iuvt_...），随机 kw_token 过不去。
 *
 * 还剩这些没试：
 *   1. 移动端各种路径变体
 *   2. 老网关 mobi.kuwo.cn/mobi.s 是否还活着（DES 加密，先看错误形态）
 *   3. 浏览器完整指纹头 + www api
 *   4. SSR 是否恰好卡在第 20 首（确认是硬上限而非巧合）
 *
 * 用法：`node tools/probe-kw-fallback.mjs`
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const KW_ID = "2358858706"; // 52 首

async function probe(label, url, headers = {}) {
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: AbortSignal.timeout(20000) });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    const brief = json
      ? `keys=[${Object.keys(json).join(",")}] success=${json.success} code=${json.code} msg=${json.msg ?? json.message ?? ""}`
      : `非 JSON ${text.length}B: ${text.replace(/\s+/g, " ").slice(0, 130)}`;
    console.log(`  [${res.status}] ${label}\n        ${brief}`);
    if (json?.data) {
      const d = json.data;
      const listLen = Array.isArray(d.musicList) ? d.musicList.length : Array.isArray(d.list) ? d.list.length : "?";
      console.log(`        data.keys=[${Object.keys(d).join(",")}] total=${d.total} list=${listLen}`);
    }
    return { res, text, json };
  } catch (e) {
    console.log(`  [ERR] ${label} ${e.name}: ${e.message}`);
    return null;
  }
}

async function main() {
  console.log("\n──── KW-A 移动端路径变体");
  const mobile = [
    ["v1 playlist", `https://m.kuwo.cn/newh5app/api/mobile/v1/playlist/${KW_ID}`],
    ["v1 playlist/detail", `https://m.kuwo.cn/newh5app/api/mobile/v1/playlist/detail/${KW_ID}`],
    ["v1 playlist/info", `https://m.kuwo.cn/newh5app/api/mobile/v1/playlist/info?pid=${KW_ID}`],
    ["v2 playlistInfo", `https://m.kuwo.cn/newh5app/api/mobile/v2/playlistInfo?pid=${KW_ID}`],
    ["api/mobile/v1", `https://m.kuwo.cn/api/mobile/v1/playlist/${KW_ID}`],
    ["www api/mobile", `https://www.kuwo.cn/api/mobile/v1/playlist/detail?pid=${KW_ID}`],
  ];
  for (const [label, url] of mobile) {
    await probe(label, url, { Referer: `https://m.kuwo.cn/newh5app/playlist_detail/${KW_ID}` });
    await sleep(700);
  }

  console.log("\n──── KW-B 老网关 mobi.kuwo.cn 是否存活");
  await probe("mobi.s f=kuwo 空 q", "http://mobi.kuwo.cn/mobi.s?f=kuwo&q=", { Referer: "http://mobi.kuwo.cn/" });
  await sleep(700);
  await probe("mobi.s f=web 缺参", "http://mobi.kuwo.cn/mobi.s?f=web&source=kwplayer_ar_5.1.0.0_B_jiakong_vh.apk", {
    Referer: "http://mobi.kuwo.cn/",
  });
  await sleep(700);

  console.log("\n──── KW-C 浏览器完整指纹头 + www api");
  await probe(
    "www api 全指纹",
    `https://www.kuwo.cn/api/www/playlist/playListInfo?pid=${KW_ID}&pn=1&rn=100&httpsStatus=1`,
    {
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "zh-CN,zh;q=0.9",
      Origin: "https://www.kuwo.cn",
      Referer: `https://www.kuwo.cn/playlist_detail/${KW_ID}`,
      "sec-ch-ua": '"Chromium";v="120", "Google Chrome";v="120", "Not-A.Brand";v="99"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"Windows"',
      "Sec-Fetch-Dest": "empty",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Site": "same-origin",
      csrf: "ABCDEFGHIJK",
      Cookie: "kw_token=ABCDEFGHIJK",
    }
  );

  console.log("\n──── KW-D SSR 是否恰好卡在第 20 首");
  await sleep(2500);
  const page = await fetch(`https://www.kuwo.cn/playlist_detail/${KW_ID}`, {
    headers: { "User-Agent": UA, Referer: "https://www.kuwo.cn/" },
    signal: AbortSignal.timeout(20000),
  });
  const html = await page.text();
  const total = /total\s*:\s*(\d+)/.exec(html)?.[1] ?? "(无)";
  const ridIdx = [...html.matchAll(/(?:^|[{,\s])rid\s*:/g)].map((m) => m.index);
  // 取第 20 首对象附近的歌名，确认是"前 20"还是"随机 20"
  const names = [...html.matchAll(/name\s*:\s*"([^"]{1,40})"/g)].map((m) => m[1]);
  console.log(`  [${page.status}] ${html.length}B 页面内 total=${total} rid 出现 ${ridIdx.length} 次`);
  console.log(`  页面里的 name 值样本: ${names.slice(0, 24).join(" / ")}`);
}

main().catch((e) => {
  console.error("探测失败", e);
  process.exitCode = 1;
});
