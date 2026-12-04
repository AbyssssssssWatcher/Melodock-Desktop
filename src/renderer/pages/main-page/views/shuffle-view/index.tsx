/**
 * @file pages/main-page/views/shuffle-view/index.tsx
 * @description
 * 刷歌模式：**页面一**（竖屏单页：封面 / 歌名 / 三行歌词 / 功能键 / 进度条）
 * 与**页面二**（全屏滚动歌词，见文件下半部分与 `index.scss` 的 `data-page` 规则）。
 *
 * ## 和窗口的关系
 *
 * 这个页面本身不负责变形 —— 窗口在进入前就已经被主进程改成 2:3 竖屏
 * （见 `@main/shuffle-window`）。
 *
 * 布局走**固定逻辑画布 640 × 960**：所有尺寸都是图纸上的绝对像素，由
 * `index.scss` 里的 `u()` 换算成 `cqw`（容器宽度百分比）。窗口比例被主进程锁住，
 * 所以宽度决定一切 —— 用户拖大拖小，整页同比缩放，永远不空旷也不挤。
 * 详见 `index.scss` 文件头（含「为什么不用百分比 / 为什么不用 transform」）。
 *
 * ## 强调色
 *
 * 圆形按钮 / 进度条 / 音量条的底色跟随封面取色，成对写在本组件根节点的
 * `--shuffle-accent` / `--shuffle-accent-on` 上。**不写 `:root`**：
 * 播放页写的是 `--detailPrimary` 那套，而播放页是浮层、可能和刷歌页同时存在，
 * 写根节点会互相覆盖。彩色推导见 `accent-color.ts`（纯函数，有单测）。
 *
 * ## 图标尺寸
 *
 * 本文件里所有 `<SvgAsset>` / `<DislikeIcon>` **刻意不传 `size`**：
 * `SvgAsset` 把 `size` 写成内联 `style.width/height`，内联样式优先级高于样式表，
 * 传了 `u()` 就压不住它 —— 图标会成为整页唯一不跟画布缩放的元素。
 * 尺寸全部由 `index.scss` 里那几条 `svg { width: u(...) }` 负责。
 *
 * ## 两个页面
 *
 * - **页面一**：封面 + 歌名 + 三行歌词 + 功能键 + 进度条（`page === 1`）；
 * - **页面二**：全屏滚动歌词，封面缩成左上角缩略图（`page === 2`）。
 *
 * 页面切换只改根节点的 `data-page`，过渡全部交给 CSS transition ——
 * 逐帧 JS 动画会和「窗口变形动画」（主进程那套）抢同一帧预算，
 * 也会让滚动容器的 `offsetTop` 在过渡期间算不准。
 *
 * 滚轮在页面一整块让给切歌（`wheel-switch.ts`），在页面二必须**完全让路**：
 * 那是歌词列表的滚动条，再切歌就没法看词了（见 `handleWheel` 开头的守卫）。
 *
 * ## 歌词为什么页面一是「三行定高窗口」而不是滚动列表
 *
 * 竖屏的高度是稀缺资源，滚动歌词会把功能键挤下去；而刷歌页的定位是
 * 「一眼扫到当前这句」而不是「逐句看歌词」（那是播放页的事）。
 * 三行 = 上一句 / 当前句 / 下一句，信息刚好够。
 * 想逐句看就点进去（页面二），这是两个场景而不是两种实现。
 *
 * 三行**必须定高**（见 `index.scss` 里 `.shuffle-view--lyric` 的 `height`）：
 * 用内容撑高的话，长句换行会把整块顶高、下面所有元素跟着位移，
 * 表现就是「每次切行整页跳一下」。
 */

import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { toast } from "react-toastify";
import { PlayerState } from "@/common/constant";
import SvgAsset from "@/renderer/components/SvgAsset";
import MusicSheet from "@/renderer/core/music-sheet";
import trackPlayer from "@renderer/core/track-player";
import {
    useCurrentMusic,
    useLyric,
    useMusicQueue,
    usePlayerState,
    useProgress,
    useVolume,
} from "@renderer/core/track-player/hooks";
import { useSongSocial } from "@renderer/core/media-source/useSongSocial";
import CountBadge from "@renderer/components/CountBadge";
import {
    formatBadgeCount,
    parseCountText,
} from "@renderer/utils/format-count";
import { requestMinimizeMainWindow } from "@renderer/core/window-control";
import { getCoverColor } from "@shared/image-color/renderer";
import { songKeyOf } from "@renderer/core/recommend/keys";
import { DislikeIcon } from "./icons";
import ShuffleTopbar from "./topbar";
import ShuffleMoreButton from "./more-menu";
import PoolDegradedBanner from "./pool-banner";
import CommentSheet from "./comment-sheet";
import QueueSheet from "./queue-sheet";
import { pickLyricWindowSkippingBlank, resolveActiveLyricIndex } from "./lyric-window";
import {
    consumeFmFallbackNotice,
    isFmCatalogUnavailable,
} from "@renderer/core/shuffle-fm/mode-availability";
import { FALLBACK_ACCENT, resolveAccent, type IShuffleAccent } from "./accent-color";
import {
    createWheelSwitch,
    normalizeWheelDelta,
    shouldIgnoreShuffleWheel,
    SHUFFLE_WHEEL_OVERLAY_SELECTOR,
    type IWheelSwitch,
} from "./wheel-switch";
import {
    appendShuffleBatch,
    buildExcludeKeys,
    hasPreparedShuffleQueue,
    hasShuffleSession,
    playPreparedShuffleQueue,
    playShuffleBatch,
    rebuildShuffleIndex,
    recordShuffleDislike,
    recordShuffleLike,
    SHUFFLE_APPEND_SIZE,
    stopShuffleMode,
} from "./controller";
import {
    setShuffleMode,
    setWheelSwitch,
    SHUFFLE_MODES,
    shuffleModeStore,
    shuffleStageReadyStore,
    wheelSwitchStore,
    type ShuffleModeId,
} from "./store";
import { getShuffleFmSource, setShuffleFmSourceSelection } from "@renderer/core/shuffle-fm/source";
import {
    isShuffleFmOptionSelected,
    loadShuffleFmCatalog,
    readShuffleFmSelection,
    SHUFFLE_FM_PLATFORM_LABELS,
    type IShuffleFmCatalog,
} from "@renderer/core/shuffle-fm/platform-modes";
import { appWindowUtil } from "@shared/utils/renderer";
import "./index.scss";

/** 歌词拿不到时的中行文案（解析器还没就绪 / 这首歌真没有歌词） */
const NO_LYRIC_TEXT = "暂无歌词";

/** 有歌词文件但一行都没有：纯音乐 */
const INSTRUMENTAL_TEXT = "纯音乐，请欣赏";

/** 全屏歌词高亮行距容器顶部的画布 px（原调参项 `lyric2-anchor` 的定稿值） */
const LYRIC2_ANCHOR = 185;

/**
 * 秒 → `mm:ss`。
 *
 * @param seconds 秒（可能是小数 / Infinity）
 * @returns 形如 `01:17`；不可用时返回 `00:00`
 */
