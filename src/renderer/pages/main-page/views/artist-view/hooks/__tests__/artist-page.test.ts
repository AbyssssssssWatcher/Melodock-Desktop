/**
 * @file artist-view · 歌手页纯逻辑单测
 * @description
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/artist-view/hooks/__tests__/artist-page.test.ts`
 *
 * 覆盖 `hooks/artist-page.ts` 的四类逻辑，每一条都对应一个**实测过的平台行为**
 * （适配器还在并行开发，所以这里不 mock 请求，只测纯函数）：
 *
 * 1. 首屏：`getArtistDetail` 的返回怎么归一化，空歌手（适配器失败降级）怎么落状态；
 * 2. 翻页：第二页 append + 去重 —— **空页 + `hasMore: false` 必须正常结束**，
 *    这是 QQ 音乐 `getArtistSongs(page >= 2)` 的常态（它的 `begin` / `num` 无效，
 *    一次只给 30 首热门），绝不能当成错误；
 * 3. 重置：换歌手（platform / id 变化）时列表必须是**覆盖**而不是接在旧歌后面；
 * 4. 标题栏文案：统计与别名「有才显示」，且别名要去掉与歌手名重复的项。
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { IRemoteArtist, IRemoteSong } from "@shared/platform-adapter/main/types";
import { RequestStateCode } from "@/common/constant";
import {
    applyArtistPage,
    buildArtistAvailabilityHint,
    buildArtistFirstPage,
    buildArtistPartialNote,
    buildArtistStats,
    isArtistListPartial,
    isArtistPayloadMissing,
    isArtistPlatform,
    mergeArtistPage,
    nextArtistState,
    resolveArtistAlias,
    resolveArtistTotal,
    resolveFirstPageHasMore,
} from "../artist-page";

/**
 * 造一首歌。
 *
 * @param id 歌曲 id
 * @param platform 平台
 * @returns 最小可用的 `IRemoteSong`
 */
function song(id: string, platform = "tx"): IRemoteSong {
    return {
        platform,
        id,
        title: `歌曲 ${id}`,
        artist: "周杰伦",
        duration: 200,
    } as IRemoteSong;
}

/**
 * 造一份歌手详情。
 *
 * @param overrides 覆盖字段
 * @returns 歌手详情
 */
function detail(overrides: Partial<IRemoteArtist> = {}): IRemoteArtist {
    return {
        platform: "tx",
        id: "0025NhlN2yWrP4",
        name: "周杰伦",
        songs: [],
        ...overrides,
    };
}

/* ── 1. 首屏 ──────────────────────────────────────────── */

/**
 * 首屏**永远**不声称「还有下一页」。
 *
 * 这是本批改动最核心的断言：`getArtistDetail` 一次只给平台开放的热门前 N 首，
 * 且没有 hasMore 信号。以前用「total > songs.length」硬推，`tx` 的周杰伦
 * （total 979 / 首屏 30）必然被判成「还有下一页」→ 首屏就发一次注定为空的
 * `getArtistSongs(page = 2)`（tx 的 begin/num 无效）→ 底部闪一下 loading。
 * 现在靠 `total` 出文案，`hasMore` 一律 false，那次白请求彻底消失。
 */
test("首屏 · total 远大于首屏条数也不声称「还有下一页」（不再白请求一次空页）", () => {
    const first = buildArtistFirstPage(
        detail({ songs: [song("1"), song("2"), song("3")], total: 979 }),
    );

    assert.equal(first.songs.length, 3);
    assert.equal(first.detail?.name, "周杰伦");
    assert.equal(first.detail?.total, 979);
    // 关键：不是 PARTLY_DONE（否则 IntersectionObserver 会立刻发一次空请求）
    assert.equal(first.state, RequestStateCode.FINISHED);
});

test("首屏 · total 就等于首屏条数 → 结束", () => {
    const first = buildArtistFirstPage(detail({ songs: [song("1"), song("2")], total: 2 }));

    assert.equal(first.state, RequestStateCode.FINISHED);
});

test("首屏 · 平台不给 total 也没给 songCount → 结束", () => {
    const first = buildArtistFirstPage(detail({ songs: [song("1")] }));

    assert.equal(first.state, RequestStateCode.FINISHED);
});

test("首屏 · 空歌手（适配器失败降级）→ FINISHED 且一首都没有，不是「加载中」", () => {
    const first = buildArtistFirstPage(detail({ name: "", songs: [] }));

    assert.deepEqual(first.songs, []);
    assert.equal(first.state, RequestStateCode.FINISHED);
});

test("首屏 · 适配器返回 null → 归一化成空歌手而不是崩", () => {
    const first = buildArtistFirstPage(null);

    assert.equal(first.detail, null);
    assert.deepEqual(first.songs, []);
    assert.equal(first.state, RequestStateCode.FINISHED);
});

