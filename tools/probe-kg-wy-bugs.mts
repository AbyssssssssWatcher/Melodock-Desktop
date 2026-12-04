/**
 * @file tools/probe-kg-wy-bugs.mts
 * @description
 * 真网络验收探针（三个数据 bug）。**必须先用** `tools/.probe-decrypt-creds.cjs`
 * 生成 `.tmp-probe/creds.json`（本机已登录的 wy / kg 明文凭证），然后在进程内
 * 直接调用生产适配器（`createWyAdapter` / `createKgAdapter`），把结果打到
 * `tools-out/kg-wy-bugs-<stamp>.json`。
 *
 * 覆盖：
 * 1. wy `getAccountFeed('radio')` → 每条 `artwork` 是否非空 + `$raw` 的真实字段名；
 * 2. kg `getAccountFeed('featured')` → 第一张 sheet 点开（`getSheetDetail`）能否出曲目；
 * 3. kg `getAccountFeed('playlists')` / `('liked')` → 每张歌单点开能否出曲目；
 * 4. 回归：wy daily/featured/liked/playlists + kg daily/liked/radio。
 *
 * 用法：`npx tsx tools/probe-kg-wy-bugs.mts`
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { configurePlatformHttp } from "@shared/platform-http/main/index";
import { createKgAdapter } from "@shared/platform-adapter/main/adapters/kg";
import { createWyAdapter } from "@shared/platform-adapter/main/adapters/wy";
import type { IRemoteSong, IRemoteSheetBrief } from "@shared/platform-adapter/main/types";

const CREDS_FILE = path.resolve(import.meta.dirname, "..", ".tmp-probe", "creds.json");
const OUT_DIR = path.resolve(import.meta.dirname, "..", "..", "tools-out");
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const OUT_FILE = path.join(OUT_DIR, `kg-wy-bugs-${STAMP}.json`);

/** 解密探针产出的信封 → 明文 cookie 映射 */
function loadCookies(): Record<string, string> {
    const raw = JSON.parse(fs.readFileSync(CREDS_FILE, "utf8")) as {
        creds: Record<string, string | { error?: string }>;
    };
    const result: Record<string, string> = {};
    for (const [platform, value] of Object.entries(raw.creds)) {
        if (typeof value !== "string") {
            continue;
        }
        const envelope = JSON.parse(value) as { payload?: { cookie?: string } };
        const cookie = envelope.payload?.cookie;
        if (typeof cookie === "string" && cookie.trim()) {
            result[platform] = cookie;
        }
    }
    return result;
}

const cookies = loadCookies();
configurePlatformHttp({
    cookieProvider: async (platform: string) => cookies[platform] ?? null,
});

const wy = createWyAdapter();
const kg = createKgAdapter();

/** 逐条打印歌曲的关键字段（曲目验收用） */
function describeSongs(items: unknown[]): Array<Record<string, unknown>> {
    return (items as IRemoteSong[]).map((song) => ({
        id: song?.id,
        title: song?.title,
        artist: song?.artist,
        album: song?.album,
        artwork: song?.artwork ?? "",
    }));
}

/** 逐条打印歌单摘要 */
function describeSheets(items: unknown[]): Array<Record<string, unknown>> {
    return (items as IRemoteSheetBrief[]).map((sheet) => ({
        id: sheet?.id,
        title: sheet?.title,
        artwork: sheet?.artwork ?? "",
        songCount: sheet?.songCount,
    }));
}

/**
 * 点开一张歌单并计时（模拟 MD/F 的「点进去」路径）。
 *
 * @param label 场景标签
 * @param sheetId 歌单 id
 */
