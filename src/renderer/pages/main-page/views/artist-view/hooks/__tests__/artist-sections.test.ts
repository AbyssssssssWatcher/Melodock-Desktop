/**
 * @file artist-view · 分区数据模型单测（纯离线）
 * @description
 * 运行：`npx tsx --test src/renderer/pages/main-page/views/artist-view/hooks/__tests__/artist-sections.test.ts`
 *
 * 覆盖「平台 × 分区」两个维度的 5 条硬约束（每一条都对应一个真实的用户动作），
 * 外加专辑去重 / 降级反推：
 *
 * 1. **换平台**：三个分区的数据全部换片，绝不残留上一个平台的歌；
 * 2. **换分区**：互不影响，切回来不用重新拉（除非是首次）；
 * 3. **翻页**：`page` 严格递增；「第 2 页空 + `hasMore: false`」是正常结束（`tx` 的常态）；
 * 4. **卸载**：之后任何结果都不许落地（在 `artist-request-guard.test.ts`）；
 * 5. **竞态**：晚到的旧响应必须丢弃（同上）。
 *
 * 适配器还在并行开发，所以这里**不 mock 请求**，只测纯函数 —— 页面里真正容易写错的
 * 就是「哪一片数据属于谁」，那正好是纯函数的职责。
 */

import test from "node:test";
import assert from "node:assert/strict";

import type {
    IRemoteAlbum,
    IRemoteArtist,
    IRemoteSong,
} from "@shared/platform-adapter/main/types";
import { RequestStateCode } from "@/common/constant";
import {
    albumDedupeKey,
    beginAlbumLoad,
    beginAllPage,
    beginHotLoad,
    buildAlbumsFromSongs,
    buildArtistSectionView,
    canBeginAllPage,
    createArtistSlice,
    dedupeArtistAlbums,
    finishAlbumLoad,
    finishAllPage,
    finishHotLoad,
    nextArtistAllPage,
    resetAllSection,
    resolveAlbumYear,
    resolveSliceSongCount,
    selectArtistAlbums,
    type IArtistPlatformSlice,
} from "../artist-sections";

/**
 * 造一首歌。
 *
 * @param id 歌曲 id
 * @param platform 平台
 * @param patch 覆盖字段
 * @returns 最小可用的 `IRemoteSong`
 */
function song(
    id: string,
    platform: "tx" | "kw" | "wy" = "tx",
    patch: Partial<IRemoteSong> = {},
): IRemoteSong {
    return {
        platform,
        id,
        title: `歌曲 ${id}`,
        artist: "周杰伦",
        duration: 200,
        album: `专辑 ${id}`,
        albumId: `al-${id}`,
        artwork: `https://example.com/${id}.jpg`,
        ...patch,
    } as IRemoteSong;
}

/**
 * 造一份歌手详情。
 *
 * @param patch 覆盖字段
 * @returns 歌手详情
 */
function artist(patch: Partial<IRemoteArtist> = {}): IRemoteArtist {
    return {
        platform: "tx",
        id: "0025NhlN2yWrP4",
        name: "周杰伦",
        songs: [],
        ...patch,
    } as IRemoteArtist;
}

/**
 * 造一张专辑。
 *
 * @param patch 覆盖字段
 * @returns 专辑
 */
function album(patch: Partial<IRemoteAlbum> = {}): IRemoteAlbum {
    return {
        platform: "wy",
        id: "32311",
        title: "叶惠美",
        artist: "周杰伦",
        publishDate: "2003-07-31",
        songs: [],
        ...patch,
    } as IRemoteAlbum;
}

/**
 * 模拟页面里那个「按平台分片的 store」。
 *
 * 页面真实实现是 `slicesRef`，这里用一个不可变对象复刻同样的语义：
 * 每次更新只动**一个平台**的那一片。
 *
 * @param store 现有分片
 * @param platform 平台 key
 * @param updater 切片变换
 * @returns 新 store
 */
function put(
    store: Record<string, IArtistPlatformSlice>,
    platform: string,
    updater: (slice: IArtistPlatformSlice) => IArtistPlatformSlice,
): Record<string, IArtistPlatformSlice> {
    const current = store[platform] ?? createArtistSlice(platform);
    return { ...store, [platform]: updater(current) };
}

/* ── 约束 1：换平台不残留 ────────────────────────────── */