test("首屏 · songs 不是数组（脏数据）→ 当空处理", () => {
    const broken = { ...detail(), songs: undefined } as unknown as IRemoteArtist;
    const first = buildArtistFirstPage(broken);

    assert.deepEqual(first.songs, []);
    assert.equal(first.state, RequestStateCode.FINISHED);
});

test("首屏 · songCount 不等于 total 时也不推 hasMore（只影响文案）", () => {
    const first = buildArtistFirstPage(
        detail({ songs: [song("1"), song("2")], songCount: 88 }),
    );

    assert.equal(first.state, RequestStateCode.FINISHED);
});

test("resolveFirstPageHasMore · 读适配器的 hasMoreSongs，缺失/为 false 时不翻页", () => {
    assert.equal(resolveFirstPageHasMore(null), false);
    // 关键回归：`total` 大但适配器没说能翻 —— 不许猜（tx 周杰伦 979 首但只有 30 首可拿）
    assert.equal(resolveFirstPageHasMore(detail({ songs: [song("1")], total: 979 })), false);
    assert.equal(
        resolveFirstPageHasMore(detail({ songs: [song("1")], total: 979, hasMoreSongs: false })),
        false,
    );
    // 适配器明说能翻（kw / wy）—— 必须放行，否则 1708 首只显示 100 首
    assert.equal(
        resolveFirstPageHasMore(detail({ songs: [song("1")], total: 1708, hasMoreSongs: true })),
        true,
    );
});

/* ── 2. 翻页 append / 空页结束 ───────────────────────── */

test("第二页 · 有歌 + hasMore → append 且继续可加载", () => {
    const first = [song("1"), song("2")];
    const result = applyArtistPage(first, {
        songs: [song("3"), song("4")],
        hasMore: true,
    });

    assert.deepEqual(
        result.songs.map((item) => item.id),
        ["1", "2", "3", "4"],
    );
    assert.equal(result.state, RequestStateCode.PARTLY_DONE);
});

test("第二页 · 重复的歌曲按 platform:id 去重，不去重会撞 MusicList 的 key", () => {
    const first = [song("1"), song("2")];
    const result = applyArtistPage(first, {
        songs: [song("2"), song("3"), song("1")],
        hasMore: false,
    });

    assert.deepEqual(
        result.songs.map((item) => item.id),
        ["1", "2", "3"],
    );
    assert.equal(result.state, RequestStateCode.FINISHED);
});

test("第二页 · 空页 + hasMore=false → 列表不变、状态 FINISHED（QQ 音乐常态，不能报错）", () => {
    const first = [song("1"), song("2")];
    const result = applyArtistPage(first, { songs: [], hasMore: false });

    assert.deepEqual(
        result.songs.map((item) => item.id),
        ["1", "2"],
    );
    assert.equal(result.state, RequestStateCode.FINISHED);
});

test("第二页 · hasMore=true 但一条新的都没拿到 → 收敛成 FINISHED，避免死循环翻页", () => {
    const first = [song("1")];
    const result = applyArtistPage(first, { songs: [song("1")], hasMore: true });

    assert.deepEqual(
        result.songs.map((item) => item.id),
        ["1"],
    );
    assert.equal(result.state, RequestStateCode.FINISHED);
});

test("第二页 · 请求抛错（page 为 null）→ 保持已有列表并结束", () => {
    const first = [song("1")];
    const result = applyArtistPage(first, null);

    assert.deepEqual(
        result.songs.map((item) => item.id),
        ["1"],
    );
    assert.equal(result.state, RequestStateCode.FINISHED);
});

test("第二页 · 首屏就是空的（prev 为 undefined）→ 仍然是空 + FINISHED", () => {
    const result = applyArtistPage(undefined, { songs: [], hasMore: false });

    assert.deepEqual(result.songs, []);
    assert.equal(result.state, RequestStateCode.FINISHED);
});

test("mergeArtistPage · 不修改入参数组", () => {
    const prev = [song("1")];
    mergeArtistPage(prev, [song("2")]);

    assert.equal(prev.length, 1);
});

/* ── 3. 换歌手重置 ───────────────────────────────────── */

test("换歌手 · 首屏是覆盖而不是 append，旧歌手的歌不会残留", () => {
    // 歌手 A 的页面已经加载了一页
    const artistA = buildArtistFirstPage(
        detail({ id: "A", name: "周杰伦", songs: [song("a1"), song("a2")], total: 50 }),
    );
    assert.equal(artistA.songs.length, 2);

    // 跳到歌手 B（platform 也变了）：重新构建首屏，只吃 B 的详情
    const artistB = buildArtistFirstPage(
        detail({
            platform: "wy",
            id: "6452",
            name: "陈奕迅",
            songs: [song("b1", "wy")],
            total: 30,
        }),
    );

    assert.deepEqual(
        artistB.songs.map((item) => `${item.platform}:${item.id}`),
        ["wy:b1"],
    );
    assert.equal(artistB.detail?.name, "陈奕迅");
    assert.equal(artistB.state, RequestStateCode.FINISHED);
});

