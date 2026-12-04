/**
 * @file tools/probe-artist-adapter.ts
 * @description
 * 歌手 / 专辑适配器的**真实网络**验收脚本。
 *
 * 单测跑的是映射函数（喂假数据），证明不了「接口还活着、字段名没变、分页参数真的生效」。
 * 这个脚本直接打真接口，把结果打成表格 —— 改完适配器跑一遍，比翻十页 JSON 快。
 *
 * ## 用法
 *
 * ```bash
 * npx tsx tools/probe-artist-adapter.ts            # 全部平台
 * npx tsx tools/probe-artist-adapter.ts tx kw      # 只跑指定平台
 * ```
 *
 * ## 输出约定
 *
 * 每个平台 4 项检查，`✅` 通过 / `⚠️` 部分符合（能跑但和预期有差异）/ `❌` 失败。
 * 有 `❌` 时退出码 1。
 *
 * ## 已知差异（写死在断言里，别当成 bug）
 *
 * - `tx` 歌手歌曲**只有前 30 首热门**（`begin`/`num` 参数实测无效），第 2 页返回空；
 * - `kw` 没有独立歌手详情接口，`description` / `avatar` 会是空的；
 * - `wy` 的 `briefDesc` 实测是空字符串，没有粉丝数。
 */

import { createTxAdapter } from "../src/shared/platform-adapter/main/adapters/tx";
import { createKwAdapter } from "../src/shared/platform-adapter/main/adapters/kw";
import { createWyAdapter } from "../src/shared/platform-adapter/main/adapters/wy";
import type { IPlatformAdapter } from "../src/shared/platform-adapter/main/types";

/** 每个平台的取样歌手（挑的都是绝对热门，任何一个平台都该有数据） */
const SAMPLES: Record<string, { artist: string; artistId: string; albumIdHint?: string }> = {
    tx: { artist: "周杰伦", artistId: "0025NhlN2yWrP4" },
    kw: { artist: "周杰伦", artistId: "336" },
    wy: { artist: "周杰伦", artistId: "6452" },
};

const ADAPTERS: Record<string, { label: string; create: () => IPlatformAdapter }> = {
    tx: { label: "QQ 音乐", create: () => createTxAdapter() },
    kw: { label: "酷我", create: () => createKwAdapter() },
    wy: { label: "网易云", create: () => createWyAdapter() },
};

let failed = 0;

function report(symbol: string, label: string, detail: string) {
    if (symbol === "❌") {
        failed += 1;
    }
    console.log(`  ${symbol} ${label}${detail ? ` — ${detail}` : ""}`);
}

