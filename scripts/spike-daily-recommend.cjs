"use strict";
/**
 * spike-daily-recommend.cjs — 每日推荐接口探测（用已保存的 cookie）
 *
 * 用法：
 *   node scripts/spike-daily-recommend.cjs --platform=wy
 *   node scripts/spike-daily-recommend.cjs --platform=tx
 *   node scripts/spike-daily-recommend.cjs --platform=both --json
 *   node scripts/spike-daily-recommend.cjs --platform=tx --tx-dissid=7011264340   # 手工指定歌单补测
 *
 * 设计要点（TASKS.md T03 验收 4/8/9）：
 *  - wy 有两个候选接口：v2（需登录，个性化）与 v3（**匿名也能返回 30 首**，内容为公共兜底）。
 *    两者都打一遍并把结论写进报告 —— 这是 P0-D 降级路径的关键依据。
 *  - tx 的每日 30 首藏在 `music.recommend.RecommendFeed/get_recommend_feed` 返回的
 *    shelf 卡片里（`v_niche["0"].v_card[]` 中 `subtype === 510` 的那张）。
 *    未登录时该卡片不存在 —— 这本身就是最可靠的「未登录」判据。
 *  - 交叉验证（验收 9）依赖 T01 落雪运行时。本脚本只负责产出「待验证清单」
 *    （docs/spike-crosscheck-input.json，含 wy 的 songId 与 tx 的 songmid）。
 */

const path = require("path");
const common = require("./spike-common.cjs");

const {
  DOCS_DIR,
  STATE_DIR,
  DESKTOP_UA,
  log,
  section,
  ok,
  warn,
  fail,
  writeJson,
  readJsonSafe,
  describeCookie,
  request,
  parseJsonLoose,
  parseArgs,
  toNumber,
} = common;

/** wy 的游客 cookie（缺了也能用，带上更接近真实 Web 端） */
const WY_GUEST_COOKIE = "os=pc; appver=2.9.7; channel=netease; __remember_me=true";

// ---------------------------------------------------------------------------
// 网易云
// ---------------------------------------------------------------------------

/**
 * 网易云每日推荐：v2（需登录）优先，失败降级 v3（匿名可用）。
 * @param {{limit:number, dumpJson:boolean}} opts
 * @returns {Promise<{platform:string, ok:boolean, source:string, endpoint:string, authed:boolean, songs:any[], note:string}>}
 */
async function fetchWyDaily(opts) {
  const saved = readJsonSafe(path.join(STATE_DIR, "wy-cookie.json"), null);
  const cookie = (saved && saved.cookie) || "";
  const authed = Boolean(cookie);

  log("wy", `凭证：${authed ? describeCookie(cookie) : "无（将走匿名兜底）"}`);

  // 候选 1：v2 —— 个性化每日推荐，未登录返回 code 301
  const attempts = [
    {
      source: "wy.v2-personalized",
      endpoint: "POST https://music.163.com/api/v2/discovery/recommend/songs",
      method: "POST",
      path: "/api/v2/discovery/recommend/songs",
      body: "",
    },
    {
      source: "wy.v3-fallback",
      endpoint: "GET https://music.163.com/api/v3/discovery/recommend/songs",
      method: "GET",
      path: "/api/v3/discovery/recommend/songs",
      body: null,
    },
  ];

  for (const att of attempts) {
    const headers = {
      "User-Agent": DESKTOP_UA,
      Referer: "https://music.163.com/",
      Origin: "https://music.163.com",
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookie || WY_GUEST_COOKIE,
    };
    let res;
    try {
      res = await request({
        url: `https://music.163.com${att.path}`,
        method: att.method,
        headers,
        body: att.body,
        timeoutMs: 20000,
      });
    } catch (err) {
      warn(`${att.source} 请求失败：${err.message}`);
      continue;
    }
    const json = parseJsonLoose(res.body);
    if (opts.dumpJson) {
      writeJson(path.join(STATE_DIR, `recommend-wy-${att.source.replace(/\./g, "-")}.json`), json);
    }

    const rawSongs = extractWySongs(json);
    const songs = rawSongs.map(normalizeWySong);
    log("wy", `${att.source} HTTP ${res.status} code=${json && json.code} songs=${songs.length}`);

    if (json && json.code === 200 && songs.length > 0) {
      return {
        platform: "wy",
        ok: true,
        source: att.source,
        endpoint: att.endpoint,
        authed,
        songs,
        note:
          att.source === "wy.v3-fallback"
            ? "注意：v3 在无有效 cookie 时仍返回 30 首（两次调用结果完全相同，非个性化），属公共兜底，可用于降级路径"
            : "个性化每日推荐",
      };
    }
    if (json && json.code === 301) {
      warn(`${att.source} 返回 301「获取用户信息失败」= 未登录/凭证失效`);
    }
  }

  return {
    platform: "wy",
    ok: false,
    source: "none",
    endpoint: "-",
    authed,
    songs: [],
    note: "两个候选接口都没拿到歌曲",
  };
}

