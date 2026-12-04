/**
 * @file tools/probe-qqapi-routes.mjs
 * @description
 * 逐条真调 `@yakult-green-tea/qq-music-api@3.3.6` 的路由（P0-2a），产出
 * `docs/qqapi-routes.md` 需要的事实：真实状态码、顶层字段、列表项字段名、分页行为。
 *
 * 和 `probe-qqapi-child.mjs` 的区别：那个只验「服务能起 + 二维码能出」；
 * 这个把宿主关心的 11 个能力全部打一遍，**未登录 / 已登录两态都跑**。
 *
 * ## 用法
 *
 * ```powershell
 * # 1) 未登录态：公共接口 + 受保护接口的 401 形状
 * node tools/probe-qqapi-routes.mjs
 *
 * # 2) 已登录态：先出二维码，等手机 QQ 扫（默认等 180s）
 * node tools/probe-qqapi-routes.mjs --login --login-wait=180
 *
 * # 3) 登录过一次后直接复用（登录态按 QQ_AUTH_SESSION_PATH 落盘）
 * node tools/probe-qqapi-routes.mjs
 * ```
 *
 * ## 关键事实（脚本里必须这么做）
 *
 * - 会话 token 走 `x-qq-session` 头（或 cookie `qqmusic_session`）；`/login/qr/check`
 *   返回 803 时把 token 从 `Set-Cookie` / `body.cookie` 里取出来，后续请求都要带，
 *   否则即使服务端存了会话，路由仍按匿名处理（`request.token` 为空 → 401）。
 * - 子进程必须用 Electron 的 Node 18 + crypto 垫片（入口 `resources/qq-api/index.cjs` 已处理）。
 * - 登录态与设备指纹写到临时目录，不污染源码树。
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dirname, "..");
const resourceDir = path.join(projectRoot, "resources", "qq-api");
const entry = path.join(resourceDir, "index.cjs");
const electronExe = path.join(projectRoot, "node_modules", "electron", "dist", "electron.exe");
const execPath = process.env.PROBE_EXEC_PATH || electronExe;

/** 探针端口（固定，方便外部复验；生产用随机端口） */
const PORT = Number(process.env.PROBE_PORT || 19864);
/** 等 ready 的上限 */
const READY_TIMEOUT_MS = 20_000;
/** 单次 HTTP 超时（FM / 日推要走上游 musicu，给宽一点） */
const HTTP_TIMEOUT_MS = 25_000;
/** 登录轮询间隔 */
const LOGIN_POLL_MS = 2_000;

const args = {
  login: process.argv.includes("--login"),
  loginWait: Number((process.argv.find((a) => a.startsWith("--login-wait=")) || "").split("=")[1] || 180),
};

/** 登录态与设备指纹的落盘目录（跨多次运行复用，放在系统临时目录）。 */
const stateDir = path.join(tmpdir(), "melo-qqapi-routes");
mkdirSync(stateDir, { recursive: true });
const outDir = path.join(projectRoot, ".tmp-qqapi-probe");
mkdirSync(outDir, { recursive: true });

// ---------------------------------------------------------------------------
// 子进程
// ---------------------------------------------------------------------------

/**
 * 起子进程并等 `{type:'ready'}`。
 *
 * @returns {Promise<import('node:child_process').ChildProcess>}
 */