function formatTime(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) {
        return "00:00";
    }
    const total = Math.floor(seconds);
    const minutes = Math.floor(total / 60);
    const rest = total % 60;
    return `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

/**
 * 刷歌页主体。
 *
 * 数据全部来自现有播放器（`track-player`），不额外维护一份「当前歌曲」，
 * 否则上一首 / 下一首 / 收藏三处状态会对不上。
 */
export default function ShuffleView() {
    const currentMusic = useCurrentMusic();
    const playerState = usePlayerState();
    const { currentTime, duration } = useProgress();
    const queue = useMusicQueue();
    /** 当前刷歌档位（菜单里打勾用；值本身存在 localStorage） */
    const shuffleModeId = shuffleModeStore.useValue();
    /** 滚轮是否允许切歌（菜单里的开关；鼠标停在音量键上时滚轮归音量，见 `ShuffleVolume`） */
    const wheelEnabled = wheelSwitchStore.useValue();

    /** 正在拉一批新歌（首屏 / 切档位 / 队列被清空时） */
    const [batchPending, setBatchPending] = useState(false);
    /** 右上角菜单是否展开 */
    const [menuOpen, setMenuOpen] = useState(false);
    /** 底部评论弹层是否展开 */
    const [commentOpen, setCommentOpen] = useState(false);
    /** 底部播放队列弹层是否展开 */
    const [queueOpen, setQueueOpen] = useState(false);
    /** 「不喜欢」点击中（防连点把队列删空） */
    const [disliking, setDisliking] = useState(false);
    /** 当前页面：1 = 封面三行歌词，2 = 全屏滚动歌词 */
    const [page, setPage] = useState<1 | 2>(1);
    /** 页面二的沉浸态：顶部信息 + 底部控制条淡出，只留歌词 */
    const [immersive, setImmersive] = useState(false);

    /**
     * 当前刷歌源（`null` = 本地推荐引擎）。
     *
     * 有平台源时，原来的三档（熟悉 / 均衡 / 探索）只影响本地引擎、对平台 FM 无效，
     * 菜单改为展示**该平台真实支持**的模式 / 场景（见 `shuffle-fm/platform-modes.ts`）。
     */
    const fmSource = getShuffleFmSource();
    const fmPlatform = fmSource?.platform ?? null;
    /** 平台模式 / 场景目录（菜单打开时读；失败时目录自带 `notice`，不编造） */
    const [fmCatalog, setFmCatalog] = useState<IShuffleFmCatalog | null>(null);
    /** 当前已选的平台模式 / 场景（给菜单打勾用；无平台源时全 null） */
    const fmSelection = readShuffleFmSelection(fmSource);

    /** 页面二的全屏歌词滚动容器（自动滚到当前行的参照物） */
    const lyricScrollRef = useRef<HTMLDivElement>(null);

    /** 首屏只拉一次：避免 React 严格模式下重复拉批（会打断正在播放的歌） */
    const bootstrappedRef = useRef(false);

    /**
     * 首屏就绪信号：交给整页模糊过渡判断「新页面加载完了」。
     *
     * 首屏有三条分支（预生成队列 / 已有会话 / 现拉一批），只有最后一条会经过
     * `batchPending`，所以不能拿它单独判。这里在每条分支走完后统一置位，
     * 并用双 rAF 等首帧真正画出来，避免「清晰了但页面还是空的」。
     */
    const markStageReady = useCallback(() => {
        requestAnimationFrame(() => {
            requestAnimationFrame(() => shuffleStageReadyStore.setValue(true));
        });
    }, []);

    /**
     * 菜单打开时读当前平台的模式 / 场景目录。
     *
     * 只在有平台源时读；无平台（本地推荐）继续用三档，不发任何请求。
     * `alive` 守卫防「菜单关掉 / 切平台后旧请求回来覆盖新目录」。
     */
    useEffect(() => {
        if (!menuOpen || !fmPlatform) {
            setFmCatalog(null);
            return;
        }
        let alive = true;
        setFmCatalog(null);
        void loadShuffleFmCatalog(fmPlatform).then((catalog) => {
            if (alive) {
                setFmCatalog(catalog);
            }
        });
        return () => {
            alive = false;
        };
    }, [menuOpen, fmPlatform]);

    const artwork = currentMusic?.artwork;
    const title = currentMusic?.title ?? "未知歌曲";
    const artist = currentMusic?.artist ?? "";
    const isPlaying =
        playerState === PlayerState.Playing || playerState === PlayerState.Buffering;

    const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;

    /* ── 歌词（真实时间轴） ───────────────────────────── */

    const lyricContext = useLyric();
    const lyricParser = lyricContext?.parser;
    const currentLrc = lyricContext?.currentLrc;

    /**
     * `parser` 换歌时会换一个新的实例，`getLyricItems()` 返回的是它内部的数组
     * （同一个实例多次调用是同一个引用），所以依赖 `lyricParser` 就够了。
     */
    const lyricItems = useMemo(
        () => lyricParser?.getLyricItems() ?? [],
        [lyricParser],
    );

    /** 当前行下标；`-1` = 播放进度还没走到第一句 */
    const activeLyricIndex = currentLrc?.index ?? -1;

    /**
     * 兜底文案决定「有没有真歌词」：
     * - 没有解析器 → 还没加载完 / 这首歌没有歌词；
     * - 有解析器但一行都没有 → 纯音乐（歌词文件存在但内容是空的）。
     *
     * 两种情况中行都要有字，且三行区域高度不能塌 —— 否则一进来是空的，
     * 歌词一到整页往上跳一大截。
     */
    const lyricFallback = !lyricParser
        ? NO_LYRIC_TEXT
        : lyricItems.length === 0
            ? INSTRUMENTAL_TEXT
            : "";

    const lyricWindow = useMemo(
        () => pickLyricWindowSkippingBlank(lyricItems, activeLyricIndex),
        [lyricItems, activeLyricIndex],
    );

    const lyricLines =
        lyricFallback === ""
            ? lyricWindow
            : { previous: "", current: lyricFallback, next: "" };

    /**
     * 页面二里**真正该高亮**的那一行。
     *
     * 播放走到空行时它停在上一句实词行：列表仍然渲染所有行（空行是段落间距），
     * 只是没有一行带 `data-active`，滚动 effect 也不会动 —— 这正是用户要的
     * 「下一行是空值就不滚动，直到下一行是实有歌词的行」。
     */
    const visualActiveIndex = useMemo(
        () => resolveActiveLyricIndex(lyricItems, activeLyricIndex),
        [lyricItems, activeLyricIndex],
    );

    /* ── 切歌：页面整块上滑 ───────────────────────────── */

    /** 页面一内容的一帧（实时层与离场层共用同一套 DOM 与样式） */
    interface IPageFrame {
        artwork?: string;
        title: string;
        artist: string;
        lyricLines: { previous: string; current: string; next: string };
    }

    /**
     * 当前这一帧。
     *
     * 用 `useMemo` 只是为了让「封面 / 文案 / 歌词都没变」时保持引用稳定，
     * 离场层拿到的是一份已经定格的快照，切歌后不会再跟着歌词变。
     */
    const frame = useMemo<IPageFrame>(
        () => ({ artwork, title, artist, lyricLines }),
        [artwork, title, artist, lyricLines],
    );

    /** 上一次渲染的帧（key 一变，它就是「刚离开的那首歌」） */
    const lastFrameRef = useRef<IPageFrame>(frame);
    /** 上一次渲染的歌曲键 */
    const songKey = currentMusic ? songKeyOf(currentMusic) : "";
    const prevSongKeyRef = useRef(songKey);
    /**
     * 页面号的最新值。切歌 effect 只依赖 `songKey`，不能因为翻到页面二
     * 就重跑一次动画 —— 用 ref 读当前页而不是进依赖。
     */
    const pageRef = useRef(page);
    pageRef.current = page;

    /** 正在离场的那一帧（null = 没有动画） */
    const [outgoing, setOutgoing] = useState<IPageFrame | null>(null);
    /** 每次切歌 +1：给实时层换 key，让 CSS 动画从头播 */
    const [transitionId, setTransitionId] = useState(0);
    const slideTimerRef = useRef(0);

    /**
     * 切歌动画。
     *
     * 用 `useLayoutEffect` 而不是 `useEffect`：离场层必须在浏览器 paint **之前**
     * 挂上，否则第一帧会闪一下新封面（尤其是封面颜色差异大的两首歌）。
     *
     * 没有依赖数组：每帧渲染后都要把 `lastFrameRef` 推进到当前帧，作为下一次
     * 切歌的「上一帧」。放依赖数组里反而会在歌词行变化时漏更新。
     */
    useLayoutEffect(() => {
        if (prevSongKeyRef.current !== songKey) {
            const previous = lastFrameRef.current;
            prevSongKeyRef.current = songKey;

            /**
             * 页面二不做滑动（歌词列表有自己的滚动，硬套会打架），
             * 切歌时直接换内容即可。
             */
            if (pageRef.current === 1) {
                setOutgoing(previous);
                setTransitionId((id) => id + 1);
                window.clearTimeout(slideTimerRef.current);
                slideTimerRef.current = window.setTimeout(() => {
                    setOutgoing(null);
                }, 450);
            } else {
                setOutgoing(null);
            }
        }
        lastFrameRef.current = frame;
    });

    useEffect(
        () => () => window.clearTimeout(slideTimerRef.current),
        [],
    );


    /* ── 滚轮切歌 ────────────────────────────────────── */

    /**
     * 阈值 / 冷却 / 方向去抖全在 `wheel-switch.ts`（纯函数、有单测）。
     * 这里只负责把事件喂进去 —— 组件里不留任何计时判断。
     *
     * 延迟创建（而不是 `useRef(createWheelSwitch())`）：后者的参数在每次渲染都会
     * 求值一次，等于 4Hz 地造一堆马上被丢掉的闭包；这个页面跟着播放进度重渲染，
     * 没必要。`useRef` 只认第一次赋进去的实例，状态不会丢。
     */
    const wheelSwitchRef = useRef<IWheelSwitch | null>(null);
    if (wheelSwitchRef.current === null) {
        wheelSwitchRef.current = createWheelSwitch();
    }

    /* `handleWheel` 定义在下方「下一首」旁边：它要复用 `handleNext`（到头补歌） */

    /* ── 页面二的交互 ─────────────────────────────────── */

    /** Esc 收起全屏歌词（返回对话的习惯，不做反而不自然） */
    useEffect(() => {
        if (page !== 2) {
            return;
        }
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                setPage(1);
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [page]);

    /**
     * 把当前句滚到**固定锚点**上（不是容器正中）。
     *
     * ## 为什么是固定锚点而不是居中
     *
     * 用户原话：「歌词的高亮行固定在第四行的这个位置上，歌词一开始的第一行就应该
     * 定位到这个位置，到结束行也应该定位到这个位置，而不是最后歌词不再滚动，
     * 高亮行往下走。」
     *
     * 居中滚动有两个天生缺陷：第一句之前没有内容可滚（高亮行只能贴着顶部、
     * 永远到不了中间），最后一句之后同理（高亮行往下走到实现能滚到的位置就停）。
     * 固定锚点 + 动态内边距把这两个洞补上：
     *
     * ```
     * paddingTop    = anchor                      → 第一行 offsetTop 就是 anchor
     * paddingBottom = clientHeight - anchor - 末行高 → 末行也能滚到 anchor
     * ```
     *
     * ⚠️ `clientHeight` **包含 padding**，但这个容器的 `top` / `bottom` 都钉死了
     * （`position: absolute`），高度由它们决定，改 padding 不会改变 `clientHeight`。
     * 所以这里可以直接用 `clientHeight`；换成 `getBoundingClientRect().height`
     * 反而会在 transform 过渡期间拿到缩放后的值。
     *
     * ⚠️ `offsetTop` 相对最近的 positioned 祖先 = 滚动容器本身（它是 absolute），
     * 且**包含容器的 paddingTop** —— 所以 `offsetTop - anchor` 对第一行正好是 0。
     * 用 `getBoundingClientRect` 的话，过渡中的 `translateY` 会把位置算偏。
     *
     * ⚠️ 依赖里必须带字号 / 行高 / 行距 / 锚点：用户拖滑块时字体要下一帧才重新
     * 排好，锚点必须当场重新对齐，不能等下一次切行。
     */
    useEffect(() => {
        if (page !== 2) {
            return;
        }
        const container = lyricScrollRef.current;
        if (!container || visualActiveIndex < 0) {
            return;
        }
        const active = container.children[visualActiveIndex] as
            | HTMLElement
            | undefined;
        if (!active) {
            return;
        }

        /**
         * 画布 px → CSS px。`LYRIC2_ANCHOR` 是 640 画布上的像素，
         * 而 `padding` / `scrollTop` 吃的是真实像素，必须按当前窗口宽度换算。
         */
        const scale = window.innerWidth / 640;
        const anchor = LYRIC2_ANCHOR * scale;

        /**
         * 对齐到锚点。
         *
         * 提成函数是因为要跑**两次**：当前行切换时 `.shuffle-view--lyric-line`
         * 有 200ms 的 `font-size` 过渡，上一行的字号在缩、这一行在涨 —— 行高一直在变。
         * 只在切换瞬间量一次 `offsetTop`，等过渡结束（上方那几行缩完）高亮行会
         * 往上漂 30px 左右，用户看到的就是「没对在锚点上」。
         *
         * 所以：先按当前布局滚一次（有动画，看得见），过渡结束再按最终布局
         * 静默补一次（距离只有几十 px，看不出来）。
         */
        const align = (behavior: ScrollBehavior) => {
            container.style.paddingTop = `${anchor}px`;
            const last = container.lastElementChild as HTMLElement | null;
            const lastHeight = last?.offsetHeight ?? 0;
            container.style.paddingBottom = `${Math.max(
                0,
                container.clientHeight - anchor - lastHeight,
            )}px`;
            container.scrollTo({
                top: Math.max(0, active.offsetTop - anchor),
                behavior,
            });
        };

        // 字体 / 行高变了之后布局要下一帧才稳定，这一帧里量 offsetTop 才准
        let settle = 0;
        const frame = window.requestAnimationFrame(() => {
            align("smooth");
            // 200ms 的字号过渡 + 一点余量；到点时行高已定，这一次是精确对齐
            settle = window.setTimeout(() => align("smooth"), 260);
        });
        return () => {
            window.cancelAnimationFrame(frame);
            window.clearTimeout(settle);
        };
    }, [
        page,
        visualActiveIndex,
        lyricItems.length,
    ]);

    /**
     * 沉浸态：页面二里 3 秒没有任何鼠标活动，就淡出顶部信息与底部控制条。
     *
     * 为什么用 `mousemove` / `mousedown` / `wheel` 而不是 `mouseenter`：
     * 用户把鼠标移到窗口外时事件**不会再进来**，定时器自然走完 —— 正好是
     * 「移出页面外三秒也隐藏」，不需要额外监听 `mouseleave`。
     */
    useEffect(() => {
        if (page !== 2) {
            setImmersive(false);
            return;
        }
        let timer = window.setTimeout(() => setImmersive(true), 3000);
        const wake = () => {
            setImmersive(false);
            window.clearTimeout(timer);
            timer = window.setTimeout(() => setImmersive(true), 3000);
        };
        window.addEventListener("mousemove", wake);
        window.addEventListener("mousedown", wake);
        window.addEventListener("wheel", wake);
        return () => {
            window.clearTimeout(timer);
            window.removeEventListener("mousemove", wake);
            window.removeEventListener("mousedown", wake);
            window.removeEventListener("wheel", wake);
        };
    }, [page]);

    /** 拉一批，替换队列，播第一首 */
    const loadBatch = useCallback(async (exclude?: ReadonlySet<string>) => {
        setBatchPending(true);
        try {
            await playShuffleBatch(exclude ?? new Set<string>());
        } finally {
            setBatchPending(false);
        }
    }, []);

    /**
     * 首屏配置：**一个运行周期只拉一次**，而且已经有刷歌队列时一首都不拉。
     *
     * 用户报的是「点进刷歌模式不该反复刷新歌单」：回主页再进来时 `controller.ts`
     * 里那份队列和正在播的歌都还在，重新拉一批会把队列整个换掉、正在听的歌也被
     * 切走。只有「本次运行还没有刷歌队列」（应用刚起来 / 从别的歌单进来且上一轮
     * 已经退出）才需要现拉。
     *
     * 会话本身**不在组件卸载时清**：组件卸载 = 用户回主页，队列还在播放器里。
     */
    useEffect(() => {
        if (bootstrappedRef.current) {
            return;
        }
        bootstrappedRef.current = true;
        /**
         * 平台 FM 源（从账号卡片区点「电台」进来）：
         * **忽略预生成队列 / 旧刷歌会话**，现场拉一批该平台的「个人 FM」。
         *
         * 预生成队列是启动时按本地池挑的、旧会话也可能是本地刷歌那份，
         * 两者都不是「这个平台的电台」，直接消费会串台。拉失败时
         * `playShuffleBatch` 自己会 toast 提示，不在这里重复处理。
         */
        if (getShuffleFmSource()) {
            void loadBatch().finally(markStageReady);
            return;
        }
        /**
         * 启动时预生成的那一批优先消费。
         *
         * 顺序不能换：用户可能在应用刚起来时就点进刷歌页，此时 `prepareShuffleQueue`
         * 还没跑完；等它落地后再进，`hasPreparedShuffleQueue()` 为真，直接播这份，
         * 首页卡片上的封面和第一首歌就能对上。
         */
        if (hasPreparedShuffleQueue()) {
            /**
             * 消费失败（并发被抢先 / 播放器异常）时必须回落现拉一批：
             * 否则这一屏既没有队列、也不会显示 loading，用户看到的是空页面。
             * `.finally(markStageReady)` 保证三条分支都会放行过渡。
             */
            void playPreparedShuffleQueue()
                .then((ok) => (ok ? undefined : loadBatch()))
                .catch(() => loadBatch())
                .finally(markStageReady);
            return;
        }
        if (hasShuffleSession()) {
            markStageReady();
            return;
        }
        void loadBatch().finally(markStageReady);
    }, [loadBatch, markStageReady]);

    /** 卸载（退出刷歌）时复位，下次进来重新等一次 */
    useEffect(() => () => shuffleStageReadyStore.setValue(false), []);

    /* ── 无限队列：快到底时后台追加一批 ───────────────── */

    /**
     * 当前歌在队列里的下标。
     *
     * `trackPlayer` 的 `currentIndex` 是私有的，这里用歌曲键在队列里反查 ——
     * 键的生成规则必须走 `songKeyOf`（和 `buildExcludeKeys` 同一套），
     * 手写 `platform:id` 会一首也匹配不上。
     */
    const currentIndex = useMemo(() => {
        if (!currentMusic) {
            return -1;
        }
        const key = songKeyOf(currentMusic);
        return queue.findIndex((song) => songKeyOf(song) === key);
    }, [queue, currentMusic]);

    /**
     * 正在追加（并发闸门）。
     *
     * 不加这道闸，切歌时 `currentIndex` 连续变化会连开好几次请求 ——
     * 每次都要算画像 / 扩展候选，既慢又会往队列里灌三份重复批次。
     */
    const appendingRef = useRef(false);

    /**
     * 队列长度一变就解锁。
     *
     * 为什么不用 `appendMore` 的 `finally` 解锁：追加成功后要等下一条队列
     * 进来才该再判断，提前解锁会在同一次渲染里又被 effect 触发一次空转。
     */
    useEffect(() => {
        appendingRef.current = false;
    }, [queue.length]);

    /**
     * 后台追加一批。
     *
     * @returns 实际追加条数（正在追加 / 失败时 0）
     */
    const appendMore = useCallback(async (): Promise<number> => {
        if (appendingRef.current) {
            return 0;
        }
        appendingRef.current = true;
        const added = await appendShuffleBatch();
        if (added <= 0) {
            // 失败时队列长度不会变，effect 永远不会来解锁 —— 必须自己放闸
            appendingRef.current = false;
        }
        return added;
    }, []);

    /**
     * 剩不到一批时补给。
     *
     * 阈值 = `SHUFFLE_APPEND_SIZE`（5）：用户要的是「播到倒数第 5 首时再加载 5 首」。
     * 用 `>=` 表达「剩余 ≤ 5 首」，与「倒数第 5 首」对齐。
     *
     * 为什么不是等到最后一首：一次性拉 5 首要算画像 + 扩展候选，网络慢时会听到
     * 底还没补上；提前 5 首开始，正常切歌十几秒一首，时间绰绰有余。
     */
    useEffect(() => {
        if (currentIndex < 0) {
            return;
        }
        if (queue.length - 1 - currentIndex >= SHUFFLE_APPEND_SIZE) {
            return;
        }
        void appendMore();
    }, [appendMore, currentIndex, queue.length]);

    /**
     * 下一首（按钮 / 滚轮共用）。
     *
     * 兜底：已经站在队列最后一首时，先补一批再 `skipToNext`。
     * 正常路径其实走不到这里（上面的 effect 会提前补），但网络失败 / 用户
     * 连点滚轮时仍可能踩到 —— 不兜底就会像用户报的那样「转回第一首」。
     */
    const handleNext = useCallback(async () => {
        if (currentIndex >= 0 && currentIndex >= queue.length - 1) {
            await appendMore();
        }
        trackPlayer.skipToNext();
    }, [appendMore, currentIndex, queue.length]);

    /**
     * 滚轮切歌。
     *
     * 阈值 / 冷却 / 方向去抖全在 `wheel-switch.ts`（纯函数、有单测），
     * 这里只负责把事件喂进去 —— 组件里不留任何计时判断。
     */
    const handleWheel = useCallback(
        (event: React.WheelEvent<HTMLDivElement>) => {
            /**
             * 页面二的滚轮属于歌词列表。这里是**冒泡阶段的守卫**：
             * 不 `preventDefault`、不喂给 `wheelSwitch`，浏览器的原生滚动照常发生。
             *
             * 为什么不在页面二卸载 `onWheel`：卸载会让根节点重新挂一遍属性，
             * 过渡期间多一次无谓的 re-render；一行 return 更便宜。
             *
             * 同一个判据还负责**弹层让路**：菜单（平台模式 / 场景）/ 更多菜单 /
             * 评论 / 队列打开时，滚轮归弹层自己滚，绝不能借机切歌 ——
             * 真机报障「打开模式菜单后滚轮没滚菜单、反而切歌」就是这里漏了判据。
             */
            const overlayHit = Boolean(
                (event.target as HTMLElement | null)?.closest?.(
                    SHUFFLE_WHEEL_OVERLAY_SELECTOR,
                ),
            );
            if (
                shouldIgnoreShuffleWheel({
                    page,
                    wheelEnabled,
                    overlayOpen: menuOpen || commentOpen || queueOpen,
                    overlayHit,
                })
            ) {
                return;
            }
            /**
             * 先归一化成像素再喂进去：`deltaMode` 为行 / 页时 `deltaY` 的量纲完全不同
             * （行模式一格才 3），不换算的话既够不上离散刻度也攒不满累计阈值 ——
             * 表现是「滚轮完全不能切歌」，而且很难看出是单位问题。
             */
            const deltaY = normalizeWheelDelta(event.deltaY, event.deltaMode);
            const action = wheelSwitchRef.current?.push(deltaY) ?? 0;
            if (action === 1) {
                // 走 `handleNext` 而不是直接 `skipToNext`：滚轮是「连切到队列底」的主路径，
                // 到头那一下必须能补上新歌，否则用户滚到第 30 首就会被弹回第 1 首
                void handleNext();
            } else if (action === -1) {
                trackPlayer.skipToPrev();
            }
        },
        [page, wheelEnabled, menuOpen, commentOpen, queueOpen, handleNext],
    );

    /** 返回首页 = 退出刷歌模式（先还原窗口，再收起页面） */
    const handleExit = useCallback(() => {
        setMenuOpen(false);
        setCommentOpen(false);
        setQueueOpen(false);
        void stopShuffleMode();
    }, []);

    /**
     * 最小化：任务栏有图标就收到任务栏，没有就收进托盘。
     *
     * 判断放在主进程（Electron 没有 `isSkipTaskbar()`，渲染层看不到真实状态），
     * 这里只拿返回值做一句提示 —— `tray` 时窗口已经隐藏，用户需要知道去哪找。
     * `none` 是「没有窗口桥」（扩展窗口 / 测试环境），静默即可。
     */
    const handleMinimize = useCallback(async () => {
        const target = await requestMinimizeMainWindow();
        if (target === "tray") {
            toast.info("已最小化到托盘，可从托盘图标恢复");
        }
    }, []);

    /**
     * 切换刷歌档位。
     *
     * ⚠️ 必须「立刻换一批」：档位只决定**下一批怎么挑**（掺多少熟悉歌），
     * 不重新拉一批的话，用户点完「探索」看到的还是原来那批歌 —— 会以为没生效，
     * 然后反复点。
     *
     * 排除键沿用当前队列，避免新一批和正在播的这批大面积重复（换档位不等于想听同一批）。
     */
    const handleSelectMode = useCallback(
        (id: ShuffleModeId) => {
            setShuffleMode(id);
            setMenuOpen(false);
            void loadBatch(buildExcludeKeys(queue));
        },
        [loadBatch, queue],
    );

    /**
     * 选择平台模式 / 场景（有平台源时替代三档）。
     *
     * 只改写源的 `mode` / `scene`（保留平台与通道），随后立刻换一批 ——
     * 与切三档一致：选完必须听到新流，否则用户会以为没生效。
     *
     * @param mode 平台模式（缺省 = 删掉）
     * @param scene 平台选择 id（缺省 = 删掉）
     */
    const handleSelectFmOption = useCallback(
        (mode?: string | null, scene?: string | null) => {
            const next = setShuffleFmSourceSelection(mode, scene);
            setMenuOpen(false);
            if (!next) {
                return;
            }
            /**
             * 选完立刻换一批。若取数层发现**这一档真的没有歌**，它会：
             * 1. 回落到默认电台流（这一批仍有歌可播）；
             * 2. 把该平台的模式 / 场景**整组**记为不可用（菜单下次只显示「默认」）。
             *
             * 这里**不再弹「这一档当前没有返回歌曲」**：真机（2026-12-01）里
             * 用户在已登录的网易云上切任何档位都会看到这句，看起来像「平台坏了」，
             * 但实际可能只是运行时取数路径不通。失败原因写进日志即可，
             * 用户可见层保持安静（歌还在放，菜单下一次自然收起）。
             *
             * 例外只有一条：取数层确实回落到默认流时会给一条**中性提示**
             * （「这一档当前没有返回歌曲，已回到默认推荐」）—— 它说明的是
             * 「没按你选的来」，不是「平台没登录 / 没歌」，一次性消费不重复弹。
             */
            void loadBatch(buildExcludeKeys(queue)).then(() => {
                const fallbackNotice = consumeFmFallbackNotice(next.platform);
                if (fallbackNotice) {
                    toast.info(fallbackNotice);
                }
                if (isFmCatalogUnavailable(next.platform)) {
                    // eslint-disable-next-line no-console
                    console.info(
                        `[shuffle-fm] ${next.platform} 模式 / 场景已整组隐藏（取数未兑现）`,
                    );
                }
            });
        },
        [loadBatch, queue],
    );

    /* ── JS 拖窗 ──────────────────────────────────────── */

    /**
     * 为什么不用 `-webkit-app-region: drag`：
     * 根节点是 `position: fixed; inset: 0` + `container-type: size`，
     * Electron 在这棵子树里的 app-region 命中测试会失效 —— 顶栏上的
     * `webkitAppRegion` 确实是 `drag`，但真实鼠标拖动时窗口位移为 0（已复现）。
     * 所以改用主进程 16ms 轮询光标的 JS 拖窗（`@shared/utils/main.ts`），
     * 和 `MusicDetail/widgets/Header` 顶部的透明条是同一套。
     */
    const handleWindowDragStart = useCallback(
        (event: React.MouseEvent<HTMLDivElement>) => {
            if (event.button !== 0) {
                return;
            }
            const target = event.target as HTMLElement | null;
            if (!target) {
                return;
            }
            /**
             * 所有交互元素都不触发拖窗：按钮 / 输入 / 链接 / 歌词区 / 浮层。
             * 不加这一层的话，点按钮时按下就进入拖窗，窗口会跟手抖出去几像素。
             * `.shuffle-view--stage` 只在页面二是「收起」按钮，也要让开。
             */
            if (
                target.closest(
                    'button, a, input, textarea, select, [role="button"], .shuffle-view--lyrics, .shuffle-view--lyric-scroll, .shuffle-view--actions, .shuffle-view--transport, .shuffle-view--progress, .shuffle-view--menu, .shuffle-view--menu-mask, .shuffle-view--volume, .shuffle-more, .shuffle-more--mask, .shuffle-comment-sheet, .shuffle-comment-sheet--mask, .shuffle-queue-sheet, .shuffle-queue-sheet--mask',
                )
            ) {
                return;
            }
            if (page === 2 && target.closest(".shuffle-view--stage")) {
                return;
            }
            /**
             * ⚠️ 必须 `preventDefault`：封面是 `<img>`，按下后拖会触发浏览器
             * 原生的图片拖拽（dragstart），它会**吞掉 mouseup** —— 主进程那
             * 16ms 的拖窗循环收不到结束信号，松手后窗口还会一直跟着鼠标跑。
             */
            event.preventDefault();
            appWindowUtil?.startWindowDrag?.();
        },
        [page],
    );

    const handleWindowDragEnd = useCallback(() => {
        appWindowUtil?.endWindowDrag?.();
    }, []);

    /**
     * 鼠标在窗口外松开时收不到根节点的 `onMouseUp`，必须挂全局兜底 ——
     * 否则拖窗状态永远不停，之后移动鼠标窗口还会跟着跑。
     */
    useEffect(() => {
        window.addEventListener("mouseup", handleWindowDragEnd);
        return () => window.removeEventListener("mouseup", handleWindowDragEnd);
    }, [handleWindowDragEnd]);

    /** 不喜欢：记录 → 切下一首 → 从队列移除（顺序不可换，见注释） */
    const handleDislike = useCallback(async () => {
        const song = currentMusic;
        if (!song || disliking) {
            return;
        }
        setDisliking(true);
        try {
            await recordShuffleDislike(song);
            /**
             * ⚠️ 顺序：先 `skipToNext()` 再 `removeMusic()`。
             *
             * `playIndex` 在第一个 `await` 之前就同步推进了 `currentIndex`，
             * 所以紧接着删「刚刚那首」不会命中「删除当前曲」分支
             * （那个分支会 `audioController.reset()`，把正在播的下一首也停掉）。
             */
            trackPlayer.skipToNext();
            trackPlayer.removeMusic(song);
            // 队列里原本只有这一首：删完就空了，需要新的一批
            if (queue.length <= 1) {
                await loadBatch();
            }
        } finally {
            setDisliking(false);
        }
    }, [currentMusic, disliking, loadBatch, queue.length]);

    const togglePlay = useCallback(() => {
        if (isPlaying) {
            trackPlayer.pause();
        } else {
            trackPlayer.resume();
        }
    }, [isPlaying]);

    /* ── 封面取色 ────────────────────────────────────── */

    /**
     * 强调色。**写在根节点的 CSS 变量上，不写 `:root`** ——
     * 播放页（浮层）用的是 `--detailPrimary` 那套，写根节点会互相覆盖。
     */
    const [accent, setAccent] = useState<IShuffleAccent>(FALLBACK_ACCENT);

    useEffect(() => {
        /**
         * `cancelled` 防串台：连续切歌时后一次取色可能先返回，
         * 不拦住的话按钮会闪回上一首的颜色。
         */
        let cancelled = false;
        if (!artwork) {
            // 没有封面：直接兜底（`resolveAccent` 也会这么处理，这里省一次异步）
            setAccent(FALLBACK_ACCENT);
            return;
        }
        void getCoverColor(artwork).then((color) => {
            if (cancelled) {
                return;
            }
            setAccent(resolveAccent(color));
        });
        return () => {
            cancelled = true;
        };
    }, [artwork]);

    return (
        <div
            className="shuffle-view"
            /* 页面切换 / 沉浸态全部由 CSS 读这两个属性驱动，见 index.scss */
            data-page={page}
            data-immersive={immersive ? "true" : "false"}
            onWheel={handleWheel}
            /* 顶栏空白 / 封面空白处按住可拖窗（JS 拖窗，见上方注释） */
            onMouseDown={handleWindowDragStart}
            onMouseUp={handleWindowDragEnd}
            onMouseLeave={handleWindowDragEnd}
            /**
             * CSS 自定义属性不在 `CSSProperties` 的类型里，需要断言 ——
             * 播放页 `MusicDetail/index.tsx` 同样是这个写法。
             */
            style={
                {
                    "--shuffle-accent": accent.color,
                    "--shuffle-accent-on": accent.on,
                } as React.CSSProperties
            }
        >
            {/* 背景：当前封面的高度模糊版 + 暗色遮罩 */}
            <div
                className="shuffle-view--backdrop"
                style={
                    artwork
                        ? { backgroundImage: `url("${artwork.replace(/"/g, "\\\"")}")` }
                        : undefined
                }
            />
            <div className="shuffle-view--scrim" />

            {/*
             * 顶栏（页面一 / 页面二共用）：
             * 页面一 [菜单][返回主页][最小化] / 页面二 [收起歌词][返回主页][最小化]。
             *
             * 三颗按钮都有半透明黑底：封面顶部是亮色时白图标会完全看不见，
             * 这是用户明确提过的可读性问题。
             *
             * 页面二原来那条「只放收起按钮」的 `.shuffle-view--page2bar` 已删：
             * 它整宽 drag、z-index 4，会盖住左侧缩略图并吞掉点击（见 index.scss 注释）。
             */}
            <ShuffleTopbar
                page={page}
                onMenu={() => setMenuOpen((prev) => !prev)}
                onHome={handleExit}
                onCollapse={() => setPage(1)}
                onMinimize={() => void handleMinimize()}
            />

            {/*
             * 候选池降级提示条（库打不开时才出现，正常态不渲染任何 DOM）。
             *
             * 挂在顶栏下面 y=60 起：顶栏三颗按钮在 8~44，两者不重叠。
             * 它自带「重建索引」按钮 —— 这是用户唯一的自我修复入口，
             * 所以必须在这一页就能点到，而不是塞进设置页深处。
             */}
            <PoolDegradedBanner />

            {/*
             * 页面一的内容层：封面 / 暗化 / 歌名 / 三行歌词。
             *
             * 切歌时这整块上滑、下一首从底部接上。用**两份数据**做双层而不是
             * clone DOM：离场层与实时层是同一个组件、同一套样式，视觉不会漂。
             * 底部的功能行 / 播控竖列 / 进度条在这一层外面，不参与滑动。
             */}
            <div
                className="shuffle-view--page-slide"
                data-animating={outgoing ? "true" : "false"}
            >
                <div className="shuffle-view--page-live" key={transitionId}>
                    <PageContent
                        artwork={artwork}
                        title={title}
                        artist={artist}
                        lyricLines={lyricLines}
                        onLyricsClick={() => setPage(2)}
                        onStageClick={page === 2 ? () => setPage(1) : undefined}
                    />
                </div>
                {outgoing ? (
                    <div className="shuffle-view--page-out" aria-hidden="true">
                        <PageContent
                            artwork={outgoing.artwork}
                            title={outgoing.title}
                            artist={outgoing.artist}
                            lyricLines={outgoing.lyricLines}
                        />
                    </div>
                ) : null}
            </div>

            {/*
             * 页面二：全屏滚动歌词。
             *
             * 页面一不显示（opacity 0 + pointer-events none）但**保留 DOM**：
             * 卸掉再挂上会让进出页面二时滚动位置和布局全部重算，过渡会断。
             */}
            <div className="shuffle-view--lyric-scroll" ref={lyricScrollRef}>
                {lyricItems.length > 0 ? (
                    lyricItems.map((item, index) => (
                        <p
                            key={index}
                            className="shuffle-view--lyric-line"
                            data-active={
                                visualActiveIndex === index ? "true" : "false"
                            }
                            /* `item.time` 就是秒（见 `lyric-parser.ts` 的 `IParsedLrcItem`） */
                            onClick={() => trackPlayer.seekTo(item.time)}
                        >
                            {/*
                             * 空行用不间断空格占位：`<p>` 内容为空时高度会塌成 0，
                             * 后面自动滚动的 offsetTop 就会整体算错。
                             */}
                            {item.lrc || "\u00A0"}
                        </p>
                    ))
                ) : (
                    <p className="shuffle-view--lyric-line" data-active="true">
                        {lyricFallback}
                    </p>
                )}
            </div>

            {/*
             * 上下边缘的「半透明模糊」覆盖层（页面二）。
             *
             * 光靠 mask 只能让字变淡，用户要的是「边缘糊掉」—— 一层
             * `backdrop-filter: blur()` + 同方向的渐变 mask 才是那种效果。
             * 页面一里它们是 `opacity: 0` 且 `pointer-events: none`，
             * 不参与任何命中与拖拽判定。
             */}
            <div className="shuffle-view--lyric-edge" data-edge="top" />
            <div className="shuffle-view--lyric-edge" data-edge="bottom" />


            {/*
             * 功能按钮行：左对齐一行，与「下一首」按钮垂直居中（画布中心线 846）。
             *
             * 顺序是用户指定的：**喜欢 → 不喜欢 → 评论 → 音量 → 更多**。
             * 每个按钮占一个固定宽度的 grid 槽位（见 `index.scss`），
             * 所以顺序只由这里的 DOM 顺序决定，CSS 不用改。
             */}
            <div className="shuffle-view--actions">
                {currentMusic ? <FavoriteAction song={currentMusic} /> : null}

                <button
                    type="button"
                    className="shuffle-view--action"
                    onClick={handleDislike}
                    disabled={!currentMusic || disliking}
                    title="不喜欢"
                >
                    <DislikeIcon />
                </button>

                <CommentAction
                    song={currentMusic}
                    onOpen={() => setCommentOpen(true)}
                />

                {/*
                 * 「播放队列」：点开底部弹层，看到当前刷歌队列里**已加载的全部歌曲**
                 * （队列会随无限加载一直变长，用来验证「播到倒数第 5 首再补 5 首」）。
                 *
                 * 原来这里是一颗「F」按钮（直接进 Folia）。产品需求把 F 入口挪进了
                 * 「更多」菜单（文案「Folia舞台模式」），这一格让给队列。
                 */}
                <button
                    type="button"
                    className="shuffle-view--action"
                    onClick={() => setQueueOpen(true)}
                    title="播放队列"
                >
                    <SvgAsset iconName="playlist" />
                </button>

                <ShuffleVolume />
            </div>

            {/*
             * 「更多」按钮 + 弹出菜单（添加到歌单 / 查看歌手 / 查看专辑 / 下载）。
             *
             * ⚠️ 必须挂在 `.shuffle-view--actions` **外面**：那一行是 `z-index: 3`
             * 的层叠上下文，会把菜单的遮罩（40）/ 菜单（41）夹在里面，于是播控竖列
             * （z-index 3、DOM 在后）会盖在菜单右下角上。
             * 按钮自己定位到第 5 格（left u(400) / bottom u(96)），视觉上与其它图标齐平。
             */}
            <ShuffleMoreButton music={currentMusic} />

            {/*
             * 播控竖列：上一首 → 下一首 → 播放（自下而上堆叠，见 `index.scss` 的几何表）。
             * 顺序就是「拇指自然落在最下面的播放键」。
             */}
            <div className="shuffle-view--transport">
                <button
                    type="button"
                    className="shuffle-view--round shuffle-view--round-step"
                    onClick={() => trackPlayer.skipToPrev()}
                    title="上一首"
                >
                    <SvgAsset iconName="chevron-double-up" />
                </button>

                <button
                    type="button"
                    className="shuffle-view--round shuffle-view--round-step"
                    onClick={() => void handleNext()}
                    title="下一首"
                >
                    <SvgAsset iconName="chevron-double-down" />
                </button>

                <button
                    type="button"
                    className="shuffle-view--round shuffle-view--round-play"
                    onClick={togglePlay}
                    title={isPlaying ? "暂停" : "播放"}
                >
                    <SvgAsset iconName={isPlaying ? "pause" : "play"} />
                </button>
            </div>

            <ShuffleProgress currentTime={currentTime} duration={safeDuration} />

            {batchPending ? (
                <div className="shuffle-view--loading">正在为你挑选…</div>
            ) : null}

            {/*
             * 菜单与遮罩**必须是根节点的直接子元素**（不能留在顶栏里）：
             * 顶栏是 `z-index: 3`，会把遮罩的 40 夹在自己的层叠上下文里，
             * 于是歌词区 / 功能行都盖在遮罩上 —— 点空白处关不掉菜单，
             * 反而命中歌词切到页面二（详见 `index.scss` 的「菜单」一节）。
             */}
            {menuOpen ? (
                <>
                    <div
                        className="shuffle-view--menu-mask"
                        onClick={() => setMenuOpen(false)}
                    />
                    <div className="shuffle-view--menu" onWheel={(event) => event.stopPropagation()}>
                        {fmPlatform ? (
                            <>
                                <p className="shuffle-view--menu-caption">
                                    平台模式 ·{" "}
                                    {SHUFFLE_FM_PLATFORM_LABELS[fmPlatform] ?? fmPlatform}
                                </p>
                                <p className="shuffle-view--menu-note">
                                    当前按平台电台取歌，本地三档不生效
                                </p>
                                {fmCatalog ? (
                                    <>
                                        {fmCatalog.modes.map((option) => {
                                            const active = isShuffleFmOptionSelected(
                                                option,
                                                fmSelection,
                                            );
                                            return (
                                                <button
                                                    type="button"
                                                    key={option.id}
                                                    className="shuffle-view--menu-mode"
                                                    data-active={active ? "true" : "false"}
                                                    title={option.hint}
                                                    onClick={() =>
                                                        handleSelectFmOption(
                                                            option.mode ?? null,
                                                            option.scene ?? null,
                                                        )
                                                    }
                                                >
                                                    <span className="shuffle-view--menu-mode-head">
                                                        {option.label}
                                                        {active ? (
                                                            <SvgAsset iconName="check" />
                                                        ) : null}
                                                    </span>
                                                </button>
                                            );
                                        })}
                                        {fmCatalog.modes.length === 0 ? (
                                            <p className="shuffle-view--menu-note">
                                                {fmCatalog.notice ?? "该平台不支持模式切换"}
                                            </p>
                                        ) : null}
                                        {fmCatalog.notice && fmCatalog.modes.length > 0 ? (
                                            <p className="shuffle-view--menu-note">
                                                {fmCatalog.notice}
                                            </p>
                                        ) : null}

                                        {fmCatalog.scenes.length > 0 ? (
                                            <>
                                                <div className="shuffle-view--menu-divider" />
                                                <p className="shuffle-view--menu-caption">场景</p>
                                                {fmCatalog.sceneSource ? (
                                                    <p className="shuffle-view--menu-note">
                                                        {fmCatalog.sceneSource}
                                                    </p>
                                                ) : null}
                                                <div className="shuffle-view--menu-scenes">
                                                    {fmCatalog.scenes.map((option) => {
                                                        const active =
                                                            isShuffleFmOptionSelected(
                                                                option,
                                                                fmSelection,
                                                            );
                                                        return (
                                                            <button
                                                                type="button"
                                                                key={option.id}
                                                                className="shuffle-view--menu-mode shuffle-view--menu-scene"
                                                                data-active={
                                                                    active ? "true" : "false"
                                                                }
                                                                title={option.hint}
                                                                onClick={() =>
                                                                    handleSelectFmOption(
                                                                        option.mode,
                                                                        option.scene,
                                                                    )
                                                                }
                                                            >
                                                                <span className="shuffle-view--menu-mode-head">
                                                                    {option.label}
                                                                    {active ? (
                                                                        <SvgAsset iconName="check" />
                                                                    ) : null}
                                                                </span>
                                                            </button>
                                                        );
                                                    })}
                                                </div>
                                                <p className="shuffle-view--menu-note">
                                                    共 {fmCatalog.scenes.length} 个场景
                                                </p>
                                            </>
                                        ) : null}
                                    </>
                                ) : (
                                    <p className="shuffle-view--menu-note">正在读取平台模式…</p>
                                )}
                            </>
                        ) : (
                            <>
                                <p className="shuffle-view--menu-caption">刷歌模式</p>
                                {SHUFFLE_MODES.map((mode) => (
                                    <button
                                        type="button"
                                        key={mode.id}
                                        className="shuffle-view--menu-mode"
                                        data-active={
                                            shuffleModeId === mode.id ? "true" : "false"
                                        }
                                        onClick={() => handleSelectMode(mode.id)}
                                    >
                                        <span className="shuffle-view--menu-mode-head">
                                            {mode.label}
                                            {/* 勾只画在选中项上：留空位反而让文字左右跳 */}
                                            {shuffleModeId === mode.id ? (
                                                <SvgAsset iconName="check" />
                                            ) : null}
                                        </span>
                                    </button>
                                ))}
                            </>
                        )}

                        <div className="shuffle-view--menu-divider" />

                        {/*
                         * 滚轮切歌开关。整行可点，**点完菜单不关** —— 用户要能立刻
                         * 在菜单里看到开关变色，而不用再点一次顶栏确认它到底切没切。
                         *
                         * 原来这里放「换一批」「退出刷歌」两个按钮：换一批已经由
                         * 队列自动补给取代，退出刷歌在左上角 Home 按钮上（那才是
                         * 用户的习惯入口），两个都删掉。
                         */}
                        <button
                            type="button"
                            className="shuffle-view--menu-switch"
                            data-on={wheelEnabled ? "true" : "false"}
                            role="switch"
                            aria-checked={wheelEnabled}
                            onClick={() => setWheelSwitch(!wheelEnabled)}
                        >
                            <span>滚轮切歌</span>
                            <span className="shuffle-view--menu-switch-track">
                                <span className="shuffle-view--menu-switch-dot" />
                            </span>
                        </button>

                        <div className="shuffle-view--menu-divider" />

                        {/*
                         * 重建刷歌索引：维护动作，不是日常操作，所以放在菜单**最底部**
                         * 且不加图标（和上面三档、滚轮开关区分开）。
                         *
                         * 为什么要给普通用户留这个入口：池子库是派生数据，
                         * 真坏掉时「删掉重爬」是唯一能在应用内完成的修复（见
                         * `core/shuffle-pool/pool-store.ts` 的 rebuild）。
                         * 点完立刻关菜单 —— 后续会有 toast 反馈，不需要菜单挡着。
                         */}
                        <button
                            type="button"
                            className="shuffle-view--menu-action"
                            title="删除并重建刷歌缓存（不会动你的收藏与歌单）"
                            onClick={() => {
                                setMenuOpen(false);
                                void rebuildShuffleIndex();
                            }}
                        >
                            重建刷歌索引
                        </button>
                    </div>
                </>
            ) : null}

            {/*
             * 评论弹层：底部半屏、宽度与页面一致，颜色跟随应用主题（浅色白底 / 深色黑底）。
             *
             * 必须是 `.shuffle-view` 的直接子元素：根节点的 `container-type: size`
             * 是 `position: fixed` 后代的包含块，弹层用画布坐标（u()）才能等比缩放；
             * portal 到 body 会失去 cqw 基准，窗口不是 640 宽时整体错位。
             */}
            <CommentSheet
                open={commentOpen}
                music={currentMusic}
                onClose={() => setCommentOpen(false)}
            />

            {/*
             * 播放队列弹层：与评论弹层同一套「必须是 `.shuffle-view` 直接子元素」的
             * 理由（画布坐标 `u()` 依赖根节点的 `container-type: size`）。
             */}
            <QueueSheet
                open={queueOpen}
                onClose={() => setQueueOpen(false)}
            />
        </div>
    );
}

