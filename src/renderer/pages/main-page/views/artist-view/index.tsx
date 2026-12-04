/**
 * @file artist-view/index.tsx
 * @description
 * 歌手页：`/main/artist/:platform/:id?name=<歌手名>&avatar=<头像>`。
 *
 * ```
 * ┌───────────────────────────────────────────┐
 * │ 歌手写真 │ 名字 / 别名 / 统计 / 简介 / 操作   │  ← <Header />
 * ├───────────────────────────────────────────┤
 * │ [ QQ音乐 ][ 酷我 ][ 网易云 ]                │  ← 平台页签（均分整宽）
 * ├───────────────────────────────────────────┤
 * │ [最热歌曲] [全部歌曲] [专辑]                 │  ← 分区页签
 * ├───────────────────────────────────────────┤
 * │ 内容区（歌曲列表 / 专辑网格）                 │
 * └───────────────────────────────────────────┘
 * ```
 *
 * ## 两个维度的导航，各自解决一个矛盾
 *
 * - **平台页签**：同一个歌手在三家平台上的曲库差别很大（`tx` 979 首但只开放热门 30 首 /
 *   `wy` 589 首 / `kw` 100 首），用户需要自己选「我要看哪家的」；
 * - **分区页签**：平台给的**热门**（一次给完，`tx` 30 / `kw` 100 / `wy` 100）和
 *   「尽力而为翻出来的**全部**」是两份不同的数据，混在一个列表里说不清。
 *
 * ## 三条独立的渲染路径
 *
 * 1. **一个平台都没匹配上** → 整页空态（返回上一页）；
 * 2. **当前平台是空壳歌手**（有 id、没资料）→ 保留页头与页签，内容区显示空态，
 *    用户还能切到别的平台 —— 比整页接管好：一个平台是空壳不代表别家也是；
 * 3. **正常** → 页头 + 两条页签 + 当前分区内容。
 *
 * ## 为什么 `id="page-container"` 必须保留
 *
 * 它是这页的滚动容器：`useVirtualList` 拿它算滚动偏移，
 * `BottomLoadingState` 的 `IntersectionObserver` 也靠它在底部触发「加载更多」。
 * 少这个 id，「滚动到底自动加载」会静默失效。
 *
 * ## 收藏 / 批量管理的边界
 *
 * 用户的原话是「收藏就是收藏为本地歌单」，所以这里**没有**「关注歌手」这种概念：
 * 收藏 = 把当前分区已加载的歌交给公共弹层 `AddMusicToSheet`（新建还是加进已有歌单
 * 由用户在弹层里选），批量管理复用 `MusicList` 现成的
 * 多选能力（`selectable` / `selectedKeys` / `onSelectionChange`），不重写一套。
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import type { IRemoteAlbum, IRemoteSong } from "@shared/platform-adapter/main/types";
import { RequestStateCode } from "@/common/constant";
import { getPlatformName } from "@/common/platform-meta";
import { buildAlbumPath } from "@/renderer/core/artist";
import { normalizeRoutePath } from "@renderer/core/navigation/page-levels";
import { navigateBack } from "@renderer/core/navigation/navigation-hierarchy";
import Loading from "@/renderer/components/Loading";
import { showModal } from "@/renderer/components/Modal";
import MusicList from "@/renderer/components/MusicList";
import Downloader from "@/renderer/core/downloader";
import trackPlayer from "@renderer/core/track-player";
import ActionBar from "./components/ActionBar";
import AlbumGrid from "./components/AlbumGrid";
import Header from "./components/Header";
import Placeholder from "./components/Placeholder";
import Tabs, { type ITabItem } from "./components/Tabs";
import {
    collectableSongs,
    pickSelectedSongs,
    resolveSectionSongs,
} from "./hooks/artist-collect";
import {
    artistSongKey,
    buildArtistAvailabilityHint,
    isArtistListPartial,
    isArtistPayloadMissing,
    isArtistPlatform,
    resolveArtistTotal,
} from "./hooks/artist-page";
import { findPlatformTab } from "./hooks/artist-platforms";
import {
    ARTIST_SECTION_LABELS,
    ARTIST_SECTIONS,
    isArtistSection,
    type ArtistSection,
} from "./hooks/artist-sections";
import useArtistData from "./hooks/useArtistData";
import useArtistPlatforms from "./hooks/useArtistPlatforms";
import "./index.scss";

/** 平台给的是空壳（有 id 没资料）时的正文 */
const MISSING_TEXT = "没有拿到这个歌手的资料";

