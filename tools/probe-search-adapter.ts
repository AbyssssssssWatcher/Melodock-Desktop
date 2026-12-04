/**
 * @file tools/probe-search-adapter.ts
 * @description
 * 搜索能力（歌曲 / 专辑 / 歌单）的**真实网络**验收脚本。
 *
 * 单测跑的是映射函数（喂假数据），证明不了「接口还活着、字段名没变、分页参数真的生效」。
 * 这个脚本直接打真接口 —— 改完适配器跑一遍，比翻十页 JSON 快。
 *
 * ## 用法
 *
 * ```bash
 * npx tsx tools/probe-search-adapter.ts            # = all（专辑 + 歌单）
 * npx tsx tools/probe-search-adapter.ts album      # 只跑专辑（wy/tx/kw）
 * npx tsx tools/probe-search-adapter.ts sheet      # 只跑歌单（wy/tx/kw）
 * npx tsx tools/probe-search-adapter.ts song       # 只跑歌曲（wy/tx/kg/kw）
 * npx tsx tools/probe-search-adapter.ts all        # 三种都跑
 * npx tsx tools/probe-search-adapter.ts album wy   # 只跑 wy 的专辑
 * ```
 *
 * ## 输出约定
 *
 * 每个平台每种类型跑 4 个关键词（中文大众 / 歌名 / 日系外文 / 空结果用例），
 * 每条打印「条数 + 前 3 条关键字段 + 第 2 页是否有数据」。
 *
 * 三类各自的**硬检查**：
 * - 专辑 / 歌单：拿搜索结果里的 id 调 `getAlbumDetail` / `getSheetDetail`，确认拿到非空 title
 *   —— 这是「搜索结果能不能点进去」的硬标准；
 * - 歌曲（`kg`）：打印**补封面前后 `artwork` 的差异**，证明 `hydrateSearchCovers` 真的生效；
 * - 歌曲（`kw`）：`pn=0`（page 1）与 `pn=1`（page 2）结果必须不同，证明分页参数没写反；
 *   另有一条 `ℹ️` 的**模糊兜底盯防**（诱饵词 `qz7x9v2k4m8p1w3n5`）—— 酷我在 `vipver=1` 下
 *   对无匹配词会返回几条不相关的歌，这是平台行为（详见 `kw.ts` 的 `search()` 注释），
 *   出现 0 条反而说明参数集被改了、召回会变差，所以它**不计入失败**，只做提示。
 *
 * `❌` 失败 / `⚠️` 能跑但与预期有差异。有 `❌` 时退出码 1。
 *
 * ## 已知差异（写死在断言里，别当成 bug）
 *
 * - `wy` 对**垃圾关键词**也会返回结果（`zzzzzzqqqq` 命中语义兜底数据），
 *   所以 wy 的「空结果」一格只检查「不崩、结构稳定」，不要求 0 条；
 * - `qishui` **不实现**搜索（luna 接口没有免签名搜索），脚本直接跳过并说明；
 * - `kg` 的 `pagesize` 硬顶 30（传 50 静默只回 30），所以页大小用 30；
 * - `tx` 专辑 / 歌单的单页硬顶是 60（`n=100` 会静默空列表），脚本用 30 跑分页。
 */

import { createKgAdapter } from "../src/shared/platform-adapter/main/adapters/kg";
import { createKwAdapter } from "../src/shared/platform-adapter/main/adapters/kw";
import { createTxAdapter } from "../src/shared/platform-adapter/main/adapters/tx";
import { createWyAdapter } from "../src/shared/platform-adapter/main/adapters/wy";
import type {
    IPlatformAdapter,
    IPlatformSearchResult,
    IRemoteAlbumBrief,
    IRemoteSheetBrief,
} from "../src/shared/platform-adapter/main/types";

/** 验收关键词：中文大众 / 歌名·专辑名 / 日系外文 / 空结果用例 */
const KEYWORDS = ["周杰伦", "晴天", "YOASOBI", "zzzzzzqqqq"];

