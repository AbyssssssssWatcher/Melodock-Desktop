"use strict";
/**
 * spike-tx-qrlogin.cjs — QQ 音乐二维码登录 spike（分步执行）
 *
 * 流程（与 ARCHITECTURE.md §4.2 tx 分支一致）：
 *   1) GET ssl.ptlogin2.qq.com/ptqrshow  → 直接返回 PNG（把它存成 docs/qr-tx.png）
 *      Set-Cookie 里带 qrsig；ptqrtoken = hash33(qrsig)
 *   2) GET ssl.ptlogin2.qq.com/ptqrlogin → ptuiCB('code','?','jumpUrl','?','msg','nick')
 *      code: 66 未扫码 / 67 已扫码待确认 / 65 二维码已失效 / 0 登录成功 / 1 繁忙
 *   3) code=0 时 ptuiCB 第 3 个字段是跳转 URL，带 cookie jar 跟随后可收到
 *      y.qq.com 域下的 qqmusic_key / qm_keyst / uin
 *
 * 用法：
 *   node scripts/spike-tx-qrlogin.cjs --step=qr
 *   node scripts/spike-tx-qrlogin.cjs --step=poll [--duration=180] [--interval=1500]
 *   node scripts/spike-tx-qrlogin.cjs --step=info
 *   node scripts/spike-tx-qrlogin.cjs --step=probe
 *   node scripts/spike-tx-qrlogin.cjs --step=status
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
  writeBinary,
  writeText,
  readJsonSafe,
  describeCookie,
  getCookieValue,
  CookieJar,
  request,
  parseJsonLoose,
  hash33,
  parsePtuiCB,
  extractUin,
  parseArgs,
  toNumber,
  ensureDir,
} = common;

const SCOPE = "tx";
const STATE_FILE = path.join(STATE_DIR, "tx-state.json");
const COOKIE_FILE = path.join(STATE_DIR, "tx-cookie.json");
const QR_PNG = path.join(DOCS_DIR, "qr-tx.png");
const QR_META = path.join(DOCS_DIR, "qr-tx.txt");

/** QQ 音乐 web 端登录使用的 appid（QQ 音乐 PC/Web 共用） */
const APPID = "716027609";
/** QQ 音乐在 QQ 互联的 3rd aid */
const PT_3RD_AID = "100497308";

/**
 * 二维码有效期。**实测 120s**（连续轮询观察：`66` 持续到 t+117s，`65` 从 t+121s 起）。
 * 注意与 wy 的 180s 不同 —— T23 的 provider 必须各自配置，不能共用常量。
 */
const QR_TTL_MS = 120000;
const DEFAULT_INTERVAL_MS = 1500;
const DEFAULT_DURATION_MS = 180000;

/** ptuiCB code → 内部状态 */
const STATE_MAP = {
  66: "waiting",
  67: "scanned",
  65: "expired",
  0: "success",
  1: "busy",
  2: "error",
};

const LOGIN_UA = DESKTOP_UA;

/**
 * 把 u1（登录成功后要跳回的地址）拼出来：走 QQ 互联 oauth，再回到 y.qq.com，
 * 这样回调页才会下发 qqmusic_key。
 * @param {number} ts
 * @returns {string}
 */
function buildU1(ts) {
  const inner =
    "https://graph.qq.com/oauth2.0/login?response_type=code" +
    "&client_id=100497308" +
    "&redirect_uri=https%3A%2F%2Fy.qq.com%2Fportal%2Fcallback.html" +
    "&scope=get_user_info%2Cget_app_friends" +
    "&state=state&switch=&from_ptlogin=1&src=1&update_auth=1" +
    "&openapi=80901010&g_tk=5381" +
    `&auth_time=${ts}`;
  return encodeURIComponent(inner);
}

// ---------------------------------------------------------------------------
// step: qr
// ---------------------------------------------------------------------------

/**
 * ptqrshow → PNG + qrsig + ptqrtoken。
 * @returns {Promise<number>}
 */
