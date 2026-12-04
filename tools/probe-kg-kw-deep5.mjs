/**
 * kg / kw 歌单解析探测 —— 第六轮（最后两处）
 *
 * 只剩两件事：
 *   KG：`remark` 是否稳定等于专辑名（只验过 1 首）；174 首歌单里 distinct album_id 有多少
 *       （决定封面要打多少次 album/info）；imgurl 的 {size} 占位符支持哪些值。
 *   KW：桌面页只 SSR 前 20 首 → 第 21 首起必须走 XHR。要从页面 JS bundle 里挖出真实 API 路径，
 *       并验证带上 WAF cookie 能否通过 csrf 校验。
 *
 * 用法：`node tools/probe-kg-kw-deep5.mjs [kg|kw|all]`
 * 只探测、不实现；不引入依赖。
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, headers = {}) {
  const res = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: AbortSignal.timeout(20000) });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString("utf8");
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { res, text, json, bytes: buf.length };
}

function log(t) {
  console.log(`\n──── ${t}`);
}

// ─────────────────────────── KG ───────────────────────────

const KG_BIG = "9908367"; // 174 首

async function kgVerifyRemark() {
  log("KG-1 验证 remark === 专辑名（取 6 首，逐首比对 album/info.albumname）");
  const { json } = await get(
    `http://mobilecdn.kugou.com/api/v3/special/song?specialid=${KG_BIG}&page=1&pagesize=6&version=9108`
  );
  const list = json?.data?.info ?? [];
  let same = 0;
  for (const s of list) {
    const { json: info } = await get(
      `http://mobilecdn.kugou.com/api/v3/album/info?albumid=${s.album_id}&version=9108`
    );
    const albumname = info?.data?.albumname ?? "(取不到)";
    const match = String(s.remark) === String(albumname);
    if (match) same += 1;
    console.log(
      `  ${match ? "✅" : "❌"} remark="${s.remark}" vs albumname="${albumname}"  |  filename="${s.filename}"`
    );
    await sleep(450);
  }
  console.log(`  一致 ${same}/${list.length}`);
}

async function kgDistinctAlbums() {
  log(`KG-2 174 首歌单里 distinct album_id 数量（= 封面要打几次）`);
  const { json } = await get(
    `http://mobilecdn.kugou.com/api/v3/special/song?specialid=${KG_BIG}&page=1&pagesize=300&version=9108`
  );
  const list = json?.data?.info ?? [];
  const albums = new Set(list.map((s) => s.album_id));
  const hashes = new Set(list.map((s) => s.hash));
  console.log(`  歌曲 ${list.length} 首 → distinct album_id ${albums.size} 个，distinct hash ${hashes.size} 个`);
  // 同一专辑重复度
  const counter = {};
  for (const s of list) counter[s.album_id] = (counter[s.album_id] ?? 0) + 1;
  const top = Object.entries(counter).sort((a, b) => b[1] - a[1]).slice(0, 3);
  console.log(`  同专辑最多: ${top.map(([a, c]) => `album ${a} × ${c}`).join(", ")}`);
  // 有 album_id = 0 的吗（说明取不到封面）
  console.log(`  album_id=0 的歌曲数: ${list.filter((s) => !s.album_id || s.album_id === "0").length}`);
}

async function kgCoverSize() {
  log("KG-3 album/info 的 imgurl {size} 占位符支持值");
  const { json } = await get(`http://mobilecdn.kugou.com/api/v3/album/info?albumid=206174664&version=9108`);
  const imgurl = json?.data?.imgurl ?? "";
  console.log(`  原始 imgurl = ${imgurl}`);
  for (const size of ["100", "240", "480", "800"]) {
    const url = imgurl.replace("{size}", size);
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(12000) });
      console.log(`    size=${size} → [${res.status}] ${res.headers.get("content-type")} ${res.headers.get("content-length")}B`);
    } catch (e) {
      console.log(`    size=${size} → ERR ${e.name}`);
    }
    await sleep(400);
  }
}

// ─────────────────────────── KW ───────────────────────────

const KW_MID = "2358858706"; // 52 首，SSR 只给 20

/** 从 HTML 抓 script src */
function scriptSrcs(text) {
  const out = new Set();
  for (const m of text.matchAll(/<script[^>]+src="([^"]+)"/g)) out.add(m[1]);
  return [...out];
}

