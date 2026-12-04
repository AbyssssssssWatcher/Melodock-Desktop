/**
 * @file main-page/views/radio-list-view/index.tsx
 * @description
 * 「电台」入口卡的**正式二级页**。
 *
 * 路由：`/main/radio-list/:platform/:kind`（页面内部状态（探索分类）走 React state）。
 *
 * 2026-12-01：本页**已没有任何首页入口**，只保留供深链 / 历史书签访问。
 * - 汽水「为你推荐」卡改为**直接进刷歌模式**（场景目录与刷歌页的模式 / 场景菜单同源，
 *   都是 `feed_modes`）；
 * - 波点「为你推荐」卡同样改为**直接进刷歌模式**（其 `personal_fm` 已实测可用），
 *   原先跳本页 `foryou` 的那一跳已删（`core/home-feed/radio-cards.ts` 的 `page`
 *   动作随之一并移除）。`foryou` 分支**保留**在这里：旧书签照常能打开，
 *   数据仍是波点自己的 `featured`（recommendations + home_module），不造假。
 * 不要因为「首页没入口了」就删页面。
 *
 * | kind | 数据源 | 页面形态 | 点击 |
 * | --- | --- | --- | --- |
 * | `recommend` / `scene` | 汽水 `feed_modes`（= `getAccountFeed('qishui','featured')`） | **按接口自带分组**的场景目录（数量如实） | 以 `SCENE_RCMD + scene` 起无限流（按设置 `playMusic.defaultPlayMode`：`shuffle` 进刷歌 / `fixed` 拉一批固定队列） |
 * | `explore` | 汽水 `feed{queue:'explore'}` | 分类卡（接口唯一可用的 `preference` 维度）+ **下滑自动加载**的单曲流 | 点一首歌：把已加载的歌当固定队列播放 |
 * | `foryou` | 波点 `featured`（recommendations + home_module） | 歌单网格（**仅历史深链**，首页无入口） | 打开歌单 |
 *
 * ## 不造假
 *
 * - 场景数量 / 分组名**全部**来自 `feed_modes`；接口给 0 个就是空态「暂无场景」。
 * - 探索分类只有接口真正支持的那几个（见 `core/radio-list/explore-categories.ts`
 *   的注释与报告），没有手机端那种十几个 tab 就不编。
 *
 * ## 为什么探索要「页面层追加」
 *
 * `feed{queue:'explore'}` **没有 offset**：包内用 `first` 推进流头
 * （`is_first_request = state.count === 0`）。所以翻页只能靠「再要一批、按
 * `platform:id` 去重拼接」—— 不能把 `first:true` 当翻页用（那会整页重读、
 * 用户看到的永远是同一批）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { toast } from "react-toastify";
import MusicSheetlikeItem from "@renderer/components/MusicSheetlikeItem";
import SongTile from "@renderer/components/song-tile";
import BottomLoadingState from "@renderer/components/BottomLoadingState";
import BrandLoading from "@renderer/components/BrandLoading";
import PlatformAdapter from "@shared/platform-adapter/renderer";
import type { IRemoteSong, SheetPlatform } from "@shared/platform-adapter/main/types";
import { loadAccountFeed, type IAccountFeedItem } from "@renderer/core/account-feed";
import trackPlayer from "@renderer/core/track-player";
import { fetchPlatformFmSongs } from "@renderer/core/shuffle-fm/fetch";
import { RequestStateCode } from "@/common/constant";
import useAppConfig from "@/hooks/useAppConfig";
import { startShuffleMode } from "@renderer/pages/main-page/views/shuffle-view/controller";
import {
    SCENE_CATALOG_LIMIT,
    extractSceneCards,
    groupScenes,
    resolveScenePlayback,
    sceneCatalogCountLabel,
    toSceneMediaItem,
    type ISceneCard,
} from "@renderer/core/radio-list/scene-catalog";
import {
    EXPLORE_PAGE_SIZE,
    QISHUI_EXPLORE_CATEGORIES,
    appendExploreSongs,
    findExploreCategory,
    type IExploreCategory,
} from "@renderer/core/radio-list/explore-categories";
import "./index.scss";

/** 支持落地的电台列表分类 */
type RadioListKind = "recommend" | "explore" | "scene" | "foryou";

/** 分类 → 页面标题（拿不到平台数据时也如实显示分类名） */
const KIND_TITLE: Record<RadioListKind, string> = {
    recommend: "推荐",
    explore: "探索",
    scene: "场景电台",
    foryou: "为你推荐",
};