/**
 * 页面一的内容层：封面 + 暗化 + 歌名 + 三行歌词。
 *
 * 抽成组件是为了让「实时层」和「离场层」共用同一套 DOM 与样式 —— 切歌时
 * 离场层继续显示上一首的封面与歌词，实时层从底部滑入，两层像素级一致。
 *
 * 页面二的状态仍由根节点的 `data-page` 驱动：`[data-page="2"] .shuffle-view--stage`
 * 这类选择器是后代匹配，中间多一层 wrapper 不影响。
 */
function PageContent(props: {
    artwork?: string;
    title: string;
    artist: string;
    lyricLines: { previous: string; current: string; next: string };
    /** 点击三行歌词进入页面二（离场层不传） */
    onLyricsClick?: () => void;
    /** 页面二点击缩略图收起（页面一不传） */
    onStageClick?: () => void;
}) {
    const { artwork, title, artist, lyricLines, onLyricsClick, onStageClick } =
        props;

    return (
        <>
            {/* 封面区：画布 y = 0 ~ 540，上下边缘羽化到背景 */}
            <div className="shuffle-view--stage" onClick={onStageClick}>
                {artwork ? (
                    <>
                        {/*
                         * 光晕层：同一张封面，模糊后向上下左右溢出，
                         * 负责「超出封面原本边缘的模糊延展」（实图层被裁在 540 里，
                         * 边缘之外只有这层能提供颜色）。
                         */}
                        <div
                            className="shuffle-view--cover-glow"
                            style={{
                                backgroundImage: `url("${artwork.replace(/"/g, "\\\"")}")`,
                            }}
                        />
                        {/* 实图层：正常显示，靠 mask 上下羽化 */}
                        <img className="shuffle-view--cover" src={artwork} alt="" />
                    </>
                ) : (
                    <div className="shuffle-view--cover shuffle-view--cover-empty">
                        <SvgAsset iconName="musical-note" />
                    </div>
                )}
            </div>

            {/* 封面下半区的暗化层（纯装饰，见 index.scss 的注释） */}
            <div className="shuffle-view--shade" />

            {/*
             * 歌名块。**不能留在 stage 里**：页面二 stage 会缩到 64×64 且
             * `overflow: hidden`，留在里面等于把歌名裁没；而且它要独立过渡到
             * 缩略图右侧，得上画布坐标。
             */}
            <div className="shuffle-view--meta">
                <h1 className="shuffle-view--title" title={title}>
                    {title}
                </h1>
                {artist ? (
                    <p className="shuffle-view--artist" title={artist}>
                        {artist}
                    </p>
                ) : null}
            </div>

            {/*
             * 三行歌词：中间高亮、上下淡。
             *
             * `key` 挂在窗口容器上：切行时整块重挂载一次，触发 CSS 淡入动画
             * （≤220ms，见 `.shuffle-view--lyric-window`）。只做行内容淡入，
             * 不做位移 / 缩放 —— 那会让读者的视线每次都要重新找位置。
             */}
            <div className="shuffle-view--lyrics" onClick={onLyricsClick}>
                <div
                    className="shuffle-view--lyric-window"
                    key={`${lyricLines.previous}:${lyricLines.current}`}
                >
                    <p className="shuffle-view--lyric" data-active="false">
                        {lyricLines.previous}
                    </p>
                    <p className="shuffle-view--lyric" data-active="true">
                        {lyricLines.current}
                    </p>
                    <p className="shuffle-view--lyric" data-active="false">
                        {lyricLines.next}
                    </p>
                </div>
            </div>
        </>
    );
}

