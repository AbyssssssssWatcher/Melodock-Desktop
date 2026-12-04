/**
 * 验收取证探针（真网络，本机已登录 wy / kg）：三个 bug 的修复证据 + 其它分类回归。
 *
 * 用法：npx tsx tools/probe-fix18-acceptance.mts
 * 产物：控制台表格 + tools-out/fix18-acceptance.json
 */
import fs from "node:fs";
import path from "node:path";
import { createWyAdapter } from "../src/shared/platform-adapter/main/adapters/wy";
import { createKgAdapter } from "../src/shared/platform-adapter/main/adapters/kg";
import { configurePlatformHttp, platformRequest } from "../src/shared/platform-http/main/index";
import { buildSheetUrl } from "../src/renderer/core/music-sheet/sheet-url";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));

/**
 * 凭证来源（**优先环境变量，不落盘**）：
 * - `MELODOCK_WY_COOKIE` / `MELODOCK_KG_COOKIE`：直接给明文 cookie 串；
 * - 否则读 `tools-out/fix18-secrets.json`（由 Electron `safeStorage` 解密生成，用完必须删）。
 */
function readSecrets(): Record<string, { payload?: Record<string, string> }> {
  const file = path.join(here, "..", "tools-out", "fix18-secrets.json");
  if (!fs.existsSync(file)) {
    return {};
  }
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, { payload?: Record<string, string> }>;
}

function cookieOf(prefix: string, envKey: string): string {
  const fromEnv = process.env[envKey];
  if (fromEnv && fromEnv.trim()) {
    return fromEnv.trim();
  }
  const secrets = readSecrets();
  const key = Object.keys(secrets).find((item) => item.startsWith(prefix));
  return (key && secrets[key]?.payload?.cookie) || "";
}
const wyCookie = cookieOf("wy@", "MELODOCK_WY_COOKIE");
const kgCookie = cookieOf("kg@", "MELODOCK_KG_COOKIE");
const cookieProvider = async (platform: string) =>
  platform === "wy" ? wyCookie || null : platform === "kg" ? kgCookie || null : null;
const logger = { info: () => {}, warn: (...args: unknown[]) => console.warn("[warn]", ...args) };

/** 生产环境由主进程启动时注入；探针里必须补上，否则 `withAuth` 请求全是匿名的 */
configurePlatformHttp({ cookieProvider });

const report: Record<string, unknown> = {};

function brief(song: any) {
  return {
    id: song?.id,
    title: song?.title,
    artist: song?.artist,
    album: song?.album,
    artwork: song?.artwork ?? null,
    duration: song?.duration,
  };
}