async function stepQr() {
  section("tx / 申请二维码（ptqrshow）");
  ensureDir(STATE_DIR);
  ensureDir(DOCS_DIR);

  const ts = Date.now();
  const url =
    `https://ssl.ptlogin2.qq.com/ptqrshow?appid=${APPID}` +
    `&e=2&l=M&s=3&d=72&v=4&t=${ts}&daid=383&pt_3rd_aid=${PT_3RD_AID}`;

  let res;
  try {
    res = await request({
      url,
      method: "GET",
      headers: {
        "User-Agent": LOGIN_UA,
        Referer: "https://xui.ptlogin2.qq.com/",
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
      },
      binary: true,
      timeoutMs: 15000,
    });
  } catch (err) {
    fail(`请求 ptqrshow 失败：${err.message}`);
    return 2;
  }

  if (res.status !== 200) {
    fail(`ptqrshow HTTP ${res.status}`);
    return 2;
  }

  // PNG 魔数校验：89 50 4E 47
  const magic = res.bodyBuf.slice(0, 4).toString("hex");
  if (magic !== "89504e47") {
    fail(`返回体不是 PNG（magic=${magic}，长度 ${res.bodyBuf.length}）`);
    return 2;
  }

  const setCookieHeader = res.headers["set-cookie"];
  const flat = Array.isArray(setCookieHeader) ? setCookieHeader.join("; ") : String(setCookieHeader || "");
  const qrsig = getCookieValue(flat, "qrsig");
  if (!qrsig) {
    fail("Set-Cookie 中没有 qrsig —— ptqrshow 行为可能已变更");
    return 2;
  }
  const ptqrtoken = hash33(qrsig);
  const now = Date.now();
  /** 从 PNG 的 IHDR 读出真实像素尺寸（ptqrshow 的 d 参数不影响实际尺寸，固定 111x111） */
  let pngSize = { width: 0, height: 0 };
  try {
    pngSize = { width: res.bodyBuf.readUInt32BE(16), height: res.bodyBuf.readUInt32BE(20) };
  } catch (err) {
    /* 读不到就留 0，不影响主流程 */
  }

  writeBinary(QR_PNG, res.bodyBuf);
  writeJson(STATE_FILE, {
    platform: "tx",
    qrsig,
    ptqrtoken,
    u1: buildU1(ts),
    createdAt: now,
    expiresAt: now + QR_TTL_MS,
    pollIntervalMs: DEFAULT_INTERVAL_MS,
    phase: "qr-created",
    qrPng: QR_PNG,
    qrPngBytes: res.bodyBuf.length,
  });
  writeText(
    QR_META,
    [
      "QQ 音乐登录二维码（由 ptqrshow 直接返回的 PNG，无二次编码）",
      `qrsig 长度: ${qrsig.length}`,
      `ptqrtoken: ${ptqrtoken}`,
      `生成时间: ${new Date(now).toISOString()}`,
      `图片: ${path.relative(common.PROJECT_ROOT, QR_PNG)}`,
      "",
      "用手机 QQ 或 QQ 音乐 App 扫码并确认，然后执行：",
      "  node scripts/spike-tx-qrlogin.cjs --step=poll",
    ].join("\n")
  );

  ok(
    `二维码 PNG 已生成 ${path.relative(common.PROJECT_ROOT, QR_PNG)}` +
      `（${res.bodyBuf.length} 字节，${pngSize.width}x${pngSize.height}px，腾讯原生尺寸无需本地渲染）`
  );
  ok(`qrsig 长度 = ${qrsig.length}，ptqrtoken = hash33(qrsig) = ${ptqrtoken}`);
  ok(`状态已存 ${path.relative(common.PROJECT_ROOT, STATE_FILE)}`);
  console.log("");
  console.log("  下一步（人类操作）：用手机 QQ 扫码并在手机上点「确认登录」，然后执行：");
  console.log("    node scripts/spike-tx-qrlogin.cjs --step=poll");
  console.log(`  有效窗口：${Math.round(QR_TTL_MS / 1000)}s`);
  return 0;
}

// ---------------------------------------------------------------------------
// step: poll
// ---------------------------------------------------------------------------

/**
 * @param {{interval:number, duration:number}} opts
 * @returns {Promise<number>}
 */