/** 有资料但一首歌都没有时的正文 */
const NO_SONGS_TEXT = "该歌手暂无歌曲";

/** 「全部歌曲」分区拉不出东西时的正文 */
const NO_ALL_SONGS_TEXT = "该平台没有开放这个歌手的完整歌曲列表";

/** 「专辑」分区一张都拿不到时的正文 */
const NO_ALBUMS_TEXT = "该平台没有开放这个歌手的专辑列表";

/** 一个平台都没匹配上时的正文 */
const NO_PLATFORM_TEXT = "没有在任何平台找到这位歌手";

/** 分区页签的项（顺序与文案都来自 `artist-sections`，只有一份定义） */
const SECTION_ITEMS: ITabItem[] = ARTIST_SECTIONS.map((section) => ({
    key: section,
    label: ARTIST_SECTION_LABELS[section],
}));

/** 从歌曲列表 / 搜索页跳过来时带的展示信息（全部可选：直链进来时一个都没有） */
interface IArtistBrief {
    name?: string;
    avatar?: string;
}

/**
 * 读路由 state 里的首屏展示信息。
 *
 * `history.state` 由 router 托管、类型是 `any`，这里一次性收敛成结构化对象，
 * 避免页面各处散落 `?.` 取值。它只是**兜底**：`query` 里没有 name 时才用。
 *
 * @returns 展示信息（拿不到时为空对象）
 */
function readArtistBrief(): IArtistBrief {
    const state = history.state as { usr?: { artistItem?: IArtistBrief } } | null | undefined;
    const artistItem = state?.usr?.artistItem;
    return {
        name: typeof artistItem?.name === "string" ? artistItem.name : undefined,
        avatar: typeof artistItem?.avatar === "string" ? artistItem.avatar : undefined,
    };
}