/**
 * 喜欢按钮 + 平台收藏数。
 *
 * 拆成子组件是为了让 `useMusicIsFavorite` / `useSongSocial` 只在
 * **确实有歌曲**时挂载 —— 空态下没有歌曲对象，那两个 hook 拿不到主键。
 *
 * 收藏数是**平台侧的收藏人数**（`76w+`），和「我有没有收藏」是两回事：
 * 前者只读、拿不到就整块不渲染（不显示 0 也不显示 `--`），后者点击切换。
 * 数据固定来自 QQ 音乐（`useSongSocial` 会跨平台找同曲），
 * 数字是文案原样展示 —— 平台给的就是 `5700w+`，自己 parseFloat
 * 反而会得到一个假精确的值（见 `IRemoteSongStats.favoriteText` 的注释）。
 */
function FavoriteAction(props: { song: IMusic.IMusicItem }) {
    const { song } = props;
    const isFavorite = MusicSheet.frontend.useMusicIsFavorite(song);
    // 收藏数固定来自 QQ 音乐（跨平台时先搜同曲），与「我有没有收藏」无关
    const { favoriteText } = useSongSocial(song);

    const toggleFavorite = useCallback(() => {
        /**
         * 这里是**用户主动点♥️**，所以允许「同步到平台账号」弹一次轻提示
         * （开关与文案都在 `@renderer/core/like-sync` 里；关掉开关时连请求都不会发）。
         */
        const syncOptions = { notify: true } as const;
        if (isFavorite) {
            /**
             * 取消喜欢**只**动歌单，不碰推荐池的标签权重：
             * 用户只是把歌从「我喜欢」里拿出去，不代表讨厌这一类。
             */
            void MusicSheet.frontend.removeMusicFromFavorite(song, syncOptions);
        } else {
            void MusicSheet.frontend.addMusicToFavorite(song, syncOptions);
            /**
             * 标签加权（推荐池的偏好学习）：写库失败 / 池子里还没有这首歌都静默，
             * 所以**不 await**，点击到变红之间不留等待。
             */
            void recordShuffleLike(song);
        }
    }, [isFavorite, song]);

    /**
     * 收藏数角标。
     *
     * 平台给的是文案（`"5700w+"`），要先 `parseCountText` 还原成数字，
     * 再 `formatBadgeCount` 套「>100 万封顶 99w+」的规则 —— 直接展示原文案
     * 会出来 `5700w+` 这种三倍于图标宽度的东西。
     */
    const favoriteCount = parseCountText(favoriteText);
    const favoriteBadge =
        favoriteCount === null ? "" : formatBadgeCount(favoriteCount);

    return (
        <div className="shuffle-view--like">
            <button
                type="button"
                className="shuffle-view--action"
                data-active={isFavorite ? "true" : "false"}
                onClick={toggleFavorite}
                title={favoriteText ? `收藏 ${favoriteText}` : "喜欢"}
            >
                <SvgAsset iconName={isFavorite ? "heart" : "heart-outline"} />
                <CountBadge text={favoriteBadge} />
            </button>
        </div>
    );
}