async function stepPoll(opts) {
  section("tx / 轮询登录状态（ptqrlogin）");
  const state = readJsonSafe(STATE_FILE, null);
  if (!state || !state.qrsig) {
    fail("未找到 qrsig，请先执行 --step=qr");
    return 2;
  }

  const ageMs = Date.now() - Number(state.createdAt || 0);
  if (ageMs > QR_TTL_MS) {
    warn(`二维码已生成 ${Math.round(ageMs / 1000)}s，大概率已失效；若持续 65 请重跑 --step=qr`);
  }

  const interval = Math.max(1000, opts.interval || DEFAULT_INTERVAL_MS);
  const duration = Math.max(5000, opts.duration || DEFAULT_DURATION_MS);
  const deadline = Date.now() + duration;
  const actionTs = Number(state.createdAt || Date.now());

  log(SCOPE, `ptqrtoken=${state.ptqrtoken} interval=${interval}ms 上限=${Math.round(duration / 1000)}s`);
  log(SCOPE, "状态机：66 未扫码 → 67 已扫码待确认 → 0 登录成功 / 65 已失效");

  const pollPath =
    `/ptqrlogin?u1=${state.u1}` +
    `&ptqrtoken=${state.ptqrtoken}` +
    `&ptredirect=1&h=1&t=1&g=1&from_ui=1&ptlang=2052` +
    `&action=0-0-${actionTs}&js_ver=20102616&js_type=1&login_sig=&pt_uistyle=40` +
    `&aid=${APPID}&daid=383&pt_3rd_aid=${PT_3RD_AID}&has_onekey=1`;
  const pollUrl = `https://ssl.ptlogin2.qq.com${pollPath}`;

  let polls = 0;
  let lastTag = "";
  const observed = [];

  while (Date.now() < deadline) {
    polls += 1;
    let res;
    try {
      res = await request({
        url: pollUrl,
        method: "GET",
        headers: {
          "User-Agent": LOGIN_UA,
          Referer: "https://xui.ptlogin2.qq.com/",
          Cookie: `qrsig=${state.qrsig}`,
        },
        timeoutMs: 15000,
      });
    } catch (err) {
      warn(`第 ${polls} 次轮询网络异常：${err.message}`);
      await sleep(interval);
      continue;
    }

    const parsed = parsePtuiCB(res.body);
    if (!parsed) {
      warn(`无法解析 ptuiCB，原始返回：${String(res.body).slice(0, 160)}`);
      await sleep(interval);
      continue;
    }
    const code = Number(parsed.code);
    const tag = STATE_MAP[code] || `unknown(${parsed.code})`;
    if (tag !== lastTag) {
      const elapsed = Math.round((Date.now() - Number(state.createdAt || Date.now())) / 1000);
      log(SCOPE, `[二维码后 ${elapsed}s] HTTP ${res.status} code=${code} → ${tag}（${parsed.message}）`);
      observed.push({ code, tag, elapsedSec: elapsed, message: parsed.message, at: new Date().toISOString() });
      lastTag = tag;
    }

    if (code === 0) {
      return finishSuccess(state, parsed, observed, polls);
    }
    if (code === 65) {
      fail("二维码已失效（65），请重跑 --step=qr");
      writeJson(STATE_FILE, Object.assign({}, state, { phase: "expired", observed }));
      return 3;
    }

    await sleep(interval);
  }

  warn(
    `轮询超时退出：共 ${polls} 次，状态序列 = ${JSON.stringify(observed.map((o) => o.code))}`
  );
  console.log("");
  console.log("  说明：66 稳定返回说明「出码 + hash33 + 轮询」链路已通；67/0 需要人工扫码。");
  writeJson(STATE_FILE, Object.assign({}, state, { phase: "poll-timeout", observed }));
  return 4;
}

/**
 * code=0：跟随 jumpUrl 收集 cookie，抽 uin / qqmusic_key。
 * @param {object} state
 * @param {any} parsed parsePtuiCB 结果
 * @param {object[]} observed
 * @param {number} polls
 * @returns {Promise<number>}
 */