/** 空结果用例（这个关键词在 wy 之外的三家应当 0 条） */
const EMPTY_KEYWORD = "zzzzzzqqqq";

/** 分页用页大小（三家都支持；tx 的硬顶是 60、kg 的硬顶是 30） */
const PAGE_SIZE = 30;

/**
 * 「翻页漂移」容忍条数。
 *
 * 平台是「先按 offset 切页、再过滤失效条目」，所以第 2 页偶尔会与第 1 页重复 1~2 条
 * （实测 tx 歌单 Mobile 接口间歇复现 1 条）。这不是分页参数写错 —— 参数错会**大面积重复**
 * （通常等于整页），所以只有重复条数超过这个阈值才判失败。
 */
const DRIFT_TOLERANCE = 2;

/** 支持专辑 / 歌单搜索的平台 */
const ADAPTERS: Record<string, { label: string; create: () => IPlatformAdapter }> = {
    wy: { label: "网易云", create: () => createWyAdapter() },
    tx: { label: "QQ 音乐", create: () => createTxAdapter() },
    kw: { label: "酷我", create: () => createKwAdapter() },
};

/** 支持**歌曲**搜索的平台（kg 只有歌曲，没有专辑/歌单搜索） */
const SONG_ADAPTERS: Record<string, { label: string; create: () => IPlatformAdapter }> = {
    ...ADAPTERS,
    kg: { label: "酷狗", create: () => createKgAdapter() },
};

/** 不实现这些搜索的平台（打印出来，避免「以为是漏了」） */
const UNSUPPORTED: Record<string, string> = {
    kg: "酷狗只实现了歌曲搜索，没有专辑/歌单搜索接口（未实现）",
    qishui: "汽水只做歌单/单曲元信息解析，luna 没有免签名搜索（未实现）",
};

let failed = 0;

function report(symbol: string, label: string, detail: string) {
    if (symbol === "❌") {
        failed += 1;
    }
    console.log(`  ${symbol} ${label}${detail ? ` — ${detail}` : ""}`);
}

/** 打印前 3 条（字段按类型不同） */
function describeAlbum(item: IRemoteAlbumBrief): string {
    const parts = [item.id, item.title, item.artist ?? "-"];
    if (item.publishDate) {
        parts.push(item.publishDate);
    }
    if (item.songCount != null) {
        parts.push(`${item.songCount} 首`);
    }
    return parts.join(" / ");
}

function describeSheet(item: IRemoteSheetBrief): string {
    const parts = [item.id, item.title, item.creator ?? "-"];
    parts.push(item.playCount != null ? `${item.playCount} 播放` : "无播放量");
    if (item.songCount != null) {
        parts.push(`${item.songCount} 首`);
    }
    return parts.join(" / ");
}

/**
 * 跑一种类型（专辑 / 歌单）的全部关键词。
 *
 * @param platform 平台 key
 * @param adapter 适配器
 * @param kind `album` / `sheet`
 * @returns 第一条有数据的结果（给后面的「id 能不能点进去」用）
 */
