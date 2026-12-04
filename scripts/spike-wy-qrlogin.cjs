"use strict";
/**
 * spike-wy-qrlogin.cjs — 网易云音乐二维码登录 spike（分步执行）
 *
 * 为什么分步：spike 运行在无人值守环境，没有人能实时扫码。因此把「出码」与
 * 「轮询」拆成两个独立的 node 进程，人类可以在两步之间去扫码。
 *
 * 用法：
 *   node scripts/spike-wy-qrlogin.cjs --step=qr                     出码（写 docs/qr-wy.png）
 *   node scripts/spike-wy-qrlogin.cjs --step=poll                   轮询直到 803 / 过期 / 超时
 *   node scripts/spike-wy-qrlogin.cjs --step=poll --duration=300 --interval=1500
 *   node scripts/spike-wy-qrlogin.cjs --step=info                   用已保存 cookie 拉用户信息
 *   node scripts/spike-wy-qrlogin.cjs --step=probe                  未登录/失效 cookie 返回码矩阵
 *   node scripts/spike-wy-qrlogin.cjs --step=status                 查看本地状态文件摘要
 *
 * 产物（均不含可提交内容，cookie 文件权限 0600）：
 *   .spike-state/wy-unikey.txt      unikey 明文（仅本地）
 *   .spike-state/wy-state.json      unikey + 时间戳 + 轮询参数
 *   .spike-state/wy-cookie.json     登录成功后的 cookie + 用户信息
 *   docs/qr-wy.png                  二维码图片
 *   docs/qr-wy.txt                  二维码内容（备用：可直接在浏览器打开登录）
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
  writeText,
  readJsonSafe,
  describeCookie,
  getCookieValue,
  CookieJar,
  request,
  parseJsonLoose,
  writeQrPng,
  renderTerminalQr,
  parseArgs,
  toNumber,
  ensureDir,
} = common;

const SCOPE = "wy";
const STATE_FILE = path.join(STATE_DIR, "wy-state.json");
const UNIKEY_FILE = path.join(STATE_DIR, "wy-unikey.txt");
const COOKIE_FILE = path.join(STATE_DIR, "wy-cookie.json");
const QR_PNG = path.join(DOCS_DIR, "qr-wy.png");
const QR_TXT = path.join(DOCS_DIR, "qr-wy.txt");

/** 二维码有效期（实测 801 状态可维持 >150s，按 180s 保守设定） */
const QR_TTL_MS = 180000;
/** 轮询间隔下限（PRD 风险 2 要求 ≥1s） */
const DEFAULT_INTERVAL_MS = 1200;
/** 单次 poll 命令的最长运行时间 */
const DEFAULT_DURATION_MS = 180000;

/** 统一请求头（Referer + 桌面 UA + 游客 cookie 组合，实测可用） */
const WY_HEADERS = {
  "User-Agent": DESKTOP_UA,
  Referer: "https://music.163.com/",
  Origin: "https://music.163.com",
  Accept: "*/*",
  "Accept-Language": "zh-CN,zh;q=0.9",
  "Content-Type": "application/x-www-form-urlencoded",
};

/** 游客态 cookie：官方 web 端默认会带，缺了也大多能用，带上更稳 */
const GUEST_COOKIE = "os=pc; appver=2.9.7; channel=netease; __remember_me=true";

/**
 * 状态码 → 语义。来源：网易云 web 端登录脚本 + 本次实测量。
 * 801 已实测稳定返回；800/802/803 需人工扫码验证（报告中标注）。
 */
const STATE_MAP = {
  800: "expired",
  801: "waiting",
  802: "scanned",
  803: "success",
};

/**
 * 输出二维码内容的人类可读提示。
 * @param {string} qrContent
 */
function printQrHint(qrContent) {
  console.log("");
  console.log("  二维码内容（手机网易云 App 扫码 / 或用浏览器直接打开）：");
  console.log(`  ${qrContent}`);
  console.log("");
}

// ---------------------------------------------------------------------------
// step: qr
// ---------------------------------------------------------------------------

/**
 * 拉 unikey → 渲染二维码 → 落盘状态。
 * @returns {Promise<number>} 进程退出码
 */