function startChild() {
  if (!existsSync(execPath)) {
    throw new Error(`找不到 Electron：${execPath}`);
  }
  const child = spawn(execPath, [entry], {
    cwd: resourceDir,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      MELO_QQ_API_PORT: String(PORT),
      MELO_QQ_AUTH_PATH: path.join(stateDir, "auth-session.json"),
      // 固定密钥：探针多次运行要能解开上一次落盘的会话
      MELO_QQ_AUTH_SECRET: "melo-qqapi-routes-probe-secret-do-not-reuse",
      MELO_QQ_DEVICE_STATE_PATH: path.join(stateDir, "qq-device.json"),
      CI: "1",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });

  // 上游日志很吵：只保留错误行，正常请求的 noise 过滤掉
  child.stderr.on("data", (chunk) => {
    const text = String(chunk);
    if (/error|fail|warn/i.test(text)) {
      process.stderr.write(`[child:err] ${text.trim()}\n`);
    }
  });

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${READY_TIMEOUT_MS}ms 内未 ready`)), READY_TIMEOUT_MS);
    child.on("message", (message) => {
      if (message?.type === "ready") {
        clearTimeout(timer);
        resolve(child);
      } else if (message?.type === "error") {
        clearTimeout(timer);
        reject(new Error(message.message));
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`ready 之前退出 code=${code}`));
    });
  });
}

// ---------------------------------------------------------------------------
// HTTP 客户端（带会话 token）
// ---------------------------------------------------------------------------

class Client {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.token = "";
  }

  /**
   * POST JSON。
   *
   * @param {string} pathname
   * @param {unknown} payload
   */
  async post(pathname, payload) {
    const url = new URL(this.baseUrl + pathname);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    const startedAt = Date.now();
    try {
      const response = await fetch(url, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "content-type": "application/json",
          ...(this.token ? { "x-qq-session": this.token } : {}),
        },
        body: JSON.stringify(payload ?? {}),
      });
      const text = await response.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = { unparsed: text.slice(0, 300) };
      }
      return { path: url.pathname + url.search, status: response.status, ms: Date.now() - startedAt, body };
    } catch (error) {
      return { path: url.pathname + url.search, status: 0, ms: Date.now() - startedAt, body: { error: String(error) } };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * @param {string} pathname 以 `/` 开头
   * @param {Record<string, string|number>} [query]
   */
  async get(pathname, query) {
    const url = new URL(this.baseUrl + pathname);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, String(value));
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
    const startedAt = Date.now();
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: this.token ? { "x-qq-session": this.token } : {},
      });
      const text = await response.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = { unparsed: text.slice(0, 300) };
      }
      return {
        path: url.pathname + url.search,
        status: response.status,
        ms: Date.now() - startedAt,
        setCookie: response.headers.get("set-cookie") || "",
        body,
      };
    } catch (error) {
      return { path: url.pathname + url.search, status: 0, ms: Date.now() - startedAt, body: { error: String(error) } };
    } finally {
      clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------------------
// 输出摘要（只列字段名，不贴全量 JSON）
// ---------------------------------------------------------------------------

const short = (value, limit = 60) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
};

/** 取一个对象的前 N 个键名。 */
const keysOf = (value, limit = 14) => {
  if (!value || typeof value !== "object") return short(value);
  const keys = Object.keys(value);
  return `[${keys.slice(0, limit).join(",")}${keys.length > limit ? ",…" : ""}]`;
};

/** 把响应体压成一行可读摘要：数组给长度 + 首项键名。 */
const describe = (body) => {
  if (!body || typeof body !== "object") return String(body);
  return Object.entries(body)
    .map(([key, value]) => {
      if (Array.isArray(value)) {
        return `${key}=array(${value.length})${value.length ? ` first=${keysOf(value[0])}` : ""}`;
      }
      if (value && typeof value === "object") {
        return `${key}=object${keysOf(value)}`;
      }
      return `${key}=${short(value, 40)}`;
    })
    .join(" | ");
};

const records = [];

/**
 * 跑一条路由并把结果记进 records。
 *
 * @param {string} label 能力名（写文档时当小标题）
 * @param {string} state `anon` / `authed`
 * @param {Client} client
 * @param {string} pathname
 * @param {Record<string, string|number>} [query]
 */
async function probe(label, state, client, pathname, query) {
  const result = await client.get(pathname, query);
  records.push({ label, state, ...result });
  const body = result.body ?? {};
  console.log(`\n### ${label} [${state}]`);
  console.log(`GET ${result.path} -> ${result.status} (${result.ms}ms)`);
  console.log(`  ${describe(body)}`);
  return result;
}

async function probePost(label, state, client, pathname, payload) {
  const result = await client.post(pathname, payload);
  records.push({ label, state, ...result });
  console.log(`\n### ${label} [${state}]`);
  console.log(`POST ${result.path} -> ${result.status} (${result.ms}ms)`);
  console.log(`  ${describe(result.body)}`);
  return result;
}

// ---------------------------------------------------------------------------
// 登录
// ---------------------------------------------------------------------------

/** 从 803 响应里取会话 token（Set-Cookie 优先，其次 body.cookie）。 */
function tokenOf(result) {
  const fromCookie = /qqmusic_session=([^;]+)/.exec(result.setCookie || "");
  if (fromCookie) return decodeURIComponent(fromCookie[1]);
  const bodyCookie = /qqmusic_session=([^;]+)/.exec(String(result.body?.cookie || ""));
  if (bodyCookie) return decodeURIComponent(bodyCookie[1]);
  return "";
}