async function probeKind(
    platform: string,
    adapter: IPlatformAdapter,
    kind: "album" | "sheet",
): Promise<IRemoteAlbumBrief | IRemoteSheetBrief | null> {
    const label = kind === "album" ? "searchAlbums" : "searchSheets";
    const method =
        kind === "album"
            ? adapter.searchAlbums?.bind(adapter)
            : adapter.searchSheets?.bind(adapter);

    if (!method) {
        report("❌", label, "方法未实现");
        return null;
    }

    let firstHit: IRemoteAlbumBrief | IRemoteSheetBrief | null = null;

    for (const keyword of KEYWORDS) {
        try {
            const page1 = await method(keyword, 1, PAGE_SIZE);
            const count = page1.items.length;
            const isExpectEmpty = keyword === EMPTY_KEYWORD;

            if (count === 0) {
                // 空结果用例返回 0 条是**期望结果**；普通关键词返回 0 条才是失败
                report(
                    isExpectEmpty ? "✅" : "❌",
                    `${label}「${keyword}」`,
                    `0 条（total=${page1.total ?? "-"}，isEnd=${page1.isEnd}）` +
                        (isExpectEmpty ? "（空结果用例，符合预期）" : "（该有关键词却有 0 条）"),
                );
                continue;
            }

            const preview = page1.items
                .slice(0, 3)
                .map((item) =>
                    kind === "album"
                        ? describeAlbum(item as IRemoteAlbumBrief)
                        : describeSheet(item as IRemoteSheetBrief),
                )
                .join(" | ");

            if (isExpectEmpty) {
                // wy 会按语义兜底返回结果（实测 `zzzzzzqqqq` 命中「风林火山」），属已知行为
                report(
                    "⚠️",
                    `${label}「${keyword}」`,
                    `${count} 条（total=${page1.total ?? "-"}）—— 空结果用例却有数据` +
                        `（${platform === "wy" ? "wy 的语义兜底，已知行为" : "需要排查：不该有结果"}）→ ${preview}`,
                );
                continue;
            }

            // 第 2 页：验证分页参数真的生效（不能与第 1 页重复）
            const page2 = await method(keyword, 2, PAGE_SIZE);
            const firstPageIds = new Set(page1.items.map((item) => item.id));
            const overlap = page2.items.filter((item) => firstPageIds.has(item.id)).length;
            let pageNote: string;
            let symbol = "✅";
            if (!page2.items.length) {
                pageNote = "第 2 页为空（已到底）";
            } else if (overlap > DRIFT_TOLERANCE) {
                symbol = "❌";
                pageNote = `第 2 页 ${page2.items.length} 条但与第 1 页重复 ${overlap} 条（分页参数错了）`;
            } else if (overlap > 0) {
                // 平台侧「先分页、后过滤」导致的 1~2 条漂移：UI 按 platform+id 去重，不会显示两遍
                symbol = "⚠️";
                pageNote =
                    `第 2 页 ${page2.items.length} 条，与第 1 页重复 ${overlap} 条 ` +
                    "（平台翻页漂移，非参数错误；UI 按 platform+id 去重）";
            } else {
                pageNote = `第 2 页 ${page2.items.length} 条（与第 1 页零重叠 ✓）`;
            }

            report(
                symbol,
                `${label}「${keyword}」`,
                `${count} 条（total=${page1.total ?? "-"}，isEnd=${page1.isEnd}）→ ${preview}\n       ${pageNote}`,
            );

            if (!firstHit) {
                firstHit = page1.items[0];
            }
        } catch (error) {
            report("❌", `${label}「${keyword}」`, `抛错 ${(error as Error).message}`);
        }
    }

    return firstHit;
}

/**
 * 「搜索结果能不能点进去」的硬检查：拿搜索结果里的 id 调详情接口。
 *
 * @param platform 平台 key
 * @param adapter 适配器
 * @param kind `album` / `sheet`
 * @param hit 搜索结果第一条
 */