async function openSheet(label: string, sheetId: string) {
    const startedAt = Date.now();
    try {
        const detail = await kg.getSheetDetail!(sheetId);
        return {
            label,
            sheetId,
            ok: true,
            elapsedMs: Date.now() - startedAt,
            title: detail?.title,
            songCount: detail?.songs?.length ?? 0,
            firstSong: describeSongs((detail?.songs ?? []).slice(0, 2)),
        };
    } catch (error) {
        return {
            label,
            sheetId,
            ok: false,
            elapsedMs: Date.now() - startedAt,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

async function main() {
    const report: Record<string, unknown> = {
        stamp: STAMP,
        cookies: Object.fromEntries(
            Object.entries(cookies).map(([key, value]) => [key, { length: value.length }]),
        ),
    };

    // ── ① wy 电台封面 ──
    const wyRadio = await wy.getAccountFeed!("radio", 10);
    report.wyRadio = {
        available: wyRadio.available,
        needLogin: wyRadio.needLogin,
        itemType: wyRadio.itemType,
        count: wyRadio.items.length,
        nonEmptyArtwork: (wyRadio.items as IRemoteSong[]).filter((s) => Boolean(s.artwork)).length,
        items: describeSongs(wyRadio.items),
        rawKeys: (wyRadio.items as IRemoteSong[]).slice(0, 2).map((song) => {
            const raw = (song as IRemoteSong & { $raw?: Record<string, unknown> }).$raw ?? {};
            const album = (raw.al ?? raw.album) as Record<string, unknown> | undefined;
            return {
                topLevel: Object.keys(raw),
                albumKeys: album ? Object.keys(album) : [],
                albumPicKeys: album
                    ? Object.entries(album)
                          .filter(([key]) => /pic|cover/i.test(key))
                          .map(([key, value]) => `${key}=${String(value).slice(0, 80)}`)
                    : [],
                topPicKeys: Object.entries(raw)
                    .filter(([key]) => /pic|cover/i.test(key))
                    .map(([key, value]) => `${key}=${String(value).slice(0, 80)}`),
            };
        }),
    };

    // ── ② kg 猜你喜欢（featured）→ 点开 ──
    const kgFeatured = await kg.getAccountFeed!("featured", 10);
    const featuredSheets = describeSheets(kgFeatured.items);
    report.kgFeatured = {
        available: kgFeatured.available,
        itemType: kgFeatured.itemType,
        count: kgFeatured.items.length,
        nonEmptyArtwork: (kgFeatured.items as IRemoteSheetBrief[]).filter((s) => Boolean(s.artwork))
            .length,
        sheets: featuredSheets,
    };
    const featuredOpens = [];
    for (const sheet of (kgFeatured.items as IRemoteSheetBrief[]).slice(0, 3)) {
        if (sheet?.id) {
            featuredOpens.push(await openSheet("featured", sheet.id));
        }
    }
    report.kgFeaturedOpens = featuredOpens;

    // ── ③ kg 收藏歌单 / 我喜欢 → 逐张点开 ──
    for (const kind of ["playlists", "liked"] as const) {
        const feed = await kg.getAccountFeed!(kind, 10);
        report[`kg_${kind}`] = {
            available: feed.available,
            needLogin: feed.needLogin,
            itemType: feed.itemType,
            count: feed.items.length,
            sheets: describeSheets(feed.items),
        };
        const opens = [];
        for (const sheet of (feed.items as IRemoteSheetBrief[]).slice(0, 5)) {
            if (sheet?.id) {
                opens.push(await openSheet(kind, sheet.id));
            }
        }
        report[`kg_${kind}Opens`] = opens;
    }

    // ── ④ 回归 ──
    for (const kind of ["daily", "featured", "liked", "playlists"] as const) {
        const feed = await wy.getAccountFeed!(kind, 6);
        report[`wy_${kind}`] = {
            available: feed.available,
            needLogin: feed.needLogin,
            itemType: feed.itemType,
            count: feed.items.length,
            nonEmptyArtwork: (feed.items as IRemoteSong[]).filter((s) => Boolean(s.artwork)).length,
            items: kind === "daily" || kind === "liked" ? describeSongs(feed.items) : describeSheets(feed.items),
        };
    }
    for (const kind of ["daily", "liked", "radio"] as const) {
        const feed = await kg.getAccountFeed!(kind, 6);
        report[`kg_reg_${kind}`] = {
            available: feed.available,
            needLogin: feed.needLogin,
            itemType: feed.itemType,
            count: feed.items.length,
            nonEmptyArtwork: (feed.items as IRemoteSong[]).filter((s) => Boolean(s.artwork)).length,
            items: describeSongs(feed.items),
        };
    }

    fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2), "utf8");

    // 控制台摘要（便于直接读结论）
    console.log("[wy radio]", {
        count: (report.wyRadio as Record<string, unknown>).count,
        nonEmptyArtwork: (report.wyRadio as Record<string, unknown>).nonEmptyArtwork,
        rawKeys: (report.wyRadio as Record<string, unknown>).rawKeys,
    });
    console.log("[kg featured]", (report.kgFeatured as Record<string, unknown>).sheets);
    console.log("[kg featured opens]", report.kgFeaturedOpens);
    console.log("[kg playlists]", (report.kg_playlists as Record<string, unknown>).sheets);
    console.log("[kg playlists opens]", report.kg_playlistsOpens);
    console.log("[kg liked]", (report.kg_liked as Record<string, unknown>).sheets);
    console.log("[kg liked opens]", report.kg_likedOpens);
    for (const kind of ["daily", "featured", "liked", "playlists"]) {
        const value = report[`wy_${kind}`] as Record<string, unknown>;
        console.log(`[wy ${kind}]`, { count: value.count, itemType: value.itemType, cover: value.nonEmptyArtwork });
    }
    for (const kind of ["daily", "liked", "radio"]) {
        const value = report[`kg_reg_${kind}`] as Record<string, unknown>;
        console.log(`[kg reg ${kind}]`, { count: value.count, itemType: value.itemType, cover: value.nonEmptyArtwork });
    }
    console.log("[report]", OUT_FILE);
}

main().catch((error) => {
    console.error("[probe] FAILED", error);
    process.exitCode = 1;
});