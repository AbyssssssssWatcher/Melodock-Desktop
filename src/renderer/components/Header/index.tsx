import SvgAsset from "../SvgAsset";
import "./index.scss";
import { useNavigate } from "react-router-dom";
import { useCallback, useEffect, useRef, useState } from "react";
import HeaderNavigator from "./widgets/Navigator";
import Condition from "../Condition";
import SearchHistory from "./widgets/SearchHistory";
import { addSearchHistory } from "@/renderer/utils/search-history";
import { useTranslation } from "react-i18next";
import useAppConfig from "@/hooks/useAppConfig";
import AppConfig from "@shared/app-config/renderer";
import { appUtil, appWindowUtil } from "@shared/utils/renderer";
import { musicDetailShownStore } from "@renderer/components/MusicDetail/store";
import { useTopbarStuck } from "../glass/useTopbarStuck";

export default function AppHeader() {
    const navigate = useNavigate();
    const inputRef = useRef<HTMLInputElement>();
    /** 搜索框（含历史弹窗）的根节点：判断「点击外部」用 */
    const searchRootRef = useRef<HTMLDivElement>();

    /**
     * 页面滚动后顶栏是否「浮起」（更实的纸色 + 外投影 + 下沿 28px 暗部）。
     *
     * 状态采集统一在 `components/glass/useTopbarStuck`：监听 document 捕获阶段的 scroll，
     * 只认 `.body-container` 直接子元素（各视图的滚动根）的滚动，带 24/6 滞回。
     */
    const topbarStuck = useTopbarStuck();

    /**
     * 搜索框是否展开。
     *
     * 默认收起，只留一个放大镜（32×32）。点一下向右展开成输入框。
     * 输入框**始终留在 DOM 里**（只是宽度/透明度为 0）：
     * 1. 这样 `width` 才有可过渡的起止值，展开动画才平滑；
     * 2. 任何依赖 `input` 存在的逻辑（快捷键聚焦、既有事件）都不会突然踩空。
     */
    const [searchExpanded, setSearchExpanded] = useState(false);
    /** 历史/平台弹窗是否显示（只在展开时显示） */
    const [showSearchHistory, setShowSearchHistory] = useState(false);

    const isMiniMode = useAppConfig("private.minimode");

    // 播放页是全屏独立页面，此时顶栏让位（播放页自己带头部按钮）
    const detailShown = musicDetailShownStore.useValue();

    const { t } = useTranslation();

    /** 展开搜索框：同时把焦点送进输入框，用户点一下就能直接打字 */
    const expandSearch = useCallback(() => {
        setSearchExpanded(true);
        setShowSearchHistory(true);
    }, []);

    /** 收起搜索框（弹窗必须一起关掉，否则会飘在空处） */
    const collapseSearch = useCallback(() => {
        setShowSearchHistory(false);
        setSearchExpanded(false);
        inputRef.current?.blur();
    }, []);

    /** 只关弹窗，保留展开状态（输入框里还有内容时用） */
    const closeSearchHistory = useCallback(() => {
        setShowSearchHistory(false);
    }, []);

    /**
     * 展开后用 rAF 聚焦。
     *
     * 不能直接同步 `focus()`：这一帧里 input 还是「收起态」
     * （`tabIndex=-1` / `pointer-events: none`），部分环境下聚焦会被吞掉。
     * 等一帧让样式先落地，再聚焦就稳定了。
     */
    useEffect(() => {
        if (!searchExpanded) {
            return;
        }
        const rafId = window.requestAnimationFrame(() => {
            inputRef.current?.focus();
        });
        return () => {
            window.cancelAnimationFrame(rafId);
        };
    }, [searchExpanded]);

    /**
     * 点击外部关闭（弹窗 + 空输入框时收起）。
     *
     * ⚠️ 这是替换掉旧的 `input.onBlur` + 延时判焦点的方案：
     * 点页面上任何**不抢焦点**的地方（div、空白区），`blur` 根本不触发，
     * 弹窗就那样一直挂着、怎么点都不消失。`mousedown` 才是真正可靠的信号。
     *
     * - 用**捕获阶段**（第三个参数 true）：即使内部某处 `stopPropagation`，
     *   外部点击也一定能被我们收到；
     * - `contains` 判断把「点弹窗内部（历史项 / 复选框）」排除掉，
     *   否则点复选框会先关弹窗、再吃不到这次 click；
     * - 输入框里有内容时只关弹窗、不收起输入框，避免把打到一半的关键词藏起来。
     */
    useEffect(() => {
        if (!searchExpanded && !showSearchHistory) {
            return;
        }
        const handlePointerDown = (event: MouseEvent) => {
            const root = searchRootRef.current;
            if (!root) {
                return;
            }
            const target = event.target as Node | null;
            if (target && root.contains(target)) {
                return;
            }
            setShowSearchHistory(false);
            if (!inputRef.current?.value) {
                setSearchExpanded(false);
            }
        };
        document.addEventListener("mousedown", handlePointerDown, true);
        return () => {
            document.removeEventListener("mousedown", handlePointerDown, true);
        };
    }, [searchExpanded, showSearchHistory]);

    /**
     * Escape 关闭。
     *
     * 这里用**普通 `keydown`**，不去碰全局 hotkeys（
     * `shared/short-cut/renderer` 的 `hotkeys.filter` 之前就因为
     * `event.target` 取 `dataset` 崩过整页，别再往那条链路里加东西）。
     */
    useEffect(() => {
        if (!showSearchHistory) {
            return;
        }
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key !== "Escape") {
                return;
            }
            setShowSearchHistory(false);
            if (!inputRef.current?.value) {
                setSearchExpanded(false);
            }
            // 别让 ESC 继续冒到播放页的「关闭详情」逻辑上
            event.stopPropagation();
        };
        window.addEventListener("keydown", handleKeyDown);
        return () => {
            window.removeEventListener("keydown", handleKeyDown);
        };
    }, [showSearchHistory]);

    function onSearchSubmit() {
        const keyword = inputRef.current?.value?.trim();
        if (!keyword) {
            // 空输入时点放大镜 = 收起：给用户一个不用找 ESC 的退出方式
            collapseSearch();
            return;
        }
        search(keyword);
    }

    function search(keyword: string) {
        navigate(`/main/search/${encodeURIComponent(keyword)}`);
        musicDetailShownStore.setValue(false);
        addSearchHistory(keyword);
        setShowSearchHistory(false);
        setSearchExpanded(false);
    }

    return (
        <div className={`header-container${topbarStuck ? " is-stuck" : ""}`}>
            <div className="left-part">
                <HeaderNavigator></HeaderNavigator>
                <div
                    id="header-search"
                    ref={searchRootRef}
                    className={`header-search${searchExpanded ? " is-expanded" : ""}`}
                    onClick={() => {
                        // 收起态下点胶囊任意位置都等于「展开」（放大镜只占其中一块）
                        if (!searchExpanded) {
                            expandSearch();
                        }
                    }}
                >
                    <input
                        ref={inputRef}
                        className="header-search-input"
                        placeholder={t("app_header.search_placeholder")}
                        maxLength={50}
                        // 收起态不该被 Tab 键聚焦（用户看不见它）
                        tabIndex={searchExpanded ? 0 : -1}
                        onClick={() => {
                            // 已经聚焦时 onFocus 不会再触发，这里兜住「点一下重新打开弹窗」
                            if (!showSearchHistory) {
                                setShowSearchHistory(true);
                            }
                        }}
                        onKeyDown={(event) => {
                            if (event.key === "Enter") {
                                onSearchSubmit();
                                return;
                            }
                            // 键盘用户 Tab 出去时，空输入框自动收起，与「点外部」行为一致
                            if (event.key === "Tab" && !inputRef.current?.value) {
                                setShowSearchHistory(false);
                                setSearchExpanded(false);
                            }
                        }}
                    ></input>
                    <div
                        className="search-submit"
                        role="button"
                        onClick={(event) => {
                            if (!searchExpanded) {
                                // 收起态：放大镜就是「展开」按钮
                                event.stopPropagation();
                                expandSearch();
                                return;
                            }
                            onSearchSubmit();
                        }}
                    >
                        <SvgAsset iconName="magnifying-glass"></SvgAsset>
                    </div>
                    <Condition condition={showSearchHistory && searchExpanded}>
                        <SearchHistory
                            onHistoryClick={(item) => {
                                if (inputRef.current) {
                                    inputRef.current.value = item;
                                }
                                search(item);
                            }}
                            onClose={closeSearchHistory}
                        ></SearchHistory>
                    </Condition>
                </div>
            </div>

            <div className="right-part">
                {/* 参考稿：右上角只留窗口控制。设置/主题/音源/插件都挪到左下角 */}
                <div
                    role="button"
                    title={t("app_header.minimode")}
                    className="header-button"
                    onClick={() => {
                        appWindowUtil.setMinimodeWindow(!isMiniMode);
                        if (!isMiniMode) {
                            appWindowUtil.minMainWindow(true);
                        }
                    }}
                >
                    <SvgAsset iconName="picture-in-picture-line"></SvgAsset>
                </div>
                <div
                    role="button"
                    title={t("app_header.minimize")}
                    className="header-button"
                    onClick={() => {
                        appWindowUtil.minMainWindow();
                    }}
                >
                    <SvgAsset iconName="minus"></SvgAsset>
                </div>
                <div role="button" className="header-button" onClick={() => {
                    appWindowUtil.toggleMainWindowMaximize();
                }}>
                    <SvgAsset iconName="square"></SvgAsset>
                </div>
                <div
                    role="button"
                    title={t("app_header.exit")}
                    className="header-button"
                    onClick={() => {
                        const exitBehavior = AppConfig.getConfig("normal.closeBehavior");
                        if (exitBehavior === "minimize") {
                            appWindowUtil.minMainWindow(true);
                        } else {
                            appUtil.exitApp();
                        }
                    }}
                >
                    <SvgAsset iconName="x-mark"></SvgAsset>
                </div>
            </div>
        </div>
    );
}