async function kwFindApi() {
  log("KW-1 从页面 JS bundle 里挖歌单接口路径");
  const { text } = await get(`https://www.kuwo.cn/playlist_detail/${KW_MID}`, { Referer: "https://www.kuwo.cn/" });
  const srcs = scriptSrcs(text);
  console.log(`  script 数 ${srcs.length}: ${srcs.map((s) => s.split("/").pop()).join(", ")}`);
  await sleep(1200);
  const patterns = new Set();
  for (const src of srcs.slice(0, 8)) {
    const abs = src.startsWith("http") ? src : `https://www.kuwo.cn${src.startsWith("/") ? "" : "/"}${src}`;
    try {
      const { res, text: js, bytes } = await get(abs);
      if (res.status !== 200) {
        console.log(`  [${res.status}] ${abs.slice(0, 80)}`);
        continue;
      }
      const hits = new Set();
      for (const m of js.matchAll(/["'`](\/?(?:api\/)?(?:www|wapi|mobile)\/[a-zA-Z0-9/_.-]{3,60})["'`]/g)) hits.add(m[1]);
      for (const h of hits) patterns.add(h);
      console.log(`  [${res.status}] ${abs.split("/").pop()} ${bytes}B → 命中 ${hits.size} 条 API 路径`);
    } catch (e) {
      console.log(`  [ERR] ${abs.slice(0, 60)} ${e.message}`);
    }
    await sleep(900);
  }
  const list = [...patterns].filter((p) => /playlist|playList|sheet/i.test(p));
  console.log(`  ★ 歌单相关路径: ${list.slice(0, 20).join(" | ") || "(无)"}`);
  console.log(`  全部 API 路径样本: ${[...patterns].slice(0, 25).join(" | ")}`);
}

async function kwCsrfWithWafCookie() {
  log("KW-2 带上 WAF cookie (Hm_Iuvt_...) 再调 www api");
  const page = await get(`https://www.kuwo.cn/playlist_detail/${KW_MID}`, { Referer: "https://www.kuwo.cn/" });
  const cookies = page.res.headers.getSetCookie?.() ?? [];
  const cookieHeader = cookies.map((c) => c.split(";")[0]).join("; ");
  console.log(`  set-cookie: ${cookieHeader || "(无)"}`);
  // 页面里有没有 csrf / token
  for (const re of [/csrf[A-Za-z_]*\s*[:=]\s*["']?([A-Za-z0-9]{6,40})/i, /kw_token\s*[:=]\s*["']?([A-Za-z0-9]{6,40})/i]) {
    const m = re.exec(page.text);
    console.log(`  页面内 ${re.source.slice(0, 12)}… → ${m ? m[1].slice(0, 20) : "(无)"}`);
  }
  await sleep(1500);
  const api = `https://www.kuwo.cn/api/www/playlist/playListInfo?pid=${KW_MID}&pn=1&rn=100&httpsStatus=1`;
  for (const [label, extra] of [
    ["WAF cookie", { Cookie: cookieHeader }],
    ["WAF cookie + 随机 csrf", { Cookie: cookieHeader, csrf: "ABCDEFGHIJK" }],
    ["WAF cookie + kw_token=随机", { Cookie: `${cookieHeader}; kw_token=ABCDEFGHIJK`, csrf: "ABCDEFGHIJK" }],
  ]) {
    try {
      const { res, text, json, bytes } = await get(api, { Referer: `https://www.kuwo.cn/playlist_detail/${KW_MID}`, ...extra });
      console.log(
        `  [${res.status}] ${label} ${bytes}B → ${
          json ? `success=${json.success} msg=${json.message ?? json.msg ?? ""} data=${json.data ? Object.keys(json.data).join(",") : "null"}` : text.slice(0, 120)
        }`
      );
      if (json?.data?.musicList) {
        const ml = json.data.musicList;
        console.log(`      ★ total=${json.data.total} musicList=${ml.length}`);
        if (ml[0]) console.log(`      首曲: ${JSON.stringify(ml[0]).slice(0, 400)}`);
      }
    } catch (e) {
      console.log(`  [ERR] ${label} ${e.message}`);
    }
    await sleep(1200);
  }
}

async function kwPageWithPn() {
  log("KW-3 页面加 pn 参数能否 SSR 更多（?pn=2）");
  for (const q of ["", "?pn=2", "?page=2"]) {
    try {
      const { res, text, bytes } = await get(`https://www.kuwo.cn/playlist_detail/${KW_MID}${q}`, {
        Referer: "https://www.kuwo.cn/",
      });
      const ridCount = (text.match(/(^|[{,\s])rid\s*:/g) ?? []).length;
      console.log(`  [${res.status}] "${q || "(无参数)"}" ${bytes}B rid=${ridCount}`);
    } catch (e) {
      console.log(`  [ERR] "${q}" ${e.message}`);
    }
    await sleep(2000);
  }
}

async function kwSsrCap() {
  log("KW-4 SSR 上限确认：241 首的歌单给几首（等 3s 再请求，避开 430）");
  await sleep(3000);
  try {
    const { res, text, bytes } = await get("https://www.kuwo.cn/playlist_detail/3662072012", {
      Referer: "https://www.kuwo.cn/",
    });
    const ridCount = (text.match(/(^|[{,\s])rid\s*:/g) ?? []).length;
    const totalInText = /total\s*:\s*(\d+)/.exec(text)?.[1] ?? "(无)";
    console.log(`  [${res.status}] ${bytes}B rid=${ridCount} 页面内 total=${totalInText}`);
  } catch (e) {
    console.log(`  [ERR] ${e.message}`);
  }
}

async function main() {
  const which = process.argv[2] ?? "all";
  if (which === "kg" || which === "all") {
    console.log(`\n${"=".repeat(72)}\n=== KG ===\n${"=".repeat(72)}`);
    await kgVerifyRemark();
    await kgDistinctAlbums();
    await kgCoverSize();
  }
  if (which === "kw" || which === "all") {
    console.log(`\n${"=".repeat(72)}\n=== KW ===\n${"=".repeat(72)}`);
    await kwFindApi();
    await kwCsrfWithWafCookie();
    await kwPageWithPn();
    await kwSsrCap();
  }
}

main().catch((e) => {
  console.error("探测失败", e);
  process.exitCode = 1;
});
