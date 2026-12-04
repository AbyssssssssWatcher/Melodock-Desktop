/**
 * kg / kw 歌单解析探测 —— 第四轮（收口）
 *
 * 遗留问题：
 *   kg：42 个字段里没有 songname/singername/album_name/imgurl，只有 filename="歌手 - 歌名"。
 *       必须找到「批量补全」接口，否则 174 首要打 174 次。
 *   kg：风控/失效行为（不存在的 id、连续请求）。
 *   kw：__NUXT__ 是参数压缩 IIFE（songlist 指向形参），到底能不能不 eval 拿到曲目；
 *       kw_token 是否可用「本地随机 11 位 + csrf 头」这一经典套路拿到数据。
 *
 * 用法：`node tools/probe-kg-kw-deep3.mjs [kg|kw|all]`
 * 只探测、不实现；不引入依赖。
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, headers = {}) {
  const res = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { res, text, json };
}

function log(t) {
  console.log(`\n──── ${t}`);
}

function shape(v, maxKeys = 40) {
  if (v === null) return "null";
  if (Array.isArray(v)) return `arr(${v.length})${v.length ? ` → ${shape(v[0], maxKeys)}` : ""}`;
  if (typeof v === "object") {
    const keys = Object.keys(v);
    return `{ ${keys.slice(0, maxKeys).map((k) => `${k}`).join(", ")}${keys.length > maxKeys ? " …" : ""} }`;
  }
  return `${typeof v}=${String(v).slice(0, 40)}`;
}

// ─────────────────────────── KG ───────────────────────────

const KG_ID = "9908367"; // 174 首
const KG_AUDIO_IDS = ["1107453735", "1353052", "228908"];

async function kgBatchDetail() {
  log("KG-1 批量补全 songname/singername/album_name/imgurl");
  const variants = [
    {
      name: "song/detail?songid=a,b,c",
      url: `http://mobilecdn.kugou.com/api/v3/song/detail?songid=${KG_AUDIO_IDS.join(",")}`,
    },
    {
      name: "song/detail?album_audio_id=a,b,c",
      url: `http://mobilecdn.kugou.com/api/v3/song/detail?album_audio_id=${KG_AUDIO_IDS.join(",")}`,
    },
    {
      name: "song/detail?hash=H1,H2 (无)",
      url: `http://mobilecdn.kugou.com/api/v3/song/detail?songid=${KG_AUDIO_IDS[0]}`,
    },
  ];
  for (const v of variants) {
    try {
      const { res, json } = await get(v.url);
      console.log(`  [${res.status}] ${v.name}`);
      if (!json) {
        console.log(`      非 JSON`);
      } else {
        console.log(`      顶层: ${shape(json)}`);
        const first = json?.data?.info?.[0] ?? json?.data?.[0];
        if (first) {
          console.log(`      首条字段: ${shape(first)}`);
          for (const k of ["songname", "singername", "album_name", "albumname", "imgurl", "duration", "hash", "filename", "songid"]) {
            if (k in first) console.log(`        ${k} = ${String(first[k]).slice(0, 70)}`);
          }
        } else {
          console.log(`      data 结构: ${JSON.stringify(json).slice(0, 260)}`);
        }
      }
    } catch (e) {
      console.log(`  [ERR] ${v.name} ${e.message}`);
    }
    await sleep(500);
  }
}

async function kgGetData(hash) {
  log(`KG-2 单曲 getdata（确认专辑名/封面来源）hash=${hash}`);
  for (const url of [
    `https://www.kugou.com/yy/index.php?r=play/getdata&hash=${hash}`,
    `https://wwwapi.kugou.com/yy/index.php?r=play/getdata&hash=${hash}`,
  ]) {
    try {
      const { res, json } = await get(url, { Referer: "https://www.kugou.com/" });
      console.log(`  [${res.status}] ${url.slice(0, 70)} ${json ? "" : "(非 JSON)"}`);
      if (json) {
        const d = json.data ?? {};
        console.log(`      顶层: ${shape(json)}`);
        console.log(`      data.album_name=${d.album_name} / img=${String(d.img ?? "").slice(0, 70)}`);
        console.log(`      data.audio_name=${d.audio_name} / author_name=${d.author_name}`);
      }
    } catch (e) {
      console.log(`  [ERR] ${e.message}`);
    }
    await sleep(500);
  }
}

async function kgFailModes() {
  log("KG-3 失败模式：不存在的 id / 空 id / 私有歌单");
  for (const [label, url] of [
    ["不存在 id 999999999", "http://mobilecdn.kugou.com/api/v3/special/song?specialid=999999999&page=1&pagesize=100&version=9108"],
    ["不存在的 info", "http://mobilecdn.kugou.com/api/v3/special/info?specialid=999999999&version=9108"],
    ["id=0", "http://mobilecdn.kugou.com/api/v3/special/song?specialid=0&page=1&pagesize=100&version=9108"],
    ["缺 specialid", "http://mobilecdn.kugou.com/api/v3/special/song?page=1&pagesize=100&version=9108"],
    ["超大 page", "http://mobilecdn.kugou.com/api/v3/special/song?specialid=9908367&page=99&pagesize=100&version=9108"],
  ]) {
    try {
      const { res, json, text } = await get(url);
      console.log(
        `  [${res.status}] ${label} → ${json ? `status=${json.status} errcode=${json.errcode} error="${json.error}" data=${json.data ? shape(json.data) : "null"}` : `非 JSON ${text.slice(0, 120)}`}`
      );
    } catch (e) {
      console.log(`  [ERR] ${label} ${e.message}`);
    }
    await sleep(450);
  }
}

async function kgBurst() {
  log("KG-4 连续 10 次快速请求（验风控阈值）");
  const codes = [];
  for (let i = 0; i < 10; i += 1) {
    try {
      const res = await fetch(
        `http://mobilecdn.kugou.com/api/v3/special/song?specialid=${KG_ID}&page=1&pagesize=20&version=9108`,
        { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(10000) }
      );
      const j = await res.json().catch(() => null);
      codes.push(j ? `${res.status}:${j.status}` : `${res.status}:bad`);
    } catch (e) {
      codes.push(`ERR:${e.name}`);
    }
  }
  console.log(`  ${codes.join(" ")}`);
}

// ─────────────────────────── KW ───────────────────────────

const KW_ID = "2780723818"; // 16 首

async function kwNuxtDump() {
  log(`KW-1 __NUXT__ 里 songlist 附近的原文（id=${KW_ID}）`);
  try {
    const { res, text } = await get(`https://www.kuwo.cn/playlist_detail/${KW_ID}`, { Referer: "https://www.kuwo.cn/" });
    console.log(`  [${res.status}] ${text.length}B`);
    const idx = text.indexOf("songlist");
    if (idx >= 0) console.log(`  songlist @${idx}: ${text.slice(Math.max(0, idx - 200), idx + 400).replace(/\s+/g, " ")}`);
    // 找形参绑定：IIFE 结尾 )(arg1,arg2,...) 里应有超长数组
    const tail = text.lastIndexOf(")(");
    console.log(`  IIFE 参数段 @${tail}，长度 ${text.length - tail}`);
    const argSeg = text.slice(tail);
    const arrs = [...argSeg.matchAll(/\[\{[^[\]]{80,}?\}\]/g)].slice(0, 2);
    console.log(`  参数段里的大数组（含对象）数量: ${arrs.length}`);
    if (arrs[0]) console.log(`  首个大数组前 500 字符: ${arrs[0][0].slice(0, 500).replace(/\s+/g, " ")}`);
    // 统计像歌曲对象的键
    for (const k of ["rid", "songName", "artist", "album", "pic", "duration"]) {
      const c = (text.match(new RegExp(`\\b${k}\\s*:`, "g")) ?? []).length;
      console.log(`    键 ${k}: ${c} 次`);
    }
  } catch (e) {
    console.log(`  [ERR] ${e.message}`);
  }
}

async function kwCsrfTrick() {
  log("KW-2 经典套路：本地随机 kw_token + csrf 头，能否绕过 csrf 校验");
  const token = "ABCDEFGHIJK"; // 11 位随机形态
  const url = `https://www.kuwo.cn/api/www/playlist/playListInfo?pid=${KW_ID}&pn=1&rn=100&httpsStatus=1`;
  for (const [label, headers] of [
    ["仅 csrf 头", { Referer: `https://www.kuwo.cn/playlist_detail/${KW_ID}`, csrf: token }],
    ["csrf + kw_token cookie", { Referer: `https://www.kuwo.cn/playlist_detail/${KW_ID}`, csrf: token, Cookie: `kw_token=${token}` }],
    ["csrf-token 头 + cookie", { Referer: `https://www.kuwo.cn/playlist_detail/${KW_ID}`, "csrf-token": token, Cookie: `kw_token=${token}` }],
  ]) {
    try {
      const { res, text, json } = await get(url, headers);
      console.log(
        `  [${res.status}] ${label} → ${json ? `success=${json.success} code=${json.code} msg=${json.msg ?? json.message ?? ""} data=${json.data ? shape(json.data) : "null"}` : `非 JSON ${text.slice(0, 160)}`}`
      );
      if (json?.data) {
        const d = json.data;
        console.log(`      total=${d.total} musicList=${Array.isArray(d.musicList) ? d.musicList.length : "?"}`);
        const first = d.musicList?.[0];
        if (first) console.log(`      首曲字段: ${shape(first)}`);
      }
    } catch (e) {
      console.log(`  [ERR] ${label} ${e.message}`);
    }
    await sleep(800);
  }
}

async function kwAltEndpoints() {
  log("KW-3 其他候选端点");
  const candidates = [
    `https://m.kuwo.cn/newh5app/api/mobile/v2/playlist/${KW_ID}`,
    `https://m.kuwo.cn/newh5app/api/mobile/v1/playlistInfo?pid=${KW_ID}`,
    `https://www.kuwo.cn/api/mobile/v1/playlist/${KW_ID}`,
    `https://www.kuwo.cn/api/www/playlist/playListInfo?pid=${KW_ID}&pn=1&rn=100&httpsStatus=1&reqId=x`,
    `http://www.kuwo.cn/api/www/playlist/playListInfo?pid=${KW_ID}&pn=1&rn=100&httpsStatus=1`,
  ];
  for (const url of candidates) {
    try {
      const { res, text, json } = await get(url, { Referer: `https://www.kuwo.cn/playlist_detail/${KW_ID}` });
      const brief = json
        ? `success=${json.success} code=${json.code} msg=${json.msg ?? json.message ?? ""} keys=${Object.keys(json).join(",")}`
        : `非 JSON: ${text.replace(/\s+/g, " ").slice(0, 140)}`;
      console.log(`  [${res.status}] ${url.slice(0, 78)} → ${brief}`);
    } catch (e) {
      console.log(`  [ERR] ${url.slice(0, 60)} ${e.message}`);
    }
    await sleep(800);
  }
}

async function kwFailModes() {
  log("KW-4 失败模式：不存在的歌单 id");
  for (const id of ["999999999999", "0"]) {
    try {
      const { res, text } = await get(`https://www.kuwo.cn/playlist_detail/${id}`, { Referer: "https://www.kuwo.cn/" });
      const title = /<title>([^<]{0,60})<\/title>/.exec(text)?.[1] ?? "";
      console.log(`  [${res.status}] id=${id} len=${text.length} title=${title}`);
    } catch (e) {
      console.log(`  [ERR] id=${id} ${e.message}`);
    }
    await sleep(700);
  }
}

async function main() {
  const which = process.argv[2] ?? "all";
  if (which === "kg" || which === "all") {
    console.log(`\n${"=".repeat(72)}\n=== KG ===\n${"=".repeat(72)}`);
    await kgBatchDetail();
    await kgGetData("7251740620390DA2939069838804D0DA");
    await kgFailModes();
    await kgBurst();
  }
  if (which === "kw" || which === "all") {
    console.log(`\n${"=".repeat(72)}\n=== KW ===\n${"=".repeat(72)}`);
    await kwNuxtDump();
    await kwCsrfTrick();
    await kwAltEndpoints();
    await kwFailModes();
  }
}

main().catch((e) => {
  console.error("探测失败", e);
  process.exitCode = 1;
});