/**
 * 评论按钮 + 评论数。
 *
 * 数字来自评论接口的 `total`（`useSongSocial` 内部读 `getComments(..., 1, 1)`），
 * 换算是 `formatCount`（`12000` → `1.2万`）。**拿不到就整个数字 span 不渲染** ——
 * 这里的 `--` 占位已经撤掉：一个永远显示 `--` 的位置比不显示更让人困惑。
 */
function CommentAction(props: {
    song: IMusic.IMusicItem | null;
    /** 点击打开底部评论弹层（弹层本身在 `ShuffleView` 根部渲染） */
    onOpen: () => void;
}) {
    const { song, onOpen } = props;
    const { commentCount } = useSongSocial(song);
    /**
     * `count > 0` 才渲染：`formatBadgeCount(0)` 是 `"0"`（纯格式化，不吞真实值），
     * 而角标上不需要一个「0」。
     */
    const commentText =
        typeof commentCount === "number" && commentCount > 0
            ? formatBadgeCount(commentCount)
            : "";

    return (
        <button
            type="button"
            className="shuffle-view--action"
            onClick={onOpen}
            title={commentText ? `评论 ${commentText}` : "评论"}
        >
            <SvgAsset iconName="chat-bubble-left-ellipsis" />
            <CountBadge text={commentText} />
        </button>
    );
}