/** 分类 → 副标题（说明这一页的数据到底是什么） */
const KIND_SUBTITLE: Record<RadioListKind, string> = {
    recommend: "汽水音乐 · 推荐场景（按平台分组）",
    explore: "汽水音乐 · 探索（分类 + 下滑加载）",
    scene: "汽水音乐 · 场景电台（按平台分组）",
    foryou: "波点音乐 · 为你推荐",
};

/** 归一 kind（非法值回落 recommend） */
function normalizeKind(value: unknown): RadioListKind {
    return value === "explore" || value === "scene" || value === "foryou" ? value : "recommend";
}

/** 场景卡 → `MusicSheetlikeItem` 需要的歌单形状（字段映射见 `toSceneMediaItem`） */
function sceneToMediaItem(card: ISceneCard): IMusic.IMusicSheetItem {
    return toSceneMediaItem(card) as unknown as IMusic.IMusicSheetItem;
}

/** 探索页单个分类的本地缓存（切回已看过的分类不重新请求） */
interface IExploreCategoryCache {
    songs: IRemoteSong[];
    exhausted: boolean;
}

export default function RadioListView() {
    const { platform = "", kind = "recommend" } = useParams();
    const navigate = useNavigate();
    const listKind = normalizeKind(kind);
    const defaultPlayMode = useAppConfig("playMusic.defaultPlayMode");

    /* ------------------------------------------------------------ 场景页 */

    const [sceneCards, setSceneCards] = useState<ISceneCard[]>([]);
    const [sceneLoading, setSceneLoading] = useState(listKind !== "explore");
    const [sceneFailed, setSceneFailed] = useState(false);
    const [sceneNeedLogin, setSceneNeedLogin] = useState(false);

    /* ------------------------------------------------------------ 探索页 */

    const [activeCategoryKey, setActiveCategoryKey] = useState<string>(
        QISHUI_EXPLORE_CATEGORIES[0]!.key,
    );
    /** 当前分类的列表（只在 `explore` 用） */
    const [exploreSongs, setExploreSongs] = useState<IRemoteSong[]>([]);
    const [exploreExhausted, setExploreExhausted] = useState(false);
    const [explorePhase, setExplorePhase] = useState<"loading" | "ready" | "error">("loading");
    const [exploreLoadingMore, setExploreLoadingMore] = useState(false);
    /** 分类缓存（key → 已加载的歌） */
    const exploreCacheRef = useRef<Map<string, IExploreCategoryCache>>(new Map());
    /** 请求代际号：切分类 / 重读时自增，迟到响应据此丢弃 */
    const exploreSeqRef = useRef(0);
    /** 最新列表镜像（`loadMore` 里要读，避免闭包拿到旧 state） */
    const exploreSongsRef = useRef<IRemoteSong[]>([]);
    const exploreExhaustedRef = useRef(false);
    /** 是否有追加请求在飞（防连点 / 观察器重复触发导致并发追加） */
    const exploreLoadingMoreRef = useRef(false);
    const activeCategoryKeyRef = useRef(activeCategoryKey);
    activeCategoryKeyRef.current = activeCategoryKey;
    exploreSongsRef.current = exploreSongs;
    exploreExhaustedRef.current = exploreExhausted;

    /* ------------------------------------------------------------ 场景加载 */

    /**
     * 拉场景目录。
     *
     * 直接走 `getAccountFeed(platform,'featured')` 而**不用**账号聚合器
     * `loadAccountFeed`：后者会先要求「该平台已登录」，而 `feed_modes` 是
     * 免登录能力 —— 不登录也该能看到场景目录（登录只影响别的分类）。
     */
    const loadScenes = useCallback(async () => {
        setSceneLoading(true);
        setSceneFailed(false);
        setSceneNeedLogin(false);
        try {
            const page = await PlatformAdapter.getAccountFeed(
                platform as SheetPlatform,
                "featured",
                SCENE_CATALOG_LIMIT,
            );
            if (!page || !page.available) {
                setSceneFailed(true);
                setSceneCards([]);
                return;
            }
            setSceneNeedLogin(page.needLogin === true);
            const items = Array.isArray(page.items) ? page.items : [];
            setSceneCards(extractSceneCards(items));
        } catch (error) {
            console.warn("[radio-list] 场景目录加载失败", error);
            setSceneFailed(true);
            setSceneCards([]);
        } finally {
            setSceneLoading(false);
        }
    }, [platform]);

    /* ------------------------------------------------------------ 探索加载 */

    /**
     * 读某个探索分类的第一批（`first:true` 重置该分类的流头）。
     *
     * @param categoryKey 分类 key
     */
    const loadExploreFirst = useCallback(
        async (categoryKey: string) => {
            const category = findExploreCategory(categoryKey);
            const seq = (exploreSeqRef.current += 1);
            setExplorePhase("loading");
            setExploreExhausted(false);
            exploreExhaustedRef.current = false;
            exploreLoadingMoreRef.current = false;
            setExploreLoadingMore(false);
            try {
                const batch = await PlatformAdapter.getExploreFeed(
                    platform as SheetPlatform,
                    EXPLORE_PAGE_SIZE,
                    {
                        ...(category.preference ? { preference: category.preference } : {}),
                        first: true,
                    },
                );
                if (seq !== exploreSeqRef.current) {
                    return;
                }
                const result = appendExploreSongs([], batch);
                exploreCacheRef.current.set(categoryKey, {
                    songs: result.songs,
                    exhausted: result.exhausted,
                });
                setExploreSongs(result.songs);
                setExploreExhausted(result.exhausted);
                setExplorePhase("ready");
            } catch (error) {
                if (seq !== exploreSeqRef.current) {
                    return;
                }
                console.warn("[radio-list] 探索流加载失败", error);
                setExplorePhase("error");
            }
        },
        [platform],
    );

    /**
     * 下滑追加一批（`first:false` 向后取），按 `platform:id` 去重。
     *
     * 三个提前退出条件：还有首屏没完成 / 已到底 / 已经有一批在飞 —— 后者用
     * 代际号兜底（切分类会自增，迟到的旧响应直接被丢弃）。
     */
    const loadExploreMore = useCallback(async () => {
        if (exploreExhaustedRef.current || exploreLoadingMoreRef.current || explorePhase !== "ready") {
            return;
        }
        const categoryKey = activeCategoryKeyRef.current;
        const category = findExploreCategory(categoryKey);
        const seq = exploreSeqRef.current;
        exploreLoadingMoreRef.current = true;
        setExploreLoadingMore(true);
        try {
            const batch = await PlatformAdapter.getExploreFeed(
                platform as SheetPlatform,
                EXPLORE_PAGE_SIZE,
                {
                    ...(category.preference ? { preference: category.preference } : {}),
                    first: false,
                },
            );
            if (seq !== exploreSeqRef.current) {
                return;
            }
            const result = appendExploreSongs(exploreSongsRef.current, batch);
            exploreCacheRef.current.set(categoryKey, {
                songs: result.songs,
                exhausted: result.exhausted,
            });
            setExploreSongs(result.songs);
            setExploreExhausted(result.exhausted);
        } catch (error) {
            if (seq !== exploreSeqRef.current) {
                return;
            }
            console.warn("[radio-list] 探索追加失败", error);
            toast.error("加载更多失败，请稍后重试");
        } finally {
            exploreLoadingMoreRef.current = false;
            if (seq === exploreSeqRef.current) {
                setExploreLoadingMore(false);
            }
        }
    }, [explorePhase, platform]);

    /* ------------------------------------------------------------ 生命周期 */

    useEffect(() => {
        if (listKind === "explore" || listKind === "foryou") {
            return;
        }
        void loadScenes();
    }, [listKind, loadScenes]);

    useEffect(() => {
        if (listKind !== "explore") {
            return;
        }
        const categoryKey = activeCategoryKey;
        const cached = exploreCacheRef.current.get(categoryKey);
        if (cached) {
            // 切回看过的分类：直接用缓存（并自增代际号，让在飞的旧请求作废）
            exploreSeqRef.current += 1;
            exploreLoadingMoreRef.current = false;
            setExploreSongs(cached.songs);
            setExploreExhausted(cached.exhausted);
            setExplorePhase("ready");
            setExploreLoadingMore(false);
            return;
        }
        void loadExploreFirst(categoryKey);
    }, [activeCategoryKey, listKind, loadExploreFirst]);

    /* ------------------------------------------------------------ 波点为你推荐 */

    const [foryouSheets, setForyouSheets] = useState<IAccountFeedItem[]>([]);
    const [foryouLoading, setForyouLoading] = useState(listKind === "foryou");
    const [foryouFailed, setForyouFailed] = useState(false);

    const loadForYou = useCallback(async () => {
        setForyouLoading(true);
        setForyouFailed(false);
        try {
            const page = await loadAccountFeed({
                kind: "featured",
                platform,
                limit: SCENE_CATALOG_LIMIT,
            });
            if (!page || !page.available) {
                setForyouFailed(true);
                setForyouSheets([]);
                return;
            }
            setForyouSheets(
                page.itemType === "sheet"
                    ? (page.items as IAccountFeedItem[]).filter((item) => Boolean(item.id))
                    : [],
            );
        } catch (error) {
            console.warn("[radio-list] 为你推荐加载失败", error);
            setForyouFailed(true);
            setForyouSheets([]);
        } finally {
            setForyouLoading(false);
        }
    }, [platform]);

    useEffect(() => {
        if (listKind !== "foryou") {
            return;
        }
        void loadForYou();
    }, [listKind, loadForYou]);

    /* ------------------------------------------------------------ 场景点击 */

    /** 场景卡（`itemId` → 卡片），供稳定回调反查 */
    const sceneByItemId = useMemo(
        () => new Map(sceneCards.map((card) => [card.itemId, card])),
        [sceneCards],
    );

    /**
     * 点一张场景卡：按设置项决定「进刷歌」还是「拉一批固定队列」。
     *
     * @param mediaItem 卡片对应的歌单形状
     */
    const openScene = useCallback(
        async (mediaItem: IMusic.IMusicSheetItem) => {
            const card = sceneByItemId.get(mediaItem.id);
            if (!card) {
                return;
            }
            const plan = resolveScenePlayback(card, defaultPlayMode);
            if (plan.kind === "shuffle") {
                await startShuffleMode({
                    platform: plan.platform,
                    mode: plan.mode,
                    scene: plan.scene,
                });
                return;
            }
            try {
                const songs = await fetchPlatformFmSongs(
                    {
                        platform: plan.platform,
                        channel: "fm",
                        mode: plan.mode,
                        scene: plan.scene,
                    },
                    { limit: plan.limit },
                );
                if (!songs.length) {
                    toast.error("暂时取不到这个场景的歌曲，请稍后重试");
                    return;
                }
                trackPlayer.setPlayContext({ type: "recommend" });
                await trackPlayer.playMusicWithReplaceQueue(songs, songs[0] as IMusic.IMusicItem);
            } catch (error) {
                toast.error(`播放失败：${(error as Error)?.message ?? "未知错误"}`);
            }
        },
        [defaultPlayMode, sceneByItemId],
    );

    /* ------------------------------------------------------------ 探索点击 */

    /** 点一首歌：把当前已加载的歌当固定队列播放 */
    const playExploreSong = useCallback(
        async (song: IRemoteSong) => {
            try {
                trackPlayer.setPlayContext({ type: "recommend" });
                await trackPlayer.playMusicWithReplaceQueue(
                    exploreSongsRef.current,
                    song as IMusic.IMusicItem,
                );
            } catch (error) {
                toast.error(`播放失败：${(error as Error)?.message ?? "未知错误"}`);
            }
        },
        [],
    );

    /* ------------------------------------------------------------ 派生数据 */

    const sceneGroups = useMemo(() => groupScenes(sceneCards), [sceneCards]);
    /** 场景卡片形状（`useMemo` 保证 `MusicSheetlikeItem` 的 memo 生效） */
    const sceneMediaByGroup = useMemo(
        () => sceneGroups.map((group) => group.scenes.map(sceneToMediaItem)),
        [sceneGroups],
    );

    const activeCategory: IExploreCategory = findExploreCategory(activeCategoryKey);

    /** 探索列表底部的加载状态（交给公共组件，含「下滑自动加载」） */
    const exploreFooterState = (() => {
        if (listKind !== "explore" || explorePhase !== "ready") {
            return RequestStateCode.IDLE;
        }
        if (exploreLoadingMore) {
            return RequestStateCode.PENDING_REST_PAGE;
        }
        return exploreExhausted ? RequestStateCode.FINISHED : RequestStateCode.PARTLY_DONE;
    })();

    /* ------------------------------------------------------------ 渲染 */

    const renderStateMessage = (
        message: string,
        onRetry?: () => void,
        hint?: string,
    ) => (
        <div className="radio-list--state">
            <span>{message}</span>
            {hint ? <span className="radio-list--hint">{hint}</span> : null}
            {onRetry ? (
                <button type="button" className="radio-list--retry" onClick={onRetry}>
                    重试
                </button>
            ) : null}
        </div>
    );

    /** 场景目录（推荐 / 场景电台两个入口共用同一份接口数据） */
    const renderSceneCatalog = () => {
        if (sceneLoading) {
            return (
                <div className="radio-list--state">
                    <BrandLoading size={28} label="加载中" />
                </div>
            );
        }
        if (sceneFailed) {
            return renderStateMessage("场景目录加载失败，请稍后重试", () => void loadScenes());
        }
        if (sceneNeedLogin) {
            return renderStateMessage("当前平台需要先登录才能读取场景目录");
        }
        if (!sceneCards.length) {
            return renderStateMessage("暂无场景");
        }
        return (
            <>
                {sceneGroups.map((group, groupIndex) => (
                    <section
                        className="radio-list--section"
                        key={group.key}
                        data-scene-group={group.key}
                    >
                        <header className="radio-list--section-head">
                            <h2 className="radio-list--section-title">{group.title}</h2>
                            <span className="radio-list--section-count">
                                {group.scenes.length} 个场景
                            </span>
                        </header>
                        <div className="radio-list--grid">
                            {(sceneMediaByGroup[groupIndex] ?? []).map((mediaItem) => (
                                <MusicSheetlikeItem
                                    key={mediaItem.id}
                                    mediaItem={mediaItem}
                                    onClick={(item) => {
                                        void openScene(item);
                                    }}
                                />
                            ))}
                        </div>
                    </section>
                ))}
            </>
        );
    };

    /** 探索页：分类卡 + 单曲流（下滑自动加载） */
    const renderExplore = () => (
        <>
            <div className="radio-list--categories" aria-label="探索分类">
                {QISHUI_EXPLORE_CATEGORIES.map((category) => (
                    <button
                        key={category.key}
                        type="button"
                        aria-pressed={category.key === activeCategory.key}
                        className={
                            category.key === activeCategory.key
                                ? "radio-list--category is-active"
                                : "radio-list--category"
                        }
                        data-explore-category={category.key}
                        onClick={() => {
                            setActiveCategoryKey(category.key);
                        }}
                    >
                        <span className="radio-list--category-title">{category.title}</span>
                        <span className="radio-list--category-desc">{category.description}</span>
                    </button>
                ))}
            </div>

            {explorePhase === "loading" ? (
                <div className="radio-list--state">
                    <BrandLoading size={28} label="加载中" />
                </div>
            ) : explorePhase === "error" ? (
                renderStateMessage("探索流加载失败，请稍后重试", () => {
                    exploreCacheRef.current.delete(activeCategory.key);
                    void loadExploreFirst(activeCategory.key);
                })
            ) : !exploreSongs.length ? (
                renderStateMessage(`${activeCategory.title}暂时没有歌`, () => {
                    exploreCacheRef.current.delete(activeCategory.key);
                    void loadExploreFirst(activeCategory.key);
                })
            ) : (
                <>
                    <div className="radio-list--grid">
                        {exploreSongs.map((song) => (
                            <SongTile
                                key={`${song.platform}:${song.id}`}
                                musicItem={song as IMusic.IMusicItem}
                                showPlatform
                                onClick={() => {
                                    void playExploreSong(song);
                                }}
                            />
                        ))}
                    </div>
                    <BottomLoadingState
                        state={exploreFooterState}
                        onLoadMore={() => {
                            void loadExploreMore();
                        }}
                    />
                </>
            )}
        </>
    );

    /** 波点「为你推荐」：歌单网格（与改造前一致） */
    const renderForYou = () => {
        if (foryouLoading) {
            return (
                <div className="radio-list--state">
                    <BrandLoading size={28} label="加载中" />
                </div>
            );
        }
        if (foryouFailed) {
            return renderStateMessage("为你推荐加载失败，请稍后重试", () => void loadForYou());
        }
        if (!foryouSheets.length) {
            return renderStateMessage("暂时没有内容");
        }
        return (
            <div className="radio-list--grid">
                {foryouSheets.map((item) => (
                    <MusicSheetlikeItem
                        key={`${item.platform}:${item.id}`}
                        mediaItem={item as unknown as IMusic.IMusicSheetItem}
                        showPlatform
                        onClick={() => {
                            if (item.platform && item.id) {
                                navigate(`/main/musicsheet/${item.platform}/${item.id}`);
                            }
                        }}
                    />
                ))}
            </div>
        );
    };

    return (
        <div id="page-container" className="page-container radio-list--container">
            <header className="radio-list--head">
                <div>
                    <h1 className="wj-t-large-title radio-list--title">{KIND_TITLE[listKind]}</h1>
                    <p className="radio-list--subtitle">{KIND_SUBTITLE[listKind]}</p>
                </div>
                {listKind === "recommend" || listKind === "scene" ? (
                    <span className="radio-list--count">
                        {sceneLoading ? "正在获取场景…" : sceneCatalogCountLabel(sceneCards.length)}
                    </span>
                ) : null}
            </header>

            {listKind === "explore"
                ? renderExplore()
                : listKind === "foryou"
                  ? renderForYou()
                  : renderSceneCatalog()}
        </div>
    );
}