test("换平台：三个分区全部换片，不会读到上一个平台的歌", () => {
    // 两家平台都落地了各自的数据（真实页面里是并行预取的结果）
    const txDetail = artist({
        platform: "tx",
        songs: [song("t1", "tx"), song("t2", "tx")],
        total: 979,
    });
    const kwDetail = artist({
        platform: "kw",
        id: "336",
        songs: [song("k1", "kw", { album: "七里香", albumId: "k-al-1" })],
        total: 100,
    });

    let store: Record<string, IArtistPlatformSlice> = {};
    store = put(store, "tx", (slice) => finishHotLoad(slice, txDetail));
    store = put(store, "kw", (slice) => finishHotLoad(slice, kwDetail));
    // 两家都翻了一页「全部歌曲」，并各自拉到一份专辑
    store = put(store, "tx", (slice) =>
        finishAllPage(beginAllPage(slice), { songs: [song("t3", "tx")], hasMore: false }),
    );
    store = put(store, "kw", (slice) =>
        finishAllPage(beginAllPage(slice), { songs: [song("k2", "kw")], hasMore: false }),
    );
    store = put(store, "tx", (slice) =>
        finishAlbumLoad(beginAlbumLoad(slice), [album({ platform: "tx", id: "tx-al" })]),
    );
    store = put(store, "kw", (slice) =>
        finishAlbumLoad(beginAlbumLoad(slice), [album({ platform: "kw", id: "kw-al" })]),
    );

    const txView = buildArtistSectionView(store["tx"], "周杰伦");
    const kwView = buildArtistSectionView(store["kw"], "周杰伦");

    // 换成 kw 之后，三个分区里出现的平台只可能是 kw
    assert.deepEqual(
        kwView.hot.songs.map((item) => item.id),
        ["k1"],
    );
    assert.deepEqual(
        kwView.all.songs.map((item) => item.id),
        ["k2"],
    );
    assert.deepEqual(
        kwView.albums.list.map((item) => item.id),
        ["kw-al"],
    );
    // 反向也不串：tx 的视图里不能有 kw 的东西
    assert.deepEqual(
        txView.hot.songs.map((item) => item.id),
        ["t1", "t2"],
    );
    assert.deepEqual(
        txView.albums.list.map((item) => item.id),
        ["tx-al"],
    );

    // 还没加载过的平台（wy）必须是一片空视图，而不是「上一个平台」的残留
    const wyView = buildArtistSectionView(store["wy"], "周杰伦");
    assert.equal(wyView.hot.songs.length, 0);
    assert.equal(wyView.all.songs.length, 0);
    assert.equal(wyView.albums.list.length, 0);
    // 空片的首屏还没落地 → 页面显示「正在获取歌手信息」
    assert.equal(wyView.hot.state, RequestStateCode.PENDING_FIRST_PAGE);
});

/* ── 约束 2：换分区互不影响 ──────────────────────────── */

test("换分区：热门 / 全部 / 专辑三块状态互不覆盖", () => {
    let slice = createArtistSlice("kw");
    slice = finishHotLoad(
        slice,
        artist({ platform: "kw", songs: [song("k1", "kw")], total: 1200 }),
    );

    // 只动了「全部歌曲」
    slice = finishAllPage(beginAllPage(slice), {
        songs: [song("k2", "kw"), song("k3", "kw")],
        hasMore: true,
    });
    assert.equal(slice.hotSongs.length, 1, "拉全部歌曲不该动热门");
    assert.equal(slice.allSongs.length, 2);
    assert.equal(slice.allState, RequestStateCode.PARTLY_DONE);

    // 只动了「专辑」，而且这次是**失败**（平台没给）
    slice = finishAlbumLoad(beginAlbumLoad(slice), null);
    assert.equal(slice.hotSongs.length, 1, "拉专辑失败不该动热门");
    assert.equal(slice.allSongs.length, 2, "拉专辑失败不该动全部歌曲");
    assert.equal(slice.allState, RequestStateCode.PARTLY_DONE, "拉专辑失败不该改歌曲的翻页状态");
    assert.equal(slice.albumState, RequestStateCode.FINISHED);
    assert.deepEqual(slice.nativeAlbums, []);

    // 「切回来不用重新拉」：三块都已经离开 IDLE，页面的懒加载闸门据此跳过
    assert.notEqual(slice.allState, RequestStateCode.IDLE);
    assert.notEqual(slice.albumState, RequestStateCode.IDLE);
});

