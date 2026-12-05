import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { toast } from "react-toastify";
import dayjs from "dayjs";
import { useTranslation } from "react-i18next";
import { RequestStateCode } from "@/common/constant";
import { getPlatformName } from "@/common/platform-meta";
import MusicSheetlikeView from "@/renderer/components/MusicSheetlikeView";
import SvgAsset from "@/renderer/components/SvgAsset";
import FeedSourceEntry from "@renderer/components/FeedSourcePicker/FeedSourceEntry";
import {
    buildDatedSheetTitle,
    saveDatedSnapshotAsLocalSheet,
} from "@renderer/core/music-sheet/save-as";
import { startShuffleMode } from "@renderer/pages/main-page/views/shuffle-view/controller";
import {
    clearDailyAllCache,
    clearFeedCache,
    FEED_SIZE,
    FEED_TITLE,
    formatFeedSource,
    formatFeedSourceFromPlatforms,
    isFeedKind,
    loadDailyAll,
    loadFeed,
    readFeedSources,
    toFeedPlatforms,
    type FeedKind,
    type FeedPlatform,
    type IDailyAllResult,
} from "@renderer/core/home-feed";
import { createFeedPlatformColumn } from "./platform-column";
import "./index.scss";

/** 首页 feed 页的固定落地路由 */
const HOME_PATH = "/main/home";

/** 来源 key → 展示名：`md`（MD 本地候选池）固定品牌名，其余走平台表 */
function labelOfSource(key: string): string {
    return key === "md" ? "MD" : getPlatformName(key);
}

/**
 * path: `/main/feed/:kind`
 *
 * `kind` 四态：
 * - `brush` 刷歌 —— 给一个「进入刷歌模式」的按钮（刷歌是独立竖屏模式，
 *   **不发任何 feed 请求**）；
 * - `daily` —— 走 `loadDailyAll`（**与首页卡片同一个入口**：登录平台的日推全量 + 去重
 *   + 本地候选池补充，不截断）；
 * - `hot` / `new` —— 走 `loadFeed`（公共 feed，多平台合并 + 10 分钟缓存）；
 * - 其它 —— 未知栏目提示。
 *
 * ⚠️ `daily` 与 `hot`/`new` 的数据源不同是**故意的**：平台没有「账号版热歌」，
 * 而每日推荐必须是「我的账号的」。历史 bug 就是这里也用了 `loadFeed("daily")`，
 * 于是从首页卡片点进来看到的是另一批歌。
 *
 * 为什么拆成三个子组件：`useParams` 之后要按 kind 分派，
 * 而「刷歌」不该跑任何 hook / 请求，只能靠子组件边界隔开（React 不允许条件调用 hook）。
 */
export default function FeedView() {
    const { kind } = useParams<{ kind: string }>();

    return (
        <div id="page-container" className="page-container feed-view-container">
            {kind === "brush" ? (
                <BrushPlaceholder />
            ) : isFeedKind(kind) ? (
                <FeedSheet kind={kind} />
            ) : (
                <UnknownFeed kind={kind} />
            )}
        </div>
    );
}

/**
 * 刷歌落地页（`/main/feed/brush`）。
 *
 * 正常的入口是首页「刷歌」卡片 —— 它直接进刷歌模式，不经过这里。
 * 这个页面现在只服务「手输 / 旧链接进来」的情况：给一个按钮把用户送进刷歌模式，
 * 免得看到一个「功能开发中」的死胡同（刷歌已经能用了）。
 */
function BrushPlaceholder() {
    const navigate = useNavigate();

    return (
        <div className="feed-view--placeholder">
            <span className="feed-view--placeholder-icon">
                <SvgAsset iconName="sparkles" />
            </span>
            <h1 className="wj-t-large-title feed-view--placeholder-title">刷歌</h1>
            <p className="wj-t-subhead">按你的口味连续推荐，窗口会变成竖屏</p>
            <p className="wj-t-caption">进入后点左上角房子图标可以随时回来</p>
            <button
                type="button"
                className="feed-view--primary"
                onClick={() => {
                    void startShuffleMode();
                }}
            >
                进入刷歌模式
            </button>
            <button
                type="button"
                className="feed-view--primary"
                onClick={() => navigate(HOME_PATH)}
            >
                返回首页
            </button>
        </div>
    );
}

