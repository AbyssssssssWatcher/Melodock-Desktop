/**
 * @file home-view/components/AccountCards/index.tsx
 * @description
 * 首页「内容分区」：按**当前平台选择**渲染不同的模块集合（阶段 1 骨架）。
 *
 * 本组件不再自带平台筛选器 —— 平台选择器已上移到卡片
 * （`components/PlatformSelector`），这里只负责「选中项 → 内容模块」。
 *
 * ## 两套模块（见 `core/home-feed/platform-modules.ts` 的矩阵）
 *
 * ### MD（本地）
 * | 模块 | 数据源 |
 * | --- | --- |
 * | 我的收藏 | `MusicSheet.frontend.useAllSheets()` 里的可编辑本地歌单（`type` 非订阅 / 聚合） |
 * | 我的订阅 | 订阅 / 聚合歌单（与侧栏「我的订阅」同口径） |
 * | 专辑 | 本地曲库按「专辑 - 歌手」聚合，**同一专辑至少 2 首才算专辑**（见 `core/home-feed/md-library.ts`） |
 *
 * ⚠️ **不得把本地歌曲当专辑内容展示**：只有 1 首的「专辑」本质是一首本地歌曲，
 * 由 `md-library.ts` 直接过滤掉。三栏全空时只显示一行「暂无收藏，请导入或订阅些歌单吧～」。
 *
 * ### 在线平台
 * | 模块 | 数据源（`useAccountCards()` 的 state） |
 * | --- | --- |
 * | 电台 | `personalFm`（radio） |
 * | 推荐 | `guessYouLike`（featured，歌曲或歌单自适应） |
 * | 收藏歌单 | `userPlaylists`（liked + playlists） |
 * | 收藏专辑 | `userAlbums`（跨平台账号专辑） |
 *
 * 平台没有的模块（例：汽水没有「推荐」与「收藏专辑」）根本不会出现在模块列表里，
 * 由 {@link modulesForPlatform} 决定；某模块这次没数据时再由区块 `status === "hidden"` 隐去。
 *
 * ## 状态口径（与 `core/home-feed/account-cards.ts` 一致）
 *
 * - `loading` → 骨架屏；`ready` → 卡片；`needLogin` → 登录引导；`hidden` → 整区不渲染。
 */