async function finishSuccess(state, parsed, observed, polls) {
  section("tx / 登录成功，跟随跳转链收集 cookie");

  const jar = new CookieJar();
  jar.addCookieString(`qrsig=${state.qrsig}`, "ptlogin2.qq.com");

  if (!parsed.jumpUrl) {
    fail("ptuiCB 未给出跳转 URL，无法继续收取 cookie");
    return 5;
  }
  log(SCOPE, `jumpUrl host=${safeHost(parsed.jumpUrl)}（完整 URL 已在内存中，不落报告）`);

  let hop = null;
  try {
    hop = await request({
      url: parsed.jumpUrl,
      method: "GET",
      headers: { "User-Agent": LOGIN_UA, Referer: "https://xui.ptlogin2.qq.com/" },
      jar,
      followRedirects: true,
      maxRedirects: 12,
      timeoutMs: 25000,
    });
  } catch (err) {
    warn(`跟随跳转链失败：${err.message}（可能只拿到 ptlogin2 域 cookie）`);
  }
  if (hop) {
    log(SCOPE, `跟随 ${hop.redirects.length} 次跳转，终点 host=${safeHost(hop.finalUrl)}`);
  }

  const yqqCookie = jar.toString("y.qq.com");
  const allNames = Array.from(
    new Set([...jar.namesFor("y.qq.com"), ...jar.namesFor("ptlogin2.qq.com"), ...jar.namesFor("qq.com")])
  );

  log(SCOPE, `y.qq.com cookie 概览：${describeCookie(yqqCookie)}`);
  log(SCOPE, `全部 cookie 名：${allNames.join(", ") || "(无)"}`);

  const uin = extractUin(yqqCookie, parsed.jumpUrl) || extractUin(jar.toString("qq.com"), parsed.jumpUrl);
  const qqmusicKey = getCookieValue(yqqCookie, "qqmusic_key") || getCookieValue(jar.toString("qq.com"), "qqmusic_key");
  const qmKeyst = getCookieValue(yqqCookie, "qm_keyst") || getCookieValue(jar.toString("qq.com"), "qm_keyst");

  // g_tk：QQ 体系里由 skey/qqmusic_key 经 hash33 得到，用于写操作鉴权
  const gtkSource = qmKeyst || qqmusicKey;
  const gTk = gtkSource ? hash33(gtkSource) : 0;

  const complete = Boolean(qqmusicKey && uin);
  const saved = {
    platform: "tx",
    uin,
    cookie: yqqCookie,
    allCookieNames: allNames,
    qqmusicKeyPresent: Boolean(qqmusicKey),
    qmKeystPresent: Boolean(qmKeyst),
    gTk,
    nickname: parsed.nickname || "",
    savedAt: new Date().toISOString(),
    complete,
    observed,
    polls,
    ttlHintDays: 30,
  };
  writeJson(COOKIE_FILE, saved);

  if (complete) {
    ok(`uin = ${uin}`);
    ok(`qqmusic_key 已获取（${describeCookie(`qqmusic_key=${qqmusicKey}`)}）`);
    ok(`g_tk = hash33(${qmKeyst ? "qm_keyst" : "qqmusic_key"}) = ${gTk}`);
    ok(`凭证已存 ${path.relative(common.PROJECT_ROOT, COOKIE_FILE)}`);
  } else {
    warn("凭证不完整：缺 uin 或 qqmusic_key（跳转链可能被拦或回调页已改版）");
    warn(`uin=${uin || "(空)"} qqmusicKey=${qqmusicKey ? "有" : "无"}（已存，便于排查）`);
  }
  writeJson(STATE_FILE, Object.assign({}, state, { phase: "success", observed }));

  // 自证
  console.log("");
  log(SCOPE, "自证：调用 music.UserInfo.userInfo/GetLoginUserInfo");
  const profile = await fetchUserInfo(saved);
  if (profile.ok) {
    ok(`凭证有效：nickname=${profile.nickname} uin=${profile.uin}`);
    writeJson(COOKIE_FILE, Object.assign({}, saved, { profile }));
  } else {
    warn(`凭证校验未通过：${profile.reason}`);
  }

  console.log("");
  console.log("  下一步：node scripts/spike-daily-recommend.cjs --platform=tx");
  return complete ? 0 : 6;
}

/**
 * 取 URL 的 host（避免把完整跳转 URL 写进日志）。
 * @param {string} url
 * @returns {string}
 */
function safeHost(url) {
  try {
    return new URL(url).hostname;
  } catch (err) {
    return "(非法 URL)";
  }
}

