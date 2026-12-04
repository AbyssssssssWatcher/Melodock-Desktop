/**
 * kg / kw 歌单解析探测 —— 第五轮（钉死字段与失败模式）
 *
 * 第四轮定位到两处关键：
 *   kw：桌面页里 rid/artist/album/pic/duration 各出现 16 次 = 歌单总数 → 曲目在 HTML 里，
 *       但 songlist:{list:[]} 是播放器 store，键名猜错了。要拿到真实对象键名。
 *   kg：不存在的 id 返回 HTTP 200 + status=1 + data 有 total/info → 伪成功，必须看 total 是否为 0。
 *       且 42 个字段里没有 songname/singername/album_name/imgurl，要确认能否从别处补。
 *
 * 用法：`node tools/probe-kg-kw-deep4.mjs [kg|kw|all]`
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

// ─────────────────────────── KW ───────────────────────────

/** 从 HTML 里定位第一首歌对象并原样打出（括号配对） */
function extractFirstSongObject(text) {
  const idx = text.indexOf("rid:");
  if (idx < 0) return null;
  // 向前回退到对象起始 '{'
  let start = idx;
  while (start > 0 && text[start] !== "{") start -= 1;
  let depth = 0;
  let inStr = null;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (ch === "\\") i += 1;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") inStr = ch;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function countKeys(text) {
  const out = {};
  for (const k of ["rid", "artist", "album", "pic", "duration", "name", "songname", "songName", "artistid", "albumid", "albumpic"]) {
    out[k] = (text.match(new RegExp(`(^|[{,\\s])${k}\\s*:`, "g")) ?? []).length;
  }
  return out;
}

const KW_CASES = [
  { id: "2780723818", expect: 16, note: "小歌单 / 别人的" },
  { id: "2358858706", expect: 52, note: "中歌单 / 评论 999+" },
  { id: "3662072012", expect: 241, note: "大歌单 >100" },
];

async function kwPageHtml() {
  log("KW-1 桌面页 HTML 曲目提取（3 个歌单，间隔 2.5s 避免 430）");
  const results = [];
  for (const c of KW_CASES) {
    try {
      const { res, text, bytes } = await get(`https://www.kuwo.cn/playlist_detail/${c.id}`, {
        Referer: "https://www.kuwo.cn/",
      });
      const keys = countKeys(text);
      console.log(
        `  [${res.status}] ${c.id} (${c.note}) ${bytes}B → rid=${keys.rid} artist=${keys.artist} album=${keys.album} pic=${keys.pic} duration=${keys.duration} name=${keys.name} songname=${keys.songname}`
      );
      console.log(`      期望 ${c.expect} 首，抓到 rid ${keys.rid} 首 → ${keys.rid === c.expect ? "✅ 全量" : "⚠ 不一致"}`);
      results.push({ ...c, status: res.status, rid: keys.rid, bytes });
    } catch (e) {
      console.log(`  [ERR] ${c.id} ${e.message}`);
    }
    await sleep(2500);
  }
  return results;
}

async function kwSongShape() {
  log("KW-2 单曲对象的真实键名与取值（id=2358858706）");
  try {
    const { text } = await get("https://www.kuwo.cn/playlist_detail/2358858706", { Referer: "https://www.kuwo.cn/" });
    const obj = extractFirstSongObject(text);
    if (!obj) return console.log("  没抓到对象");
    console.log(`  对象 ${obj.length}B：`);
    console.log(`  ${obj.slice(0, 1100)}`);
  } catch (e) {
    console.log(`  [ERR] ${e.message}`);
  }
}

async function kwMobileHtml() {
  log("KW-3 移动端页面是否同样带曲目（更轻？）");
  try {
    const { res, text, bytes } = await get("https://m.kuwo.cn/newh5app/playlist_detail/2358858706", {
      Referer: "https://m.kuwo.cn/",
    });
    const keys = countKeys(text);
    console.log(`  [${res.status}] ${bytes}B rid=${keys.rid} artist=${keys.artist} pic=${keys.pic}（期望 52）`);
    const title = /<title>([^<]{0,50})<\/title>/.exec(text)?.[1] ?? "";
    console.log(`  title=${title}`);
  } catch (e) {
    console.log(`  [ERR] ${e.message}`);
  }
}