/**
 * 音量按钮 + 竖直滑条。
 *
 * 不复用播放条的 `PlayerVolume`：那套样式是横向播放条的按钮尺寸，
 * 挪到竖屏里会变得又小又糊；这里只借它的交互思路
 * （点按弹出、按鼠标位置反算音量、从下往上填充）。
 *
 * ## 滚轮在这里调音量，而不是切歌
 *
 * 用户原话：「鼠标停留在音量键上时，拨动滚轮应该调整声音，而不是继续调整歌曲」。
 * 实现方式是给外层 `.shuffle-view--volume` 挂 `onWheel` 并 `stopPropagation`，
 * 根节点上那个「滚轮切歌」的监听因此收不到这个事件。
 *
 * 只挂在这颗按钮的子树里、不挂全局：滚轮在页面其他地方仍然是切歌 / 滚歌词。
 */
function ShuffleVolume() {
    const volume = useVolume();
    const [open, setOpen] = useState(false);
    const trackRef = useRef<HTMLDivElement>(null);

    /**
     * 滚轮累计量与「上一次落地的音量」。
     *
     * 为什么不一个事件调一次：触控板一次滑动会发几十个 wheel 事件，每次都 -2%
     * 等于瞬间静音。放 `useRef` 而不是 state 也是这个原因 —— 每个事件都触发
     * 一次重渲染，滑一下就是几十次。
     */
    const wheelAccRef = useRef(0);
    const wheelVolumeRef = useRef<number | null>(null);

    /** 音量被别处改过（拖竖条 / 播放页）时，累计器从最新的值重新起算 */
    useEffect(() => {
        wheelVolumeRef.current = null;
    }, [volume]);

    const percent = Math.round(Math.max(0, Math.min(1, volume ?? 1)) * 100);
    const muted = percent === 0;

    /**
     * 滚轮调音量：一格 2%，累计满 40 才算一次。
     *
     * 音量面板打开时，它的全屏遮罩也在 `.shuffle-view--volume` 里面，滚轮落在
     * 遮罩上同样会调音量 —— 这是**可以接受**的：面板开着的时候本来就不该切歌
     * （用户是冲着音量来的），而且此时滚一下能直接把音量调到位反而是好事。
     */
    const onWheel = useCallback(
        (event: React.WheelEvent<HTMLDivElement>) => {
            // 先断冒泡：根节点上的「滚轮切歌」不能收到这个事件
            event.stopPropagation();
            event.preventDefault();

            wheelAccRef.current += event.deltaY;
            if (Math.abs(wheelAccRef.current) < 40) {
                return;
            }
            const base =
                wheelVolumeRef.current ??
                Math.max(0, Math.min(1, volume ?? 1));
            // deltaY > 0 = 向下滚 = 调小
            const next = Math.max(
                0,
                Math.min(1, base + (wheelAccRef.current > 0 ? -0.02 : 0.02)),
            );
            wheelAccRef.current = 0;
            wheelVolumeRef.current = next;
            trackPlayer.setVolume(next);
        },
        [volume],
    );

    /** 按鼠标 Y 坐标算音量：竖条从下往上 */
    const applyFromClientY = useCallback((clientY: number) => {
        const rect = trackRef.current?.getBoundingClientRect();
        if (!rect || rect.height === 0) {
            return;
        }
        const ratio = Math.max(
            0,
            Math.min(1, (rect.bottom - clientY) / rect.height),
        );
        trackPlayer.setVolume(ratio);
    }, []);

    const onTrackDown = useCallback(
        (event: React.MouseEvent) => {
            event.stopPropagation();
            applyFromClientY(event.clientY);

            const onMove = (e: MouseEvent) => applyFromClientY(e.clientY);
            const onUp = () => {
                window.removeEventListener("mousemove", onMove);
                window.removeEventListener("mouseup", onUp);
            };
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
        },
        [applyFromClientY],
    );

    return (
        <div className="shuffle-view--volume" onWheel={onWheel}>
            <button
                type="button"
                className="shuffle-view--action"
                onClick={() => setOpen((prev) => !prev)}
                title={muted ? "静音中" : `音量 ${percent}%`}
            >
                <SvgAsset iconName={muted ? "speaker-x-mark" : "speaker-wave"} />
            </button>

            {open ? (
                <>
                    <div
                        className="shuffle-view--volume-mask"
                        onClick={() => setOpen(false)}
                    />
                    <div className="shuffle-view--volume-panel">
                        <div
                            className="shuffle-view--volume-track"
                            ref={trackRef}
                            onMouseDown={onTrackDown}
                        >
                            <div
                                className="shuffle-view--volume-fill"
                                style={{ height: `${percent}%` }}
                            />
                            <div
                                className="shuffle-view--volume-thumb"
                                style={{ bottom: `${percent}%` }}
                            />
                        </div>
                    </div>
                </>
            ) : null}
        </div>
    );
}