/**
 * 从 wy 返回体里抽歌曲数组，兼容 dailySongs / recommend 两种历史结构。
 * @param {any} json
 * @returns {any[]}
 */
function extractWySongs(json) {
  if (!json || typeof json !== "object") return [];
  const data = json.data || {};
  if (Array.isArray(data.dailySongs)) return data.dailySongs;
  if (Array.isArray(data.recommend)) return data.recommend;
  if (Array.isArray(json.recommend)) return json.recommend;
  if (Array.isArray(data.songs)) return data.songs;
  return [];
}

/**
 * 归一化 wy 歌曲字段（只取正式实现需要的）。
 * @param {any} s
 * @returns {object}
 */
function normalizeWySong(s) {
  const artists = Array.isArray(s.ar) ? s.ar : Array.isArray(s.artists) ? s.artists : [];
  const album = s.al || s.album || {};
  return {
    platform: "wy",
    songId: String(s.id || ""),
    songmid: "",
    name: String(s.name || ""),
    artist: artists.map((a) => a && a.name).filter(Boolean).join(" / "),
    artistIds: artists.map((a) => a && a.id).filter(Boolean),
    album: String(album.name || ""),
    albumId: String(album.id || ""),
    durationMs: Number(s.dt || s.duration || 0),
    fee: s.fee,
    mvId: s.mv,
    picUrl: String(album.picUrl || ""),
  };
}

// ---------------------------------------------------------------------------
// QQ 音乐
// ---------------------------------------------------------------------------

/**
 * 组装 musicu.fcg 请求。
 * @param {{cookie?:string, uin?:string, gTk?:number}} cred
 * @param {object} payload
 * @returns {Promise<{status:number, json:any}>}
 */
async function musicu(cred, payload) {
  const comm = { ct: 24, cv: 0, format: "json" };
  if (cred.uin) comm.uin = cred.uin;
  if (cred.gTk) comm.g_tk = cred.gTk;
  const body = JSON.stringify(Object.assign({ comm }, payload));
  const headers = {
    "User-Agent": DESKTOP_UA,
    Referer: "https://y.qq.com/n/ryqq/recommend",
    Origin: "https://y.qq.com",
    "Content-Type": "application/json",
  };
  if (cred.cookie) headers.Cookie = cred.cookie;
  const res = await request({
    url: "https://u.y.qq.com/cgi-bin/musicu.fcg",
    method: "POST",
    headers,
    body,
    timeoutMs: 20000,
  });
  return { status: res.status, json: parseJsonLoose(res.body) };
}

/**
 * tx 每日推荐：get_recommend_feed 里找 subtype=510 的日推卡片。
 * @param {{limit:number, dumpJson:boolean, txDissid:string}} opts
 * @returns {Promise<object>}
 */