async function probeDetail(
    platform: string,
    adapter: IPlatformAdapter,
    kind: "album" | "sheet",
    hit: IRemoteAlbumBrief | IRemoteSheetBrief | null,
) {
    if (!hit) {
        report("⚠️", kind === "album" ? "getAlbumDetail" : "getSheetDetail", "没有搜索结果可验证，跳过");
        return;
    }

    if (kind === "album") {
        const brief = hit as IRemoteAlbumBrief;
        if (!adapter.getAlbumDetail) {
            report("❌", "getAlbumDetail", "方法未实现");
            return;
        }
        try {
            const album = await adapter.getAlbumDetail(brief.id);
            const ok = Boolean(album.title);
            report(
                ok ? "✅" : "❌",
                "getAlbumDetail（搜索结果 id 能点进去）",
                `搜索 id=${brief.id}「${brief.title}」→ 详情 title=「${album.title || "(空)"}」` +
                    ` songs=${album.songs.length}` +
                    ` artist=${album.artist ?? "-"}` +
                    ` date=${album.publishDate ?? "-"}`,
            );
        } catch (error) {
            report("❌", "getAlbumDetail", `抛错 ${(error as Error).message}`);
        }
        return;
    }

    const brief = hit as IRemoteSheetBrief;
    if (!adapter.getSheetDetail) {
        report("❌", "getSheetDetail", "方法未实现");
        return;
    }
    try {
        const sheet = await adapter.getSheetDetail(brief.id);
        const ok = Boolean(sheet.title);
        report(
            ok ? "✅" : "❌",
            "getSheetDetail（搜索结果 id 能点进去）",
            `搜索 id=${brief.id}「${brief.title}」→ 详情 title=「${sheet.title || "(空)"}」` +
                ` songs=${sheet.songs.length}` +
                ` declaredTotal=${sheet.declaredTotal}`,
        );
    } catch (error) {
        report("❌", "getSheetDetail", `抛错 ${(error as Error).message}`);
    }
}

async function probePlatform(platform: string, kinds: Array<"album" | "sheet">) {
    const meta = ADAPTERS[platform];
    const adapter = meta.create();
    console.log(`\n=== ${platform}（${meta.label}） ===`);

    for (const kind of kinds) {
        const hit = await probeKind(platform, adapter, kind);
        await probeDetail(platform, adapter, kind, hit);
    }
}

/** 一条歌曲搜索结果的摘要（前 3 条打印用） */
function describeSong(song: IPlatformSearchResult["songs"][number]): string {
    return [
        song.id,
        song.title,
        song.artist || "-",
        `${song.duration}s`,
        song.artwork ? "有封面" : "无封面",
    ].join(" / ");
}

/**
 * 跑**歌曲**搜索（wy / tx / kg / kw 四家）。
 *
 * 三类额外检查：
 * 1. 第 2 页与第 1 页必须零重叠（分页参数没写反）；
 * 2. `kg`：打印补封面前后 `artwork` 的差异，证明 `hydrateSearchCovers` 生效；
 * 3. `kw`：显式对比 page 1 / page 2 的首条 id（`pn` 是 0-based，最容易写反）。
 *
 * @param platform 平台 key
 * @param adapter 适配器
 */