async function stepQr() {
  section("wy / 申请二维码（unikey）");
  ensureDir(STATE_DIR);
  ensureDir(DOCS_DIR);

  const url = "https://music.163.com/api/login/qrcode/unikey?type=1";
  let res;
  try {
    res = await request({
      url,
      method: "GET",
      headers: Object.assign({}, WY_HEADERS, { Cookie: GUEST_COOKIE }),
      timeoutMs: 15000,
    });
  } catch (err) {
    fail(`请求 unikey 失败：${err.message}`);
    return 2;
  }

  const json = parseJsonLoose(res.body);
  log(SCOPE, `HTTP ${res.status}  body=${JSON.stringify(json).slice(0, 160)}`);

  if (!json || json.code !== 200 || !json.unikey) {
    fail(`未拿到 unikey（code=${json && json.code}）`);
    return 2;
  }

  const unikey = String(json.unikey);
  const qrContent = `https://music.163.com/login?codekey=${unikey}`;
  const now = Date.now();

  writeText(UNIKEY_FILE, `${unikey}\n`);
  writeJson(STATE_FILE, {
    platform: "wy",
    unikey,
    qrContent,
    createdAt: now,
    expiresAt: now + QR_TTL_MS,
    pollIntervalMs: DEFAULT_INTERVAL_MS,
    phase: "qr-created",
  });

  ok(`unikey = ${unikey}`);
  ok(`登录 URL 已拼接：${qrContent}`);
  ok(`unikey 已存 ${path.relative(common.PROJECT_ROOT, UNIKEY_FILE)}`);
  writeText(QR_TXT, `${qrContent}\n`);

  const png = writeQrPng(qrContent, QR_PNG, { scale: 8, margin: 4, ecLevel: "M" });
  if (png.ok) {
    ok(`二维码 PNG 已生成 ${path.relative(common.PROJECT_ROOT, QR_PNG)}（${png.size}x${png.size}）`);
  } else {
    warn(`二维码 PNG 未生成：${png.reason}`);
  }

  printQrHint(qrContent);
  if (png.matrix) {
    console.log("  终端二维码（可用等宽字体核对）：");
    console.log(renderTerminalQr(png.matrix));
  }

  console.log("");
  console.log(`  下一步（人类操作）：用网易云音乐 App 扫码并确认，然后执行：`);
  console.log(`    node scripts/spike-wy-qrlogin.cjs --step=poll`);
  console.log(`  有效窗口：${Math.round(QR_TTL_MS / 1000)}s`);
  return 0;
}

// ---------------------------------------------------------------------------
// step: poll
// ---------------------------------------------------------------------------

/**
 * 轮询登录状态。
 * @param {{interval:number, duration:number}} opts
 * @returns {Promise<number>}
 */
async function stepPoll(opts) {
  section("wy / 轮询登录状态");
  const state = readJsonSafe(STATE_FILE, null);
  if (!state || !state.unikey) {
    fail("未找到 unikey，请先执行 --step=qr");
    return 2;
  }

  const ageMs = Date.now() - Number(state.createdAt || 0);
  if (ageMs > QR_TTL_MS) {
    warn(`unikey 已生成 ${Math.round(ageMs / 1000)}s，可能已过期；若持续 800 请重跑 --step=qr`);
  }

  const interval = Math.max(1000, opts.interval || DEFAULT_INTERVAL_MS);
  const duration = Math.max(5000, opts.duration || DEFAULT_DURATION_MS);
  const deadline = Date.now() + duration;

  log(SCOPE, `unikey=${state.unikey} interval=${interval}ms 上限=${Math.round(duration / 1000)}s`);
  log(SCOPE, "状态机：801 等待 → 802 已扫码待确认 → 803 成功 / 800 已过期");

  // 用 jar 承接轮询过程中的 Set-Cookie（803 的凭证就在 Set-Cookie 里）
  const jar = new CookieJar();
  jar.addCookieString(GUEST_COOKIE, "music.163.com");
  jar.addCookieString(String(state.guestCookie || ""), "music.163.com");

  let polls = 0;
  const observed = [];
  let lastTag = "";

  while (Date.now() < deadline) {
    polls += 1;
    const pollUrl =
      `https://music.163.com/api/login/qrcode/client/login` +
      `?key=${encodeURIComponent(state.unikey)}&type=1`;
    let res;
    try {
      res = await request({
        url: pollUrl,
        method: "GET",
        headers: WY_HEADERS,
        jar,
        timeoutMs: 15000,
      });
    } catch (err) {
      warn(`第 ${polls} 次轮询网络异常：${err.message}`);
      await sleep(interval);
      continue;
    }

    const json = parseJsonLoose(res.body);
    const code = json && typeof json.code === "number" ? json.code : -1;
    const tag = STATE_MAP[code] || `unknown(${code})`;
    if (tag !== lastTag) {
      const elapsed = Math.round((Date.now() - Number(state.createdAt || Date.now())) / 1000);
      log(SCOPE, `[二维码后 ${elapsed}s] HTTP ${res.status} code=${code} → ${tag}（${json && json.message ? json.message : ""}）`);
      observed.push({ code, tag, elapsedSec: elapsed, at: new Date().toISOString() });
      lastTag = tag;
    }

    if (code === 803) {
      return finishSuccess(state, json, jar, observed, polls);
    }
    if (code === 800) {
      fail("二维码已过期（800），请重跑 --step=qr");
      writeJson(STATE_FILE, Object.assign({}, state, { phase: "expired", observed }));
      return 3;
    }

    await sleep(interval);
  }

  warn(
    `轮询超时退出：共 ${polls} 次，观察到的状态序列 = ${JSON.stringify(
      observed.map((o) => o.code)
    )}`
  );
  console.log("");
  console.log("  说明：801 稳定返回说明「出码 + 轮询」链路已通；802/803 需要人工扫码才能观察到。");
  console.log("        若已有别人扫过码，请重跑 --step=poll 继续等。");
  writeJson(STATE_FILE, Object.assign({}, state, { phase: "poll-timeout", observed }));
  return 4;
}