test("换分区：首次进入（IDLE）才允许发请求，已结束的一律不再发", () => {
    const fresh = createArtistSlice("kw");
    assert.equal(fresh.allState, RequestStateCode.IDLE);
    assert.equal(canBeginAllPage(fresh), true, "第一页还没拉过，应该允许开始");

    const loading = beginAllPage(fresh);
    assert.equal(canBeginAllPage(loading), false, "在途时同一帧连点也要挡住");

    const done = finishAllPage(loading, { songs: [song("k1", "kw")], hasMore: false });
    assert.equal(canBeginAllPage(done), false, "到底之后不能再发");

    // 重试会把页码和状态一起退回去（否则会接着上一轮的页码翻）
    const reset = resetAllSection(done);
    assert.equal(reset.allPage, 0);
    assert.equal(reset.allState, RequestStateCode.IDLE);
    assert.deepEqual(reset.allSongs, []);
});

/* ── 约束 3：翻页页码严格递增 + 空页算正常结束 ────────── */

test("翻页：page 严格递增（1 → 2 → 3），且不需要调用方传页码", () => {
    let slice = createArtistSlice("kw");
    slice = finishHotLoad(slice, artist({ platform: "kw", songs: [song("k1", "kw")] }));

    /** 每次 `beginAllPage` 之后实际请求的页码 */
    const requested: number[] = [];

    assert.equal(nextArtistAllPage(slice), 1);
    slice = beginAllPage(slice);
    requested.push(slice.allPage);

    slice = finishAllPage(slice, { songs: [song("k2", "kw")], hasMore: true });
    assert.equal(slice.allState, RequestStateCode.PARTLY_DONE);
    slice = beginAllPage(slice);
    requested.push(slice.allPage);

    slice = finishAllPage(slice, { songs: [song("k3", "kw")], hasMore: true });
    slice = beginAllPage(slice);
    requested.push(slice.allPage);

    assert.deepEqual(requested, [1, 2, 3], "页码必须严格递增，不能重复也不跳号");
    assert.equal(slice.allSongs.length, 2, "第 3 页还在途，列表里是前两页的结果");
});

test("翻页：第 2 页返回空 + hasMore=false 是正常结束（tx 的平台限制）", () => {
    // tx：首屏 30 首热门，`getArtistSongs(page >= 2)` 恒定返回空 + hasMore=false
    let slice = createArtistSlice("tx");
    slice = finishHotLoad(
        slice,
        artist({
            platform: "tx",
            songs: [song("t1", "tx"), song("t2", "tx")],
            total: 979,
            hasMoreSongs: false,
        }),
    );

    slice = beginAllPage(slice);
    const finished = finishAllPage(slice, { songs: [], hasMore: false });

    assert.equal(finished.allState, RequestStateCode.FINISHED, "空页必须收敛到 FINISHED，不能报错");
    assert.equal(finished.allSongs.length, 0, "空页不该塞进任何东西");
    assert.equal(finished.allPage, 1);
    // 结束之后闸门关闭，不会无限重试
    assert.equal(canBeginAllPage(finished), false);
    assert.equal(beginAllPage(finished), finished, "不允许开始时必须原样返回（上游据此跳过渲染）");
});

test("翻页：请求抛错（page 为 null）也当结束处理，不重试", () => {
    let slice = createArtistSlice("kw");
    slice = finishHotLoad(slice, artist({ platform: "kw", songs: [song("k1", "kw")] }));
    slice = beginAllPage(slice);
    slice = finishAllPage(slice, { songs: [song("k2", "kw")], hasMore: true });
    assert.equal(slice.allState, RequestStateCode.PARTLY_DONE);

    // 第二页失败
    slice = beginAllPage(slice);
    const failed = finishAllPage(slice, null);
    assert.equal(failed.allState, RequestStateCode.FINISHED);
    assert.equal(failed.allSongs.length, 1, "失败只影响这一次，已加载的要留住");
    assert.equal(failed.allPage, 2);
});

test("翻页：平台回了 hasMore=true 但一条新的都没给 → 停（防死循环）", () => {
    let slice = createArtistSlice("kw");
    slice = finishHotLoad(slice, artist({ platform: "kw", songs: [song("k1", "kw")] }));

    // 第一页正常拿到 k1
    slice = finishAllPage(beginAllPage(slice), { songs: [song("k1", "kw")], hasMore: true });
    assert.equal(slice.allState, RequestStateCode.PARTLY_DONE);

    // 第二页又回了同一个 k1（平台的页码参数无效时会一直回同一批）
    slice = finishAllPage(beginAllPage(slice), { songs: [song("k1", "kw")], hasMore: true });
    assert.equal(slice.allState, RequestStateCode.FINISHED, "零新增必须立刻停，否则就是死循环");
    assert.equal(slice.allSongs.length, 1, "重复条目要被去重掉");
});