async function probeSong(platform: string, adapter: IPlatformAdapter) {
    let firstHit: IPlatformSearchResult | null = null;

    for (const keyword of KEYWORDS) {
        const isExpectEmpty = keyword === EMPTY_KEYWORD;
        try {
            const page1 = await adapter.search(keyword, 1);
            if (!page1) {
                report("❌", "search", "返回 null（等于「本平台无搜索能力」），但它本该有实现");
                continue;
            }

            const count = page1.songs.length;
            if (count === 0) {
                report(
                    isExpectEmpty ? "✅" : "❌",
                    `search「${keyword}」`,
                    `0 条（total=${page1.total}，isEnd=${page1.isEnd}）` +
                        (isExpectEmpty ? "（空结果用例，符合预期）" : "（该有关键词却有 0 条）"),
                );
                continue;
            }

            const preview = page1.songs.slice(0, 3).map(describeSong).join(" | ");

            // 第 2 页：分页参数是否真的生效
            const page2 = await adapter.search(keyword, 2);
            const firstPageIds = new Set(page1.songs.map((song) => song.id));
            const page2Songs = page2?.songs ?? [];
            const overlap = page2Songs.filter((song) => firstPageIds.has(song.id)).length;
            let pageNote: string;
            let symbol = "✅";
            if (!page2Songs.length) {
                pageNote = "第 2 页为空（已到底）";
            } else if (overlap > DRIFT_TOLERANCE) {
                symbol = "❌";
                pageNote = `第 2 页 ${page2Songs.length} 条但与第 1 页重复 ${overlap} 条（分页参数错了）`;
            } else if (overlap > 0) {
                symbol = "⚠️";
                pageNote =
                    `第 2 页 ${page2Songs.length} 条，与第 1 页重复 ${overlap} 条 ` +
                    "（平台翻页漂移，非参数错误；UI 按 platform+id 去重）";
            } else {
                pageNote = `第 2 页 ${page2Songs.length} 条（与第 1 页零重叠 ✓，首条 ${page2Songs[0].id}）`;
            }

            if (isExpectEmpty && platform !== "wy") {
                // tx / kg / kw 对垃圾关键词应当是 0 条；有数据说明接口口径变了，值得看一眼
                symbol = "⚠️";
                pageNote = `空结果用例却有 ${count} 条（total=${page1.total}）`;
            }

            report(
                symbol,
                `search「${keyword}」`,
                `${count} 条（pageSize=${page1.pageSize}，total=${page1.total}，isEnd=${page1.isEnd}）→ ${preview}\n       ${pageNote}`,
            );

            if (!firstHit && !isExpectEmpty) {
                firstHit = page1;
            }
        } catch (error) {
            report("❌", `search「${keyword}」`, `抛错 ${(error as Error).message}`);
        }
    }

    // ---- kg：补封面前后对比 ----
    if (platform === "kg" && firstHit) {
        if (!adapter.hydrateSearchCovers) {
            report("❌", "hydrateSearchCovers", "方法未实现（kg 搜索结果需要它补封面）");
            return;
        }

        // 1) 自然覆盖率：搜索接口自带 `trans_param.union_cover`，大多数条目本来就有封面
        const naturalMissing = firstHit.songs.filter((song) => !song.artwork).length;
        console.log(
            `       搜索自带封面：${firstHit.songs.length - naturalMissing}/${firstHit.songs.length} 条` +
                `（缺 ${naturalMissing} 条，缺失的才需要 album/info 兜底）`,
        );

        // 2) 强制去掉封面再补 —— 这是唯一能证明「批量补封面」真的走通的办法。
        //    只统计「补前没有、补后有」的条数：把 undefined 换成另一个 undefined 不算生效。
        const stripped = firstHit.songs.map((song) => ({ ...song, artwork: undefined }));
        try {
            const hydrated = await adapter.hydrateSearchCovers(stripped);
            const restored = hydrated.filter((song) => Boolean(song.artwork)).length;
            const sample = hydrated.find((song) => song.artwork)?.artwork ?? "(全无)";
            const rate = stripped.length ? Math.round((restored / stripped.length) * 100) : 0;
            report(
                restored > 0 ? "✅" : "❌",
                "hydrateSearchCovers（清空 artwork 后回填）",
                `${stripped.length} 条清空 → 回填 ${restored} 条（${rate}%）` +
                    `；示例 artwork=${sample}`,
            );
        } catch (error) {
            report("❌", "hydrateSearchCovers", `抛错 ${(error as Error).message}`);
        }
        return;
    }

    // ---- kw：pn 0-based 验证（page 1 与 page 2 首条必须不同）+ 模糊兜底盯防 ----
    if (platform === "kw" && firstHit) {
        try {
            const page1 = await adapter.search("周杰伦", 1);
            const page2 = await adapter.search("周杰伦", 2);
            const id1 = page1?.songs[0]?.id ?? "";
            const id2 = page2?.songs[0]?.id ?? "";
            report(
                id1 && id2 && id1 !== id2 ? "✅" : "❌",
                "分页方向（pn 0-based）",
                `page1 首条 ${id1 || "(空)"} / page2 首条 ${id2 || "(空)"}` +
                    (id1 && id2 && id1 !== id2 ? "（不同 ✓）" : "（相同或缺失 → pn 可能没减 1）"),
            );
        } catch (error) {
            report("❌", "分页方向（pn 0-based）", `抛错 ${(error as Error).message}`);
        }

        /**
         * 模糊兜底盯防（**不是失败项**，两种结果都只提示）。
         *
         * 酷我在 `vipver=1`（本适配器的取值）下，对**完全无匹配**的关键词会走模糊兜底：
         * 实测 `qz7x9v2k4m8p1w3n5` 返回 `TOTAL=6` + 6 条毫不相关的歌。这是平台行为，
         * 而 `vipver` 不能去掉 —— 去掉会显著掉召回（`叶惠美` 17 条 vs 160 条、
         * `YOASOBI` 220 条 vs 3600 条）。详见 `kw.ts` 里 `search()` 的注释。
         *
         * 所以这里只打印实际形态：一旦哪天空了，说明有人动了参数集，需要重新核对召回。
         */
        try {
            const fuzzy = await adapter.search("qz7x9v2k4m8p1w3n5", 1);
            const count = fuzzy?.songs.length ?? 0;
            const first = fuzzy?.songs[0]?.title ?? "-";
            report(
                "ℹ️",
                "模糊兜底（诱饵词 qz7x9v2k4m8p1w3n5）",
                count > 0
                    ? `${count} 条（total=${fuzzy?.total}），首条「${first}」→ 平台模糊兜底，` +
                          "vipver=1 的已知行为，不是 bug（去掉 vipver 会掉召回）"
                    : "0 条 → 参数集可能被改了（`vipver` 被去掉？）" +
                          "，请核对 kw.ts 注释：那会让「叶惠美 / YOASOBI」这类词大幅掉召回",
            );
        } catch (error) {
            report("ℹ️", "模糊兜底（诱饵词）", `抛错 ${(error as Error).message}`);
        }
    }
}

