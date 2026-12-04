/**
 * kg / kw 歌单解析探测 —— 第二轮（结构打穿）
 *
 * 第一轮（probe-kg-kw.mjs）只回答了"通不通"，但三处必须打穿才能写字段映射表：
 *   1. kg 移动 API 的 total 字段到底在哪（第一轮 total=? ）
 *   2. kw nplserver 返回 total=16/52/241 但 musiclist=0 —— 是真没歌还是字段名不对
 *   3. kw www api 裸请求只回 86B，code=undefined —— 实际是什么
 *
 * 用法：`node tools/probe-kg-kw-deep.mjs [kg|kw|all]`
 * 只探测、不实现；不引入依赖。
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** 结构性 dump 工具：只打 key 名 + 类型 + 短样本，不打全量 */
function shape(value, depth = 0, maxKeys = 24) {
  const pad = "  ".repeat(depth);
  if (value === null) return "null";
  if (Array.isArray(value)) {
    if (value.length === 0) return "array(0)[]";
    return `array(${value.length}) → 首元素 ${shape(value[0], depth + 1, maxKeys)}`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value);
    const shown = keys.slice(0, maxKeys).map((k) => `${k}:${rawType(value[k])}`);
    const more = keys.length > maxKeys ? ` …共${keys.length}键` : "";
    return `{ ${shown.join(", ")}${more} }`;
  }
  return `${rawType(value)}=${short(value)}`;
}

function rawType(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return `arr(${v.length})`;
  return typeof v;
}

function short(v) {
  const s = String(v).replace(/\s+/g, " ");
  return s.length > 48 ? `${s.slice(0, 48)}…` : s;
}

/** 深度结构摘要：顶层 + 一层子对象的键 */
function deepShape(json) {
  const lines = [];
  lines.push(`  顶层: ${shape(json)}`);
  for (const key of Object.keys(json).slice(0, 8)) {
    const v = json[key];
    if (v && typeof v === "object" && !Array.isArray(v)) {
      lines.push(`  ${key}: ${shape(v, 1)}`);
    } else if (Array.isArray(v) && v.length > 0 && typeof v[0] === "object") {
      lines.push(`  ${key}[0]: ${shape(v[0], 1)}`);
    }
  }
  return lines.join("\n");
}

const KG_IDS = ["5988470", "709458", "119859", "710023"];
const KW_IDS = ["3662072012", "2780723818", "2358858706"];

