/**
 * kg / kw 歌单解析探测脚本（R4 spike）
 *
 * 用法：`node tools/probe-kg-kw.mjs [kg|kw|all]`
 *
 * 只探测、不实现。每个探针打印：状态码 / content-type / 长度 / 是否 JSON / 关键字段快照。
 * 不引入任何依赖（Node 18+ 自带 fetch）。
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const KG_IDS = ["709458", "119859", "3280341", "5988470"];
const KW_IDS = ["2780723818", "2358858706", "3662072012"];
const KG_SHORT = "https://t1.kugou.com/5hhxx6eEuV2";

/** 探针定义 */
const probes = {
  kg: [
    // 1) 分享短链：能不能拿到 Location
    {
      name: "kg 短链 Location",
      url: KG_SHORT,
      headers: { "User-Agent": UA },
      redirect: "manual",
      show: (res, text) => `location=${res.headers.get("location") ?? "(无)"}`,
    },
    // 2) 桌面页 HTML：是否 SSR 带内联 JSON
    ...KG_IDS.slice(0, 2).map((id) => ({
      name: `kg 桌面页 HTML ${id}`,
      url: `https://www.kugou.com/yy/special/single/${id}.html`,
      headers: { "User-Agent": UA, Referer: "https://www.kugou.com/" },
      show: (res, text) => {
        const hits = [];
        for (const key of ["__NEXT_DATA__", "global.features", "special_song", "playlist", "songlist", "window.__INITIAL_STATE__"]) {
          if (text.includes(key)) hits.push(key);
        }
        const title = /<title>([^<]{0,80})<\/title>/.exec(text)?.[1] ?? "";
        return `len=${text.length} title=${title} 命中=${hits.join(",") || "(无)"}`;
      },
    })),
    // 3) 移动端 API（历史公开接口，无需 cookie）
    ...KG_IDS.map((id) => ({
      name: `kg 移动 API special/song ${id}`,
      url: `http://mobilecdn.kugou.com/api/v3/special/song?specialid=${id}&page=1&pagesize=100&version=9108`,
      headers: { "User-Agent": UA },
      show: (res, text, json) => {
        if (!json) return `非 JSON: ${text.slice(0, 120)}`;
        const info = json.info ?? {};
        return `status=${json.status} total=${info.total ?? "?"} 返回=${(json.data?.info ?? json.data ?? []).length ?? "?"} name=${info.specialname ?? info.list_name ?? "?"}`;
      },
    })),
    // 4) 移动 API 的歌单详情
    ...KG_IDS.slice(0, 2).map((id) => ({
      name: `kg 移动 API special/info ${id}`,
      url: `http://mobilecdn.kugou.com/api/v3/special/info?specialid=${id}&version=9108`,
      headers: { "User-Agent": UA },
      show: (res, text, json) =>
        json
          ? `status=${json.status} name=${json.data?.specialname ?? "?"} songcount=${json.data?.songcount ?? "?"} imgurl=${(json.data?.imgurl ?? "").slice(0, 60)}`
          : `非 JSON: ${text.slice(0, 120)}`,
    })),
  ],
  kw: [
    // 1) 桌面页 HTML
    ...KW_IDS.slice(0, 2).map((id) => ({
      name: `kw 桌面页 HTML ${id}`,
      url: `https://www.kuwo.cn/playlist_detail/${id}`,
      headers: { "User-Agent": UA, Referer: "https://www.kuwo.cn/" },
      show: (res, text) => {
        const hits = [];
        for (const key of ["__NEXT_DATA__", "window.__NUXT__", "playlist", "songlist", "csrftoken"]) {
          if (text.includes(key)) hits.push(key);
        }
        const title = /<title>([^<]{0,80})<\/title>/.exec(text)?.[1] ?? "";
        const cookie = res.headers.get("set-cookie");
        return `len=${text.length} title=${title} 命中=${hits.join(",") || "(无)"} set-cookie=${(cookie ?? "").slice(0, 60)}`;
      },
    })),
    // 2) 老 pc 接口 nplserver（历史上免签名）
    ...KW_IDS.map((id) => ({
      name: `kw nplserver getlistinfo ${id}`,
      url: `http://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=${id}&pn=0&rn=100&encode=utf8&keyset=pl2012&identity=kuwo&pcmp4=1`,
      headers: { "User-Agent": UA, Referer: "https://www.kuwo.cn/" },
      show: (res, text, json) =>
        json
          ? `total=${json.total ?? "?"} musiclist=${(json.musiclist ?? []).length} name=${json.title ?? json.name ?? "?"}`
          : `非 JSON: ${text.slice(0, 140)}`,
    })),
    // 3) www api（需要 csrf + kw_token，先看没有时的表现）
    ...KW_IDS.slice(0, 2).map((id) => ({
      name: `kw www api playListInfo(裸) ${id}`,
      url: `https://www.kuwo.cn/api/www/playlist/playListInfo?pid=${id}&pn=1&rn=100&httpsStatus=1`,
      headers: { "User-Agent": UA, Referer: `https://www.kuwo.cn/playlist_detail/${id}` },
      show: (res, text, json) =>
        json ? `code=${json.code} msg=${json.msg ?? ""} total=${json.data?.total ?? "?"}` : `非 JSON: ${text.slice(0, 140)}`,
    })),
    // 4) 移动端 h5 接口
    ...KW_IDS.slice(0, 2).map((id) => ({
      name: `kw 移动 h5 api ${id}`,
      url: `https://m.kuwo.cn/newh5app/api/mobile/v1/playlist/${id}`,
      headers: { "User-Agent": UA, Referer: "https://m.kuwo.cn/" },
      show: (res, text, json) =>
        json ? `code=${json.code} total=${json.data?.total ?? "?"} list=${(json.data?.musicList ?? []).length}` : `非 JSON: ${text.slice(0, 140)}`,
    })),
  ],
};

/** 跑一个探针 */
async function runProbe(p) {
  const startedAt = Date.now();
  try {
    const res = await fetch(p.url, {
      headers: p.headers,
      redirect: p.redirect ?? "follow",
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    const detail = p.show(res, text, json);
    console.log(
      `\n[${res.status}] ${p.name}  (${Date.now() - startedAt}ms, ${text.length}B, ${res.headers.get("content-type") ?? "?"})`
    );
    console.log(`      ${detail}`);
    if (!json && text.length < 600) {
      console.log(`      原文: ${text.replace(/\s+/g, " ").slice(0, 400)}`);
    }
    return { name: p.name, status: res.status, json, text };
  } catch (error) {
    console.log(`\n[ERR] ${p.name}  ${error?.name}: ${error?.message}`);
    return { name: p.name, status: 0, json: null, text: "" };
  }
}

async function main() {
  const which = process.argv[2] ?? "all";
  const groups = which === "all" ? ["kg", "kw"] : [which];
  for (const group of groups) {
    console.log(`\n${"=".repeat(70)}\n=== ${group.toUpperCase()} ===\n${"=".repeat(70)}`);
    for (const probe of probes[group] ?? []) {
      await runProbe(probe);
    }
  }
}

main().catch((error) => {
  console.error("探测失败", error);
  process.exitCode = 1;
});