/* ── 热门分区的状态映射（不许出现「加载更多」） ──────── */

test("热门分区：落地后状态恒为 FINISHED，即使平台声明还能翻页", () => {
    let slice = createArtistSlice("kw");
    slice = beginHotLoad(slice);
    assert.equal(
        buildArtistSectionView(slice, "周杰伦").hot.state,
        RequestStateCode.PENDING_FIRST_PAGE,
    );

    // kw 的 hasMoreSongs 是 true，但热门分区一次性展示，页面不该长出「加载更多」
    slice = finishHotLoad(
        slice,
        artist({ platform: "kw", songs: [song("k1", "kw")], hasMoreSongs: true }),
    );
    const view = buildArtistSectionView(slice, "周杰伦");
    assert.equal(view.hot.state, RequestStateCode.FINISHED);
    assert.equal(view.hot.songs.length, 1);
    // 「全部歌曲」才是能翻页的那一块
    assert.equal(view.all.hasMore, false);
});

test("热门分区：id 为空 / 没歌的详情落成空列表 + FINISHED（不是一直转圈）", () => {
    let slice = createArtistSlice("tx");
    slice = beginHotLoad(slice);
    slice = finishHotLoad(slice, null);
    const view = buildArtistSectionView(slice, "周杰伦");
    assert.equal(view.hot.state, RequestStateCode.FINISHED);
    assert.deepEqual(view.hot.songs, []);
    assert.equal(view.detail, null);
});

/* ── 专辑：去重（专辑名 + 歌手名） ───────────────────── */

test("专辑去重：全角/半角括号、空格、大小写不同的同一张专辑只留一张", () => {
    const albums: IRemoteAlbum[] = [
        album({ id: "a1", title: "叶惠美", artist: "周杰伦" }),
        album({ id: "a2", title: "叶惠美 ", artist: "周杰伦 " }),
        album({ id: "a3", title: "范特西（Deluxe）", artist: "周杰伦" }),
        album({ id: "a4", title: "范特西 (deluxe)", artist: "周杰伦" }),
        album({ id: "a5", title: "Jay", artist: "周杰伦" }),
    ];

    const deduped = dedupeArtistAlbums(albums, "周杰伦");
    assert.deepEqual(
        deduped.map((item) => item.id),
        ["a1", "a3", "a5"],
        "保留先出现的那一张",
    );
});

test("专辑去重：歌手名是第二维 —— 同名不同人的专辑不能合并", () => {
    const albums: IRemoteAlbum[] = [
        album({ id: "a1", title: "同名专辑", artist: "周杰伦" }),
        album({ id: "a2", title: "同名专辑", artist: "蔡依林" }),
        album({ id: "a3", title: "同名专辑" }), // 没给 artist → 用页面歌手名兜底
    ];

    assert.deepEqual(
        dedupeArtistAlbums(albums, "周杰伦").map((item) => item.id),
        ["a1", "a2"],
        "a3 兜底成周杰伦，与 a1 同 key 被丢掉",
    );
    // key 的形状：专辑名 + :: + 歌手名，都归一化过
    assert.equal(albumDedupeKey(albums[0], "周杰伦"), "同名专辑::周杰伦");
});

test("专辑去重：没有 id / 没有名字的条目直接丢（点了也进不去）", () => {
    const albums = [
        album({ id: "", title: "没有 id" }),
        album({ id: "a1", title: "   " }),
        album({ id: "a2", title: "正常专辑" }),
    ] as IRemoteAlbum[];
    assert.deepEqual(
        dedupeArtistAlbums(albums, "周杰伦").map((item) => item.id),
        ["a2"],
    );
});

/* ── 专辑：tx 的降级路径（从已加载歌曲反推） ──────────── */