/** 未知栏目（手输 URL 的兜底） */
function UnknownFeed(props: { kind?: string }) {
    const navigate = useNavigate();

    return (
        <div className="feed-view--placeholder">
            <span className="feed-view--placeholder-icon">
                <SvgAsset iconName="question-mark-circle" />
            </span>
            <h1 className="wj-t-large-title feed-view--placeholder-title">未知栏目</h1>
            <p className="wj-t-subhead">没有名为「{props.kind ?? ""}」的推荐栏目</p>
            <button
                type="button"
                className="feed-view--primary"
                onClick={() => navigate(HOME_PATH)}
            >
                返回首页
            </button>
        </div>
    );
}

/** 三类 feed 的列表页 */
function FeedSheet(props: { kind: FeedKind }) {
    const { kind } = props;
    const navigate = useNavigate();
    const { t } = useTranslation();

    const [state, setState] = useState<RequestStateCode>(RequestStateCode.PENDING_FIRST_PAGE);
    const [songs, setSongs] = useState<IMusic.IMusicItem[]>([]);
    const [platforms, setPlatforms] = useState<FeedPlatform[]>([]);
    /** 每日推荐的**实际来源平台**（含波点等非 feed 平台；hot/new 恒为空） */
    const [sourcePlatforms, setSourcePlatforms] = useState<string[]>([]);
    /**
     * 本次**实际贡献了歌曲**的来源（按用户在「来源」窗口里拖出来的顺序）。
     *
     * 只喂给「收藏」时的歌单简介（「YYYY-MM-DD每日推荐歌单，来源xx、xx平台」），
     * 与 `sourcePlatforms`（按歌曲自身平台统计）不是同一个口径。
     */
    const [sources, setSources] = useState<string[]>([]);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);

    /** 取一次数据（首次进入与「重试」共用） */
    const load = useCallback(async () => {
        setState(RequestStateCode.PENDING_FIRST_PAGE);
        setErrorMessage(null);
        try {
            /**
             * 「每日推荐」必须和首页卡片**用同一个入口**（`loadDailyAll`）。
             *
             * 历史 bug：卡片调 `loadAccountDaily(30)` 拿账号日推，这里调
             * `loadFeed("daily")` 拿公共日推 —— 用户从卡片点进来看到的是另一批歌，
             * 而且数量对不上（30 首的配额 vs 平台全量）。
             *
             * `loadDailyAll` 的 `songs` 已按「勾选的已登录平台 × 30 + 本地目标数」收口：
             * 每个勾选且已登录的平台把日推列出来（跨平台已去重），再带上本地候选池补充。
             *
             * 热歌 / 新歌显式传「来源」窗口里勾选的平台，并且 **`allowFallback: false`**：
             * 未勾选的平台一个请求都不发（默认的跨平台兜底会偷偷补一次网易云，
             * 那就等于「取消勾选没反应」）。
             */
            const result =
                kind === "daily"
                    ? await loadDailyAll()
                    : await loadFeed(kind, FEED_SIZE, {
                          platforms: toFeedPlatforms(kind, readFeedSources(kind)),
                          allowFallback: false,
                      });
            setSongs(result.songs);
            setPlatforms(result.platforms);
            // daily 用实际来源平台（含波点）；hot/new 没有该概念，恒为空
            setSourcePlatforms(
                kind === "daily" ? ((result as IDailyAllResult).sourcePlatforms ?? []) : [],
            );
            setSources(
                kind === "daily"
                    ? ((result as IDailyAllResult).sources ?? [])
                    : // hot/new：按用户勾选顺序列出**真的取到歌**的平台
                      readFeedSources(kind).filter((key) =>
                          (result.platforms as string[]).includes(key),
                      ),
            );
            if (result.songs.length === 0) {
                setErrorMessage("这个栏目暂时没有可用的歌曲");
                setState(RequestStateCode.ERROR);
                return;
            }
            setState(RequestStateCode.FINISHED);
        } catch (error) {
            setSongs([]);
            setPlatforms([]);
            setSourcePlatforms([]);
            setSources([]);
            setErrorMessage(`加载失败：${(error as Error)?.message ?? "未知错误"}`);
            setState(RequestStateCode.ERROR);
        }
    }, [kind]);

    useEffect(() => {
        void load();
    }, [load]);

    /**
     * 虚拟歌单：`MusicSheetlikeView` 只认 `IMusic.IMusicSheetItem`，
     * feed 不是数据库里的歌单，所以在这里临时造一个（写法同 `useRecentlyPlaylistSheet`）。
     */
    const musicSheet: IMusic.IMusicSheetItem = useMemo(
        () => ({
            id: `feed:${kind}`,
            platform: `feed:${kind}`,
            title: FEED_TITLE[kind],
            description:
                songs.length > 0
                    ? kind === "daily"
                        ? // 每日推荐按**实际来源平台**生成副标题（含波点），不用三家空兜底
                          formatFeedSourceFromPlatforms(sourcePlatforms)
                        : formatFeedSource(platforms)
                    : "正在加载…",
            artwork: songs[0]?.artwork,
            musicList: songs,
        }),
        [kind, platforms, sourcePlatforms, songs],
    );

    /**
     * 列表末尾的「平台」列（与「我喜欢」同形，取值 = 歌曲自身平台）。
     *
     * `MusicList` 以数组身份为依赖，必须 `useMemo`；列宽可拖动由 `MusicList`
     * 的 `music-list-column-resizer` 统一提供（按列 id 持久化）。
     */
    const extraColumns = useMemo(
        () => [
            createFeedPlatformColumn({
                headerLabel: t("media.media_platform"),
                labelOf: labelOfSource,
            }),
        ],
        [t],
    );

    if (state === RequestStateCode.ERROR) {
        return (
            <div className="feed-view--placeholder">
                <span className="feed-view--placeholder-icon">
                    <SvgAsset iconName="question-mark-circle" />
                </span>
                <h1 className="wj-t-large-title feed-view--placeholder-title">
                    {FEED_TITLE[kind]}
                </h1>
                <p className="wj-t-subhead">{errorMessage ?? "暂时取不到内容"}</p>
                <p className="wj-t-caption">可能是网络异常或平台限流，稍后再试</p>
                <div className="feed-view--placeholder-actions">
                    <button type="button" className="feed-view--primary" onClick={load}>
                        重试
                    </button>
                    <button
                        type="button"
                        className="feed-view--ghost"
                        onClick={() => navigate(HOME_PATH)}
                    >
                        返回首页
                    </button>
                </div>
            </div>
        );
    }

    return (
        <div className="feed-view--sheet">
            {/**
             * feed 是**没有落库实体**的虚拟歌单：改名 / 换封面 / 删歌都没有落地处。
             * `MusicSheetlikeView` 内部已经按「id 是否在 musicSheetsStore 里」推断出同样结论，
             * 这里显式传 `canEditMeta={false}` / `canChangeCover={false}` 是**双保险**
             * （万一将来虚拟歌单的 id 形态变化，不至于把幽灵歌单放回来）。
             *
             * 注意「批量」入口仍然保留：批量播放 / 添加到歌单 / 批量下载对 feed 列表有效。
             */}
            <MusicSheetlikeView
                hidePlatform
                canEditMeta={false}
                canChangeCover={false}
                musicSheet={musicSheet}
                musicList={songs}
                state={state}
                extraColumns={extraColumns}
                options={
                    <FeedSheetOptions
                        kind={kind}
                        songs={songs}
                        title={FEED_TITLE[kind]}
                        sources={sources}
                        onReload={load}
                    ></FeedSheetOptions>
                }
            ></MusicSheetlikeView>
        </div>
    );
}