test("换歌手 · 新歌手拿不到数据时列表为空，不会留着上一个歌手", () => {
    const artistB = buildArtistFirstPage(null);

    assert.deepEqual(artistB.songs, []);
    assert.equal(artistB.state, RequestStateCode.FINISHED);
});

/* ── 4. 状态推断与文案 ───────────────────────────────── */

test("nextArtistState · 列表为空一律 FINISHED", () => {
    assert.equal(
        nextArtistState({ songCount: 0, hasMore: true, appendedCount: 0 }),
        RequestStateCode.FINISHED,
    );
});

test("统计 · 有 total 和 albumCount 时两项都显示", () => {
    assert.deepEqual(
        buildArtistStats(detail({ total: 1234, albumCount: 42, songs: [song("1")] })),
        ["共 1234 首歌曲", "42 张专辑"],
    );
});

test("统计 · 平台不给字段时只显示能给的那一项", () => {
    // kw 拿不到 albumCount
    assert.deepEqual(buildArtistStats(detail({ total: 30 })), ["共 30 首歌曲"]);
    // 只有歌曲条数（没有 total / songCount）
    assert.deepEqual(buildArtistStats(detail({ songs: [song("1"), song("2")] })), [
        "共 2 首歌曲",
    ]);
});

test("统计 · 什么都不知道时返回空数组（整行不渲染）", () => {
    assert.deepEqual(buildArtistStats(null), []);
    assert.deepEqual(buildArtistStats(detail()), []);
});

test("resolveArtistTotal · 优先级 total > songCount > 首屏条数", () => {
    assert.equal(
        resolveArtistTotal({ total: 100, songCount: 50, songs: [song("1")] }),
        100,
    );
    assert.equal(resolveArtistTotal({ songCount: 50, songs: [song("1")] }), 50);
    assert.equal(resolveArtistTotal({ songs: [song("1"), song("2")] }), 2);
    assert.equal(resolveArtistTotal({}), 0);
});

test("别名 · 去掉与歌手名重复的项（tx 的 alias 里常混着本名）", () => {
    assert.deepEqual(
        resolveArtistAlias({
            name: "周杰伦",
            alias: ["周杰伦", "Jay Chou", "周董", "  "],
        }),
        ["Jay Chou", "周董"],
    );
});

test("别名 · 大小写 / 空白不同的同一个名字也去重", () => {
    assert.deepEqual(
        resolveArtistAlias({ name: "Jay Chou", alias: ["jaychou", "JAY CHOU"] }),
        [],
    );
});

test("别名 · 没有 alias 时返回空数组", () => {
    assert.deepEqual(resolveArtistAlias({ name: "周杰伦" }), []);
    assert.deepEqual(resolveArtistAlias(null), []);
});

test("平台校验 · 只认已知平台（手改地址栏的脏值要挡在外面）", () => {
    assert.equal(isArtistPlatform("tx"), true);
    assert.equal(isArtistPlatform("wy"), true);
    assert.equal(isArtistPlatform("qq"), false);
    assert.equal(isArtistPlatform(""), false);
    assert.equal(isArtistPlatform(undefined), false);
});

/* ── 5. 「只开放热门前 N 首」的说明文案 ────────────────── */

test("截断说明 · tx（共 979 首 / 展示 30 首 / 不能翻页）→ 需要说明", () => {
    const info = { total: 979, shownCount: 30, hasMore: false };

    assert.equal(isArtistListPartial(info), true);
    assert.equal(buildArtistPartialNote(info), "展示热门前 30 首");
    assert.equal(
        buildArtistAvailabilityHint("QQ 音乐", 30),
        "QQ 音乐仅开放该歌手热门前 30 首",
    );
});

test("截断说明 · 还能继续加载（hasMore）时不说明 —— 滚下去就有，不用解释", () => {
    const info = { total: 589, shownCount: 100, hasMore: true };

    assert.equal(isArtistListPartial(info), false);
    assert.equal(buildArtistPartialNote(info), null);
});

test("截断说明 · 总数等于展示数（已全部给出）时不说明", () => {
    assert.equal(isArtistListPartial({ total: 30, shownCount: 30, hasMore: false }), false);
});

test("截断说明 · 平台不给 total 时不说明（不能凭空造一个「共 0 首」）", () => {
    assert.equal(isArtistListPartial({ total: 0, shownCount: 30, hasMore: false }), false);
});

test("截断说明 · 一首都没展示时交给空态，不叠一句截断说明", () => {
    assert.equal(isArtistListPartial({ total: 979, shownCount: 0, hasMore: false }), false);
});