async function main() {
    const args = process.argv.slice(2);
    const kindArg = args.find(
        (arg) => arg === "album" || arg === "sheet" || arg === "song" || arg === "all",
    );
    const kinds: Array<"album" | "sheet" | "song"> =
        kindArg === "album"
            ? ["album"]
            : kindArg === "sheet"
                ? ["sheet"]
                : kindArg === "song"
                    ? ["song"]
                    : ["album", "sheet", "song"];

    const platformArgs = args.filter((arg) => arg in SONG_ADAPTERS);
    // 不指定平台时：跑歌曲就带上 kg（四家），只跑专辑/歌单就只跑三家
    const platformPool = kinds.includes("song") ? SONG_ADAPTERS : ADAPTERS;
    const platforms = platformArgs.length ? platformArgs : Object.keys(platformPool);

    console.log(
        `探针：${kinds.join(" + ")} × ${platforms.join(", ")}（每格 ${KEYWORDS.length} 个关键词，页大小 ${PAGE_SIZE}）`,
    );

    for (const platform of platforms) {
        // 歌曲支持四家（含 kg），专辑/歌单只有三家
        const supportsBrief = platform in ADAPTERS;
        const briefKinds = kinds.filter((kind) => kind !== "song");
        if (briefKinds.length && !supportsBrief) {
            console.log(`\n=== ${platform}（${SONG_ADAPTERS[platform].label}） ===`);
            for (const kind of briefKinds) {
                console.log(`  ⏭️ ${kind}：${UNSUPPORTED[platform] ?? "该平台不支持"}`);
            }
        } else if (supportsBrief) {
            await probePlatform(platform, briefKinds);
        }

        if (kinds.includes("song")) {
            const meta = SONG_ADAPTERS[platform];
            if (!supportsBrief) {
                console.log(`\n=== ${platform}（${meta.label}）歌曲 ===`);
            } else {
                console.log(`  --- ${meta.label} 歌曲 ---`);
            }
            await probeSong(platform, meta.create());
        }
    }

    for (const [platform, reason] of Object.entries(UNSUPPORTED)) {
        if (platform === "kg") {
            continue;
        }
        console.log(`\n=== ${platform} ===\n  ⏭️ 跳过：${reason}`);
    }

    console.log(`\n${failed === 0 ? "全部通过" : `${failed} 项失败`}`);
    process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
    console.error(`探针脚本崩了：${e?.stack ?? e}`);
    process.exit(1);
});