/**
 * 若需要，走一次扫码登录。
 *
 * @returns {Promise<string>} 会话 token（空串＝未登录）
 */
async function ensureLogin(client) {
  const status = await probe("登录状态（登录前）", "anon", client, "/login/status");
  if (status.body?.data?.profile) {
    console.log("[probe] 已有登录态（会话从文件恢复）——但没有 token，下面会尝试 /login/channels");
  }

  if (!args.login) {
    return "";
  }

  /**
   * 二维码有效期实测只有 3~4 分钟（`check` 回 `code: 800`），一次扫码窗口太短，
   * 所以过期就**自动重新取码**，直到总等待预算用完。图片始终覆盖同一个路径，
   * 外面的看板只要重新打开文件即可看到最新码。
   */
  const qrPath = path.join(outDir, "login-qr.png");
  const deadline = Date.now() + args.loginWait * 1000;
  let attempt = 0;

  while (Date.now() < deadline) {
    attempt += 1;
    const key = await probe(`二维码 key（第 ${attempt} 张）`, "anon", client, "/login/qr/key");
    if (key.status === 429) {
      // 实测：二维码过期/失败后上游会本地退避，`/login/qr/key` 直接 429 + retryAfterMs，
      // 热循环只会一直 429（这一条也写进了 docs 的「坑」）。
      const waitMs = Number(key.body?.retryAfterMs) || 15_000;
      console.log(`[probe] 取码被退避 ${waitMs}ms，等一会儿再试`);
      await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, deadline - Date.now())));
      continue;
    }
    const unikey = key.body?.data?.unikey;
    if (!unikey) {
      throw new Error(`qr/key 未返回 unikey：${describe(key.body)}`);
    }
    const qr = await probe("二维码图片", "anon", client, "/login/qr/create", { key: unikey });
    if (qr.status === 429 || qr.status === 502) {
      const waitMs = Number(qr.body?.retryAfterMs) || 15_000;
      console.log(`[probe] 建码失败（${qr.status}），退避 ${waitMs}ms 后重试`);
      await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, deadline - Date.now())));
      continue;
    }
    const dataUrl = qr.body?.data?.qrimg;
    if (!dataUrl) {
      throw new Error(`qr/create 未返回 qrimg：${describe(qr.body)}`);
    }
    writeFileSync(qrPath, Buffer.from(String(dataUrl).split(",")[1] || "", "base64"));
    console.log(`\n[probe] 二维码已保存：${qrPath}（第 ${attempt} 张）`);
    console.log(`[probe] 请用手机 QQ 扫描；剩余等待 ${Math.round((deadline - Date.now()) / 1000)}s`);

    let lastCode = null;
    // 单张码的轮询：过期（800）就跳出重新取码，成功就返回 token
    while (Date.now() < deadline) {
      const check = await client.get("/login/qr/check", { key: unikey });
      const code = check.body?.code;
      if (code !== lastCode) {
        console.log(`[probe] check code=${code} ${describe(check.body)}`);
        lastCode = code;
      }
      if (code === 803) {
        const token = tokenOf(check);
        console.log(`[probe] ✅ 扫码成功，token=${token ? `${token.slice(0, 6)}…(${token.length})` : "（空）"}`);
        return token;
      }
      if (code === 800) {
        console.log("[probe] 二维码过期，换一张继续等");
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, LOGIN_POLL_MS));
    }
  }
  throw new Error(`等待扫码超时（${args.loginWait}s，共 ${attempt} 张码）`);
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