async function fetchTxDaily(opts) {
  const saved = readJsonSafe(path.join(STATE_DIR, "tx-cookie.json"), null);
  const cred = {
    cookie: (saved && saved.cookie) || "",
    uin: (saved && saved.uin) || "",
    gTk: (saved && saved.gTk) || 0,
  };
  const authed = Boolean(cred.cookie);

  log("tx", `凭证：${authed ? describeCookie(cred.cookie) : "无（预期拿不到日推）"} uin=${cred.uin || "(空)"} g_tk=${cred.gTk}`);

  // 路线 A：推荐流里的日推卡片
  let feed;
  try {
    feed = await musicu(cred, {
      req_0: {
        module: "music.recommend.RecommendFeed",
        method: "get_recommend_feed",
        param: { direction: 0, page: 1, v_cache: [], v_uniq: [], s_num: 0 },
      },
    });
  } catch (err) {
    return failure("tx", `get_recommend_feed 网络异常：${err.message}`, authed);
  }
  if (opts.dumpJson) writeJson(path.join(STATE_DIR, "recommend-tx-feed.json"), feed.json);

  const req0 = feed.json && feed.json.req_0;
  const shelves = (req0 && req0.data && req0.data.v_shelf) || [];
  const cards = flattenShelves(shelves);
  const dailyCards = cards.filter((c) => Number(c.subtype) === 510);

  log(
    "tx",
    `get_recommend_feed HTTP ${feed.status} code=${req0 && req0.code} shelves=${shelves.length} cards=${cards.length} subtype510=${dailyCards.length}`
  );

  if (dailyCards.length > 0) {
    const card = dailyCards[0];
    const dissid = String(card.id || "");
    const cardTitle = String(card.title || "");
    log("tx", `命中日推卡片：dissid=${dissid} title=${cardTitle.slice(0, 30)}`);
    const diss = await fetchDissSongs(cred, dissid, opts);
    if (diss.songs.length > 0) {
      return {
        platform: "tx",
        ok: true,
        source: "tx.recommend-feed.subtype510",
        endpoint: "POST https://u.y.qq.com/cgi-bin/musicu.fcg (music.recommend.RecommendFeed/get_recommend_feed → music.srfDissInfo.DissInfo/CgiGetDiss)",
        authed,
        songs: diss.songs,
        note: `日推卡片 subtype=510「${cardTitle}」dissid=${dissid}`,
      };
    }
    return {
      platform: "tx",
      ok: false,
      degraded: true,
      source: "tx.recommend-feed.subtype510.denied",
      endpoint: "music.srfDissInfo.DissInfo/CgiGetDiss",
      authed,
      songs: [],
      note:
        `推荐流里**存在**日推卡片（subtype=510「${cardTitle}」dissid=${dissid}），` +
        `但读取歌单被拒（CgiGetDiss code=${diss.lastCode}）——` +
        "说明「日推卡片」只按 cookie 是否存在下发，**读歌必须真实登录**。" +
        "正式实现可用「subtype=510 存在 + CgiGetDiss code=10004」组合判断登录态失效",
    };
  }

  // 路线 B：手工指定歌单补测（人类可从 App 里复制日推歌单 id）
  if (opts.txDissid) {
    log("tx", `改用 --tx-dissid=${opts.txDissid} 直接拉歌单`);
    const diss = await fetchDissSongs(cred, opts.txDissid, opts);
    if (diss.songs.length > 0) {
      return {
        platform: "tx",
        ok: true,
        source: "tx.dissinfo.manual",
        endpoint: "POST https://u.y.qq.com/cgi-bin/musicu.fcg (music.srfDissInfo.DissInfo/CgiGetDiss)",
        authed,
        songs: diss.songs,
        note: `手工指定 disstid=${opts.txDissid}`,
      };
    }
    warn(`--tx-dissid=${opts.txDissid} 也没拉到歌曲（最后错误码 ${diss.lastCode}）`);
  }

  // 路线 C：私人电台（匿名也能出 1~3 首，仅用于证明链路通）
  let radio;
  try {
    radio = await musicu(cred, {
      req_0: {
        module: "music.radioProxy.MbTrackRadioSvr",
        method: "get_radio_track",
        param: { radioId: 199, num: 30 },
      },
    });
  } catch (err) {
    return failure("tx", `get_radio_track 网络异常：${err.message}`, authed);
  }
  if (opts.dumpJson) writeJson(path.join(STATE_DIR, "recommend-tx-radio.json"), radio.json);
  const r0 = radio.json && radio.json.req_0;
  const tracks = (r0 && r0.data && r0.data.tracks) || [];
  log("tx", `get_radio_track code=${r0 && r0.code} tracks=${tracks.length}`);

  if (tracks.length > 0) {
    return {
      platform: "tx",
      ok: false,
      degraded: true,
      source: "tx.radio.fallback",
      endpoint: "POST https://u.y.qq.com/cgi-bin/musicu.fcg (music.radioProxy.MbTrackRadioSvr/get_radio_track)",
      authed,
      songs: tracks.map(normalizeTxTrack),
      note:
        `未登录时推荐流不含日推卡片（subtype510=0）；私人电台仅下发 ${tracks.length} 首 —— ` +
        "说明 tx 的「每日 30 首」硬依赖登录，落雪/降级预案要按「无 tx 日推」设计",
    };
  }

  return failure(
    "tx",
    `未拿到任何推荐内容（feed code=${req0 && req0.code}，radio code=${r0 && r0.code}）`,
    authed
  );
}

