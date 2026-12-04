import LyricStylePopover from "./LyricStylePopover";
import useAppConfig from "@/hooks/useAppConfig";

import "./index.scss";
import Condition, { IfTruthy } from "@/renderer/components/Condition";
import Loading from "@/renderer/components/Loading";
import { useEffect, useRef, useState } from "react";
import { useUserPreference } from "@/renderer/utils/user-perference";
import SvgAsset from "@/renderer/components/SvgAsset";
import { useTranslation } from "react-i18next";
import { useLyric, usePlayerState, useProgress } from "@renderer/core/track-player/hooks";
import trackPlayer from "@renderer/core/track-player";
import { PlayerState } from "@/common/constant";
import CharHighlightLine from "./CharHighlightLine";
import { appWindowUtil } from "@shared/utils/renderer";
import type { SheetPlatform } from "@shared/platform-adapter/main/types";
import ArtistLinks from "@/renderer/components/ArtistLinks";

/** 歌词区顶部显示的歌名与歌手 */
interface ILyricProps {
    /** 歌名 */
    title?: string;
    /** 歌手（可能是 `A / B`，渲染时拆成多个可点击的歌手名） */
    artist?: string;
    /**
     * 当前歌曲的来源平台。
     *
     * 只用于让歌手名跳转时**优先在当前平台搜**（不从 wy 歌跳过去先查 QQ 音乐），
     * 不传也能工作，只是会多打一两个平台的请求。
     */
    platform?: SheetPlatform;
}

