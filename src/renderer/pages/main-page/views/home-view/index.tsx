import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import {
    FEED_KINDS,
    FEED_SIZE,
    FEED_TITLE,
    clearDailyAllCache,
    clearFeedCache,
    loadDailyAll,
    loadFeed,
    type FeedKind,
    type IFeedResult,
} from "@renderer/core/home-feed";
import { useCurrentMusic, useMusicQueue } from "@renderer/core/track-player/hooks";
import { useAccountCards } from "@renderer/core/home-feed/account-cards";
import {
    HOME_MD_PLATFORM,
    isHomeOnlinePlatform,
    resolveHomeSelectedPlatform,
    type HomeOnlinePlatform,
    type HomeSelectedPlatform,
} from "@renderer/core/home-feed/platform-modules";
import { enterFoliaMode } from "@renderer/core/folia/mode";
import { usePageStateMemory } from "@renderer/core/navigation/navigation-hierarchy";
import { toCoverUrl } from "@renderer/core/cover-url";
import { clearRadioCoverCache } from "@renderer/core/home-feed/radio-covers";
import {
    preparedShuffleStore,
    startShuffleMode,
} from "@renderer/pages/main-page/views/shuffle-view/controller";
import SvgAsset from "@/renderer/components/SvgAsset";
import BrandLoading from "@/renderer/components/BrandLoading";
import AccountCards from "./components/AccountCards";
import PlatformSelector from "./components/PlatformSelector";
import "./index.scss";

/**
 * 刷歌卡片：点了**直接进入刷歌模式**（窗口变 2:3 竖屏 + 全屏单页），
 * 不再跳 `/main/feed/brush` 占位页 —— 那张占位页现在是「手输 URL 进来」的兜底。
 */
const BRUSH_CARD = {
    title: "刷歌",
    subtitle: "根据口味连续推荐",
} as const;

/**
 * Folia 卡片：点了直接切进 **Folia 模式**（同窗口整屏歌词可视化）。
 *
 * 放在刷歌卡片左边（用户指定），底图取当前播放歌曲的封面——
 * 这样「点进去会看到什么」在首页就能预览到。
 */
const FOLIA_CARD = {
    title: "Folia",
    subtitle: "歌词可视化 · 实时演唱",
} as const;

/** 三类 feed 卡片各自的路由 */
const FEED_PATH: Record<FeedKind, string> = {
    daily: "/main/feed/daily",
    hot: "/main/feed/hot",
    new: "/main/feed/new",
};

/**
 * 首页平台筛选的**会话级记忆键**。
 *
 * 为什么需要它：从首页（筛选到酷狗）点进某个酷狗歌单，再点「返回」时首页是
 * **重新挂载**的。`selectedPlatform` 是组件内 state，不记忆就会被重置成 MD，
 * 用户看到的是「我的收藏」而不是刚才的酷狗页 —— 这正是需求里的第一个复现现象。
 *
 * 不复用 localStorage（`melodock.home.accountPlatform`）的原因：那里存的是
 * 账号卡片控制器自己的筛选值，可能因登录态被规范成别的平台；首页 UI 的选择
 * 必须与「返回时看到的画面」严格一致，所以单独记忆。
 */
const HOME_PLATFORM_MEMORY_KEY = "home:selectedPlatform";

/**
 * 首页
 *
 * 顶部五张卡片：**Folia / 刷歌 / 每日推荐 / 热歌速递 / 新歌推荐**，一行横向排列，
 * 放不下时鼠标停在那一行上用滚轮左右滑动。
 * - 「Folia」切进 Folia 模式（同窗口整屏歌词可视化，尺寸不变）；
 * - 刷歌点了进「刷歌模式」：主进程把窗口变成 2:3 竖屏，整窗换成 `ShuffleView`；
 * - 「每日推荐」走 `loadDailyAll`：勾选且已登录平台的日推（跨平台去重）+ 本地候选池补充，
 *   总数按「命中平台数 × 30 + 本地目标数」收口；点进 `/main/feed/daily` 用同一个入口，两处数据一致；
 * - 「热歌 / 新歌」走 `loadFeed`（多平台综合 + 跨平台兜底 + 10 分钟缓存）。
 *
 * 卡片行下面是**平台选择器容器**（`components/PlatformSelector`，取代原「回响」入口卡）：
 * 中间一排平台图标（MD + 已登录平台），用来切换下方内容区的数据源；未登录任何平台时只显示
 * 「登录在线平台」按钮。选择器下面是**内容分区**（`components/AccountCards`），按当前
 * 选择渲染不同模块：MD 本地 → 我的收藏 / 我的订阅 / 专辑；在线平台 → 电台 / 推荐 /
 * 收藏歌单 / 收藏专辑（平台没有的模块自动隐藏，见 `core/home-feed/platform-modules.ts`）。
 *
 * 右上角「刷新」同时刷 feed（清缓存重取）和账号内容（`reload()`），
 * 账号侧有 **60 秒冷却**（平台风控），冷却中按钮显示 `刷新 (58s)` 并禁用。
 *
 * 每张卡片独立加载、独立空态：**任何一张卡没回来都不能让整页 loading**。
 */