const probes = {
  kg: [
    // ① 移动 API 结构：total 在哪、歌曲字段长什么样
    ...KG_IDS.slice(0, 2).map((id) => ({
      name: `kg special/song 结构 ${id}`,
      url: `http://mobilecdn.kugou.com/api/v3/special/song?specialid=${id}&page=1&pagesize=100&version=9108`,
      headers: { "User-Agent": UA },
      show: (res, text, json) => {
        if (!json) return `非 JSON: ${text.slice(0, 160)}`;
        const out = [deepShape(json)];
        // 找任何名字像 total 的字段
        const found = [];
        JSON.stringify(json, (k, v) => {
          if (/total|count|num/i.test(k) && typeof v !== "object") found.push(`${k}=${v}`);
          return v;
        });
        out.push(`  total 类字段: ${found.join(", ") || "(无)"}`);
        // 首曲全字段
        const first =
          json.data?.info?.[0] ?? json.info?.[0] ?? (Array.isArray(json.data) ? json.data[0] : null);
        if (first) out.push(`  首曲: ${shape(first, 1, 40)}`);
        return out.join("\n");
      },
    })),
    // ② 分页行为：pagesize=100 够不够；page=2 有没有；超大 pagesize 是否被 clamp
    {
      name: "kg special/song 分页 page=1",
      url: "http://mobilecdn.kugou.com/api/v3/special/song?specialid=5988470&page=1&pagesize=10&version=9108",
      headers: { "User-Agent": UA },
      show: (res, text, json) =>
        json ? `返回=${pickList(json).length} ${totalHint(json)}` : `非 JSON`,
    },
    {
      name: "kg special/song 分页 page=2",
      url: "http://mobilecdn.kugou.com/api/v3/special/song?specialid=5988470&page=2&pagesize=10&version=9108",
      headers: { "User-Agent": UA },
      show: (res, text, json) =>
        json
          ? `返回=${pickList(json).length} ${totalHint(json)} 首曲=${
              pickList(json)[0]?.filename ?? pickList(json)[0]?.songname ?? "?"
            }`
          : `非 JSON`,
    },
    {
      name: "kg special/song pagesize=1000 是否被 clamp",
      url: "http://mobilecdn.kugou.com/api/v3/special/song?specialid=5988470&page=1&pagesize=1000&version=9108",
      headers: { "User-Agent": UA },
      show: (res, text, json) => (json ? `实际返回=${pickList(json).length}` : `非 JSON`),
    },
    // ③ 桌面页里的接口线索：客户端渲染时到底 XHR 打哪儿
    {
      name: "kg 桌面页接口线索",
      url: "https://www.kugou.com/yy/special/single/5988470.html",
      headers: { "User-Agent": UA },
      show: (res, text) => {
        const urls = new Set();
        for (const m of text.matchAll(/["']((?:https?:)?\/\/[a-z0-9.-]*kugou\.com\/[^"'\s]{4,90})["']/gi)) {
          urls.add(m[1]);
        }
        const apiish = [...urls].filter((u) => /api|special|song/i.test(u)).slice(0, 8);
        const inlineJson = /specialid\s*[:=]\s*["']?\d+/.exec(text);
        return `  内联 specialid: ${inlineJson?.[0] ?? "(无)"}\n  页面内 kugou 域名 URL(前8): ${
          apiish.join("\n    ") || "(无)"
        }`;
      },
    },
    // ④ special/info 结构
    {
      name: "kg special/info 结构 5988470",
      url: "http://mobilecdn.kugou.com/api/v3/special/info?specialid=5988470&version=9108",
      headers: { "User-Agent": UA },
      show: (res, text, json) => (json ? deepShape(json) : `非 JSON: ${text.slice(0, 160)}`),
    },
  ],
  kw: [
    // ① nplserver 原始响应全文（第一轮只回了 432B 且 musiclist=0）
    ...KW_IDS.map((id) => ({
      name: `kw nplserver 原始 ${id}`,
      url: `http://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=${id}&pn=0&rn=100&encode=utf8&keyset=pl2012&identity=kuwo&pcmp4=1`,
      headers: { "User-Agent": UA, Referer: "https://www.kuwo.cn/" },
      show: (res, text, json) => (json ? `  ${JSON.stringify(json).slice(0, 600)}` : `  原文: ${text.slice(0, 300)}`),
    })),
    // ② nplserver 参数变体：pn 从 1 起 / 去掉 keyset / rn 放大
    {
      name: "kw nplserver pn=1",
      url: "http://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=3662072012&pn=1&rn=100&encode=utf8&keyset=pl2012&identity=kuwo&pcmp4=1",
      headers: { "User-Agent": UA, Referer: "https://www.kuwo.cn/" },
      show: (res, text, json) =>
        json ? `total=${json.total} musiclist=${(json.musiclist ?? []).length}` : `非 JSON ${text.slice(0, 200)}`,
    },
    {
      name: "kw nplserver 无 keyset",
      url: "http://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=3662072012&pn=0&rn=100&encode=utf8",
      headers: { "User-Agent": UA, Referer: "https://www.kuwo.cn/" },
      show: (res, text, json) =>
        json ? `keys=${Object.keys(json).join(",")} musiclist=${(json.musiclist ?? []).length}` : `非 JSON ${text.slice(0, 200)}`,
    },
    // ③ www api 裸请求的真实响应
    {
      name: "kw www api 裸响应全文",
      url: `https://www.kuwo.cn/api/www/playlist/playListInfo?pid=3662072012&pn=1&rn=100&httpsStatus=1`,
      headers: { "User-Agent": UA, Referer: "https://www.kuwo.cn/playlist_detail/3662072012" },
      show: (res, text) => `  全文: ${text.slice(0, 400)}`,
    },
    // ④ 桌面页 window.__NUXT__ 里有没有完整 songlist
    ...KW_IDS.slice(0, 2).map((id) => ({
      name: `kw __NUXT__ songlist 提取 ${id}`,
      url: `https://www.kuwo.cn/playlist_detail/${id}`,
      headers: { "User-Agent": UA, Referer: "https://www.kuwo.cn/" },
      show: (res, text) => {
        const out = [];
        const total = /"total"\s*:\s*(\d+)/.exec(text);
        out.push(`  "total"=${total?.[1] ?? "(无)"}`);
        const songlistKey = /"songlist"\s*:\s*\[/.exec(text);
        out.push(`  "songlist": [ 出现位置=${songlistKey?.index ?? "(无)"}`);
        if (songlistKey) {
          const seg = text.slice(songlistKey.index, songlistKey.index + 900);
          out.push(`  songlist 片段: ${seg.replace(/\\"/g, '"').slice(0, 700)}`);
        }
        // 页面里出现的接口路径
        const apis = new Set();
        for (const m of text.matchAll(/["'](\/api\/www\/[^"'\s]{4,80})["']/g)) apis.add(m[1]);
        out.push(`  页面内 /api/www 路径: ${[...apis].slice(0, 6).join(" , ") || "(无)"}`);
        return out.join("\n");
      },
    })),
    // ⑤ 带 cookie + csrf 的 www api（第一轮裸请求失败的对照组）
    {
      name: "kw www api 带 cookie/csrf",
      url: "https://www.kuwo.cn/playlist_detail/3662072012",
      headers: { "User-Agent": UA },
      then: async (res, text) => {
        const setCookie = res.headers.getSetCookie?.() ?? [];
        const cookie = setCookie.map((c) => c.split(";")[0]).join("; ");
        const token = /csrfToken\s*[:=]\s*["']([^"']+)["']/.exec(text)?.[1] ?? "";
        console.log(`      set-cookie 条数=${setCookie.length} csrfToken=${token ? `${token.slice(0, 12)}…` : "(无)"}`);
        const url = "https://www.kuwo.cn/api/www/playlist/playListInfo?pid=3662072012&pn=1&rn=100&httpsStatus=1";
        const r2 = await fetch(url, {
          headers: {
            "User-Agent": UA,
            Referer: "https://www.kuwo.cn/playlist_detail/3662072012",
            ...(cookie ? { Cookie: cookie } : {}),
            ...(token ? { csrf: token, "csrf-token": token } : {}),
          },
          signal: AbortSignal.timeout(15000),
        });
        const t2 = await r2.text();
        let j2 = null;
        try {
          j2 = JSON.parse(t2);
        } catch {
          j2 = null;
        }
        return `  [${r2.status}] ${t2.length}B ${
          j2 ? `code=${j2.code} msg=${j2.msg ?? ""} total=${j2.data?.total ?? "?"}` : `非 JSON: ${t2.slice(0, 200)}`
        }`;
      },
    },
  ],
};

function pickList(json) {
  const cand = json?.data?.info ?? json?.data?.lists ?? json?.info ?? json?.data ?? json?.list ?? [];
  return Array.isArray(cand) ? cand : [];
}

function totalHint(json) {
  const found = [];
  JSON.stringify(json, (k, v) => {
    if (/total|count/i.test(k) && typeof v !== "object") found.push(`${k}=${v}`);
    return v;
  });
  return found.length ? `[${[...new Set(found)].join(", ")}]` : "[无 total]";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runProbe(p) {
  const startedAt = Date.now();
  try {
    const res = await fetch(p.url, { headers: p.headers, signal: AbortSignal.timeout(15000) });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    console.log(
      `\n[${res.status}] ${p.name}  (${Date.now() - startedAt}ms, ${text.length}B, ${
        res.headers.get("content-type") ?? "?"
      })`
    );
    if (p.then) {
      console.log(await p.then(res, text));
    } else {
      console.log(p.show(res, text, json));
    }
  } catch (error) {
    console.log(`\n[ERR] ${p.name}  ${error?.name}: ${error?.message}`);
  }
  await sleep(350);
}

async function main() {
  const which = process.argv[2] ?? "all";
  const groups = which === "all" ? ["kg", "kw"] : [which];
  for (const group of groups) {
    console.log(`\n${"=".repeat(72)}\n=== ${group.toUpperCase()} DEEP ===\n${"=".repeat(72)}`);
    for (const probe of probes[group] ?? []) await runProbe(probe);
  }
}

main().catch((error) => {
  console.error("探测失败", error);
  process.exitCode = 1;
});