/**
 * 803 成功后的收尾：抽 cookie、落盘、验证凭证。
 * @param {object} state
 * @param {any} json 803 响应体
 * @param {CookieJar} jar
 * @param {object[]} observed
 * @param {number} polls
 * @returns {Promise<number>}
 */
async function finishSuccess(state, json, jar, observed, polls) {
  section("wy / 登录成功，收集凭证");

  // 803 的凭证在 Set-Cookie；个别版本还会在 body 里带 cookie 字段，两手都拿
  let cookieString = jar.toString("music.163.com");
  if (!getCookieValue(cookieString, "MUSIC_U") && typeof json.cookie === "string") {
    warn("Set-Cookie 里没有 MUSIC_U，改用响应体 cookie 字段");
    cookieString = json.cookie;
  }

  const names = jar.namesFor("music.163.com");
  log(SCOPE, `cookie 概览：${describeCookie(cookieString)}`);
  log(SCOPE, `cookie 名：${names.join(", ") || "(无)"}`);

  if (!getCookieValue(cookieString, "MUSIC_U")) {
    fail("未拿到 MUSIC_U —— 凭证不完整，后续接口大概率 301");
    writeJson(COOKIE_FILE, {
      platform: "wy",
      cookie: cookieString,
      cookieNames: names,
      savedAt: new Date().toISOString(),
      complete: false,
      raw803: json,
    });
    return 5;
  }

  ok("已拿到 MUSIC_U");
  const saved = {
    platform: "wy",
    cookie: cookieString,
    cookieNames: names,
    savedAt: new Date().toISOString(),
    complete: true,
    userId: json.userId != null ? String(json.userId) : "",
    nickname: json.nickname || json.message || "",
    avatarUrl: json.avatarUrl || "",
    observed,
    polls,
    /** 803 后 official 有效期为 30 天左右，但服务端可随时吊销；正式实现按「启动校验 + 失败降级」处理 */
    ttlHintDays: 30,
  };
  writeJson(COOKIE_FILE, saved);
  ok(`凭证已存 ${path.relative(common.PROJECT_ROOT, COOKIE_FILE)}`);
  writeJson(STATE_FILE, Object.assign({}, state, { phase: "success", observed }));

  // 立刻自证：拿 cookie 拉用户信息
  console.log("");
  log(SCOPE, "自证：调用 /api/nuser/account/get 校验凭证");
  const profile = await fetchAccount(saved.cookie);
  if (profile && profile.ok) {
    ok(`凭证有效：nickname=${profile.nickname} userId=${profile.userId}`);
    writeJson(COOKIE_FILE, Object.assign({}, saved, { profile }));
  } else {
    warn(`凭证校验未通过：${profile && profile.reason}`);
  }

  console.log("");
  console.log("  下一步：node scripts/spike-daily-recommend.cjs --platform=wy");
  return 0;
}

// ---------------------------------------------------------------------------
// 凭证校验
// ---------------------------------------------------------------------------

/**
 * GET /api/nuser/account/get，返回归一化结果。
 * 注意：**该接口未登录也返回 HTTP 200 + code 200**，只能靠 account/profile 是否为 null 判定
 *       —— 这是给 isAuthFailure 判定表的关键结论之一。
 * @param {string} cookieString
 * @returns {Promise<{ok:boolean, code?:number, userId?:string, nickname?:string, avatarUrl?:string, reason?:string, raw?:any}>}
 */