import { useCallback, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { toast } from "react-toastify";
import AlbumGrid from "@renderer/pages/main-page/views/artist-view/components/AlbumGrid";
import MusicSheetlikeItem from "@renderer/components/MusicSheetlikeItem";
import PlatformLoginPrompt from "@renderer/components/PlatformLoginPrompt";
import { showModal } from "@renderer/components/Modal";
import SongTile from "@renderer/components/song-tile";
import SvgAsset from "@renderer/components/SvgAsset";
import trackPlayer from "@renderer/core/track-player";
import {
    type AccountCardPlatform,
    type AccountCardStatus,
    type IAccountCardsController,
} from "@renderer/core/home-feed/account-cards";
import {
    shouldOfferPlayAll,
    splitFeaturedCards,
} from "@renderer/core/home-feed/featured-actions";
import {
    HOME_MD_PLATFORM,
    HOME_MODULE_TITLE,
    isHomeOnlinePlatform,
    modulesForPlatform,
    type HomeModuleKey,
    type HomeOnlineModuleKey,
    type HomeSelectedPlatform,
} from "@renderer/core/home-feed/platform-modules";
import {
    groupLocalAlbums,
    hasMdLibraryContent,
    type ILocalAlbumGroup,
} from "@renderer/core/home-feed/md-library";
import MusicSheet, { defaultSheet } from "@renderer/core/music-sheet";
import localMusicListStore from "@renderer/core/local-music/store";
import { localPluginName } from "@/common/constant";
import { startShuffleMode } from "@renderer/pages/main-page/views/shuffle-view/controller";
import {
    radioCardsForPlatform,
    type IRadioCard,
} from "@renderer/core/home-feed/radio-cards";
import { useRadioCardCover } from "@renderer/core/home-feed/use-radio-cover";
import { fetchPlatformFmSongs } from "@renderer/core/shuffle-fm/fetch";
import useAppConfig from "@/hooks/useAppConfig";
import "./index.scss";

/** 骨架屏每个区画几张卡（与真实卡片宽度一致，避免加载完成后跳版） */
const SKELETON_COUNT = 5;

/**
 * 区块外壳：标题行 + 三种状态的切换。
 *
 * 状态是 `hidden` 时整区返回 `null`（连标题都不留）。
 *
 * @param props 组件属性
 * @returns 区块元素 / `null`
 */
function SectionShell(props: {
    title: string;
    status: AccountCardStatus;
    skeleton: "song" | "grid";
    /** 有独立列表页时传：右侧渲染「更多」 */
    onMore?: () => void;
    /** 额外的标题行动作（例：推荐区歌曲流的「播放全部」） */
    action?: React.ReactNode;
    /** `error` 状态下的重试回调（不传则只显示文案、不显示按钮） */
    onRetry?: () => void;
    /** `error` 状态下的「重新登录」回调（仅在线区块传：打开平台登录弹窗） */
    onRelogin?: () => void;
    children: React.ReactNode;
}) {
    const { title, status, skeleton, onMore, action, onRetry, onRelogin, children } = props;

    if (status === "hidden") {
        return null;
    }

    return (
        <section className="account-cards--section">
            <header className="account-cards--head">
                <h2 className="wj-t-title3 account-cards--title">{title}</h2>
                {onMore || action ? (
                    <div className="account-cards--head-actions">
                        {action}
                        {onMore ? (
                            <button
                                type="button"
                                className="account-cards--more"
                                onClick={onMore}
                                title={`查看全部${title}`}
                            >
                                更多
                                <SvgAsset iconName="chevron-right" size={12} />
                            </button>
                        ) : null}
                    </div>
                ) : null}
            </header>
            {status === "loading" ? (
                <SectionSkeleton variant={skeleton} />
            ) : status === "needLogin" ? (
                <PlatformLoginPrompt platform={null} />
            ) : status === "error" ? (
                <SectionError title={title} onRetry={onRetry} onRelogin={onRelogin} />
            ) : (
                children
            )}
        </section>
    );
}

/**
 * 区块错误态（**读取失败 ≠ 未登录**）。
 *
 * 已登录平台的请求失败时显示它，而不是直接变成登录引导 —— 用户明明登录着，
 * 直接导流去登录会困惑。这里同时给两个出口：
 * - 「重试」：绕过 60 秒冷却重取（见 `retry()`）；
 * - 「重新登录」：打开该平台的登录弹窗（`showModal("PlatformAuth", { initialPlatform })`），
 *   交给用户主动决定是否重登（**不**替用户把错误态改写成登录引导）。
 *
 * @param props `title`：区块标题；`onRetry`：重试回调；`onRelogin`：重新登录回调
 * @returns 错误态元素
 */
function SectionError(props: { title: string; onRetry?: () => void; onRelogin?: () => void }) {
    const { title, onRetry, onRelogin } = props;
    const { t } = useTranslation();
    return (
        <div className="account-cards--error" role="alert">
            <span className="account-cards--error-text">
                {t("home.account_cards.read_failed", { title })}
            </span>
            {onRetry ? (
                <button
                    type="button"
                    className="account-cards--error-retry"
                    onClick={onRetry}
                >
                    {t("home.account_cards.retry")}
                </button>
            ) : null}
            {onRelogin ? (
                <button
                    type="button"
                    className="account-cards--error-retry"
                    onClick={onRelogin}
                >
                    {t("home.account_cards.relogin")}
                </button>
            ) : null}
        </div>
    );
}

/**
 * 骨架屏（沿用首页同一套 shimmer 视觉）。
 *
 * @param props `variant`: `song` = 横向卡片行，`grid` = 网格卡片
 * @returns 骨架屏
 */
function SectionSkeleton(props: { variant: "song" | "grid" }) {
    const { variant } = props;
    return (
        <div
            className={
                variant === "song"
                    ? "account-cards--skeleton account-cards--skeleton-row"
                    : "account-cards--skeleton account-cards--skeleton-grid"
            }
        >
            {Array.from({ length: SKELETON_COUNT }, (_, index) => (
                <div className="account-cards--skeleton-card" key={index}>
                    <div className="account-cards--skeleton-cover" />
                    <div className="account-cards--skeleton-bar" />
                    <div className="account-cards--skeleton-bar account-cards--skeleton-bar--short" />
                </div>
            ))}
        </div>
    );
}

/**
 * 首页内容分区。
 *
 * @param props `controller`：首页唯一的 `useAccountCards()` 实例；`selected`：当前平台选择；
 *              `platform`：账号卡片控制器当前的筛选平台（在线区块的「重新登录」按它定位平台）
 * @returns 内容分区
 */
export default function AccountCards(props: {
    controller: IAccountCardsController;
    selected: HomeSelectedPlatform;
    platform: AccountCardPlatform;
}) {
    const { controller, selected, platform } = props;
    const navigate = useNavigate();
    const { state } = controller;
    const { guessYouLike, userPlaylists, userAlbums } = state;
    /** 错误态「重试」按钮：绕过 60 秒冷却立刻重取当前平台 */
    const retry = controller.retry;

    /**
     * 错误态「重新登录」：打开该平台登录弹窗（与侧栏「添加账号」同一条路径）。
     *
     * 仅**具体在线平台**才给（`all` 没有单一平台可预选；MD 本地区块不传这个回调）。
     * 这不是把错误态改写成登录引导，而是给用户一个主动重登的出口 —— 错误文案与「重试」
     * 仍然照常展示。
     */
    const onRelogin = useMemo<(() => void) | undefined>(() => {
        if (platform === "all") {
            return undefined;
        }
        return () => {
            showModal("PlatformAuth", { initialPlatform: platform });
        };
    }, [platform]);

    /** 「电台」无限播放卡点击后的默认行为（shuffle = 进刷歌 / fixed = 固定播放一批） */
    const defaultPlayMode = useAppConfig("playMusic.defaultPlayMode");

    /** 当前选中的在线平台（MD / 非法值 → `null`，不向封面 hook 传脏平台） */
    const onlineSelected = isHomeOnlinePlatform(selected) ? selected : null;

    /** 当前平台的入口卡片（顺序即渲染顺序） */
    const radioCards = onlineSelected ? radioCardsForPlatform(onlineSelected) : [];

    /**
     * 该平台「无限播放卡」的取歌通道。
     *
     * 封面必须与点击时用的通道一致（QQ 猜你喜欢 vs 私人 FM 是两条流），
     * 没有无限播放卡时传 `null` —— hook 不发请求，卡片走主题渐变兜底。
     */
    const shuffleChannel = useMemo(() => {
        const shuffleCard = radioCards.find((card) => card.action.kind === "shuffle");
        return shuffleCard ? shuffleCard.action.channel : null;
    }, [radioCards]);

    /**
     * 无限播放卡底图 = **该平台自己无限播放队列的第一首歌封面**。
     *
     * 缓存按 `平台+通道` 隔离（见 `core/home-feed/radio-covers.ts`）：
     * wy 的封面绝不会被 QQ 卡拿到；取不到 / 失败时返回 `undefined`，
     * 由卡片的主题渐变兜底（不空白、不串用别家封面）。
     */
    const radioCover = useRadioCardCover(onlineSelected, shuffleChannel);

    /** 本地歌单（响应式） */
    const allSheets = MusicSheet.frontend.useAllSheets();
    /** 本地曲库（响应式） */
    const localMusic = localMusicListStore.useValue();

    /** 我的收藏：可自由编辑的本地歌单（对齐侧栏「我的收藏」口径） */
    const favoriteSheets = useMemo(
        () =>
            allSheets.filter(
                (item) =>
                    item.id !== defaultSheet.id &&
                    item.type !== "subscribed" &&
                    item.type !== "aggregate",
            ),
        [allSheets],
    );

    /** 我的订阅：订阅 / 聚合歌单（对齐侧栏「我的订阅」口径） */
    const subscribedSheets = useMemo(
        () =>
            allSheets.filter(
                (item) =>
                    item.type === "subscribed" ||
                    item.type === "aggregate" ||
                    Boolean(item.sourceUrl) ||
                    Boolean(item.sourceListId) ||
                    (item.platform && item.platform !== localPluginName),
            ),
        [allSheets],
    );

    /** 专辑：本地曲库按专辑分组 */
    const localAlbums = useMemo(() => groupLocalAlbums(localMusic), [localMusic]);

    /**
     * 播放某个区块里的某首歌（整区做队列），带 recommend 上下文供回响统计分桶。
     *
     * @param songs 区块全部歌曲（队列）
     * @param song 被点的那首
     */
    const playSongs = useCallback(
        async (songs: IMusic.IMusicItem[], song: IMusic.IMusicItem) => {
            try {
                const songPlatform: OnlinePlatform | undefined =
                    song.platform === "wy" || song.platform === "tx" || song.platform === "kg"
                        ? song.platform
                        : undefined;
                trackPlayer.setPlayContext({
                    type: "recommend",
                    recommendPlatform: songPlatform,
                });
                await trackPlayer.playMusicWithReplaceQueue(songs, song);
            } catch (error) {
                toast.error(`播放失败：${(error as Error)?.message ?? "未知错误"}`);
            }
        },
        [],
    );

    /** 打开一张本地歌单 */
    const openLocalSheet = useCallback(
        (sheet: { id: string; platform?: string }) => {
            const platform = sheet.platform ?? localPluginName;
            navigate(
                `/main/musicsheet/${encodeURIComponent(platform)}/${encodeURIComponent(sheet.id)}`,
            );
        },
        [navigate],
    );

    /**
     * 「推荐」区块按数据形状分支（歌曲流 / 歌单墙）。
     *
     * 切分与「播放全部」的判定都在 `core/home-feed/featured-actions.ts` 里
     * （纯函数，可单测）—— 组件这里只负责用结果决定画什么。
     */
    const { songs: featuredSongs, sheets: featuredSheets } = splitFeaturedCards(
        guessYouLike.items,
    );
    /** 只有「纯歌曲流」才提供「播放全部」，歌单墙不提供 */
    const featuredPlayAll = shouldOfferPlayAll(guessYouLike.items);

    /* ---------------------------------------------------------- MD 本地模块 */

    /** 歌单网格（本地） */
    const renderSheetGrid = (sheets: typeof allSheets) => (
        <div className="account-cards--grid">
            {sheets.map((sheet) => (
                <MusicSheetlikeItem
                    key={sheet.id}
                    // IDBMusicSheetItem 的 `musicList` 是精简 ref，与展示用的 IMusicSheetItem 不同型；
                    // 卡片只读封面/标题等展示字段，这里按展示类型收窄即可。
                    mediaItem={sheet as unknown as IMusic.IMusicSheetItem}
                    onClick={() => {
                        openLocalSheet(sheet);
                    }}
                />
            ))}
        </div>
    );

    /** 本地专辑网格 */
    const renderLocalAlbumGrid = (albums: ILocalAlbumGroup[]) => (
        <div className="account-cards--grid">
            {albums.map((album) => (
                <button
                    key={album.key}
                    type="button"
                    className="account-cards--local-album"
                    title={`${album.title}${album.artist ? ` - ${album.artist}` : ""}`}
                    onClick={() => {
                        navigate("/main/local-music");
                    }}
                >
                    <div className="account-cards--local-album-cover">
                        {album.artwork ? (
                            <img src={album.artwork} alt="" loading="lazy" draggable={false} />
                        ) : (
                            <SvgAsset iconName="album" />
                        )}
                    </div>
                    <span className="account-cards--local-album-title">{album.title}</span>
                    <span className="account-cards--local-album-artist">
                        {album.artist}
                        {album.songCount > 0 ? ` · ${album.songCount} 首` : ""}
                    </span>
                </button>
            ))}
        </div>
    );

    const renderMdModule = (module: HomeModuleKey) => {
        switch (module) {
            case "mdFavorites":
                return (
                    <SectionShell
                        key={module}
                        title={HOME_MODULE_TITLE.mdFavorites}
                        status={favoriteSheets.length ? "ready" : "hidden"}
                        skeleton="grid"
                    >
                        {renderSheetGrid(favoriteSheets)}
                    </SectionShell>
                );
            case "mdSubscriptions":
                return (
                    <SectionShell
                        key={module}
                        title={HOME_MODULE_TITLE.mdSubscriptions}
                        status={subscribedSheets.length ? "ready" : "hidden"}
                        skeleton="grid"
                    >
                        {renderSheetGrid(subscribedSheets)}
                    </SectionShell>
                );
            case "mdAlbums":
                return (
                    <SectionShell
                        key={module}
                        title={HOME_MODULE_TITLE.mdAlbums}
                        status={localAlbums.length ? "ready" : "hidden"}
                        skeleton="grid"
                    >
                        {renderLocalAlbumGrid(localAlbums)}
                    </SectionShell>
                );
            default:
                return null;
        }
    };

    /* ---------------------------------------------------------- 在线模块 */

    /**
     * 点击一张「电台」入口卡。
     *
     * 现在**全部**卡片都是无限播放（`shuffle`，见 `core/home-feed/radio-cards.ts`），
     * 默认行为由设置项 `playMusic.defaultPlayMode` 决定：
     * - `shuffle`：进刷歌模式（平台 FM 源，一直推新歌）；
     * - `fixed`：只把这一批 FM 歌当作固定队列播放。
     *
     * 原先还有「内容型二级页」分支（只有波点「为你推荐」用过，跳 `/main/radio-list/...`）。
     * 2026-12-01 波点确认 `personal_fm` 可用后该卡改为直进刷歌，**首页已无任何二级页入口**，
     * 分支随之删除（`radio-list` 路由仍保留给历史深链 / 书签，见
     * `views/radio-list-view/index.tsx` 文件头）。
     *
     * @param card 被点击的卡片
     */
    const openRadioCard = useCallback(
        async (card: IRadioCard) => {
            if (!isHomeOnlinePlatform(selected)) {
                return;
            }
            const channel = card.action.channel;
            if (defaultPlayMode === "fixed") {
                try {
                    const songs = await fetchPlatformFmSongs(
                        { platform: selected, channel },
                        { limit: 30 },
                    );
                    if (!songs.length) {
                        toast.error("暂时取不到这个频道的歌曲，请稍后重试");
                        return;
                    }
                    trackPlayer.setPlayContext({ type: "recommend" });
                    await trackPlayer.playMusicWithReplaceQueue(songs, songs[0]);
                } catch (error) {
                    toast.error(`播放失败：${(error as Error)?.message ?? "未知错误"}`);
                }
                return;
            }
            await startShuffleMode({ platform: selected, channel });
        },
        [defaultPlayMode, selected],
    );

    /**
     * 「电台」区：一排无限播放 / 推荐入口卡。
     *
     * 卡名与张数以 `core/home-feed/radio-cards.ts` 为准（wy 私人漫游；
     * tx/kg 猜你喜欢；qishui / bodian 为你推荐）。
     *
     * 每一张卡**都是无限播放**（`shuffle`），底图 = 该平台自己 FM 队列第一首歌的封面
     * （`radioCover`，由 `useRadioCardCover` 按「平台+通道」单独取 + 缓存，见
     * `core/home-feed/radio-covers.ts`）。封面取不到时不渲染图片，由卡片的主题渐变兜底
     * （不能空白，也不拿别家封面顶替）。
     */
    const renderRadioModule = () => {
        if (!onlineSelected) {
            return null;
        }
        if (!radioCards.length) {
            return null;
        }
        return (
            <SectionShell
                key="radio"
                title={HOME_MODULE_TITLE.radio}
                status="ready"
                skeleton="grid"
            >
                <div className="account-cards--radio-rail">
                    {radioCards.map((card) => {
                        // 全部卡片都是无限播放 → 统一用「该平台 FM 首曲封面」
                        const cardCover = radioCover;
                        return (
                            <button
                                key={card.key}
                                type="button"
                                className="radio-card"
                                data-radio-card={card.key}
                                data-has-cover={cardCover ? "true" : "false"}
                                onClick={() => {
                                    void openRadioCard(card);
                                }}
                            >
                                {/*
                                 * 背景层：该平台 FM 队列第一首歌的封面。用 background-image 而不是 <img>：
                                 * 封面加载失败时不会出现浏览器的破图占位，直接露出下面的主题渐变。
                                 */}
                                {cardCover ? (
                                    <span
                                        className="radio-card--bg"
                                        aria-hidden="true"
                                        style={{ backgroundImage: `url(${cardCover})` }}
                                    />
                                ) : null}
                                {cardCover ? (
                                    <span className="radio-card--scrim" aria-hidden="true" />
                                ) : null}
                                <span className="radio-card--icon">
                                    <SvgAsset iconName="play" />
                                </span>
                                <span className="radio-card--title">{card.title}</span>
                                <span className="radio-card--desc">{card.description}</span>
                            </button>
                        );
                    })}
                </div>
            </SectionShell>
        );
    };

    const renderOnlineModule = (module: HomeOnlineModuleKey) => {
        switch (module) {
            case "radio":
                return renderRadioModule();
            case "recommended":
                return (
                    <SectionShell
                        key={module}
                        title={HOME_MODULE_TITLE.recommended}
                        status={guessYouLike.status}
                        skeleton={featuredSheets.length > featuredSongs.length ? "grid" : "song"}
                        onRetry={retry}
                        onRelogin={onRelogin}
                        /*
                         * 「播放全部」**只对歌曲流**提供（判定见 `shouldOfferPlayAll`）：
                         * 歌单墙没有「一次播完」的语义，逐张点开才是用户预期。
                         *
                         * 播放队列就是这一区的全部单曲，第一首作为起播项 ——
                         * 与点单张卡走的是同一个 `playSongs`（同一个推荐上下文），
                         * 回响统计不会因为入口不同而分桶到别处。
                         */
                        action={
                            featuredPlayAll ? (
                                <button
                                    type="button"
                                    className="account-cards--play-all"
                                    data-home-play-all="recommended"
                                    title={`播放全部 ${featuredSongs.length} 首`}
                                    onClick={() => {
                                        if (featuredSongs.length) {
                                            void playSongs(featuredSongs, featuredSongs[0]);
                                        }
                                    }}
                                >
                                    <SvgAsset iconName="play" />
                                    <span>播放全部</span>
                                </button>
                            ) : null
                        }
                    >
                        {featuredSongs.length ? (
                            <div className="account-cards--rail">
                                {featuredSongs.map((song) => (
                                    <SongTile
                                        key={`${song.platform}:${song.id}`}
                                        className="account-cards--rail-item"
                                        musicItem={song}
                                        showPlatform
                                        onClick={(item) => {
                                            void playSongs(featuredSongs, item);
                                        }}
                                    />
                                ))}
                            </div>
                        ) : null}
                        {featuredSheets.length ? (
                            <div className="account-cards--grid">
                                {featuredSheets.map((sheet) => (
                                    <MusicSheetlikeItem
                                        key={`${sheet.platform}:${sheet.id}`}
                                        mediaItem={sheet}
                                        showPlatform
                                        onClick={() => {
                                            navigate(
                                                `/main/musicsheet/${sheet.platform}/${sheet.id}`,
                                            );
                                        }}
                                    />
                                ))}
                            </div>
                        ) : null}
                    </SectionShell>
                );
            case "playlists":
                return (
                    <SectionShell
                        key={module}
                        title={HOME_MODULE_TITLE.playlists}
                        status={userPlaylists.status}
                        skeleton="grid"
                        onRetry={retry}
                        onRelogin={onRelogin}
                    >
                        <div className="account-cards--grid">
                            {userPlaylists.items.map((sheet) => (
                                <MusicSheetlikeItem
                                    key={`${sheet.platform}:${sheet.id}`}
                                    mediaItem={sheet}
                                    showPlatform
                                    onClick={() => {
                                        navigate(
                                            `/main/musicsheet/${sheet.platform}/${sheet.id}`,
                                        );
                                    }}
                                />
                            ))}
                        </div>
                    </SectionShell>
                );
            case "albumCollections":
                return (
                    <SectionShell
                        key={module}
                        title={HOME_MODULE_TITLE.albumCollections}
                        status={userAlbums.status}
                        skeleton="grid"
                        onRetry={retry}
                        onRelogin={onRelogin}
                        onMore={() => {
                            navigate("/main/account-albums");
                        }}
                    >
                        <AlbumGrid
                            albums={userAlbums.items}
                            showPlatform
                            onOpen={(album) => {
                                navigate(`/main/album/${album.platform}/${album.id}`);
                            }}
                        />
                    </SectionShell>
                );
            default:
                return null;
        }
    };

    /** 当前选中项要渲染的模块（顺序即从上到下） */
    const modules = modulesForPlatform(selected);

    /**
     * MD 本地三栏（收藏 / 订阅 / 专辑）是否全空。
     *
     * 全空时只显示一行引导文案 —— 不再把一个空的「专辑」栏当内容，
     * 也不会把本地歌曲当专辑内容（专辑判定见 `core/home-feed/md-library.ts`）。
     */
    const mdEmpty =
        selected === HOME_MD_PLATFORM &&
        !hasMdLibraryContent({
            favorites: favoriteSheets.length,
            subscriptions: subscribedSheets.length,
            albums: localAlbums.length,
        });

    return (
        <div className="account-cards" data-md-empty={mdEmpty ? "true" : "false"}>
            {mdEmpty ? (
                <div className="account-cards--empty">暂无收藏，请导入或订阅些歌单吧～</div>
            ) : (
                modules.map((module) =>
                    module.startsWith("md")
                        ? renderMdModule(module)
                        : renderOnlineModule(module as HomeOnlineModuleKey),
                )
            )}
        </div>
    );
}
