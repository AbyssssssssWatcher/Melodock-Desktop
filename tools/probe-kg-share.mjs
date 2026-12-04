/**
 * kg 短链落点探测：分享短链 → H5 活动页 → 真实 specialid？
 *
 * 第一轮已知：t1.kugou.com/xxx 返回 302 → activity.kugou.com/share/v-xxx/index.html
 *             ?u=2170085590&h1=...&specialid=-2147483648&global_specialid=collection_3_2170085590_73_0&cType=0
 * `specialid=-2147483648` 是 INT_MIN 占位符，不是真 id。
 *
 * 要确认：H5 活动页里能不能挖出数字 specialid；`global_specialid` 能不能直接当 id 用。
 *
 * 用法：`node tools/probe-kg-share.mjs`
 */

const UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SHORT_LINKS = [
  "https://t1.kugou.com/5hhxx6eEuV2",
];

async function main() {
  for (const short of SHORT_LINKS) {
    console.log(`\n${"=".repeat(70)}\n短链 ${short}`);
    let location = "";
    try {
      const res = await fetch(short, {
        headers: { "User-Agent": UA },
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
      });
      location = res.headers.get("location") ?? "";
      console.log(`  [${res.status}] Location = ${location || "(无)"}`);
    } catch (e) {
      console.log(`  [ERR] ${e.message}`);
      continue;
    }
    if (!location) continue;

    // 解析 query
    const q = Object.fromEntries(new URL(location).searchParams);
    console.log(`  specialid=${q.specialid}  global_specialid=${q.global_specialid}  cType=${q.cType}  u=${q.u}`);

    await sleep(1200);
    console.log("\n  ── H5 活动页内容扫描");
    try {
      const res = await fetch(location, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(20000) });
      const html = await res.text();
      console.log(`  [${res.status}] ${html.length}B`);
      // 找数字 specialid
      const patterns = [
        /specialid["'\s:=]+(\d{5,9})/g,
        /specialId["'\s:=]+(\d{5,9})/g,
        /"id"\s*:\s*(\d{5,9})/g,
        /collection_(\d+)_(\d+)_(\d+)/g,
      ];
      for (const re of patterns) {
        const hits = [...html.matchAll(re)].map((m) => m.slice(1).join("_"));
        if (hits.length) console.log(`    ${re.source} → ${[...new Set(hits)].slice(0, 6).join(", ")}`);
      }
      // 找接口
      const apis = new Set();
      for (const m of html.matchAll(/["']((?:https?:)?\/\/[a-z0-9.-]*kugou\.com\/[^"'\s]{4,100})["']/gi)) apis.add(m[1]);
      const interesting = [...apis].filter((u) => /api|special|collection|share/i.test(u));
      console.log(`    页面内相关 URL: ${interesting.slice(0, 6).join("\n      ") || "(无)"}`);
      // 内联 JSON 里有没有曲目
      console.log(`    含 "filename": ${html.includes('"filename"')} / 含 "audioid": ${html.includes("audioid")} / 含 "hash": ${html.includes('"hash"')}`);
    } catch (e) {
      console.log(`  [ERR] ${e.message}`);
    }

    // global_specialid 能否直接喂特殊接口
    await sleep(1200);
    console.log("\n  ── global_specialid 直接喂 special/song");
    const gsid = q.global_specialid ?? "";
    try {
      const res = await fetch(
        `http://mobilecdn.kugou.com/api/v3/special/song?specialid=${encodeURIComponent(gsid)}&page=1&pagesize=5&version=9108`,
        { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15000) }
      );
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      console.log(`  [${res.status}] status=${json?.status} error="${json?.error}" total=${json?.data?.total ?? "?"} list=${json?.data?.info?.length ?? "?"}`);
    } catch (e) {
      console.log(`  [ERR] ${e.message}`);
    }

    // 试着按 collection_3_<uid>_<? >_<?> 反查
    await sleep(1200);
    console.log("\n  ── 用 collection 片段里的数字试 special/info");
    const m = /collection_(\d+)_(\d+)_(\d+)_(\d+)/.exec(gsid) ?? /collection_(\d+)_(\d+)_(\d+)/.exec(gsid);
    console.log(`    collection 拆解: ${m ? m.slice(1).join(" / ") : "(不匹配)"}`);
    if (m) {
      for (const cand of m.slice(1)) {
        const res = await fetch(`http://mobilecdn.kugou.com/api/v3/special/info?specialid=${cand}&version=9108`, {
          headers: { "User-Agent": UA },
          signal: AbortSignal.timeout(12000),
        });
        const json = await res.json().catch(() => null);
        console.log(`    specialid=${cand} → data=${json?.data ? `name="${json.data.specialname}" songcount=${json.data.songcount}` : "null"}`);
        await sleep(500);
      }
    }
  }
}

main().catch((e) => {
  console.error("探测失败", e);
  process.exitCode = 1;
});
