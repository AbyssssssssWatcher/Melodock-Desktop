/**
 * kg / kw 歌单解析 —— 最终取证汇总
 *
 * 一次跑完，只输出报告里要引用的数字：平台 / 歌单 / 声称总数 / 实拿数 / 耗时 / 体积。
 * 用法：`node tools/probe-kg-kw-final.mjs`
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const KG_CASES = [
  { id: "9908367", note: "大 / 174 首" },
  { id: "7871573", note: "大 / 191 首" },
  { id: "5988470", note: "中 / 83 首" },
  { id: "709458", note: "小 / 32 首" },
  { id: "119859", note: "小 / 20 首" },
];

const KW_CASES = [
  { id: "2780723818", note: "小 / 16 首" },
  { id: "2358858706", note: "中 / 52 首" },
  { id: "3662072012", note: "大 / 241 首" },
];

async function kg() {
  console.log("\n===== KG 取证 =====");
  console.log("歌单id     说明            声称总数  实拿数  一致  耗时    响应体积");
  for (const c of KG_CASES) {
    const t0 = Date.now();
    const res = await fetch(
      `http://mobilecdn.kugou.com/api/v3/special/song?specialid=${c.id}&page=1&pagesize=300&version=9108`,
      { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(20000) }
    );
    const buf = Buffer.from(await res.arrayBuffer());
    const json = JSON.parse(buf.toString("utf8"));
    const total = json?.data?.total ?? -1;
    const got = json?.data?.info?.length ?? -1;
    console.log(
      `${c.id.padEnd(11)}${c.note.padEnd(16)}${String(total).padEnd(10)}${String(got).padEnd(8)}${
        (total === got ? "✅" : "❌").padEnd(6)
      }${String(Date.now() - t0).padEnd(8)}${(buf.length / 1024).toFixed(0)}KB`
    );
    await sleep(500);
  }
  // 分页累加验证：174 首用 pagesize=50 分 4 页
  console.log("\n  分页拼接验证（specialid=9908367，pagesize=50）:");
  const ids = new Set();
  let page = 1;
  let guard = 0;
  for (;;) {
    const res = await fetch(
      `http://mobilecdn.kugou.com/api/v3/special/song?specialid=9908367&page=${page}&pagesize=50&version=9108`,
      { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) }
    );
    const json = await res.json();
    const info = json?.data?.info ?? [];
    for (const s of info) ids.add(s.hash);
    console.log(`    page=${page} 返回 ${info.length} 首，累计去重 ${ids.size}`);
    if (info.length === 0 || ids.size >= (json?.data?.total ?? 0)) break;
    page += 1;
    guard += 1;
    if (guard > 8) break;
    await sleep(400);
  }
  console.log(`  → 分页拼接后去重 ${ids.size} 首（应为 174）`);
}

async function kw() {
  console.log("\n===== KW 取证 =====");
  console.log("歌单id          说明            页面声称  页面总字数  SSR曲目数  HTTP");
  for (const c of KW_CASES) {
    await sleep(2000);
    const res = await fetch(`https://www.kuwo.cn/playlist_detail/${c.id}`, {
      headers: { "User-Agent": UA, Referer: "https://www.kuwo.cn/" },
      signal: AbortSignal.timeout(20000),
    });
    const html = await res.text();
    const rid = (html.match(/(^|[{,\s])rid\s*:/g) ?? []).length;
    // playListInfo.total 在 NUXT 里是变量压缩，退而用 nplserver 的 total 做对照
    const nres = await fetch(
      `http://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=${c.id}&pn=0&rn=100&encode=utf8&keyset=pl2012&identity=kuwo&pcmp4=1`,
      { headers: { "User-Agent": UA, Referer: "https://www.kuwo.cn/" }, signal: AbortSignal.timeout(15000) }
    );
    const nj = await nres.json().catch(() => null);
    console.log(
      `${c.id.padEnd(16)}${c.note.padEnd(16)}${String(nj?.total ?? "?").padEnd(10)}${String(html.length).padEnd(11)}${String(
        rid
      ).padEnd(11)}${res.status}`
    );
  }
  console.log("\n  注：页面声称总数来自 nplserver（它能给准确的 total，但给不出曲目列表）");
}

async function main() {
  await kg();
  await kw();
}

main().catch((e) => {
  console.error("取证失败", e);
  process.exitCode = 1;
});