test("截断说明 · 平台名为空时文案不自带多余前缀", () => {
    assert.equal(buildArtistAvailabilityHint("", 30), "仅开放该歌手热门前 30 首");
    assert.equal(buildArtistAvailabilityHint("  ", 30), "仅开放该歌手热门前 30 首");
    // 平台名就在句首，中文不加空格
    assert.equal(
        buildArtistAvailabilityHint("网易云音乐", 100),
        "网易云音乐仅开放该歌手热门前 100 首",
    );
});

test("截断说明 · 「共 N 首」用 total，不是列表条数", () => {
    // 周杰伦：total 979 / 列表 30 —— 页头必须写 979
    const stats = buildArtistStats(detail({ total: 979, songs: Array.from({ length: 30 }, (_, i) => song(String(i))) }));

    assert.deepEqual(stats, ["共 979 首歌曲"]);
    assert.equal(resolveArtistTotal(detail({ total: 979 })), 979);
});

/* ── 6. 空壳歌手兜底（第 3 层） ───────────────────────── */

test("空壳判定 · 详情为 null → 算空壳（适配器失败降级）", () => {
    assert.equal(isArtistPayloadMissing(null), true);
    assert.equal(isArtistPayloadMissing(undefined), true);
});

test("空壳判定 · 名字是空串 → 算空壳", () => {
    assert.equal(isArtistPayloadMissing(detail({ name: "", songs: [] })), true);
});

test("空壳判定 · 名字是纯空白 → 算空壳（不能只判 length === 0）", () => {
    assert.equal(isArtistPayloadMissing(detail({ name: "   ", songs: [] })), true);
    assert.equal(isArtistPayloadMissing(detail({ name: "\t\n ", songs: [] })), true);
});

test("空壳判定 · 有名字 + 0 首 + total 未声明 → 不是空壳（新号 / 平台没给总数）", () => {
    assert.equal(isArtistPayloadMissing(detail({ name: "周杰伦", songs: [] })), false);
});

test("空壳判定 · 有名字有歌 → 不是空壳（total 是 0 也一样，作品本身就是证据）", () => {
    assert.equal(
        isArtistPayloadMissing(detail({ name: "周杰伦", songs: [song("1")] })),
        false,
    );
    assert.equal(
        isArtistPayloadMissing(detail({ name: "周杰伦", songs: [song("1")], total: 0 })),
        false,
    );
});

test("空壳判定 · songs 是脏数据时按 0 首算（不能因为字段缺失就抛错）", () => {
    // total 未声明 → 不是空壳
    const broken = {
        ...detail({ name: "陈奕迅" }),
        songs: undefined,
    } as unknown as IRemoteArtist;
    assert.equal(isArtistPayloadMissing(broken), false);

    // total 明说 0 且 songs 取不到 → 与「0 首 + total:0」等价，判空壳
    const brokenWithZero = {
        ...detail({ name: "陈奕迅", total: 0 }),
        songs: undefined,
    } as unknown as IRemoteArtist;
    assert.equal(isArtistPayloadMissing(brokenWithZero), true);
});

/* ── 空壳歌手的第二种形态：有名字但平台明说 0 首 ─────────── */

test("isArtistPayloadMissing · 有名字 + 0 首 + total:0 → 判空壳", () => {
    // 实测网易云 `冠佑`(artistid 30525174，musicSize=0)：name 非空、songs 空、total 正好 0。
    // 注意这是**防御性**判据：该号当前排在候选第二位（平台首条是 2 首的正常号），
    // picker 取首条时选不中它 —— 这条覆盖的是「平台把零作品号排到首位」的情形。
    assert.equal(
        isArtistPayloadMissing(detail({ name: "冠佑", songs: [], total: 0 })),
        true,
    );
});

test("isArtistPayloadMissing · 有名字 + 0 首但 total 缺失 → 不判空壳（无证据）", () => {
    // `undefined` 是「平台没声明」，不是「平台说没有」。算成空壳会把所有
    // 不返回总数的平台/字段改名一律判成死号。
    assert.equal(
        isArtistPayloadMissing(detail({ name: "冠佑", songs: [], total: undefined })),
        false,
    );
});

test("isArtistPayloadMissing · 酷我 artistid=0 退化查询（total 是脏数据 9943）→ 不判空壳", () => {
    // 这条是「为什么 total 那一半不能省」的反证：只看 songs 为空会误判。
    assert.equal(
        isArtistPayloadMissing(detail({ name: "0", songs: [], total: 9943 })),
        false,
    );
});

test("isArtistPayloadMissing · 新歌手（有名字 + 平台明说 0 首）→ 走空态，取舍已记录", () => {
    assert.equal(
        isArtistPayloadMissing(detail({ name: "新歌手", songs: [], total: 0 })),
        true,
    );
});