async function main() {
  const wy = createWyAdapter({ request: platformRequest, cookieProvider, logger });
  const kg = createKgAdapter({ request: platformRequest, cookieProvider, logger });

  // ───────── ① wy radio 封面 ─────────
  console.log("\n=== ① wy radio ===");
  /**
   * 私人 FM 一次只回 1~3 首（实测同一天两次分别是 1 首 / 3 首），所以为了凑够
   * 3 条取证样本，最多连续取 4 次（每次都是不同的歌，等价于用户点「下一首」）。
   * 产品代码不这么做：只拿一次，避免一次刷新就把用户的 FM 队列跳过好几首。
   */
  const radioItems = new Map<string, ReturnType<typeof brief>>();
  let radioAvailable = false;
  for (let attempt = 0; attempt < 4 && radioItems.size < 3; attempt += 1) {
    const page = await wy.getAccountFeed("radio", 10);
    radioAvailable = page.available;
    for (const item of page.items as any[]) {
      const mapped = brief(item);
      if (mapped.id && !radioItems.has(String(mapped.id))) {
        radioItems.set(String(mapped.id), mapped);
      }
    }
  }
  const radioList = [...radioItems.values()].slice(0, 3);
  report.wyRadio = { available: radioAvailable, count: radioList.length, items: radioList };
  console.log(`条数=${radioList.length}`);
  for (const item of radioList) {
    console.log(
      `  ${item.title} | ${item.artist} | album=${item.album ?? "-"} | artwork=${item.artwork ?? "(空)"} | ${item.duration}s`,
    );
  }
  const withArtwork = radioList.filter((item) => item.artwork).length;
  console.log(`封面非空: ${withArtwork}/${radioList.length}`);
  report.wyRadio.artworkFilled = withArtwork;

  // ───────── 回归：wy 其它分类 ─────────
  console.log("\n=== 回归 wy daily / featured / liked / playlists ===");
  const wyOthers: Record<string, unknown> = {};
  for (const kind of ["daily", "featured", "liked", "playlists"] as const) {
    const page = await wy.getAccountFeed(kind, 5);
    const items = page.items as any[];
    const sample = items[0]
      ? page.itemType === "song"
        ? brief(items[0])
        : { id: items[0].id, title: items[0].title, artwork: items[0].artwork ?? null }
      : null;
    wyOthers[kind] = {
      available: page.available,
      needLogin: page.needLogin,
      itemType: page.itemType,
      count: items.length,
      sample,
    };
    console.log(`  ${kind}: available=${page.available} needLogin=${page.needLogin} type=${page.itemType} count=${items.length} sample=${JSON.stringify(sample)}`);
  }
  report.wyOthers = wyOthers;

  // ───────── kg featured / 广场歌单详情（bug ②） ─────────
  console.log("\n=== ② kg featured（猜你喜欢）+ 点开耗时 ===");
  const featured = await kg.getAccountFeed("featured", 10);
  const featuredItems = (featured.items as any[]).map((item) => ({
    id: item.id,
    title: item.title,
    artwork: item.artwork ?? null,
    songCount: item.songCount,
  }));
  report.kgFeatured = { count: featuredItems.length, items: featuredItems };
  console.log(`featured 条数=${featuredItems.length}`);
  for (const item of featuredItems.slice(0, 3)) {
    console.log(`  ${item.id} | ${item.title} | ${item.songCount} 首 | ${item.artwork ?? "(空)"}`);
  }

  const detailChecks: Array<Record<string, unknown>> = [];
  for (const item of featuredItems.slice(0, 2)) {
    const url = buildSheetUrl("kg", String(item.id)) ?? "";
    const t0 = Date.now();
    try {
      const parsed = await kg.parseSheet(url);
      const elapsed = Date.now() - t0;
      const sheet = parsed.kind === "sheet" ? parsed.sheet : null;
      const first = sheet?.songs[0];
      detailChecks.push({
        id: item.id,
        url,
        elapsedMs: elapsed,
        ok: Boolean(sheet),
        title: sheet?.title,
        songCount: sheet?.songs.length,
        declaredTotal: sheet?.declaredTotal,
        firstSong: brief(first),
      });
      console.log(
        `  点开 ${item.id}: ${elapsed}ms songs=${sheet?.songs.length} title=${sheet?.title} 首曲=${JSON.stringify(brief(first))}`,
      );
    } catch (error) {
      detailChecks.push({ id: item.id, url, error: String(error) });
      console.log(`  点开 ${item.id} 失败 ${Date.now() - t0}ms`, String(error));
    }
  }
  report.kgFeatured.details = detailChecks;

  // ───────── kg 账号收藏歌单（bug ③） ─────────
  console.log("\n=== ③ kg 账号收藏歌单详情 ===");
  const kgPlaylists = await kg.getAccountFeed("playlists", 20);
  const kgLiked = await kg.getAccountFeed("liked", 10);
  const accountSheets = [...(kgPlaylists.items as any[]), ...(kgLiked.items as any[])].map((item) => ({
    id: item.id,
    title: item.title,
    songCount: item.songCount,
    artwork: item.artwork ?? null,
  }));
  report.kgAccountSheets = accountSheets;
  console.log(`账号歌单 ${accountSheets.length} 张:`, accountSheets.map((item) => `${item.id}:${item.title}(${item.songCount})`).join(" | "));

  const accountDetails: Array<Record<string, unknown>> = [];
  for (const sheet of accountSheets.filter((item) => (item.songCount ?? 0) > 0).slice(0, 4)) {
    const t0 = Date.now();
    try {
      const url = buildSheetUrl("kg", String(sheet.id)) ?? "";
      const parsed = await kg.parseSheet(url);
      const elapsed = Date.now() - t0;
      const detail = parsed.kind === "sheet" ? parsed.sheet : null;
      accountDetails.push({
        id: sheet.id,
        url,
        elapsedMs: elapsed,
        ok: Boolean(detail),
        title: detail?.title,
        songCount: detail?.songs.length,
        declaredTotal: detail?.declaredTotal,
        firstSong: brief(detail?.songs[0]),
      });
      console.log(
        `  点开 ${sheet.id}[${sheet.title}]: ${elapsed}ms songs=${detail?.songs.length} title=${detail?.title} 首曲=${JSON.stringify(brief(detail?.songs[0]))}`,
      );
    } catch (error) {
      accountDetails.push({ id: sheet.id, url: buildSheetUrl("kg", String(sheet.id)), error: String(error) });
      console.log(`  点开 ${sheet.id} 失败 ${Date.now() - t0}ms`, String(error));
    }
  }
  report.kgAccountDetails = accountDetails;

  // ───────── 回归：kg daily / radio / liked ─────────
  console.log("\n=== 回归 kg daily / radio ===");
  const kgOthers: Record<string, unknown> = {};
  for (const kind of ["daily", "radio"] as const) {
    const page = await kg.getAccountFeed(kind, 10);
    const items = page.items as any[];
    kgOthers[kind] = {
      available: page.available,
      itemType: page.itemType,
      count: items.length,
      sample: items[0] ? brief(items[0]) : null,
    };
    console.log(`  ${kind}: available=${page.available} type=${page.itemType} count=${items.length} sample=${JSON.stringify(items[0] ? brief(items[0]) : null)}`);
  }
  report.kgOthers = kgOthers;

  const target = path.join(here, "..", "tools-out", "fix18-acceptance.json");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(report, null, 2), "utf8");
  console.log("\n报告已写入", target);
}

main().catch((error) => {
  console.error("验收探针失败", error);
  process.exitCode = 1;
});