/**
 * 底部进度条：左端已播放、右端总时长（可点 / 可拖 seek）。
 *
 * 拖动时只在本地预览，松手才 `seekTo` —— 和播放页 `PlayerProgress` 一致，
 * 避免拖动过程中反复请求音频分片。
 */
function ShuffleProgress(props: { currentTime: number; duration: number }) {
    const { currentTime, duration } = props;
    /** 拖动预览比例（null = 没在拖） */
    const [dragPercent, setDragPercent] = useState<number | null>(null);
    const barRef = useRef<HTMLDivElement>(null);

    const played = dragPercent !== null ? dragPercent * duration : currentTime;
    const percent =
        duration > 0 ? Math.min(1, Math.max(0, played / duration)) : 0;

    const percentFromClientX = useCallback((clientX: number) => {
        const rect = barRef.current?.getBoundingClientRect();
        if (!rect || rect.width === 0) {
            return 0;
        }
        return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    }, []);

    const onTrackDown = useCallback(
        (event: React.MouseEvent) => {
            if (duration <= 0) {
                return;
            }
            setDragPercent(percentFromClientX(event.clientX));

            const onMove = (e: MouseEvent) =>
                setDragPercent(percentFromClientX(e.clientX));
            const onUp = (e: MouseEvent) => {
                // seekTo 收的是「秒」
                trackPlayer.seekTo(percentFromClientX(e.clientX) * duration);
                setDragPercent(null);
                window.removeEventListener("mousemove", onMove);
                window.removeEventListener("mouseup", onUp);
            };
            window.addEventListener("mousemove", onMove);
            window.addEventListener("mouseup", onUp);
        },
        [duration, percentFromClientX],
    );

    return (
        <div className="shuffle-view--progress">
            <span className="shuffle-view--time">{formatTime(played)}</span>
            <div
                className="shuffle-view--progress-track"
                ref={barRef}
                onMouseDown={onTrackDown}
            >
                <div
                    className="shuffle-view--progress-fill"
                    style={{ width: `${percent * 100}%` }}
                />
            </div>
            <span className="shuffle-view--time">
                {duration > 0 ? formatTime(duration) : "--:--"}
            </span>
        </div>
    );
}