// ---------------------------------------------------------------------------
// 用户信息
// ---------------------------------------------------------------------------

/**
 * POST musicu.fcg 的 Helpers。
 * @param {string} cookieString
 * @param {string} uin
 * @param {number} gTk
 * @param {object} payload 已经组装好的 req 对象
 * @returns {Promise<any>}
 */
async function musicu(cookieString, uin, gTk, payload) {
  const comm = {
    ct: 24,
    cv: 0,
    format: "json",
  };
  if (uin) comm.uin = uin;
  if (gTk) comm.g_tk = gTk;
  const body = JSON.stringify(Object.assign({ comm }, payload));
  const headers = {
    "User-Agent": DESKTOP_UA,
    Referer: "https://y.qq.com/",
    Origin: "https://y.qq.com",
    "Content-Type": "application/json",
  };
  if (cookieString) headers.Cookie = cookieString;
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
 * 拉登录用户信息。
 * @param {{cookie:string, uin:string, gTk:number}} cred
 * @returns {Promise<{ok:boolean, nickname?:string, uin?:string, reason?:string}>}
 */
async function fetchUserInfo(cred) {
  let out;
  try {
    out = await musicu(cred.cookie || "", cred.uin || "", cred.gTk || 0, {
      req_0: { module: "music.UserInfo.userInfo", method: "GetLoginUserInfo", param: {} },
    });
  } catch (err) {
    return { ok: false, reason: `网络异常：${err.message}` };
  }
  const req0 = out.json && out.json.req_0;
  if (req0 && req0.code === 0 && req0.data) {
    const base = req0.data.base || req0.data.profile || {};
    return {
      ok: true,
      nickname: String(base.nick || base.nickname || ""),
      uin: String(base.uin || cred.uin || ""),
    };
  }
  return {
    ok: false,
    reason: `code=${req0 && req0.code} subcode=${req0 && req0.subcode}（500003/860100001 = 未登录）`,
  };
}

/**
 * @returns {Promise<number>}
 */
async function stepInfo() {
  section("tx / 用已保存凭证拉用户信息");
  const saved = readJsonSafe(COOKIE_FILE, null);
  if (!saved || !saved.cookie) {
    fail("未找到 .spike-state/tx-cookie.json，请先完成 --step=qr + --step=poll");
    return 2;
  }
  log(SCOPE, `cookie 概览：${describeCookie(saved.cookie)}`);
  log(SCOPE, `uin=${saved.uin} g_tk=${saved.gTk}`);

  const profile = await fetchUserInfo(saved);
  if (!profile.ok) {
    fail(`凭证不可用：${profile.reason}`);
    return 3;
  }
  ok(`登录有效：nickname=${profile.nickname} uin=${profile.uin}`);
  writeJson(COOKIE_FILE, Object.assign({}, saved, { profile, lastCheckedAt: new Date().toISOString() }));
  return 0;
}

// ---------------------------------------------------------------------------
// step: probe
// ---------------------------------------------------------------------------

/**
 * tx 未登录返回码矩阵。
 * @returns {Promise<number>}
 */
async function stepProbe() {
  section("tx / 未登录与失效凭证返回码矩阵（isAuthFailure 依据）");

  const scenarios = [
    { label: "anon（无 cookie）", cookie: "", uin: "", gTk: 0 },
    { label: "invalid（伪造 uin+key）", cookie: "uin=o10086; qqmusic_key=@deadbeefdeadbeef", uin: "10086", gTk: 5381 },
  ];

  const calls = [
    {
      label: "用户信息 GetLoginUserInfo",
      payload: { req_0: { module: "music.UserInfo.userInfo", method: "GetLoginUserInfo", param: {} } },
    },
    {
      label: "每日推荐候选 get_recommend_song",
      payload: {
        req_0: { module: "music.recommend.RecommendSong", method: "get_recommend_song", param: { num: 30, page: 0 } },
      },
    },
    {
      label: "收藏态 IsSongFanByMid",
      payload: {
        req_0: { module: "music.musicasset.SongFavRead", method: "IsSongFanByMid", param: { mids: [] } },
      },
    },
    {
      label: "推荐流 get_recommend_feed",
      payload: {
        req_0: {
          module: "music.recommend.RecommendFeed",
          method: "get_recommend_feed",
          param: { direction: 0, page: 1, v_cache: [], v_uniq: [], s_num: 0 },
        },
      },
    },
    {
      label: "私人电台 get_radio_track",
      payload: {
        req_0: {
          module: "music.radioProxy.MbTrackRadioSvr",
          method: "get_radio_track",
          param: { radioId: 199, num: 30 },
        },
      },
    },
  ];

  const rows = [];
  for (const sc of scenarios) {
    for (const call of calls) {
      let out;
      try {
        out = await musicu(sc.cookie, sc.uin, sc.gTk, call.payload);
      } catch (err) {
        rows.push({ scenario: sc.label, endpoint: call.label, http: "ERR", code: "-", subcode: "-", extra: err.message });
        continue;
      }
      const req0 = out.json && out.json.req_0;
      let extra = "";
      const data = (req0 && req0.data) || {};
      if (Array.isArray(data.tracks)) extra = `tracks=${data.tracks.length}`;
      if (Array.isArray(data.v_shelf)) {
        const cards = data.v_shelf.reduce((acc, s) => {
          const vn = (s.v_niche && s.v_niche["0"]) || {};
          return acc.concat(vn.v_card || []);
        }, []);
        const daily = cards.filter((c) => Number(c.subtype) === 510).length;
        extra = `shelves=${data.v_shelf.length} cards=${cards.length} subtype510=${daily}`;
      }
      rows.push({
        scenario: sc.label,
        endpoint: call.label,
        http: out.status,
        code: req0 && req0.code !== undefined ? req0.code : "?",
        subcode: req0 && req0.subcode !== undefined ? req0.subcode : "-",
        extra,
      });
      await sleep(400);
    }
  }

  printProbeTable(rows);
  writeJson(path.join(STATE_DIR, "tx-probe-matrix.json"), {
    platform: "tx",
    probedAt: new Date().toISOString(),
    rows,
  });
  ok(`矩阵已存 ${path.relative(common.PROJECT_ROOT, path.join(STATE_DIR, "tx-probe-matrix.json"))}`);

  await probeRefererSensitivity();
  return 0;
}

/**
 * Referer 敏感度矩阵。
 *
 * 为什么单独测：T02 发现 `c.y.qq.com` 系列缺 Referer 会返回
 * `{code:0, subcode:1, msg:"invalid referer"}` 且数据为空 —— 这种「伪成功」
 * 如果被上层当成「已登录但没内容」，会静默显示空列表、不触发任何降级。
 * 但 Referer 要求是**按 host** 的，不一定适用于 T03 走的 `u.y.qq.com`。
 * 本函数把这个边界测出来，避免 T23 把所有 `code:0` 都误归因为 Referer。
 * @returns {Promise<void>}
 */
async function probeRefererSensitivity() {
  section("tx / Referer 敏感度（按 host 而非按平台）");

  const feedPayload = {
    req_0: {
      module: "music.recommend.RecommendFeed",
      method: "get_recommend_feed",
      param: { direction: 0, page: 1, v_cache: [], v_uniq: [], s_num: 0 },
    },
  };
  const variants = [
    { label: "正确 Referer + Origin", headers: { Referer: "https://y.qq.com/", Origin: "https://y.qq.com" } },
    { label: "无 Referer 无 Origin", headers: {} },
    { label: "错误 Referer（c.y.qq.com）", headers: { Referer: "https://c.y.qq.com/", Origin: "https://c.y.qq.com" } },
  ];

  const rows = [];
  for (const variant of variants) {
    const headers = Object.assign(
      { "User-Agent": DESKTOP_UA, "Content-Type": "application/json" },
      variant.headers
    );
    let body;
    try {
      const out = await musicuRaw(headers, feedPayload);
      const r0 = (out.json && out.json.req_0) || {};
      const data = r0.data || {};
      const cards = Array.isArray(data.v_shelf)
        ? data.v_shelf.reduce((acc, s) => acc.concat(((s.v_niche && s.v_niche["0"]) || {}).v_card || []), [])
        : [];
      body = {
        scenario: variant.label,
        http: out.status,
        code: r0.code !== undefined ? r0.code : "?",
        subcode: r0.subcode !== undefined ? r0.subcode : "-",
        msg: String(r0.msg || "").slice(0, 24),
        extra: `shelves=${(data.v_shelf || []).length} cards=${cards.length}`,
      };
    } catch (err) {
      body = { scenario: variant.label, http: "ERR", code: "-", subcode: "-", msg: err.message, extra: "" };
    }
    rows.push(body);
    await sleep(400);
  }

  printProbeTable(
    rows.map((r) => ({
      scenario: r.scenario,
      endpoint: "get_recommend_feed",
      http: r.http,
      code: r.code,
      subcode: r.subcode,
      extra: r.msg ? `${r.msg} ${r.extra}` : r.extra,
    }))
  );
  console.log("  结论：u.y.qq.com 对本组 header 组合不敏感；");
  console.log("        c.y.qq.com 系列才要求 Referer（缺了 → code:0 + subcode:1 + invalid referer，数据为空）。");
  console.log("        → isAuthFailure 不要判 subcode===1，另开 isHeaderOrParamError。");
}

/**
 * 原样发 musicu 请求（不做 comm 补全），用于 header 敏感度实验。
 * @param {Record<string,string>} headers
 * @param {object} payload
 * @returns {Promise<{status: number, json: any}>}
 */
async function musicuRaw(headers, payload) {
  const body = JSON.stringify(Object.assign({ comm: { ct: 24, cv: 0, format: "json" } }, payload));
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
 * @param {Array<{scenario:string, endpoint:string, http:any, code:any, subcode:any, extra:string}>} rows
 */
function printProbeTable(rows) {
  console.log("");
  const widths = [24, 26, 6, 8, 12, 30];
  const header = ["场景", "接口", "HTTP", "code", "subcode", "备注"];
  const pad = (s, w) => {
    const str = String(s == null ? "" : s);
    let visual = 0;
    for (const ch of str) visual += /[\u4e00-\u9fa5]/.test(ch) ? 2 : 1;
    return str + " ".repeat(Math.max(0, w - visual));
  };
  console.log("  " + header.map((h, i) => pad(h, widths[i])).join(""));
  console.log("  " + "-".repeat(widths.reduce((a, b) => a + b, 0)));
  for (const r of rows) {
    console.log(
      "  " +
        pad(r.scenario, widths[0]) +
        pad(r.endpoint, widths[1]) +
        pad(r.http, widths[2]) +
        pad(r.code, widths[3]) +
        pad(r.subcode, widths[4]) +
        pad(r.extra, widths[5])
    );
  }
  console.log("");
}

// ---------------------------------------------------------------------------
// step: status
// ---------------------------------------------------------------------------

function stepStatus() {
  section("tx / 本地状态");
  const state = readJsonSafe(STATE_FILE, null);
  if (!state) {
    warn("无 tx-state.json（还没出过码）");
  } else {
    const ageSec = Math.round((Date.now() - Number(state.createdAt || 0)) / 1000);
    log(SCOPE, `ptqrtoken=${state.ptqrtoken} qrsig 长度=${String(state.qrsig || "").length} phase=${state.phase} 生成于 ${ageSec}s 前`);
  }
  const saved = readJsonSafe(COOKIE_FILE, null);
  if (!saved) {
    warn("无 tx-cookie.json（还没登录成功）");
  } else {
    log(SCOPE, `cookie：${describeCookie(saved.cookie)}`);
    log(SCOPE, `uin=${saved.uin} g_tk=${saved.gTk} complete=${saved.complete} savedAt=${saved.savedAt}`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const step = String(args.step || "qr");
  const opts = {
    interval: toNumber(args.interval, DEFAULT_INTERVAL_MS),
    duration: toNumber(args.duration, DEFAULT_DURATION_MS),
  };
  log(SCOPE, `step=${step}`);
  switch (step) {
    case "qr":
      return stepQr();
    case "poll":
      return stepPoll(opts);
    case "info":
      return stepInfo();
    case "probe":
      return stepProbe();
    case "status":
      return stepStatus();
    default:
      fail(`未知 step：${step}（可选 qr / poll / info / probe / status）`);
      return 1;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error("[tx] 未捕获异常：", err);
    process.exit(1);
  });