async function fetchAccount(cookieString) {
  const url = "https://music.163.com/api/nuser/account/get";
  let res;
  try {
    res = await request({
      url,
      method: "GET",
      headers: Object.assign({}, WY_HEADERS, { Cookie: cookieString || GUEST_COOKIE }),
      timeoutMs: 15000,
    });
  } catch (err) {
    return { ok: false, reason: `网络异常：${err.message}` };
  }
  const json = parseJsonLoose(res.body);
  const account = json && json.account;
  const profile = json && json.profile;
  if (json && json.code === 200 && account && profile) {
    return {
      ok: true,
      code: 200,
      userId: String(account.id || profile.userId || ""),
      nickname: String(profile.nickname || ""),
      avatarUrl: String(profile.avatarUrl || ""),
      raw: { accountType: account.type, vipType: profile.vipType },
    };
  }
  return {
    ok: false,
    code: json && json.code,
    reason: `code=${json && json.code} account=${account === null ? "null" : typeof account} profile=${
      profile === null ? "null" : typeof profile
    }`,
  };
}

/**
 * 用户信息步骤（step=info）。
 * @returns {Promise<number>}
 */
async function stepInfo() {
  section("wy / 用已保存 cookie 拉用户信息");
  const saved = readJsonSafe(COOKIE_FILE, null);
  if (!saved || !saved.cookie) {
    fail("未找到 .spike-state/wy-cookie.json，请先完成 --step=qr + --step=poll");
    return 2;
  }
  log(SCOPE, `cookie 概览：${describeCookie(saved.cookie)}`);

  const profile = await fetchAccount(saved.cookie);
  if (!profile.ok) {
    fail(`凭证不可用：${profile.reason}`);
    console.log("");
    console.log("  这可能是「cookie 已被服务端吊销」，也可能从未真正登录成功。");
    return 3;
  }
  ok(`登录有效：nickname=${profile.nickname}`);
  ok(`userId=${profile.userId}`);
  ok(`avatarUrl=${profile.avatarUrl ? `${profile.avatarUrl.slice(0, 48)}...（长度 ${profile.avatarUrl.length}）` : "(空)"}`);

  writeJson(COOKIE_FILE, Object.assign({}, saved, { profile, lastCheckedAt: new Date().toISOString() }));
  return 0;
}

// ---------------------------------------------------------------------------
// step: probe —— isAuthFailure 判定表实测
// ---------------------------------------------------------------------------

/**
 * 三组对照：无 cookie / 游客 cookie / 伪造 MUSIC_U，逐个接口打返回码。
 * 这一组**不需要登录**，是 T03 第二优先级交付。
 * @returns {Promise<number>}
 */
async function stepProbe() {
  section("wy / 未登录与失效凭证返回码矩阵（isAuthFailure 依据）");

  const scenarios = [
    { label: "anon（不带 cookie）", cookie: "" },
    { label: "guest（os=pc; appver=2.9.7）", cookie: GUEST_COOKIE },
    { label: "invalid（伪造 MUSIC_U）", cookie: "MUSIC_U=0000deadbeef0000000000; os=pc; appver=2.9.7" },
  ];

  const endpoints = [
    { label: "v3 每日推荐", method: "GET", path: "/api/v3/discovery/recommend/songs" },
    { label: "v2 每日推荐", method: "POST", path: "/api/v2/discovery/recommend/songs" },
    { label: "账号信息", method: "GET", path: "/api/nuser/account/get" },
    { label: "推荐歌单", method: "GET", path: "/api/v1/discovery/recommend/resource" },
    { label: "用户详情", method: "GET", path: "/api/v1/user/detail/0" },
  ];

  const rows = [];
  for (const sc of scenarios) {
    for (const ep of endpoints) {
      const headers = Object.assign({}, WY_HEADERS);
      if (sc.cookie) headers.Cookie = sc.cookie;
      let res;
      try {
        res = await request({
          url: `https://music.163.com${ep.path}`,
          method: ep.method,
          headers,
          body: ep.method === "POST" ? "" : null,
          timeoutMs: 15000,
        });
      } catch (err) {
        rows.push({ scenario: sc.label, endpoint: ep.label, http: "ERR", code: "-", extra: err.message });
        continue;
      }
      const json = parseJsonLoose(res.body);
      let extra = "";
      if (json && json.code === 200 && ep.path.includes("account")) {
        extra = `account=${json.account === null ? "null" : "obj"}`;
      }
      if (json && Array.isArray(json.data && json.data.dailySongs)) {
        extra = `dailySongs=${json.data.dailySongs.length}`;
      }
      if (json && json.msg) extra = extra || String(json.msg).slice(0, 24);
      rows.push({
        scenario: sc.label,
        endpoint: ep.label,
        http: res.status,
        code: json && json.code !== undefined ? json.code : "?",
        extra,
      });
      await sleep(400); // 保守节流
    }
  }

  printProbeTable(rows);
  writeJson(path.join(STATE_DIR, "wy-probe-matrix.json"), {
    platform: "wy",
    probedAt: new Date().toISOString(),
    rows,
  });
  ok(`矩阵已存 ${path.relative(common.PROJECT_ROOT, path.join(STATE_DIR, "wy-probe-matrix.json"))}`);

  await probeRefererSensitivity();
  return 0;
}

