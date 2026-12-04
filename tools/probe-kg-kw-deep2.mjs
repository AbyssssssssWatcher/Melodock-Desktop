/**
 * kg / kw 歌单解析探测 —— 第三轮（补齐三处空白）
 *
 * 前两轮留下的问题：
 *   A. kg 有没有 >100 首的歌单？pagesize=1000 是被 clamp 还是真不受限？（第二轮样本只有 83 首，测不出来）
 *   B. kg 一首歌的完整 42 个字段（第二轮只打了前 24 个，缺 songname/singername 之类要确认）
 *   C. kw 的 window.__NUXT__ 是 minified JS，键名不带引号（`songlist:[` 而非 `"songlist": [`）；
 *      且 3662072012 触发 430 风控 —— 桌面页到底能不能拿到完整曲目？
 *   D. kw nplserver 的 pn/rn 语义（pn=0 返回空、pn=1 只回 1 首，rn=100 没生效？）
 *
 * 用法：`node tools/probe-kg-kw-deep2.mjs [kg|kw|all]`
 * 只探测、不实现；不引入依赖。所有请求串行 + 间隔 600ms，避免自造风控。
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, headers = {}, redirect = "follow") {
  const res = await fetch(url, { headers: { "User-Agent": UA, ...headers }, redirect, signal: AbortSignal.timeout(15000) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { res, text, json };
}

function log(title, extra) {
  console.log(`\n──── ${title}${extra ? `\n     ${extra}` : ""}`);
}

// ─────────────────────────── KG ───────────────────────────

async function kgFindBigPlaylist() {
  log("KG-1 找 >100 首的歌单：从精选集列表页抓 id，再逐个查 songcount");
  const ids = new Set();
  for (const url of ["https://www.kugou.com/yy/html/special.html", "https://www.kugou.com/"]) {
    try {
      const { res, text } = await get(url, { Referer: "https://www.kugou.com/" });
      for (const m of text.matchAll(/special\/single\/(\d{4,9})\.html/g)) ids.add(m[1]);
      for (const m of text.matchAll(/specialid["':=\s]+(\d{4,9})/g)) ids.add(m[1]);
      console.log(`  [${res.status}] ${url} → 累计 ${ids.size} 个候选 id`);
    } catch (e) {
      console.log(`  [ERR] ${url} ${e.message}`);
    }
    await sleep(600);
  }
  if (ids.size === 0) {
    console.log("  ⚠ 列表页没抓到 id，改用已知 id 加一批常见区间样本");
    for (const id of ["710023", "1000000", "2000000", "3000000", "4000000", "5000000"]) ids.add(id);
  }
  // 逐个查 songcount，找出 >100 的
  const big = [];
  for (const id of [...ids].slice(0, 30)) {
    try {
      const { res, json } = await get(`http://mobilecdn.kugou.com/api/v3/special/info?specialid=${id}&version=9108`);
      const c = json?.data?.songcount;
      if (typeof c === "number") {
        console.log(`  [${res.status}] ${id} songcount=${c} name=${json.data.specialname ?? "?"}`);
        if (c > 100) big.push({ id, count: c });
      }
    } catch (e) {
      console.log(`  [ERR] ${id} ${e.message}`);
    }
    await sleep(350);
  }
  console.log(`  候选 >100 首: ${big.map((b) => `${b.id}(${b.count})`).join(", ") || "(无)"}`);
  return big;
}

async function kgPagesizeClamp(bigId) {
  if (!bigId) return log("KG-2 跳过（无 >100 首样本）");
  log(`KG-2 pagesize 上限：对 ${bigId} 分别用 pagesize=100 / 300 / 1000`);
  for (const ps of [100, 300, 1000]) {
    try {
      const { res, json } = await get(
        `http://mobilecdn.kugou.com/api/v3/special/song?specialid=${bigId}&page=1&pagesize=${ps}&version=9108`
      );
      const list = json?.data?.info ?? [];
      console.log(`  [${res.status}] pagesize=${ps} → 实回 ${list.length} 首（total=${json?.data?.total}）`);
    } catch (e) {
      console.log(`  [ERR] pagesize=${ps} ${e.message}`);
    }
    await sleep(400);
  }
}

async function kgFullSongFields(id) {
  log(`KG-3 一首歌的完整字段（specialid=${id} 第一首）`);
  try {
    const { json } = await get(`http://mobilecdn.kugou.com/api/v3/special/song?specialid=${id}&page=1&pagesize=1&version=9108`);
    const song = json?.data?.info?.[0];
    if (!song) return console.log("  没拿到歌曲");
    console.log(`  共 ${Object.keys(song).length} 个键：`);
    for (const [k, v] of Object.entries(song)) {
      const shown =
        v && typeof v === "object" ? JSON.stringify(v).slice(0, 110) : String(v).replace(/\s+/g, " ").slice(0, 90);
      console.log(`    ${k.padEnd(22)} = ${shown}`);
    }
  } catch (e) {
    console.log(`  [ERR] ${e.message}`);
  }
}

// ─────────────────────────── KW ───────────────────────────

/** 从 minified __NUXT__ 里按无引号键名提取数组长度 */
function extractNuxtArray(text, key) {
  const re = new RegExp(`${key}\\s*:\\s*\\[`, "g");
  const m = re.exec(text);
  if (!m) return null;
  const start = m.index + m[0].length - 1;
  // 括号配对扫描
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
    else if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

async function kwNuxt(id) {
  log(`KW-1 桌面页 window.__NUXT__ 里能否提到 songlist（id=${id}）`);
  try {
    const { res, text } = await get(`https://www.kuwo.cn/playlist_detail/${id}`, { Referer: "https://www.kuwo.cn/" });
    console.log(`  [${res.status}] ${text.length}B`);
    if (res.status !== 200) {
      console.log(`  原文片段: ${text.replace(/\s+/g, " ").slice(0, 300)}`);
      return;
    }
    for (const key of ["songlist", "musiclist", "total", "playlist"]) {
      const hit = new RegExp(`${key}\\s*:`).exec(text);
      console.log(`  无引号键 ${key}: ${hit ? `命中 @${hit.index}` : "(无)"}`);
    }
    const arr = extractNuxtArray(text, "songlist") ?? extractNuxtArray(text, "musiclist");
    if (arr) {
      const count = (arr.match(/\bid\s*:/g) ?? []).length;
      console.log(`  提取到数组 ${arr.length}B，内部含 id: 约 ${count} 个`);
      console.log(`  首元素片段: ${arr.slice(0, 700)}`);
    } else {
      console.log("  ⚠ 没提到 songlist 数组");
      const idx = text.indexOf("__NUXT__");
      console.log(`  __NUXT__ 附近片段: ${text.slice(idx, idx + 500).replace(/\s+/g, " ")}`);
    }
  } catch (e) {
    console.log(`  [ERR] ${e.message}`);
  }
}

async function kwNplserverPaging(id) {
  log(`KW-2 nplserver 的 pn/rn 语义（id=${id}，total 应为 241）`);
  const variants = [
    { pn: 1, rn: 100 },
    { pn: 1, rn: 10 },
    { pn: 2, rn: 100 },
    { pn: 1, rn: 300 },
    { pn: 0, rn: 300 },
  ];
  for (const { pn, rn } of variants) {
    try {
      const { res, json, text } = await get(
        `http://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=${id}&pn=${pn}&rn=${rn}&encode=utf8&keyset=pl2012&identity=kuwo&pcmp4=1`,
        { Referer: "https://www.kuwo.cn/" }
      );
      const list = json?.musiclist;
      console.log(
        `  [${res.status}] pn=${pn} rn=${rn} → ${text.length}B, musiclist=${Array.isArray(list) ? `arr(${list.length})` : typeof list}, total=${json?.total} validtotal=${json?.validtotal} reason=${json?.reason ?? "-"}`
      );
      if (Array.isArray(list) && list.length > 0) {
        console.log(`      首曲: ${JSON.stringify(list[0]).slice(0, 420)}`);
      }
    } catch (e) {
      console.log(`  [ERR] pn=${pn} rn=${rn} ${e.message}`);
    }
    await sleep(700);
  }
}

async function kwTokenHunt() {
  log("KW-3 找 kw_token（www api 需要 csrf=kw_token）");
  for (const url of ["https://www.kuwo.cn/", "https://www.kuwo.cn/playlist/index"]) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": UA, Referer: "https://www.kuwo.cn/" },
        signal: AbortSignal.timeout(15000),
      });
      const cookies = res.headers.getSetCookie?.() ?? [];
      console.log(`  [${res.status}] ${url} set-cookie ${cookies.length} 条: ${cookies.map((c) => c.split(";")[0]).join(" | ") || "(无)"}`);
      const token = cookies.find((c) => c.startsWith("kw_token="))?.split(";")[0].split("=")[1];
      if (token) {
        const api = "https://www.kuwo.cn/api/www/playlist/playListInfo?pid=3662072012&pn=1&rn=100&httpsStatus=1";
        const r2 = await fetch(api, {
          headers: {
            "User-Agent": UA,
            Referer: "https://www.kuwo.cn/playlist_detail/3662072012",
            Cookie: `kw_token=${token}`,
            csrf: token,
          },
          signal: AbortSignal.timeout(15000),
        });
        const t2 = await r2.text();
        console.log(`      → 带 kw_token 调 www api: [${r2.status}] ${t2.slice(0, 260)}`);
      }
    } catch (e) {
      console.log(`  [ERR] ${url} ${e.message}`);
    }
    await sleep(700);
  }
}