export default function HomeView() {
    const navigate = useNavigate();

    /**
     * 账号卡片区控制器。
     *
     * **只在这里调一次**：header 的「刷新」按钮和下面的 `<AccountCards>` 共用这一份 state，
     * 两处各调一次 hook 会变成两份互不相通的 state（点刷新四区不动 = 用户反馈的那个 bug）。
     */
    const accountCards = useAccountCards();
    const { reload: reloadAccountCards, refreshing, cooldownLeft, setPlatform } = accountCards;

    /**
     * 当前平台选择（MD 本地 / 某个在线平台）。
     *
     * 默认 MD：保证未登录时下方也能看到本地的「我的收藏 / 我的订阅 / 专辑」。
     * 登录态变化后由 {@link resolveHomeSelectedPlatform} 兜底（选中的平台退登了就回落到 MD）。
     *
     * ⚠️ 值是**会话级记忆**的（`usePageStateMemory`）：从本页点进歌单详情再返回，
     * 首页会重新挂载，必须回到用户离开时的平台，否则「返回酷狗页面」会变成回到 MD。
     */
    const [selectedPlatform, setSelectedPlatform] = usePageStateMemory<HomeSelectedPlatform>(
        HOME_PLATFORM_MEMORY_KEY,
        HOME_MD_PLATFORM,
    );

    /** 已登录的在线平台（决定选择器渲染哪些图标 / 是否显示登录按钮） */
    const loggedInPlatforms = useMemo<HomeOnlinePlatform[]>(
        () => accountCards.platforms.filter(isHomeOnlinePlatform),
        [accountCards.platforms],
    );

    /**
     * 登录态是否已经问回来过（拿到过非空的已登录平台列表）。
     *
     * 为啥要这层判断：`accountCards.platforms` 初值是 `[]`，登录态是异步问主进程的。
     * 若直接在挂载第一帧就跑 {@link resolveHomeSelectedPlatform}，它会把恢复出来的
     * 「酷狗」判成「不在已登录列表 → 回落 MD」——用户返回首页又看到 MD，需求 1 照样失败。
     * 所以**登录态未就绪前不动当前选择**；一旦就绪，就按真实登录态规范。
     */
    const loginResolvedRef = useRef(false);

    /** 登录态变化：选中的在线平台已退登 → 回落到 MD */
    useEffect(() => {
        if (loggedInPlatforms.length > 0) {
            loginResolvedRef.current = true;
        }
        if (!loginResolvedRef.current) {
            return;
        }
        setSelectedPlatform((prev) => resolveHomeSelectedPlatform(prev, loggedInPlatforms));
    }, [loggedInPlatforms, setSelectedPlatform]);

    /**
     * 切换平台选择。
     *
     * - 选中在线平台：同步给账号卡片控制器（触发该平台取数）；
     * - 选中 MD：不动控制器（本地数据由本地 store 响应式提供）。
     *
     * @param platform 选择器选项
     */
    const handleSelectPlatform = useCallback(
        (platform: HomeSelectedPlatform) => {
            setSelectedPlatform(platform);
            if (platform !== HOME_MD_PLATFORM) {
                setPlatform(platform);
            }
        },
        [setPlatform],
    );

    /** 各栏目的加载结果 */
    const [feeds, setFeeds] = useState<Partial<Record<FeedKind, IFeedResult>>>({});
    /** 各栏目是否仍在加载 */
    const [pending, setPending] = useState<Record<FeedKind, boolean>>(() => createPendingMap(true));

    /** 按时间给问候语 */
    const greeting = useMemo(() => {
        const hour = new Date().getHours();
        if (hour < 6) return "夜深了";
        if (hour < 12) return "早上好";
        if (hour < 14) return "中午好";
        if (hour < 18) return "下午好";
        return "晚上好";
    }, []);

    const feedLoading = FEED_KINDS.some((kind) => pending[kind]);

    /**
     * 刷歌卡底图 = 启动时预生成队列的第一首封面。
     *
     * 为什么订阅 store 而不是读一次：预生成在 `bootstrap` 里是**后台异步**的，
     * 首页通常先渲染完，几十毫秒到几秒后结果才回来 —— 读一次的话这张卡永远拿不到。
     * 用户没等它回来就点进刷歌页也没关系：那边会自己拉一批（见 `playShuffleBatch`）。
     *
     * ⚠️ 队列为空时这里是 `undefined`，CSS 的品牌渐变是**设计好的**兜底：
     * 真机已确认「池子库恢复后封面自然恢复」，所以封面不是独立的取值 bug，
     * 这条链路不要为了「让卡片看起来有图」而改成取别的歌 / 别的字段。
     */
    const preparedSongs = preparedShuffleStore.useValue();
    /** 当前播放队列（刷歌队列还没生成时，它就是「队列第一首歌」的来源） */
    const playQueue = useMusicQueue();

    /**
     * 「队列第一首歌」的封面 —— 现在**只给刷歌卡**用。
     *
     * 各平台「电台」无限播放卡的封面已改为**各平台自己的 FM 队列首曲**，
     * 由 `core/home-feed/radio-covers.ts` 按平台单独取 + 缓存，不再吃这张全局图
     * （否则 QQ 卡可能显示出 wy 的封面）。
     *
     * 顺序：预生成的刷歌队列优先（进刷歌页正在用的就是它），其次当前播放队列。
     * 两个都空时返回 `undefined`，刷歌卡用主题渐变兜底（**不让卡片变空白**）。
     */
    const infiniteQueueSongs = preparedSongs.length ? preparedSongs : playQueue;
    const infiniteCover = toCoverUrl(infiniteQueueSongs[0]?.artwork);

    /** 刷歌卡底图 = 全局刷歌队列第一首歌的封面 */
    const brushCover = infiniteCover;

    /** Folia 卡片底图 = 当前正在播放的封面（没在播就是渐变底） */
    const currentMusic = useCurrentMusic();
    const foliaCover = toCoverUrl(currentMusic?.artwork);

    /** 五张卡片那一行（横向滚动容器） */
    const heroesRef = useRef<HTMLElement | null>(null);

    /**
     * 鼠标停在卡片行上时，滚轮**横向**滚动这一行。
     *
     * 两个必须注意的点：
     *
     * 1. 监听器必须用**原生** `addEventListener` 且 `{ passive: false }`。
     *    React 从 17 起把 `onWheel` 挂在 root 上且是 passive 的，
     *    在 React 事件里调 `preventDefault()` 只会得到一条控制台警告，
     *    页面照样滚动 —— 表现就是「滚轮同时滚了卡片行和整页」。
     * 2. 滚到两端时要**把事件还给页面**：否则鼠标停在卡片行上就再也
     *    不能上下滚首页了（用户会以为页面卡住）。所以只在「这个方向还有
     *    可滚余量」时才 `preventDefault()`。
     */
    useEffect(() => {
        const element = heroesRef.current;
        if (!element) {
            return;
        }
        const handleWheel = (event: WheelEvent): void => {
            // 触控板横向滑动 / 用户本来就在横滚：交给浏览器
            if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
                return;
            }
            const maxScroll = element.scrollWidth - element.clientWidth;
            if (maxScroll <= 1) {
                return;
            }
            const atStart = element.scrollLeft <= 0;
            const atEnd = element.scrollLeft >= maxScroll - 1;
            if ((event.deltaY < 0 && atStart) || (event.deltaY > 0 && atEnd)) {
                return;
            }
            event.preventDefault();
            element.scrollLeft = Math.max(
                0,
                Math.min(maxScroll, element.scrollLeft + event.deltaY),
            );
        };
        element.addEventListener("wheel", handleWheel, { passive: false });
        return () => element.removeEventListener("wheel", handleWheel);
    }, []);

    /**
     * 加载四张卡（各自独立，互不阻塞）。
     */
    const loadAll = useCallback(async () => {
        setPending(createPendingMap(true));

        const feedTasks = FEED_KINDS.map(async (kind) => {
            try {
                /**
                 * 「每日推荐」走 `loadDailyAll`：**勾选且已登录的平台**各取日推
                 * （跨平台去重，总数按「命中平台数 × 30 + 本地目标数」收口），再追加本地候选池的推荐。
                 *
                 * 历史上这里是 `loadAccountDaily(FEED_SIZE)` —— 按配额硬切成 30 首，
                 * 而点进 `/main/feed/daily` 走的却是公共日推，两处数据源不一致
                 * （用户反馈「首页看到 30 首，点进去换了一批」正是这个原因）。
                 *
                 * 「热歌 / 新歌」仍然只走公共 feed —— 平台没有「账号版热歌」这种东西。
                 */
                const result =
                    kind === "daily"
                        ? await loadDailyAll()
                        : await loadFeed(kind, FEED_SIZE);
                setFeeds((prev) => ({ ...prev, [kind]: result }));
            } catch (error) {
                console.warn(`[home-view] ${kind} 加载失败`, error);
                setFeeds((prev) => ({
                    ...prev,
                    [kind]: { kind, songs: [], platforms: [], fallback: false },
                }));
            } finally {
                setPending((prev) => ({ ...prev, [kind]: false }));
            }
        });

        await Promise.all(feedTasks);
    }, []);

    useEffect(() => {
        void loadAll();
    }, [loadAll]);

    /**
     * 刷新：feed（清缓存重取）+ 账号四区（`reload()`）**一起**刷。
     *
     * 历史 bug：这里原来只清 `feedCache` / `dailyAllCache`，「猜你喜欢 / 收藏歌单 /
     * 私藏专辑 / 电台」的模块级缓存一动不动 —— 用户点「换一批」看到下面四区毫无变化，
     * 就是「按钮没用」的真正原因。
     *
     * 账号侧自带 60 秒冷却（`reload()` 在冷却期内直接 return、一个请求都不发），
     * 冷却期间按钮本来就是禁用态，所以这里不需要再判断一次。
     */
    const refresh = useCallback(async () => {
        clearFeedCache();
        clearDailyAllCache();
        // 无限播放卡封面也一起失效：重新取「各平台 FM 队列第一首」的最新封面
        clearRadioCoverCache();
        await Promise.all([loadAll(), reloadAccountCards()]);
    }, [loadAll, reloadAccountCards]);

    /** 顶部 feed 在加载，或账号四区在刷新 —— 都算「刷新中」 */
    const refreshBusy = feedLoading || refreshing;

    /** 按钮文案：刷新中… > 冷却倒计时 > 刷新 */
    const refreshLabel = refreshBusy
        ? "刷新中…"
        : cooldownLeft > 0
            ? `刷新 (${cooldownLeft}s)`
            : "刷新";

    /** 三张 feed 卡全都空 → 顶部给一条可点的重试提示 */
    const allFeedEmpty =
        !feedLoading && FEED_KINDS.every((kind) => (feeds[kind]?.songs?.length ?? 0) === 0);

    return (
        <div className="home-view-container">
            <header className="home-view--header">
                <div>
                    <h1 className="wj-t-large-title">{greeting}</h1>
                    <p className="home-view--subtitle">
                        {feedLoading ? "正在获取推荐…" : "今日为你推荐"}
                    </p>
                </div>
                <button
                    className="home-view--refresh"
                    data-loading={refreshBusy ? "true" : "false"}
                    onClick={refresh}
                    disabled={refreshBusy || cooldownLeft > 0}
                    title={
                        cooldownLeft > 0
                            ? `刚刷新过，${cooldownLeft} 秒后可再刷新（避免平台风控）`
                            : "刷新推荐内容与账号卡片"
                    }
                >
                    {refreshBusy ? <BrandLoading size={14} label="刷新中" /> : null}
                    <span>{refreshLabel}</span>
                </button>
            </header>

            {allFeedEmpty ? (
                <div className="home-view--error">
                    <span>暂时拿不到推荐内容，请检查网络后重试</span>
                    <button onClick={refresh}>重试</button>
                </div>
            ) : null}

            {/* 五张固定卡片：Folia + 刷歌（左二）+ 每日推荐 / 热歌速递 / 新歌推荐（可横向滚轮滑动） */}
            <section className="home-view--heroes" ref={heroesRef}>
                <div className="hero-card">
                    <button
                        className="hero-card--body hero-card--folia"
                        data-has-cover={foliaCover ? "true" : "false"}
                        onClick={() => enterFoliaMode("main")}
                        title={FOLIA_CARD.title}
                    >
                        {/*
                         * 与刷歌卡同一套层叠顺序：封面 → scrim → 字形标记 → label → play。
                         * 没有播放中的歌时不放封面，靠 CSS 的品牌渐变兜底。
                         */}
                        {foliaCover ? (
                            <img
                                className="hero-card--bg"
                                src={foliaCover}
                                alt=""
                                loading="lazy"
                            />
                        ) : null}
                        {foliaCover ? <span className="hero-card--scrim" /> : null}
                        <span className="hero-card--folia-mark">F</span>
                        <span className="hero-card--label">{FOLIA_CARD.subtitle}</span>
                        <span className="hero-card--play">
                            <SvgAsset iconName="sparkles" />
                        </span>
                    </button>
                    <span className="hero-card--title">{FOLIA_CARD.title}</span>
                    <span className="hero-card--desc">{FOLIA_CARD.subtitle}</span>
                </div>

                <div className="hero-card">
                    <button
                        className="hero-card--body hero-card--brush"
                        data-has-cover={brushCover ? "true" : "false"}
                        onClick={() => {
                            // 先切页面再变形窗口（见 shuffle-view/controller 的注释）
                            void startShuffleMode();
                        }}
                        title={BRUSH_CARD.title}
                    >
                        {/*
                         * 层叠顺序 = DOM 顺序（五个都是绝对定位）：
                         * 封面 → scrim → 图标 → label → play。
                         * 图标必须排在 scrim **之后**，否则会被那层压暗的渐变盖住。
                         *
                         * 封面**不能**加 `crossOrigin="anonymous"`：QQ / 网易云的 CDN
                         * 不回 ACAO，匿名模式下图片直接触发 onError、整块空白
                         * （反面例子见 `components/MusicBar/widgets/MusicInfo/index.tsx`）。
                         */}
                        {brushCover ? (
                            <img
                                className="hero-card--bg"
                                src={brushCover}
                                alt=""
                                loading="lazy"
                            />
                        ) : null}
                        {brushCover ? <span className="hero-card--scrim" /> : null}
                        <span className="hero-card--brush-icon">
                            <SvgAsset iconName="sparkles" />
                        </span>
                        <span className="hero-card--label">{BRUSH_CARD.subtitle}</span>
                        <span className="hero-card--play">
                            <SvgAsset iconName="play" />
                        </span>
                    </button>
                    <span className="hero-card--title">{BRUSH_CARD.title}</span>
                    <span className="hero-card--desc">{BRUSH_CARD.subtitle}</span>
                </div>

                {FEED_KINDS.map((kind) => {
                    const feed = feeds[kind];
                    const loading = pending[kind] === true;
                    const songs = feed?.songs ?? [];
                    return (
                        <div className="hero-card" key={kind}>
                            <button
                                className="hero-card--body"
                                data-loading={loading ? "true" : "false"}
                                onClick={() => navigate(FEED_PATH[kind])}
                                title={FEED_TITLE[kind]}
                            >
                                {songs[0]?.artwork ? (
                                    <img
                                        className="hero-card--bg"
                                        src={songs[0].artwork}
                                        alt=""
                                        loading="lazy"
                                    />
                                ) : null}
                                <span className="hero-card--scrim" />
                                <span className="hero-card--label">{FEED_TITLE[kind]}</span>
                                <span className="hero-card--play">
                                    <SvgAsset iconName="play" />
                                </span>
                            </button>
                            <span className="hero-card--title">{FEED_TITLE[kind]}</span>
                            {/*
                             * 去掉原来「来自 网易云 · QQ音乐 · 酷狗」这行说明文字（已不准确）。
                             * 只在加载中 / 无内容时给一句状态提示，有数据时不再有副标题。
                             */}
                            {loading ? (
                                <span className="hero-card--desc">正在加载…</span>
                            ) : songs.length === 0 ? (
                                <span className="hero-card--desc">暂时取不到内容</span>
                            ) : null}
                        </div>
                    );
                })}
            </section>

            {/* 平台选择器容器（取代原「回响」入口卡位置）：中间一排平台图标，切换下方内容区的数据源 */}
            <PlatformSelector
                value={selectedPlatform}
                loggedIn={loggedInPlatforms}
                onChange={handleSelectPlatform}
            />

            {/* 内容分区：按当前平台选择渲染 MD 本地 / 在线平台模块 */}
            <AccountCards
                controller={accountCards}
                selected={selectedPlatform}
                platform={accountCards.platform}
            />
        </div>
    );
}

/**
 * 造一份「全部在加载中」的标记表。
 *
 * @param value 初始值
 */
function createPendingMap(value: boolean): Record<FeedKind, boolean> {
    return { daily: value, hot: value, new: value };
}