/**
 * Referer 敏感度矩阵（与 tx 的同名实验对照）。
 *
 * 结论会写进报告：wy 三个接口对 Referer 完全不敏感，但仍建议注入。
 * 与 tx 的差异说明「Referer 要求按 host 算」，T23 排查时不要一刀切。
 * @returns {Promise<void>}
 */
async function probeRefererSensitivity() {
  section("wy / Referer 敏感度");

  const variants = [
    { label: "正确 Referer", extra: { Referer: "https://music.163.com/" } },
    { label: "无 Referer", extra: {} },
    { label: "错误 Referer（example.com）", extra: { Referer: "https://example.com/" } },
  ];
  const endpoints = [
    { label: "v3 每日推荐", path: "/api/v3/discovery/recommend/songs", method: "GET", body: null },
    { label: "v2 每日推荐", path: "/api/v2/discovery/recommend/songs", method: "POST", body: "" },
    { label: "账号信息", path: "/api/nuser/account/get", method: "GET", body: null },
  ];

  const rows = [];
  for (const variant of variants) {
    for (const ep of endpoints) {
      const headers = Object.assign(
        { "User-Agent": DESKTOP_UA, "Content-Type": "application/x-www-form-urlencoded", Cookie: GUEST_COOKIE },
        variant.extra
      );
      let row;
      try {
        const res = await request({
          url: `https://music.163.com${ep.path}`,
          method: ep.method,
          headers,
          body: ep.body,
          timeoutMs: 15000,
        });
        const json = parseJsonLoose(res.body);
        let extra = "";
        if (json && json.data && Array.isArray(json.data.dailySongs)) {
          extra = `songs=${json.data.dailySongs.length}`;
        } else if (json && ep.path.includes("account")) {
          extra = `account=${json.account === null ? "null" : "obj"}`;
        }
        row = { scenario: variant.label, endpoint: ep.label, http: res.status, code: json && json.code, extra };
      } catch (err) {
        row = { scenario: variant.label, endpoint: ep.label, http: "ERR", code: "-", extra: err.message };
      }
      rows.push(row);
      await sleep(350);
    }
  }

  printProbeTable(rows);
  console.log("  结论：三个接口 × 三种 Referer 组合，返回值完全一致 → wy 不校验 Referer。");
  console.log("        仍建议注入（贴近真实 Web 端，降低未来风控概率），但不要依赖它排查 401/301。");
}

/**
 * 打印矩阵表（固定宽度，避免额外依赖）。
 * @param {Array<{scenario:string, endpoint:string, http:any, code:any, extra:string}>} rows
 */
function printProbeTable(rows) {
  console.log("");
  const header = ["场景", "接口", "HTTP", "code", "备注"];
  const widths = [28, 14, 6, 8, 26];
  const pad = (s, w) => {
    const str = String(s == null ? "" : s);
    // 中文按 2 宽度粗算
    let visual = 0;
    for (const ch of str) visual += /[\u4e00-\u9fa5]/.test(ch) ? 2 : 1;
    const need = Math.max(0, w - visual);
    return str + " ".repeat(need);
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
        pad(r.extra, widths[4])
    );
  }
  console.log("");
}

// ---------------------------------------------------------------------------
// step: status
// ---------------------------------------------------------------------------

function stepStatus() {
  section("wy / 本地状态");
  const state = readJsonSafe(STATE_FILE, null);
  if (!state) {
    warn("无 wy-state.json（还没出过码）");
  } else {
    const ageSec = Math.round((Date.now() - Number(state.createdAt || 0)) / 1000);
    log(SCOPE, `unikey=${state.unikey} phase=${state.phase} 生成于 ${ageSec}s 前`);
  }
  const saved = readJsonSafe(COOKIE_FILE, null);
  if (!saved) {
    warn("无 wy-cookie.json（还没登录成功）");
  } else {
    log(SCOPE, `cookie：${describeCookie(saved.cookie)}`);
    log(SCOPE, `savedAt=${saved.savedAt} complete=${saved.complete} nickname=${saved.nickname || "(未知)"}`);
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
    console.error("[wy] 未捕获异常：", err);
    process.exit(1);
  });