test("专辑降级：平台接口为空时从「热门 + 全部歌曲」反推，按 albumId 去重", () => {
    let slice = createArtistSlice("tx");
    slice = finishHotLoad(
        slice,
        artist({
            platform: "tx",
            songs: [
                song("t1", "tx", { album: "叶惠美", albumId: "al-1" }),
                song("t2", "tx", { album: "叶惠美", albumId: "al-1" }),
                song("t3", "tx", { album: "七里香", albumId: "al-2" }),
            ],
        }),
    );
    slice = finishAllPage(beginAllPage(slice), {
        songs: [
            song("t4", "tx", { album: "七里香", albumId: "al-2" }),
            song("t5", "tx", { album: "八度空间", albumId: "al-3", artwork: "https://e/3.jpg" }),
        ],
        hasMore: false,
    });
    slice = finishAlbumLoad(beginAlbumLoad(slice), []);

    const list = selectArtistAlbums(slice, "周杰伦");
    assert.deepEqual(
        list.map((item) => item.id),
        ["al-1", "al-2", "al-3"],
        "按 albumId 去重，顺序沿用曲目顺序",
    );
    // 反推出来的专辑：封面取曲目封面，歌手名用**歌手页这个人**（不是合唱串）
    assert.equal(list[2].artwork, "https://e/3.jpg");
    assert.equal(list[2].artist, "周杰伦");
    assert.equal(list[0].platform, "tx");
});

test("专辑：平台原生列表非空时优先用它，不再反推", () => {
    let slice = createArtistSlice("wy");
    slice = finishHotLoad(
        slice,
        artist({
            platform: "wy",
            songs: [song("w1", "wy", { album: "反推专用", albumId: "w-al" })],
        }),
    );
    slice = finishAlbumLoad(beginAlbumLoad(slice), [
        album({ platform: "wy", id: "native-1", title: "叶惠美" }),
    ]);

    assert.deepEqual(
        selectArtistAlbums(slice, "周杰伦").map((item) => item.id),
        ["native-1"],
    );
});

test("专辑：反推时跳过来自缺失字段的曲目（没有 album / albumId）", () => {
    const derived = buildAlbumsFromSongs(
        [
            song("s1", "tx", { album: undefined, albumId: undefined }),
            song("s2", "tx", { album: "有专辑", albumId: undefined }),
            song("s3", "tx", { album: "有专辑", albumId: "al-9" }),
        ],
        "周杰伦",
    );
    assert.deepEqual(derived.map((item) => item.id), ["al-9"]);
});

test("专辑年份：各平台日期写法都取前四位", () => {
    assert.equal(resolveAlbumYear("2003-07-31"), "2003");
    assert.equal(resolveAlbumYear("2003.07.31"), "2003");
    assert.equal(resolveAlbumYear("2003年7月31日"), "2003");
    assert.equal(resolveAlbumYear(""), "");
    assert.equal(resolveAlbumYear(undefined), "");
});

test("专辑：拉取过程中视图里先不给列表（避免「先反推一屏、再整屏换掉」）", () => {
    let slice = createArtistSlice("tx");
    slice = finishHotLoad(
        slice,
        artist({
            platform: "tx",
            songs: [song("t1", "tx", { album: "叶惠美", albumId: "al-1" })],
        }),
    );

    // 还没开始拉专辑 → 视图里没有列表，状态是「加载中」
    const before = buildArtistSectionView(slice, "周杰伦");
    assert.deepEqual(before.albums.list, []);
    assert.equal(before.albums.state, RequestStateCode.PENDING_FIRST_PAGE);

    // 在途 → 依然不交出去
    const loading = buildArtistSectionView(beginAlbumLoad(slice), "周杰伦");
    assert.deepEqual(loading.albums.list, []);

    // 拉完（平台给空）→ 降级成从歌曲反推
    const done = buildArtistSectionView(
        finishAlbumLoad(beginAlbumLoad(slice), []),
        "周杰伦",
    );
    assert.deepEqual(
        done.albums.list.map((item) => item.id),
        ["al-1"],
    );
    assert.equal(done.albums.state, RequestStateCode.FINISHED);
});

/* ── 平台歌曲数（默认页签的判据） ─────────────────────── */

test("平台歌曲数：热门没落地时给 undefined，落地后给平台声明的总数", () => {
    const fresh = createArtistSlice("tx");
    assert.equal(resolveSliceSongCount(fresh), undefined, "还没拉，不能当成 0 首");

    const loading = beginHotLoad(fresh);
    assert.equal(resolveSliceSongCount(loading), undefined);

    const done = finishHotLoad(
        loading,
        artist({ platform: "tx", songs: [song("t1", "tx")], total: 979 }),
    );
    assert.equal(resolveSliceSongCount(done), 979);

    const empty = finishHotLoad(createArtistSlice("kw"), null);
    assert.equal(resolveSliceSongCount(empty), 0, "落地了但没数据 → 0 首（也是有效信息）");
});