export default function Lyric(props: ILyricProps) {
    const { title, artist, platform } = props;
    const lyricContext = useLyric();
    const lyricParser = lyricContext?.parser;
    const currentLrc = lyricContext?.currentLrc;

    /**
     * 逐字点亮需要**高频**的播放位置。
     *
     * `progressStore` 由 `audio.ontimeupdate` 驱动（约 4Hz），直接用它逐字会一跳一跳，
     * 所以只把这份「基准值」传下去，由 `CharHighlightLine` 内部用 rAF 在两次更新之间外推。
     * 注意：这里订阅进度**不会**带来整页重渲染风险 —— 逐字组件自身是 memo 的，
     * 只有当前那一行会随进度更新（其它行仍是纯文本）。
     */
    const progress = useProgress();
    const playerState = usePlayerState();
    const isPlaying = playerState === PlayerState.Playing;

    const containerRef = useRef<HTMLDivElement>();

    const [showTranslation, setShowTranslation] =
    useUserPreference("showTranslation");
    const { t } = useTranslation();

    const mountRef = useRef(false);

    /**
     * 用户手动滚过歌词后，暂停自动跟随 5 秒。
     *
     * 否则一唱到下一句就被拽回当前行，用户根本看不清自己滚到哪。
     */
    const userScrollUntilRef = useRef(0);

    /** 窗口尺寸变化时 +1，用来强制重算滚动位置 */
    const [resizeTick, setResizeTick] = useState(0);

    useEffect(() => {
        const onResize = () => setResizeTick((prev) => prev + 1);
        window.addEventListener("resize", onResize);
        return () => window.removeEventListener("resize", onResize);
    }, []);

    useEffect(() => {
        if (containerRef.current) {
            // 手动滚动后的 5 秒内不自动跟随
            if (Date.now() < userScrollUntilRef.current) {
                mountRef.current = true;
                return;
            }
            const currentIndex = lyricContext?.currentLrc?.index;
            if (currentIndex >= 0) {
                const dom = document.querySelector(`#lyric-item-id-${currentIndex}`) as
          | HTMLDivElement
          | undefined;
                if (dom) {
                    /**
                     * 高亮行对齐到「封面高度的 2/3 处（从下往上）」。
                     *
                     * 不写死行数：窗口一变，行数定位就会偏。直接读封面的
                     * 实际屏幕位置，把当前行的中心移到封面的 1/3 高度处，
                     * 这样小窗和全屏都是同一个视觉关系。
                     */
                    const containerRect = containerRef.current.getBoundingClientRect();
                    const coverEl = document.querySelector(".music-album");
                    const coverRect = coverEl?.getBoundingClientRect();

                    let offsetTop: number;
                    if (coverRect && coverRect.height > 0) {
                        // 封面从上往下 1/3 处的屏幕坐标
                        const targetY = coverRect.top + coverRect.height / 3;
                        // 换算成容器内的偏移
                        const offsetInContainer = targetY - containerRect.top;
                        offsetTop =
                            dom.offsetTop +
                            dom.clientHeight / 2 -
                            offsetInContainer;
                    } else {
                        // 拿不到封面（比如还没渲染完）就退回按行数估
                        const rowHeight = dom.clientHeight || 1;
                        offsetTop = dom.offsetTop - rowHeight * 3;
                    }
                    containerRef.current.scrollTo({
                        behavior: mountRef.current ? "smooth" : "auto",
                        top: Math.max(0, offsetTop),
                    });
                }
            }
        }
        mountRef.current = true;
    }, [currentLrc, resizeTick]);

    /** 歌词外观弹窗是否展开 */
    const [styleOpen, setStyleOpen] = useState(false);

    /**
     * 手动滚动歌词时，浮出的「跳到这一句」按钮。
     *
     * 只有用户主动滚（wheel）才出现，自动跟随播放不出现；
     * 3 秒没动静就淡出。
     */
    const [jumpHint, setJumpHint] = useState<{ time: number; label: string } | null>(null);
    const jumpTimerRef = useRef<ReturnType<typeof setTimeout>>();

    /** 把秒数格式化成 mm:ss */
    const formatTime = (seconds: number) => {
        const total = Math.max(0, Math.floor(seconds));
        const m = Math.floor(total / 60);
        const sec = total % 60;
        return `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
    };

    /** 滚动结束后，找容器正中间那一行 */
    const updateJumpHint = () => {
        const container = containerRef.current;
        const items = lyricParser?.getLyricItems?.();
        if (!container || !items?.length) {
            return;
        }
        const centerY = container.scrollTop + container.clientHeight / 2;
        let best = 0;
        let bestDistance = Number.POSITIVE_INFINITY;
        items.forEach((item, index) => {
            const dom = document.getElementById(`lyric-item-id-${index}`);
            if (!dom) {
                return;
            }
            const distance = Math.abs(dom.offsetTop + dom.clientHeight / 2 - centerY);
            if (distance < bestDistance) {
                bestDistance = distance;
                best = index;
            }
        });
        const target = items[best];
        if (target) {
            setJumpHint({ time: target.time, label: formatTime(target.time) });
            clearTimeout(jumpTimerRef.current);
            jumpTimerRef.current = setTimeout(() => setJumpHint(null), 3000);
        }
    };

    // 歌词外观配置（字号 / 字体 / 对齐）
    const lyricFontSize = useAppConfig("theme.lyricFontSize") as number;
    const lyricFontFamilyKey = useAppConfig("theme.lyricFontFamily") as string;
    const lyricAlign = useAppConfig("theme.lyricAlign") as string;
    const lyricLineHeight = useAppConfig("theme.lyricLineHeight") as number;
    const enableDesktopLyric = useAppConfig("lyric.enableDesktopLyric") as boolean;

    /**
     * 歌词实际使用的 font-family。
     *
     * 配置里存的是「系统字体名」（如「微软雅黑」）或 "system"。
     * 字体名要加引号，中文名在 CSS 里不加引号会被当成多个 family。
     */
    const lyricFontFamily =
        !lyricFontFamilyKey || lyricFontFamilyKey === "system"
            ? "\"PingFang SC\", \"Microsoft YaHei\", system-ui, sans-serif"
            : `"${lyricFontFamilyKey}", "Microsoft YaHei", sans-serif`;

    const optionsComponent = (
        <div className="lyric-options-container">
            {/* 歌词外观：字号 / 字体 / 对齐 */}
            <div
                className="lyric-option-item"
                role="button"
                title="歌词外观"
                data-active={styleOpen}
                onClick={() => setStyleOpen((prev) => !prev)}
            >
                <SvgAsset iconName="font-size-larger"></SvgAsset>
            </div>

            {/* 桌面歌词开关 */}
            <div
                className="lyric-option-item"
                role="button"
                title="桌面歌词"
                data-active={!!enableDesktopLyric}
                onClick={() => {
                    appWindowUtil.setLyricWindow(!enableDesktopLyric);
                }}
            >
                <span className="lyric-option-text">词</span>
            </div>

            <div
                className="lyric-option-item"
                role="button"
                title={t("music_detail.translation")}
                data-active={
                    !!showTranslation && (lyricParser?.hasTranslation ?? false)
                }
                data-disabled={!lyricParser?.hasTranslation}
                onClick={() => {
                    setShowTranslation(!showTranslation);
                }}
            >
                <SvgAsset iconName="language"></SvgAsset>
            </div>
            {styleOpen ? <LyricStylePopover onClose={() => setStyleOpen(false)} /> : null}
        </div>
    );

    /**
     * 歌词行数组。
     *
     * 原来是在 JSX 里内联 `lyricParser?.getLyricItems?.()`，逐字组件需要「下一行的起始时间」
     * 才能算行长，所以提前取一次并复用（`getLyricItems()` 只是返回内部数组，无额外开销）。
     */
    const lyricItems = lyricParser?.getLyricItems?.() ?? [];

    return (
        <div
            className="lyric-container-outer"
            data-align={lyricAlign ?? "left"}
            style={
                {
                    "--lyricFontSize": `${Number(lyricFontSize ?? 1.15)}rem`,
                    "--lyricFontFamily": lyricFontFamily,
                    "--lyricLineHeight": String(lyricLineHeight ?? 1.55),
                } as React.CSSProperties
            }
        >
            {/* 歌名与歌手：浮在歌词上方，歌词滚到这个位置就淡出 */}
            <div className="lyric-header">
                <div className="lyric-header--title" title={title}>
                    {title}
                </div>
                {/*
                 * 歌手名可点击进歌手页。
                 *
                 * `.lyric-header--artist` 的样式（字号/颜色/单行省略/外边距）一个不动，
                 * 只把里面的纯文本换成 `ArtistLinks`。
                 *
                 * 这里**不负责关播放页**：`ArtistLink` 点击后要等一次异步解析才跳转，
                 * 如果在点击当下就把浮层关掉，组件会被卸载、`ArtistLink` 内部的
                 * 「已卸载就别再 setState / 别再跳转」保护会让这次点击彻底失效。
                 * 所以浮层的关闭统一交给 `MusicDetail` 监听路由变化去做（跳转成功之后才关）。
                 */}
                <div className="lyric-header--artist">
                    <ArtistLinks artist={artist} songTitle={title} />
                </div>
            </div>

            <div
                className="lyric-container"
                data-loading={lyricContext === null}
                ref={containerRef}
                onWheel={() => {
                    // 手动滚动了：5 秒内不自动跟随当前播放行
                    userScrollUntilRef.current = Date.now() + 5000;
                    // 用户主动滚才提示，自动跟随不提示
                    updateJumpHint();
                    clearTimeout(jumpTimerRef.current);
                    jumpTimerRef.current = setTimeout(updateJumpHint, 120);
                }}
            >
                {
                    <Condition
                        condition={lyricContext !== null}
                        falsy={<Loading></Loading>}
                    >
                        <Condition
                            condition={lyricParser}
                            falsy={
                                <div className="lyric-item">{t("music_detail.no_lyric")}</div>
                            }
                        >
                            {lyricItems?.map((lyricItem, index) => (
                                <>
                                    <div
                                        key={index}
                                        className="lyric-item"
                                        id={`lyric-item-id-${index}`}
                                        data-highlight={currentLrc?.index === index}
                                        data-char-highlight={
                                            currentLrc?.index === index ? "true" : undefined
                                        }
                                    >
                                        {currentLrc?.index === index ? (
                                            /**
                                             * 当前行逐字点亮；其它行保持整段文本。
                                             * 只处理当前行是刻意的：100 行 × 30 字 = 3000 个 span
                                             * 会让布局每秒重算几十次，直接掉帧。
                                             */
                                            <CharHighlightLine
                                                text={lyricItem.lrc}
                                                lineTime={lyricItem.time}
                                                nextLineTime={
                                                    lyricItems[index + 1]?.time ?? null
                                                }
                                                currentTime={progress?.currentTime ?? 0}
                                                playing={isPlaying}
                                                charStarts={lyricItem.charStarts}
                                            />
                                        ) : (
                                            lyricItem.lrc
                                        )}
                                    </div>
                                    <IfTruthy
                                        condition={lyricParser?.hasTranslation && showTranslation}
                                    >
                                        <div
                                            key={"tr" + index}
                                            className="lyric-item lyric-item-translation"
                                            id={`tr-lyric-item-id-${index}`}
                                            data-highlight={currentLrc?.index === index}
                                            data-char-highlight={
                                                currentLrc?.index === index ? "true" : undefined
                                            }
                                        >
                                            {/* 翻译行与主行同一套逐字渐变（时间轴沿用主行） */}
                                            {currentLrc?.index === index &&
                                            lyricItem.translation ? (
                                                <CharHighlightLine
                                                    text={lyricItem.translation}
                                                    lineTime={lyricItem.time}
                                                    nextLineTime={
                                                        lyricItems[index + 1]?.time ?? null
                                                    }
                                                    currentTime={progress?.currentTime ?? 0}
                                                    playing={isPlaying}
                                                />
                                            ) : (
                                                lyricItem.translation
                                            )}
                                        </div>
                                    </IfTruthy>
                                </>
                            ))}
                        </Condition>
                    </Condition>
                }
            </div>
            {/* 手动滚歌词时浮出的「跳到这一句」 */}
            {jumpHint ? (
                <div
                    className="lyric-jump-hint"
                    role="button"
                    title={`跳到 ${jumpHint.label}`}
                    onClick={() => {
                        trackPlayer.seekTo(jumpHint.time); // 这个接口收的是「秒」，不是毫秒
                        setJumpHint(null);
                    }}
                >
                    <SvgAsset iconName="play" />
                    <span>{jumpHint.label}</span>
                </div>
            ) : null}
            {optionsComponent}
        </div>
    );
}