export default function ArtistView() {
    const params = useParams<{ platform?: string; id?: string }>();
    /** 平台 key（URL 原文，可能非法） */
    const platform = params?.platform ?? "";
    /** 歌手 id（URL 原文） */
    const artistId = params?.id ?? "";

    const [searchParams] = useSearchParams();
    /** 路由 state 兜底（只在挂载时读一次） */
    const brief = useMemo(() => readArtistBrief(), []);
    const navigate = useNavigate();
    const location = useLocation();
    /** 当前路由键：歌手页的「返回上一页」也走层级模型（父级页 = 进来之前的页面） */
    const routePath = useMemo(
        () => normalizeRoutePath(location.pathname, location.search),
        [location.pathname, location.search],
    );

    // query 优先、state 兜底：刷新后 state 会丢，query 一直都在
    const fallbackName = searchParams.get("name") ?? brief.name ?? "";
    const fallbackAvatar = searchParams.get("avatar") ?? brief.avatar ?? "";

    /** 地址是否可用（手改地址栏 / 历史脏数据都可能是非法平台） */
    const addressValid = isArtistPlatform(platform) && Boolean(artistId);

    /* ── 页签与分区（两个正交维度） ─────────────────── */
    const { tabs, loading: resolvingPlatforms } = useArtistPlatforms({
        name: fallbackName,
        platform,
        id: artistId,
        avatar: fallbackAvatar,
    });
    const [section, setSection] = useState<ArtistSection>("hot");
    /**
     * 用户手动选中的平台。
     *
     * 初始值取 URL 里的平台（点进来的是谁就锁谁），而不是空串走「songCount 最大」
     * 的默认规则 —— 从酷狗搜索点进歌手页时，酷我的同名歌手曲目更多，旧逻辑会自动
     * 切到酷我，用户看到「明明点的酷狗、详情却标酷我」。
     *
     * URL platform 非法时留空，交给默认规则兜底（见 `resolveActivePlatform`）。
     */
    const [pickedPlatform, setPickedPlatform] = useState(() =>
        isArtistPlatform(platform) ? platform : "",
    );
    /**
     * 换歌手（URL 参数变）时把锁定平台重置成新 URL 的平台。
     * 路由复用同一个组件、不重新挂载，光靠 useState 初值不会更新。
     */
    useEffect(() => {
        setPickedPlatform(isArtistPlatform(platform) ? platform : "");
    }, [platform, artistId]);

    const { activePlatform, view, loadMore, retry } = useArtistData({
        tabs,
        pickedPlatform,
        name: fallbackName,
        section,
    });

    /* ── 多选模式 ──────────────────────────────────── */
    const [selecting, setSelecting] = useState(false);
    const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());

    const activeTab = findPlatformTab(tabs, activePlatform);
    /**
     * 页头展示用的名字。
     *
     * 优先级：接口详情 → 当前平台页签（平台自己的写法） → query。
     * 详情没回来时至少能立刻显示「点的是谁」，不让用户盯着空白。
     */
    const displayName = (view.detail?.name || activeTab?.name || fallbackName).trim();
    const headerFallbackName = (activeTab?.name || fallbackName).trim();
    const headerFallbackAvatar = activeTab?.avatar || fallbackAvatar;

    /* ── 当前分区的数据与状态 ───────────────────────── */

    /** 当前平台的热门是否已经落地 */
    const hotSettled = view.hot.state === RequestStateCode.FINISHED;
    /** 平台给的是空壳（有 id、没资料）；必须等热门落地再判，否则会闪一下空态 */
    const payloadMissing = hotSettled && isArtistPayloadMissing(view.detail);
    /** 「全部歌曲」分区已结束（到底 / 失败 / 空） */
    const allSettled = view.all.state === RequestStateCode.FINISHED;

    /**
     * 「平台只开放了热门前 N 首」的脚注。
     *
     * 复用改造前就有的 `isArtistListPartial` + `buildArtistAvailabilityHint`：
     * 判据是「展示数 < 平台声明的总数 且 不会再加载」，**不认平台名** ——
     * `tx`（979 / 30）命中，`wy`（589 / 100）同样命中。
     */
    const hotHint =
        view.hot.songs.length > 0 &&
        isArtistListPartial({
            total: resolveArtistTotal(view.detail),
            shownCount: view.hot.songs.length,
            // 热门分区一次性展示，永远没有下一页
            hasMore: false,
        })
            ? buildArtistAvailabilityHint(
                getPlatformName(activePlatform),
                view.hot.songs.length,
            )
            : null;

    /** 「全部歌曲」翻到底时的同一句脚注（`tx` 会与热门分区那句一样，见下方说明） */
    const allHint =
        allSettled &&
        view.all.songs.length > 0 &&
        isArtistListPartial({
            total: resolveArtistTotal(view.detail),
            shownCount: view.all.songs.length,
            hasMore: false,
        })
            ? buildArtistAvailabilityHint(
                getPlatformName(activePlatform),
                view.all.songs.length,
            )
            : null;

    /** 当前分区里**已经加载出来**的歌（收藏 / 全选的口径） */
    const sectionSongs = useMemo(() => resolveSectionSongs(view, section), [view, section]);
    const collectable = useMemo(() => collectableSongs(sectionSongs), [sectionSongs]);

    /* ── 交互 ──────────────────────────────────────── */

    /** 换平台：退出多选（选中的 key 属于上一个平台，带过去只会收错歌） */
    const handlePlatformChange = useCallback((next: string) => {
        setPickedPlatform(next);
        setSelecting(false);
        setSelectedKeys(new Set());
    }, []);

    /** 换分区：同样退出多选（分区之间的列表不是同一个） */
    const handleSectionChange = useCallback((next: string) => {
        if (!isArtistSection(next)) {
            return;
        }
        setSection(next);
        setSelecting(false);
        setSelectedKeys(new Set());
    }, []);

    const exitSelecting = useCallback(() => {
        setSelecting(false);
        setSelectedKeys(new Set());
    }, []);

    const enterSelecting = useCallback(() => {
        setSelecting(true);
        setSelectedKeys(new Set());
    }, []);

    /** 全选当前分区的歌曲（key 与 `MusicList` 的多选口径一致：`platform:id`） */
    const handleSelectAll = useCallback(() => {
        setSelectedKeys(new Set(sectionSongs.map((song) => artistSongKey(song))));
    }, [sectionSongs]);

    /**
     * 收藏：把歌交给公共弹层 `AddMusicToSheet`。
     *
     * 那个弹层就是用户要的「顶部新建 / 下方已有歌单」：
     * - 点「+ 新建本地歌单」→ 走 `AddNewSheet`（建完自动加歌）；
     * - 点某个已有歌单 → 直接 `addMusicToSheet` 进去。
     *
     * 所以这里**不建歌单、不加歌、不写确认框、不写 toast** —— `MusicList` 的行操作、
     * 右键「添加到歌单」、专辑页收藏用的是同一个入口，行为一致，
     * 重名 / 失败提示 / 弹层关闭时机都由它自己处理。
     *
     * @param songs 候选歌曲（内部去重并过滤无效项）
     */
    const openCollectSheet = useCallback((songs: readonly IRemoteSong[]) => {
        const musicItems = collectableSongs(songs);
        if (musicItems.length === 0) {
            return;
        }
        showModal("AddMusicToSheet", { musicItems });
    }, []);

    /** 收藏当前分区已加载的全部歌曲 */
    const handleCollect = useCallback(() => {
        openCollectSheet(collectable);
    }, [collectable, openCollectSheet]);

    /**
     * 播放当前分区已加载的歌曲（替换播放队列）。
     *
     * 为什么播 `sectionSongs` 而不是 `collectable`：`collectable` 会按 `platform:id`
     * 去重并丢掉没有 id 的条目，而「播放全部」播的应该就是用户看到的那份列表
     * （数量要和按钮上写的一致）。队列内部本来也会跳过没有 id 的歌。
     *
     * 不设 `setPlayContext`：`IPlayContext.type` 只有 sheet / search / recommend /
     * local / unknown 五档，歌手页没有对应档位，为了埋点硬塞一个 `search` 反而会污染
     * 回响的来源统计。专辑页的「播放全部」同样没有设，两处保持一致。
     */
    const handlePlayAll = useCallback(() => {
        if (sectionSongs.length === 0) {
            return;
        }
        void trackPlayer.playMusicWithReplaceQueue(sectionSongs);
    }, [sectionSongs]);

    /** 收藏选中的歌曲 */
    const handleCollectSelected = useCallback(() => {
        openCollectSheet(pickSelectedSongs(sectionSongs, selectedKeys));
        exitSelecting();
    }, [exitSelecting, openCollectSheet, sectionSongs, selectedKeys]);

    /**
     * 下载选中的歌曲。
     *
     * 走 `Downloader.startDownload`，与 `MusicList` 行内下载按钮同一个入口
     * （去重、队列、并发、已下载判断都由它负责）。
     */
    const handleDownloadSelected = useCallback(() => {
        const musicItems = collectableSongs(pickSelectedSongs(sectionSongs, selectedKeys));
        if (musicItems.length === 0) {
            return;
        }
        void Downloader.startDownload(musicItems);
        exitSelecting();
    }, [exitSelecting, sectionSongs, selectedKeys]);

    /** 打开专辑页（名字与封面走 query，刷新后仍能先渲染标题） */
    const handleOpenAlbum = useCallback(
        (album: IRemoteAlbum) => {
            navigate(
                buildAlbumPath({
                    platform: album.platform,
                    id: album.id,
                    title: album.title,
                    artwork: album.artwork,
                }),
            );
        },
        [navigate],
    );

    /* ── 渲染 ──────────────────────────────────────── */

    const platformItems = useMemo<ITabItem[]>(
        () =>
            tabs.map((tab) => ({
                key: tab.platform,
                label: getPlatformName(tab.platform),
            })),
        [tabs],
    );

    /** 还在等「三家的歌曲数」落地（默认页签要等它，否则页头会闪一下） */
    const deciding = addressValid && !resolvingPlatforms && tabs.length > 0 && !activePlatform;

    /** 页头操作按钮行（普通模式 / 多选模式共用一套） */
    const actionBar = (
        <ActionBar
            selecting={selecting}
            collectableCount={collectable.length}
            playableCount={sectionSongs.length}
            totalCount={sectionSongs.length}
            selectedCount={selectedKeys.size}
            canSelect={section !== "albums"}
            onEnterSelecting={enterSelecting}
            onExitSelecting={exitSelecting}
            onSelectAll={handleSelectAll}
            onCollect={handleCollect}
            onPlayAll={handlePlayAll}
            onCollectSelected={handleCollectSelected}
            onDownloadSelected={handleDownloadSelected}
        />
    );

    const selectionProps = {
        selectable: selecting,
        selectedKeys,
        onSelectionChange: setSelectedKeys,
    };

    /**
     * 内容区正文。
     *
     * 用「先算后渲染」而不是把三层三元嵌进 JSX：分区 → 状态 → 有无数据
     * 一共三层判断，嵌在 JSX 里会变成一串 `? :`，改一个分支要看半天。
     */
    let sectionBody: ReactNode = null;

    if (payloadMissing) {
        // 空壳歌手：保留页头与页签（用户还能切平台），内容区给出明确出口
        sectionBody = (
            <Placeholder
                icon="user"
                title={displayName || "这位歌手"}
                desc={MISSING_TEXT}
                sub="可能是同名空壳号，换一个平台或换一首歌再点一次试试"
                fullHeight
                action={
                    <div className="artist-view--placeholder-actions">
                        <button type="button" className="artist-view--primary" onClick={retry}>
                            重试
                        </button>
                        <button
                            type="button"
                            className="artist-view--primary"
                            onClick={() => {
                                navigateBack(routePath, navigate);
                            }}
                        >
                            返回上一页
                        </button>
                    </div>
                }
            />
        );
    } else if (section === "hot") {
        // ① 最热歌曲：平台给多少显示多少，**不提供加载更多**
        if (!hotSettled) {
            sectionBody = (
                <div className="artist-view--loading">
                    <Loading text="正在获取歌手信息" />
                </div>
            );
        } else if (view.hot.songs.length === 0) {
            sectionBody = (
                <Placeholder
                    icon="musical-note"
                    desc={NO_SONGS_TEXT}
                    sub="平台没有返回这个歌手的曲目，稍后或换一首歌再点进来看看"
                    action={
                        <button type="button" className="artist-view--primary" onClick={retry}>
                            重试
                        </button>
                    }
                />
            );
        } else {
            sectionBody = (
                <>
                    <MusicList musicList={view.hot.songs} state={view.hot.state} {...selectionProps} />
                    {hotHint ? (
                        <p className="artist-view--availability-hint">{hotHint}</p>
                    ) : null}
                </>
            );
        }
    } else if (section === "all") {
        // ② 全部歌曲：分页「尽力而为」，翻到 `hasMore === false` 就停
        if (view.all.songs.length === 0 && !allSettled) {
            sectionBody = (
                <div className="artist-view--loading">
                    <Loading text="正在获取全部歌曲" />
                </div>
            );
        } else if (view.all.songs.length === 0) {
            sectionBody = (
                <Placeholder
                    icon="musical-note"
                    desc={NO_ALL_SONGS_TEXT}
                    sub="平台没有开放这个歌手的完整曲目，先看「最热歌曲」吧"
                />
            );
        } else {
            sectionBody = (
                <>
                    <MusicList
                        musicList={view.all.songs}
                        state={view.all.state}
                        onPageChange={loadMore}
                        {...selectionProps}
                    />
                    {/*
                     * 翻页结束后才出现的脚注。`tx` 会与热门分区那句一样，
                     * 因为它的「全部歌曲」本来就等于「最热歌曲」（平台限制，预期行为）。
                     */}
                    {allHint ? (
                        <p className="artist-view--availability-hint">{allHint}</p>
                    ) : null}
                </>
            );
        }
    } else if (
        view.albums.list.length === 0 &&
        view.albums.state !== RequestStateCode.FINISHED
    ) {
        // ③ 专辑：等平台原生列表回来（拿不到再降级成「从已加载歌曲反推」）
        sectionBody = (
            <div className="artist-view--loading">
                <Loading text="正在获取专辑" />
            </div>
        );
    } else if (view.albums.list.length === 0) {
        sectionBody = (
            <Placeholder
                icon="album"
                desc={NO_ALBUMS_TEXT}
                sub="换一个平台的页签看看，那边的专辑数据可能更全"
            />
        );
    } else {
        sectionBody = <AlbumGrid albums={view.albums.list} onOpen={handleOpenAlbum} />;
    }

    return (
        <div id="page-container" className="page-container artist-view--container">
            {!addressValid ? (
                <Placeholder icon="user" desc="歌手地址不完整，请回到歌曲列表重新点击歌手名" />
            ) : null}

            {addressValid && resolvingPlatforms ? (
                <div className="artist-view--loading">
                    <Loading text="正在查找这个歌手" />
                </div>
            ) : null}

            {/* 一个平台都没匹配上：连页签都没有，只能给一个明确的出口 */}
            {addressValid && !resolvingPlatforms && tabs.length === 0 ? (
                <Placeholder
                    icon="user"
                    title={fallbackName.trim() || "这位歌手"}
                    desc={NO_PLATFORM_TEXT}
                    sub="换一首歌再点一次歌手名试试"
                    fullHeight
                    action={
                        <div className="artist-view--placeholder-actions">
                            <button
                                type="button"
                                className="artist-view--primary"
                                onClick={() => {
                                    navigateBack(routePath, navigate);
                                }}
                            >
                                返回上一页
                            </button>
                        </div>
                    }
                />
            ) : null}

            {deciding ? (
                <div className="artist-view--loading">
                    <Loading text="正在获取歌手信息" />
                </div>
            ) : null}

            {addressValid && !resolvingPlatforms && tabs.length > 0 && !deciding ? (
                <>
                    <Header
                        platform={activePlatform}
                        fallbackName={headerFallbackName}
                        fallbackAvatar={headerFallbackAvatar}
                        detail={view.detail}
                        shownCount={view.hot.songs.length}
                        hasMore={false}
                        showPartialNote={false}
                        actions={actionBar}
                    />

                    {/*
                     * 平台页签：**只有一个平台时不渲染**。
                     * 这时「选哪个平台」并不存在，页头那枚平台 Tag 已经把名字说清楚了，
                     * 一条通栏里只放一个页签纯属噪音；两个以上才是在做选择。
                     */}
                    {platformItems.length > 1 ? (
                        <Tabs
                            items={platformItems}
                            active={activePlatform}
                            onChange={handlePlatformChange}
                            stretch
                            ariaLabel="平台"
                        />
                    ) : null}

                    <Tabs
                        items={SECTION_ITEMS}
                        active={section}
                        onChange={handleSectionChange}
                        ariaLabel="内容分区"
                    />

                    {sectionBody}
                </>
            ) : null}
        </div>
    );
}