async function main() {
  console.log(`[probe] exec=${execPath}`);
  console.log(`[probe] stateDir=${stateDir}`);
  const child = await startChild();
  const client = new Client(`http://127.0.0.1:${PORT}`);

  try {
    // ---------- 未登录态：公共接口 ----------
    const toplists = await probe("榜单列表", "anon", client, "/recommend/toplists");
    const topid = toplists.body?.groups?.[0]?.toplists?.[0]?.id;
    if (topid) {
      await probe("榜单详情（取榜单列表里的第一个 id）", "anon", client, "/recommend/toplist", {
        id: topid,
        limit: 5,
      });
    }

    const recommend = await probe("推荐歌单", "anon", client, "/recommend/playlists", { limit: 5 });
    const recommendTid = recommend.body?.playlists?.[0]?.tid;

    const categories = await probe("歌单分类", "anon", client, "/recommend/categories");
    const categoryId =
      categories.body?.groups?.[0]?.categories?.[0]?.id ?? categories.body?.categories?.[0]?.id;
    if (categoryId !== undefined) {
      await probe("分类下歌单", "anon", client, "/recommend/category-playlists", {
        id: categoryId,
        page: 1,
        limit: 5,
      });
    }

    await probe("新歌速递", "anon", client, "/recommend/new-songs", { area: 5 });
    const newAlbums = await probe("新碟上架", "anon", client, "/recommend/new-albums", { area: 1, limit: 3 });
    await probe("推荐雷达（匿名）", "anon", client, "/recommend/radar", { page: 1 });
    await probe("热门搜索", "anon", client, "/search/hot");
    const search = await probe("搜索（歌曲）", "anon", client, "/search", {
      keyword: "周杰伦",
      type: "song",
      limit: 3,
    });
    const searchPlaylist = await probe("搜索（歌单）", "anon", client, "/search", {
      keyword: "周杰伦",
      type: "playlist",
      limit: 3,
    });

    // 公共详情接口：id 全部从上面的真实响应里取
    const albummid = newAlbums.body?.albums?.[0]?.mid ?? newAlbums.body?.albums?.[0]?.albummid;
    if (albummid) {
      await probe("专辑详情（含曲目）", "anon", client, "/getAlbumInfo", { albummid });
    }

    const disstid =
      searchPlaylist.body?.songs?.[0]?.dissid ??
      searchPlaylist.body?.playlists?.[0]?.dissid ??
      searchPlaylist.body?.playlists?.[0]?.id ??
      recommendTid;
    if (disstid) {
      await probe("公开歌单详情（匿名）", "anon", client, `/getSongListDetail/${disstid}`);
    }

    // 搜索返回的是上游原始条目（`items`），字段名与 Folia 那套不同，必须按实读取。
    const firstSongMid = search.body?.items?.[0]?.mid ?? search.body?.items?.[0]?.songmid;
    if (firstSongMid) {
      await probe("歌曲版本", "anon", client, "/song/versions", { mid: firstSongMid });
      // mid → 数字 songid 的官方换算法（`/song/similar` 只吃 songid）
      await probePost("歌曲批量（mid→songid）", "anon", client, "/song/batch", {
        songs: [{ mid: firstSongMid }],
      });
    }

    // ---------- 未登录态：受保护接口的失败形状 ----------
    console.log("\n========= 未登录：受保护接口 =========");
    await probe("收藏歌单（未登录）", "anon", client, "/user/playlist");
    await probe("收藏专辑（未登录）", "anon", client, "/user/albums");
    await probe("每日推荐（未登录）", "anon", client, "/user/daily-songs");
    await probe("私人FM（未登录）", "anon", client, "/user/personal-fm");
    await probe("猜你喜欢（未登录）", "anon", client, "/user/guess-you-like");
    await probe("相似歌曲（未登录）", "anon", client, "/song/similar", { id: 1 });
    await probe("最近播放·听歌排行（未登录）", "anon", client, "/user/listening-rank", { range: "day" });
    await probe("最近播放·日推历史日期（未登录）", "anon", client, "/user/daily-songs/history/dates");

    // ---------- 参数校验（给 P0-2b 的错误处理当依据） ----------
    console.log("\n========= 参数校验 =========");
    await probe("缺 tid/dirid", "anon", client, "/user/playlist-detail");
    await probe("FM page 非法", "anon", client, "/user/personal-fm", { page: 0 });
    await probe("猜你喜欢模式带非法参数", "anon", client, "/user/guess-you-like/modes", { id: 1 });
    await probe("榜单详情缺 id", "anon", client, "/recommend/toplist");
    await probe("推荐歌单 limit 超上限", "anon", client, "/recommend/playlists", { limit: 999 });
    await probe("搜索 type 非法", "anon", client, "/search", { keyword: "test", type: "bogus" });
    await probe("相似歌曲 id 非数字", "anon", client, "/song/similar", { id: "abc" });

    // ---------- 登录 ----------
    const token = await ensureLogin(client);
    if (!token) {
      console.log("\n[probe] 跳过已登录态（未扫码）。加 --login 重跑并扫码。");
      return;
    }
    client.token = token;

    const status = await probe("登录状态（登录后）", "authed", client, "/login/status");
    const channels = await probe("登录能力", "authed", client, "/login/channels");
    const profile = status.body?.data?.profile ?? {};
    const uid = profile.uin ?? profile.userId ?? profile.encryptUin;

    // ---------- 已登录态：11 个能力 ----------
    console.log("\n========= 已登录：能力清单 =========");
    const playlist = await probe("收藏歌单", "authed", client, "/user/playlist", {
      uid,
      favoriteOffset: 0,
    });
    const ownedTid = playlist.body?.playlist?.[0]?.dissid ?? playlist.body?.playlist?.[0]?.dirId ?? playlist.body?.playlist?.[0]?.tid;
    if (ownedTid) {
      await probe("歌单曲目（登录态分页）", "authed", client, "/user/playlist-detail", {
        tid: ownedTid,
        offset: 0,
        limit: 5,
      });
    }

    const albums = await probe("收藏专辑", "authed", client, "/user/albums", { offset: 0, limit: 3 });
    const ownedAlbumMid = albums.body?.albums?.[0]?.albumMid ?? albums.body?.albums?.[0]?.albummid;
    if (ownedAlbumMid) {
      await probe("专辑曲目（收藏专辑）", "authed", client, "/getAlbumInfo", { albummid: ownedAlbumMid });
    }

    const daily = await probe("每日推荐", "authed", client, "/user/daily-songs");
    const dailySong = daily.body?.songs?.[0] ?? {};
    const songId = dailySong.id ?? dailySong.songId;
    const songMid = dailySong.mid;

    await probe("私人FM（第 1 页）", "authed", client, "/user/personal-fm");
    await probe("私人FM（第 2 页）", "authed", client, "/user/personal-fm", { page: 2 });
    const guess = await probe("猜你喜欢", "authed", client, "/user/guess-you-like");
    const modes = await probe("猜你喜欢·模式目录", "authed", client, "/user/guess-you-like/modes");
    const pool =
      modes.body?.modes?.[0]?.poolId ??
      modes.body?.data?.modes?.[0]?.poolId ??
      guess.body?.extras?.scene_id;
    if (pool) {
      await probe("猜你喜欢·按模式取歌", "authed", client, "/user/guess-you-like/tracks", { pool });
    }

    if (songId) {
      await probe("相似歌曲（id=数字 songid）", "authed", client, "/song/similar", { id: songId });
      await probe("包含该歌的歌单", "authed", client, "/song/related-playlists", { id: songId });
    } else if (songMid) {
      console.log(`[probe] 注意：每日推荐条目没有数字 id（只有 mid=${songMid}），/song/similar 无法调用`);
    }

    await probe("最近播放·听歌排行（day）", "authed", client, "/user/listening-rank", { range: "day" });
    await probe("最近播放·听歌排行（week）", "authed", client, "/user/listening-rank", { range: "week" });
    const dates = await probe("最近播放·日推历史日期", "authed", client, "/user/daily-songs/history/dates");
    const firstDate = dates.body?.dates?.[0];
    if (firstDate) {
      await probe("最近播放·日推历史曲目", "authed", client, "/user/daily-songs/history", { date: firstDate });
    }
    await probe("喜欢列表", "authed", client, "/user/liked-songs");

    console.log(`\n[probe] uid=${uid ?? "（未知）"} songId=${songId ?? "-"} channels=${describe(channels.body).slice(0, 120)}`);
  } finally {
    const pid = child.pid;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    try {
      child.send({ type: "stop" });
    } catch {
      // IPC 已断
    }
    const killer = setTimeout(() => {
      spawn("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true }).unref();
    }, 5_000);
    await exited;
    clearTimeout(killer);

    const outFile = path.join(outDir, "routes.json");
    writeFileSync(
      outFile,
      JSON.stringify(
        records.map(({ label, state, path: routePath, status, ms, body }) => ({ label, state, path: routePath, status, ms, body })),
        null,
        2,
      ),
      "utf8",
    );
    console.log(`\n[probe] 原始结果已写：${outFile}`);
    console.log("[probe] ✅ 子进程已退出");
  }
}

main().catch((error) => {
  console.error("[probe][FAILED]", error?.stack ?? error);
  process.exitCode = 1;
});