async function probe(platform: string) {
    const sample = SAMPLES[platform];
    const meta = ADAPTERS[platform];
    const adapter = meta.create();
    console.log(`\n=== ${platform}（${meta.label}） ${sample.artist} ===`);

    // ---- 1. 搜索歌手 ----
    let searchHitId = sample.artistId;
    if (!adapter.searchArtists) {
        report("❌", "searchArtists", "方法未实现");
    } else {
        try {
            const list = await adapter.searchArtists(sample.artist, 5);
            if (!list.length) {
                report("❌", "searchArtists", "返回空数组");
            } else {
                const first = list[0];
                const exact = list.some((item) => item.name === sample.artist);
                searchHitId = first.id;
                report(
                    exact ? "✅" : "⚠️",
                    "searchArtists",
                    `${list.length} 条，首条 ${first.id} / ${first.name}` +
                        `${first.songCount != null ? ` / ${first.songCount} 首` : ""}` +
                        `${first.avatar ? " / 有头像" : " / 无头像"}` +
                        `${exact ? "" : "（首条不是精确匹配，仅提示）"}`,
                );
            }
        } catch (e) {
            report("❌", "searchArtists", `抛错 ${(e as Error).message}`);
        }
    }

    // ---- 2. 歌手详情 ----
    if (!adapter.getArtistDetail) {
        report("❌", "getArtistDetail", "方法未实现");
    } else {
        try {
            const detail = await adapter.getArtistDetail(sample.artistId, 100);
            const okName = detail.name === sample.artist;
            const okSongs = detail.songs.length >= 20;
            report(
                okName && okSongs ? "✅" : "⚠️",
                "getArtistDetail",
                `name=${detail.name || "(空)"}` +
                    ` songs=${detail.songs.length}` +
                    ` total=${detail.total ?? "-"}` +
                    ` desc=${detail.description ? `${detail.description.length}字` : "无"}` +
                    ` avatar=${detail.avatar ? "有" : "无"}` +
                    ` album=${detail.albumCount ?? "-"}`,
            );
            if (detail.songs.length) {
                console.log(
                    `      前 3 首：${detail.songs
                        .slice(0, 3)
                        .map((song) => song.title)
                        .join(" / ")}`,
                );
            }
        } catch (e) {
            report("❌", "getArtistDetail", `抛错 ${(e as Error).message}`);
        }
    }

    // ---- 3. 歌手歌曲分页 ----
    if (!adapter.getArtistSongs) {
        report("❌", "getArtistSongs", "方法未实现");
    } else {
        try {
            const page1 = await adapter.getArtistSongs(sample.artistId, 1, 30);
            const page2 = await adapter.getArtistSongs(sample.artistId, 2, 30);
            const overlap = page1.songs.filter((song) =>
                page2.songs.some((other) => other.id === song.id),
            ).length;
            // tx 只有 30 首热门，第 2 页空是已知行为
            const page2ExpectedEmpty = platform === "tx";
            let symbol = "✅";
            let note = `第1页 ${page1.songs.length} 首（hasMore=${page1.hasMore}，total=${page1.total ?? "-"}），第2页 ${page2.songs.length} 首`;
            if (page1.songs.length === 0) {
                symbol = "❌";
                note = "第1页为空";
            } else if (page2ExpectedEmpty) {
                // tx：第 2 页必须空，且 hasMore 必须是 false ——
                // 否则 UI 会在首屏就发一次注定为空的「加载更多」
                const okEmpty = page2.songs.length === 0 && page1.hasMore === false;
                symbol = okEmpty ? "✅" : "❌";
                note += okEmpty
                    ? "（tx 预期为空，hasMore=false ✓）"
                    : "（tx 预期为空且 hasMore=false，实际不符）";
            } else if (page2.songs.length === 0) {
                symbol = "⚠️";
                note += "（第2页空，可能没有更多）";
            } else if (overlap > 0) {
                symbol = "❌";
                note += `（与第1页重复 ${overlap} 首，分页参数出错）`;
            }
            report(symbol, "getArtistSongs", note);
        } catch (e) {
            report("❌", "getArtistSongs", `抛错 ${(e as Error).message}`);
        }
    }

    // ---- 4. 专辑详情 ----
    if (!adapter.getAlbumDetail) {
        report("❌", "getAlbumDetail", "方法未实现");
    } else {
        try {
            // 专辑 id 从歌手歌曲里捞：比硬编码更不容易失效
            const seed = await adapter.getArtistSongs?.(sample.artistId, 1, 30);
            const albumId = seed?.songs.find((song) => song.albumId)?.albumId;
            if (!albumId) {
                report("⚠️", "getAlbumDetail", "歌手歌曲里没有带 albumId 的条目，跳过");
            } else {
                const album = await adapter.getAlbumDetail(albumId);
                const ok = Boolean(album.title) && album.songs.length > 0;
                report(
                    ok ? "✅" : "❌",
                    "getAlbumDetail",
                    `albumId=${albumId} title=${album.title || "(空)"}` +
                        ` songs=${album.songs.length}` +
                        ` artist=${album.artist ?? "-"}` +
                        ` date=${album.publishDate ?? "-"}` +
                        ` company=${album.company ?? "-"}` +
                        ` desc=${album.description ? `${album.description.length}字` : "无"}` +
                        ` artwork=${album.artwork ? "有" : "无"}`,
                );
            }
        } catch (e) {
            report("❌", "getAlbumDetail", `抛错 ${(e as Error).message}`);
        }
    }
}

async function main() {
    const requested = process.argv.slice(2).filter((arg) => arg in ADAPTERS);
    const platforms = requested.length ? requested : Object.keys(ADAPTERS);

    for (const platform of platforms) {
        await probe(platform);
    }

    console.log(`\n${failed === 0 ? "全部通过" : `${failed} 项失败`}`);
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error(`探针脚本崩了：${e?.stack ?? e}`);
    process.exit(1);
});