interface IFeedSheetOptionsProps {
    /** 栏目类型：收藏名带日期，并在「收藏」旁渲染「来源」入口 */
    kind: FeedKind;
    /** 当前列表里的曲目（收藏就是存这一份） */
    songs: IMusic.IMusicItem[];
    /** 栏目名，作为新歌单标题 */
    title: string;
    /** 本次实际贡献了歌曲的来源（按用户拖出来的顺序；`md` = MD 本地池） */
    sources: string[];
    /** 重新加载当前 feed（改来源后清缓存并重取） */
    onReload: () => void | Promise<void>;
}

/**
 * feed 页（每日推荐 / 热歌速递 / 新歌推荐）的落点按钮。
 *
 * 每日推荐 / 热歌 / 新歌是周期性内容，不提供订阅（用户裁决 2026-11-08），只支持收藏为快照。
 *
 * 「收藏」= 把**当前这一份**存成本地收藏歌单，之后可自由增删；
 * 栏目明天换内容也不会影响已收藏的那份 —— 这正是「快照」与「订阅」的分界。
 *
 * 三栏口径完全一致（U8）：
 * - 收藏名自动带本地日期（`每日推荐(YYYY-MM-DD)`），同日再次收藏复用同名歌单并整份刷新；
 * - 简介写明日期与来源（`YYYY-MM-DD每日推荐歌单，来源xx、xx平台`）；
 * - 在「收藏」旁提供「来源」小窗，改完来源清缓存并重新加载。
 *   feed 收藏始终是纯本地歌单快照，**不走 like-sync、不发平台请求**。
 */