/**
 * @param {string} platform
 * @param {string} reason
 * @param {boolean} authed
 * @returns {object}
 */
function failure(platform, reason, authed) {
  return {
    platform,
    ok: false,
    source: "none",
    endpoint: "-",
    authed,
    songs: [],
    note: reason,
  };
}

/**
 * 把 shelf 展开成扁平 card 数组。
 * @param {any[]} shelves
 * @returns {any[]}
 */
function flattenShelves(shelves) {
  const out = [];
  for (const shelf of shelves || []) {
    const niche = (shelf && shelf.v_niche) || {};
    for (const key of Object.keys(niche)) {
      const node = niche[key];
      if (!node || typeof node !== "object") continue;
      if (Array.isArray(node.v_card)) out.push(...node.v_card);
    }
  }
  return out;
}

/**
 * 用歌单 id 拉歌曲列表。两个候选 module 依次尝试。
 * @param {{cookie:string, uin:string, gTk:number}} cred
 * @param {string} dissid
 * @param {{dumpJson:boolean}} opts
 * @returns {Promise<{songs:object[], lastCode:any}>}
 */
async function fetchDissSongs(cred, dissid, opts) {
  const variants = [
    {
      label: "DissInfo/CgiGetDiss",
      payload: {
        req_0: {
          module: "music.srfDissInfo.DissInfo",
          method: "CgiGetDiss",
          param: { disstid: dissid, dirid: 0, tag: 1, onlysong: 0, song_begin: 0, song_num: 100, userinfo: 1 },
        },
      },
    },
    {
      label: "aiDissInfo/uniform_get_Dissinfo",
      payload: {
        req_0: {
          module: "music.srfDissInfo.aiDissInfo",
          method: "uniform_get_Dissinfo",
          param: { disstid: dissid, dirid: 0, tag: 1, onlysong: 0, song_begin: 0, song_num: 100 },
        },
      },
    },
  ];

  let lastCode = "-";
  for (const variant of variants) {
    let out;
    try {
      out = await musicu(cred, variant.payload);
    } catch (err) {
      warn(`${variant.label} 请求失败：${err.message}`);
      continue;
    }
    if (opts.dumpJson) {
      writeJson(path.join(STATE_DIR, `recommend-tx-diss-${variant.label.replace(/\W+/g, "-")}.json`), out.json);
    }
    const req0 = out.json && out.json.req_0;
    const data = (req0 && req0.data) || {};
    const list = Array.isArray(data.songlist) ? data.songlist : Array.isArray(data.songs) ? data.songs : [];
    lastCode = req0 && req0.code !== undefined ? req0.code : "-";
    log("tx", `${variant.label} code=${lastCode} subcode=${req0 && req0.subcode} songs=${list.length}`);
    if (list.length > 0) {
      return { songs: list.map((item) => normalizeTxTrack(item.song || item)), lastCode };
    }
    if (Number(lastCode) === 10004) {
      // 10004 = 无权限/需登录，换 module 也无意义
      break;
    }
  }
  return { songs: [], lastCode };
}

/**
 * 归一化 tx 歌曲字段。**songmid 是落雪源取播放地址的关键 key**。
 * @param {any} t
 * @returns {object}
 */
