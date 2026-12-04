import "./index.scss";
import { useEffect, useState } from "react";
import { musicDetailShownStore } from "@renderer/components/MusicDetail/store";
import SvgAsset from "@renderer/components/SvgAsset";
import { useTranslation } from "react-i18next";
import { appUtil, appWindowUtil } from "@shared/utils/renderer";
import AppConfig from "@shared/app-config/renderer";

/**
 * 播放页顶栏
 *
 * 按钮按窗口状态切换：
 * - 普通 / 最大化：全屏、最小化、最大化还原、关闭
 * - 全屏：只留「退出全屏」
 *
 * 全屏和最大化状态由主进程通过 IPC 推过来，不靠本地猜，
 * 这样用系统快捷键切全屏时按钮也能同步。
 */
export default function Header() {
    const { t } = useTranslation();

    /** 窗口是否全屏 */
    const [isFullScreen, setIsFullScreen] = useState(false);
    /** 窗口是否最大化 */
    const [isMaximized, setIsMaximized] = useState(false);

    useEffect(() => {
        const offFull = appWindowUtil.onFullScreenChange?.((fullScreen) => {
            setIsFullScreen(fullScreen);
        });
        const offMax = appWindowUtil.onMaximizeChange?.((maximized) => {
            setIsMaximized(maximized);
        });
        return () => {
            offFull?.();
            offMax?.();
        };
    }, []);

    return (
        <div className="music-detail--header-container">
            {/* 顶部一条透明带：用 JS 拖动窗口，不碰按钮，也不依赖 app-region */}
            <div
                className="music-detail--drag-strip"
                onMouseDown={() => {
                    appWindowUtil.startWindowDrag?.();
                    const stop = () => {
                        appWindowUtil.endWindowDrag?.();
                        window.removeEventListener("mouseup", stop);
                    };
                    window.addEventListener("mouseup", stop);
                }}
            />
            <div
                className="hide-music-detail"
                role="button"
                title={t("music_bar.close_music_detail_page")}
                onClick={() => {
                    // 全屏时先退出全屏再收起，避免留下一个全屏的主页
                    if (isFullScreen) {
                        appWindowUtil.setMainWindowFullScreen(false);
                    }
                    musicDetailShownStore.setValue(false);
                }}
            >
                <SvgAsset iconName="chevron-down"></SvgAsset>
            </div>

            <div className="music-detail--header-right">
                {isFullScreen ? (
                    /* 全屏态：只有退出全屏 */
                    <div
                        role="button"
                        title="退出全屏"
                        className="header-button header-button--fullscreen"
                        onClick={() => {
                            // 先切 UI 再调窗口，避免等 IPC 回来才变
                            setIsFullScreen(false);
                            appWindowUtil.setMainWindowFullScreen(false);
                        }}
                    >
                        <SvgAsset iconName="expand" />
                    </div>
                ) : (
                    <>
                        <div
                            role="button"
                            title="全屏"
                            className="header-button header-button--fullscreen"
                            onClick={() => {
                                // 先切 UI 再调窗口，避免等 IPC 回来才变
                                setIsFullScreen(true);
                                appWindowUtil.setMainWindowFullScreen(true);
                            }}
                        >
                            <SvgAsset iconName="expand" />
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
                        <div
                            role="button"
                            title={isMaximized ? "还原" : "最大化"}
                            className="header-button"
                            onClick={() => {
                                appWindowUtil.toggleMainWindowMaximize();
                            }}
                        >
                            <SvgAsset iconName="square"></SvgAsset>
                        </div>
                        <div
                            role="button"
                            title={t("app_header.exit")}
                            className="header-button"
                            onClick={() => {
                                const exitBehavior = AppConfig.getConfig(
                                    "normal.closeBehavior",
                                );
                                if (exitBehavior === "minimize") {
                                    appWindowUtil.minMainWindow(true);
                                } else {
                                    appUtil.exitApp();
                                }
                            }}
                        >
                            <SvgAsset iconName="x-mark"></SvgAsset>
                        </div>
                    </>
                )}
            </div>
        </div>
    );
}