async function kwMobilePage(id) {
  log(`KW-4 移动端 H5 页面是否 SSR 带曲目（id=${id}）`);
  try {
    const { res, text } = await get(`https://m.kuwo.cn/newh5app/playlist_detail/${id}`, {
      Referer: "https://m.kuwo.cn/",
    });
    console.log(`  [${res.status}] ${text.length}B`);
    for (const key of ["__INITIAL_STATE__", "songlist", "musicList", "playlist"]) {
      const hit = text.includes(key);
      console.log(`    含 ${key}: ${hit}`);
    }
  } catch (e) {
    console.log(`  [ERR] ${e.message}`);
  }
}

async function main() {
  const which = process.argv[2] ?? "all";
  if (which === "kg" || which === "all") {
    console.log(`\n${"=".repeat(72)}\n=== KG ===\n${"=".repeat(72)}`);
    const big = await kgFindBigPlaylist();
    await kgPagesizeClamp(big[0]?.id);
    await kgFullSongFields(big[0]?.id ?? "5988470");
  }
  if (which === "kw" || which === "all") {
    console.log(`\n${"=".repeat(72)}\n=== KW ===\n${"=".repeat(72)}`);
    await kwNuxt("2780723818");
    await kwNplserverPaging("3662072012");
    await kwTokenHunt();
    await kwMobilePage("2780723818");
  }
}

main().catch((e) => {
  console.error("探测失败", e);
  process.exitCode = 1;
});
