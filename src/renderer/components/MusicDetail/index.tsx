import AnimatedDiv from "../AnimatedDiv";
import { createPortal } from "react-dom";
import "./index.scss";
import DefaultCover from "../DefaultCover";
import Header from "./widgets/Header";
import Lyric from "./widgets/Lyric";
import Condition from "../Condition";
import { useTranslation } from "react-i18next";
import { useCurrentMusic } from "@renderer/core/track-player/hooks";
import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { musicDetailShownStore } from "@renderer/components/MusicDetail/store";
import { isFoliaModeActive } from "@renderer/core/folia/mode";
import { appWindowUtil } from "@shared/utils/renderer";
import { getCoverColor } from "@shared/image-color/renderer";
import PlayerControls from "./widgets/PlayerControls";
import { toSheetPlatform } from "@/renderer/core/artist";

export const isMusicDetailShown = musicDetailShownStore.getValue;
export const useMusicDetailShown = musicDetailShownStore.useValue;

function MusicDetail() {
    const musicItem = useCurrentMusic();
    const musicDetailShown = musicDetailShownStore.useValue();

    const { t } = useTranslation();

    /** 封面缺失 / 加载失败：改用按主题实时绘制的占位图（不再用固定图片兜底） */
    const [coverFailed, setCoverFailed] = useState(false);
    useEffect(() => {
        setCoverFailed(false);
    }, [musicItem?.id, musicItem?.artwork]);
    const hasCover = Boolean(musicItem?.artwork) && !coverFailed;

    /**
     * 封面取到的主色。
     *
     * 播放页的主按钮、进度条、歌词高亮和磨砂背景都跟这个色走，
     * 换歌时重新取一次；取不到就用中性深灰兜底。
     */
    const [coverColor, setCoverColor] = useState<{ primary: string; dark: string }>({
        primary: "var(--primaryColor)",
        dark: "var(--playerBg)",
    });

    useEffect(() => {
        let cancelled = false;
        const artwork = musicItem?.artwork;
        if (!artwork) {
            setCoverColor({ primary: "var(--primaryColor)", dark: "var(--playerBg)" });
            return;
        }
        getCoverColor(artwork).then((color) => {
            if (cancelled) {
                return;
            }
            // 同时写到根节点：这样任何位置的元素（含 Portal、弹层）
            // 都能用 var(--detailPrimary)，不受层级限制
            const root = document.documentElement;
            if (!color.ok) {
                root.style.setProperty("--detailPrimary", "var(--primaryColor)");
                root.style.setProperty("--detailDark", "var(--playerBg)");
            } else {
                root.style.setProperty("--detailPrimary", color.primary);
                root.style.setProperty("--detailDark", color.dark);
            }
            // 取色失败或主色太亮/太暗，改用主题色，保证控件始终看得清
            if (!color.ok) {
                setCoverColor({
                    primary: "var(--primaryColor)",
                    dark: "var(--playerBg)",
                });
                return;
            }
            setCoverColor({ primary: color.primary, dark: color.dark });
        });
        return () => {
            cancelled = true;
        };
    }, [musicItem?.artwork]);

    useEffect(() => {
        const escHandler = (evt: KeyboardEvent) => {
            if (evt.code === "Escape") {
                evt.preventDefault();
                musicDetailShownStore.setValue(false);
            }
        };
        window.addEventListener("keydown", escHandler);

        return () => {
            window.removeEventListener("keydown", escHandler);
        };
    }, []);

    /**
     * 路由一变就收起播放页。
     *
     * 播放页是盖住整个窗口的全屏浮层（Portal + z-index:5000），
     * 而「点歌手名进歌手页」发生在浮层**内部**：`ArtistLink` 要等一次异步解析
     * 才真正跳转，所以不能在点击当下就关浮层 —— 那会把 `ArtistLink` 卸载掉，
     * 它内部「组件已卸载就别再跳转」的保护会直接吃掉这次点击（点了没反应）。
     *
     * 于是改成监听路由：跳转成功（`pathname` 变了）之后立刻收起浮层，
     * 用户才能看到新页面。顺带也覆盖了一切会切页的入口（侧栏、返回键等）。
     */
    const location = useLocation();
    const lastPathRef = useRef(location.pathname);
    const shownRef = useRef(musicDetailShown);

    useEffect(() => {
        shownRef.current = musicDetailShown;
    }, [musicDetailShown]);

    useEffect(() => {
        if (lastPathRef.current === location.pathname) {
            return;
        }
        lastPathRef.current = location.pathname;
        if (shownRef.current) {
            musicDetailShownStore.setValue(false);
        }
    }, [location.pathname]);

    /**
     * 响应式尺寸：按窗口大小算中轴、边距和字号倍率。
     *
     * 为什么必须用 JS 而不是纯 CSS：
     * - 中轴要「小窗窄、大窗宽」，但增长要慢于窗口，单纯的 vw 会在
     *   全屏时过宽、小窗时过窄；
     * - 字号要「小窗 1.5、全屏 2.2」，这是线性但非比例的关系，
     *   CSS 的 calc 做不出带截距的线性映射；
     * - 高亮行要跟封面的 2/3 处对齐，也依赖封面实际渲染尺寸。
     *
     * 这几个值都写到 :root，CSS 和各子组件统一读。
     */
    useEffect(() => {
        const applyResponsive = () => {
            const w = window.innerWidth;
            const h = window.innerHeight;
            const root = document.documentElement;

            /**
             * 中轴单侧间距。
             *
             * 小窗（约 900px 宽）：约 63px，内容贴近居中；
             * 全屏（约 2500px 宽）：约 106px，中轴明显但不喧宾夺主。
             * 用 sqrt 让前半段增长快、后半段放缓，避免全屏时中轴过宽。
             */
            const gap = Math.min(135, Math.max(30, Math.sqrt(w) * 2.1));
            root.style.setProperty("--axisGap", `${gap.toFixed(1)}px`);

            /** 侧边距：和中轴保持同一量级，视觉上「中轴 ≈ 两侧留白」 */
            const pad = Math.min(150, Math.max(18, w * 0.045));
            root.style.setProperty("--sidePad", `${pad.toFixed(1)}px`);

            /**
             * 字号倍率。
             *
             * 以「窗口高 668px 时倍率 1.0」为基准（用户在这个尺寸下调到
             * 1.5 看着最舒服），全屏（约 1440px 高）时放大到 1.47 倍，
             * 正好对应他说的 2.2。中间线性插值。
             */
            const t = Math.min(1, Math.max(0, (h - 668) / 772));
            root.style.setProperty("--lyricFontScale", (1 + 0.47 * t).toFixed(3));
            root.style.setProperty("--lyricLineScale", (1 + 0.25 * t).toFixed(3));
        };

        applyResponsive();
        window.addEventListener("resize", applyResponsive);
        return () => {
            window.removeEventListener("resize", applyResponsive);
        };
    }, []);

    /**
     * 播放页一旦收起，窗口必须回到非全屏。
     *
     * 全屏是窗口级状态，不收回来会带到主页：主页被撑成全屏、
     * 右上角按钮也跟着错乱。这里兜住所有退出路径（按钮、ESC、外部调用）。
     *
     * ⚠️ **进 Folia 模式时不能退全屏**：Folia 是整窗沉浸画面，本来就该保持全屏；
     * 更关键的是 `setFullScreen(false)` 会让 Windows 把窗口还原到「进全屏之前的
     * bounds」—— 用户从全屏播放页点 F，播放页一收，窗口就被甩到屏幕左上角。
     */
    useEffect(() => {
        if (!musicDetailShown && !isFoliaModeActive()) {
            appWindowUtil.setMainWindowFullScreen(false);
        }
    }, [musicDetailShown]);

    /**
     * 沉浸模式：鼠标静止 3 秒后控件淡出，只剩封面和歌词；
     * 一动鼠标立刻恢复。位置不变，只改透明度，所以不会跳。
     */
    const [immersive, setImmersive] = useState(false);
    /** 和 immersive 同步的 ref，供 mousemove 里做无渲染判断 */
    const immersiveRef = useRef(false);

    useEffect(() => {
        immersiveRef.current = immersive;
    }, [immersive]);

    useEffect(() => {
        if (!musicDetailShown) {
            setImmersive(false);
            return;
        }

        let timer: ReturnType<typeof setTimeout>;

        /**
         * 鼠标是否停在「控件区」里。
         *
         * 顶部一条是窗口按钮，底部一条是播放控件。停在按钮上不动是正常操作，
         * 这时候绝不能进沉浸态——否则控件一隐一现地闪，点击还会被
         * pointer-events:none 吞掉，表现就是「点不中、看运气」。
         */
        const inControlZone = (y: number) => y <= 72 || y >= window.innerHeight - 120;

        const arm = () => {
            clearTimeout(timer);
            timer = setTimeout(() => setImmersive(true), 3000);
        };

        /**
         * immersiveRef 用来避免「每次 mousemove 都 setState」。
         *
         * 鼠标在顶栏按钮上移动时，mousemove 每秒触发几十次；
         * 每次都 setState 会让整棵组件树重新渲染，按钮 DOM 被重建，
         * 表现就是鼠标指针在「手/箭头」之间高频闪、点击也点不中。
         * 这里只在真的从沉浸态退出时才改状态。
         */
        const onMove = (event: MouseEvent) => {
            if (immersiveRef.current) {
                immersiveRef.current = false;
                setImmersive(false);
            }
            if (inControlZone(event.clientY)) {
                // 停在控件区：不计时，也就不会自动隐藏
                clearTimeout(timer);
                return;
            }
            arm();
        };

        /**
         * 鼠标离开窗口 → 3 秒后再进入沉浸态。
         *
         * 不立刻隐藏：用户可能只是把鼠标甩到外面看一下时间、
         * 或者短暂移开，回来时控件已经没了会很难受。
         * 用 document 的 mouseleave，它只在指针真正离开文档时触发。
         */
        const onLeave = () => {
            clearTimeout(timer);
            timer = setTimeout(() => {
                immersiveRef.current = true;
                setImmersive(true);
            }, 3000);
        };

        const onEnter = () => {
            if (immersiveRef.current) {
                immersiveRef.current = false;
                setImmersive(false);
            }
            arm();
        };

        arm();
        window.addEventListener("mousemove", onMove);
        document.addEventListener("mouseleave", onLeave);
        document.addEventListener("mouseenter", onEnter);

        // 头部「沉浸全屏」按钮通过事件通知这里进入沉浸态
        const onImmersive = () => setImmersive(true);
        window.addEventListener("melodock:immersive", onImmersive);

        return () => {
            clearTimeout(timer);
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("melodock:immersive", onImmersive);
            document.removeEventListener("mouseleave", onLeave);
            document.removeEventListener("mouseenter", onEnter);
        };
    }, [musicDetailShown]);

    return createPortal(
        <AnimatedDiv
            showIf={musicDetailShown}
            className={`music-detail--container animate__animated background-color${
                immersive ? " is-immersive" : ""
            }`}
            mountClassName="animate__slideInUp"
            unmountClassName="animate__slideOutDown"
            style={
                {
                    "--detailPrimary": coverColor.primary,
                    "--detailDark": coverColor.dark,
                } as React.CSSProperties
            }
            onAnimationEnd={() => {
                // hack logic: https://github.com/electron/electron/issues/32341
                // force reflow to refresh drag region
                setTimeout(() => {
                    document.body.style.width = "0";
                    document.body.getBoundingClientRect();
                    document.body.style.width = "";
                }, 200);
            }}
        >
            <div
                className="music-detail-background"
                style={
                    hasCover
                        ? { backgroundImage: `url(${musicItem?.artwork})` }
                        : { backgroundImage: "none" }
                }
            ></div>
            <div className="music-detail-scrim" />
            <Header></Header>
            <div className="music-body">
                <div className="music-album-options">
                    {hasCover ? (
                        <img
                            className="music-album shadow"
                            onError={() => setCoverFailed(true)}
                            src={musicItem?.artwork}
                            draggable={false}
                            alt=""
                        />
                    ) : (
                        <DefaultCover className="music-album shadow" variant="song" />
                    )}
                </div>

                <Lyric
                    title={musicItem?.title || t("media.unknown_title")}
                    artist={musicItem?.artist}
                    platform={toSheetPlatform(musicItem?.platform)}
                ></Lyric>
            </div>

            {/* 底部控制条：按 QQ音乐布局，进度条压在整条最下面 */}
            <div className="music-detail--controls">
                <PlayerControls></PlayerControls>
            </div>
        </AnimatedDiv>
        , document.body,
    );
}

MusicDetail.show = () => {
    musicDetailShownStore.setValue(true);
};

MusicDetail.hide = () => {
    musicDetailShownStore.setValue(false);
};

export default MusicDetail;