function FeedSheetOptions(props: IFeedSheetOptionsProps) {
    const { kind, songs, title, sources, onReload } = props;
    const { t } = useTranslation();

    /** 是否正在收藏（这个组件只剩这一个动作） */
    const [busy, setBusy] = useState(false);

    const disabled = songs.length === 0 || busy;

    const saveAsLocal = async () => {
        if (disabled) {
            return;
        }
        setBusy(true);
        try {
            // 日期用本地时区（dayjs 默认本地），与 day-seed 的「今天」口径一致
            const date = dayjs().format("YYYY-MM-DD");
            const result = await saveDatedSnapshotAsLocalSheet({
                title: buildDatedSheetTitle(title, date),
                cover: songs[0]?.artwork,
                description: t("feed.sheet_description", {
                    date,
                    title,
                    sources: sources.map(labelOfSource).join(t("feed.source_separator")),
                }),
                songs: [...songs],
            });
            toast.success(
                result.reused
                    ? t("feed.updated", { songs: songs.length })
                    : t("feed.saved", { songs: songs.length }),
            );
        } catch (e) {
            toast.error(
                t("feed.save_failed", {
                    message: (e as Error)?.message ?? "未知错误",
                }),
            );
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            <div
                role="button"
                className="option-button"
                data-type="normalButton"
                data-disabled={disabled}
                title="存为本地收藏歌单：生成一份可自由增删的快照，栏目会变化，收藏的是当前这一份"
                onClick={() => {
                    void saveAsLocal();
                }}
            >
                <SvgAsset iconName="heart-outline"></SvgAsset>
                <span>{busy ? "收藏中…" : "收藏"}</span>
            </div>
            <FeedSourceEntry
                kind={kind}
                onChanged={() => {
                    // 配置已经落盘；这里只清缓存并重新取一份
                    if (kind === "daily") {
                        clearDailyAllCache();
                    } else {
                        clearFeedCache();
                    }
                    void onReload();
                }}
            />
        </>
    );
}