async function kwSecondFetch() {
  log("KW-4 同一页面连续两次请求（验 430 触发阈值）");
  for (let i = 1; i <= 3; i += 1) {
    const { res, text, bytes } = await get("https://www.kuwo.cn/playlist_detail/2780723818", {
      Referer: "https://www.kuwo.cn/",
    });
    const keys = countKeys(text);
    console.log(`  第 ${i} 次 [${res.status}] ${bytes}B rid=${keys.rid}`);
    await sleep(400);
  }
}

// ─────────────────────────── KG ───────────────────────────

async function kgPseudoSuccess() {
  log("KG-1 伪成功确认：不存在的 specialid 到底返回什么");
  for (const id of ["999999999", "9908367"]) {
    const { json } = await get(`http://mobilecdn.kugou.com/api/v3/special/song?specialid=${id}&page=1&pagesize=5&version=9108`);
    console.log(`  specialid=${id} → status=${json?.status} data.total=${json?.data?.total} data.info=${
      Array.isArray(json?.data?.info) ? `arr(${json.data.info.length})` : typeof json?.data?.info
    }`);
  }
  await sleep(400);
}

async function kgNameCoverSources() {
  log("KG-2 songname / album_name / imgurl 的候选来源");
  const hash = "7251740620390DA2939069838804D0DA";
  const albumId = "206174664";
  const candidates = [
    ["song/detail?songid（原始字节）", "http://mobilecdn.kugou.com/api/v3/song/detail?songid=1107453735"],
    ["album/info?albumid", `http://mobilecdn.kugou.com/api/v3/album/info?albumid=${albumId}&version=9108`],
    ["album/song?albumid", `http://mobilecdn.kugou.com/api/v3/album/song?albumid=${albumId}&page=1&pagesize=5&version=9108`],
    ["v5 song/info?hash", `http://mobiles.kugou.com/api/v5/song/info?hash=${hash}&version=9108`],
    ["getdata?hash（看 data 键）", `https://www.kugou.com/yy/index.php?r=play/getdata&hash=${hash}`],
  ];
  for (const [label, url] of candidates) {
    try {
      const { res, text, json, bytes } = await get(url, { Referer: "https://www.kugou.com/" });
      if (!json) {
        console.log(`  [${res.status}] ${label} ${bytes}B 非 JSON → 前 180 字符: ${text.replace(/\s+/g, " ").slice(0, 180)}`);
      } else {
        const first = json?.data?.info?.[0] ?? json?.data?.[0] ?? json?.data ?? null;
        const keyList = first && typeof first === "object" ? Object.keys(first) : [];
        console.log(`  [${res.status}] ${label} ${bytes}B keys=[${keyList.slice(0, 26).join(",")}]`);
        for (const k of ["songname", "singername", "album_name", "albumname", "imgurl", "duration", "hash", "filename"]) {
          if (first && k in first) console.log(`        ${k} = ${String(first[k]).slice(0, 80)}`);
        }
      }
    } catch (e) {
      console.log(`  [ERR] ${label} ${e.message}`);
    }
    await sleep(600);
  }
}

async function kgBigFetchTiming() {
  log("KG-3 174 首歌单一次拿全的耗时/体积（评估体感）");
  const t0 = Date.now();
  const { res, json, bytes } = await get(
    "http://mobilecdn.kugou.com/api/v3/special/song?specialid=9908367&page=1&pagesize=300&version=9108"
  );
  console.log(`  [${res.status}] ${bytes}B, ${Date.now() - t0}ms, 返回 ${json?.data?.info?.length} 首 / total ${json?.data?.total}`);
}

async function main() {
  const which = process.argv[2] ?? "all";
  if (which === "kw" || which === "all") {
    console.log(`\n${"=".repeat(72)}\n=== KW ===\n${"=".repeat(72)}`);
    await kwPageHtml();
    await kwSongShape();
    await kwMobileHtml();
    await kwSecondFetch();
  }
  if (which === "kg" || which === "all") {
    console.log(`\n${"=".repeat(72)}\n=== KG ===\n${"=".repeat(72)}`);
    await kgPseudoSuccess();
    await kgNameCoverSources();
    await kgBigFetchTiming();
  }
}

main().catch((e) => {
  console.error("探测失败", e);
  process.exitCode = 1;
});