function normalizeTxTrack(t) {
  if (!t || typeof t !== "object") {
    return { platform: "tx", songId: "", songmid: "", name: "", artist: "", album: "", durationMs: 0 };
  }
  const singers = Array.isArray(t.singer) ? t.singer : [];
  const album = t.album || {};
  return {
    platform: "tx",
    songId: String(t.id || ""),
    songmid: String(t.mid || t.songmid || ""),
    name: String(t.name || t.title || ""),
    artist: singers.map((s) => s && s.name).filter(Boolean).join(" / "),
    artistMids: singers.map((s) => s && s.mid).filter(Boolean),
    album: String(album.name || ""),
    albumMid: String(album.mid || ""),
    durationMs: Number(t.interval || 0) * 1000,
    pay: t.pay,
  };
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

/**
 * 打印结果表 + 交叉验证清单。
 * @param {object[]} results
 * @param {{limit:number}} opts
 */
function report(results, opts) {
  for (const r of results) {
    section(`${r.platform} 每日推荐结果`);
    console.log(`  接口：${r.endpoint}`);
    console.log(`  来源：${r.source}`);
    console.log(`  带登录态：${r.authed ? "是" : "否"}`);
    console.log(`  歌曲数：${r.songs.length}`);
    console.log(`  备注：${r.note}`);
    if (r.songs.length === 0) continue;

    console.log("");
    const widths = [4, 16, 30, 22, 22];
    const header = ["#", "songId/songmid", "歌名", "歌手", "专辑"];
    const pad = (s, w) => {
      const str = String(s == null ? "" : s);
      let visual = 0;
      for (const ch of str) visual += /[\u4e00-\u9fa5\uff08\uff09]/.test(ch) ? 2 : 1;
      if (visual > w) {
        // 截断（按视觉宽度）
        let out = "";
        let acc = 0;
        for (const ch of str) {
          const cw = /[\u4e00-\u9fa5\uff08\uff09]/.test(ch) ? 2 : 1;
          if (acc + cw > w - 2) break;
          out += ch;
          acc += cw;
        }
        return out + ".." + " ".repeat(Math.max(0, w - acc - 2));
      }
      return str + " ".repeat(w - visual);
    };
    console.log("  " + header.map((h, i) => pad(h, widths[i])).join(""));
    console.log("  " + "-".repeat(widths.reduce((a, b) => a + b, 0)));
    const limit = Math.min(opts.limit || 5, r.songs.length);
    for (let i = 0; i < limit; i += 1) {
      const s = r.songs[i];
      const idShown = s.platform === "tx" ? s.songmid || s.songId : s.songId;
      console.log(
        "  " +
          pad(String(i + 1), widths[0]) +
          pad(idShown, widths[1]) +
          pad(s.name, widths[2]) +
          pad(s.artist, widths[3]) +
          pad(s.album, widths[4])
      );
    }
    if (r.songs.length > limit) {
      console.log(`  ...（共 ${r.songs.length} 首，仅列前 ${limit} 首）`);
    }
    console.log("");
    console.log("  首首字段样例：");
    console.log("  " + JSON.stringify(r.songs[0]).slice(0, 400));
  }
}

/**
 * 生成交叉验证输入清单（T01 落雪运行时成熟后用它取播放地址）。
 * @param {object[]} results
 */
function writeCrosscheckInput(results) {
  const payload = {
    generatedAt: new Date().toISOString(),
    purpose: "T03 验收 9：从两家每日推荐各取 5 首，交落雪源取播放地址，≥4/5 成功",
    status: "pending",
    blockedBy: "T01（落雪脚本运行时）",
    candidates: results.map((r) => ({
      platform: r.platform,
      source: r.source,
      authed: r.authed,
      picks: r.songs.slice(0, 5).map((s) => ({
        platform: s.platform,
        // 落雪源优先用 id/songmid 直取；失败再按「歌名 + 歌手」搜索反查
        songId: s.songId,
        songmid: s.songmid,
        name: s.name,
        artist: s.artist,
        album: s.album,
        durationMs: s.durationMs,
      })),
    })),
  };
  const file = path.join(DOCS_DIR, "spike-crosscheck-input.json");
  writeJson(file, payload);
  ok(`交叉验证清单已生成 ${path.relative(common.PROJECT_ROOT, file)}`);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const platform = String(args.platform || "both");
  const opts = {
    limit: toNumber(args.limit, 5),
    dumpJson: Boolean(args.json),
    txDissid: args["tx-dissid"] ? String(args["tx-dissid"]) : "",
  };

  log("daily", `platform=${platform} limit=${opts.limit} dumpJson=${opts.dumpJson}`);
  const results = [];

  if (platform === "wy" || platform === "both") {
    results.push(await fetchWyDaily(opts));
  }
  if (platform === "tx" || platform === "both") {
    results.push(await fetchTxDaily(opts));
  }
  if (results.length === 0) {
    fail(`未知 platform：${platform}（可选 wy / tx / both）`);
    return 1;
  }

  report(results, opts);
  if (results.some((r) => r.songs.length > 0)) {
    writeCrosscheckInput(results);
  }

  const summary = results
    .map((r) => `${r.platform}: ${r.ok ? "OK" : r.degraded ? "降级" : "失败"}（${r.songs.length} 首 / ${r.source}）`)
    .join("；");
  section("汇总");
  console.log(`  ${summary}`);
  console.log("");
  console.log("  交叉验证（验收 9）需要 T01 落雪运行时：见 docs/spike-crosscheck-input.json");
  return results.every((r) => r.ok) ? 0 : 0; // spike 脚本不因平台未登录而返回非 0（这是预期结果）
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error("[daily] 未捕获异常：", err);
    process.exit(1);
  });
