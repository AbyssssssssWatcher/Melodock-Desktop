import SvgAsset from "@/renderer/components/SvgAsset";
import PlatformIcon from "@/renderer/components/PlatformIcon";
import "./index.scss";
import { useState } from "react";
import classNames from "@/renderer/utils/classnames";
import { getCurrentPanel, hidePanel, showPanel } from "@/renderer/components/Panel";
import { useTranslation } from "react-i18next";
import { isCN } from "@/shared/i18n/renderer";
import useAppConfig from "@/hooks/useAppConfig";
import { useCurrentMusic } from "@renderer/core/track-player/hooks";
import { appWindowUtil } from "@shared/utils/renderer";
import { musicDetailShownStore } from "@renderer/components/MusicDetail/store";
import { getPlatformMeta } from "@/common/platform-meta";
import { useQualityMenu } from "@renderer/core/media-source/useQualityMenu";
import { useSourcePicker } from "@renderer/components/MusicDetail/widgets/PlayerControls/useSourcePicker";
import {
    resolveSessionStore,
    resolveFailureUnreadStore,
    songKeyOf,
} from "@renderer/core/media-source/resolve-progress";
import { currentResolveMetaStore } from "@renderer/core/media-source/store";
import ResolveLogView from "@/renderer/components/ResolveLogView";
import QualityBadge from "@renderer/components/QualityBadge";
import VersionFinder from "@/renderer/components/VersionFinder";
import { useVersionBaseMusic } from "@/renderer/components/VersionFinder/use-version-base-music";
import { resolvePillPlatform } from "./pill-platform";
import { enterFoliaMode } from "@renderer/core/folia/mode";

/**
 * 播放条右侧控制区
 *
 * 排布对齐播放页（QQ音乐同款顺序）：
 * 音量 · 音质 · 平台 · 循环 · 队列 · 源 · 词
 *
 * 与播放页的差别只在配色：这里是浅色底，播放页是深色沉浸底。
 * 档位判定、选源逻辑都复用同一套（`quality-meta` / `useSourcePicker`），
 * 不重复实现，避免两处显示不一致。
 */
export default function Extra() {
    return (
        <div className="music-extra">
            <QualityPill />
            <PlatformPill />
            <PlaylistBtn />
            <SourcePill />
            <LyricBtn />
            <FoliaBtn />
        </div>
    );
}

/** 音质胶囊：显示实测档位，点开是「这首歌实际能取到」的档位菜单 */
function QualityPill() {
    const [open, setOpen] = useState(false);
    const { tier, detail, rows, pick, measured, probing } = useQualityMenu(open);

    return (
        <div className="extra-btn extra-pop-anchor">
            {/*
             * 徽标本体走公共的 `QualityBadge`（与播放页、歌曲列表音质列同一套胶囊）。
             * 这里渲染成 `span`（原本就是 span）：换成 button 会吃到全局按钮重置
             * 的 background/border/font，播放条会变样。`quality-tag` 类名保持不变。
             */}
            <QualityBadge
                className="quality-tag"
                label={tier.label}
                color={tier.color}
                title={measured ? `实测：${detail}` : "还没读到编码参数"}
                onClick={() => setOpen((prev) => !prev)}
            />

            {open ? (
                <>
                    <div className="extra-pop-mask" onClick={() => setOpen(false)} />
                    <div className="extra-pop">
                        <div className="extra-pop--head">
                            <span className="extra-pop--head-label">当前</span>
                            <span className="extra-pop--head-value">
                                {measured ? detail : "未验证"}
                            </span>
                        </div>

                        {rows.map(({ tier: item, status, disabled }) => (
                            <button
                                key={item.key}
                                className="extra-pop--item"
                                data-active={tier.key === item.key}
                                data-probing={status === "pending"}
                                data-disabled={disabled}
                                onClick={() => {
                                    if (!item.request || status === "pending" || disabled) {
                                        return;
                                    }
                                    setOpen(false);
                                    void pick(item);
                                }}
                            >
                                <span className="extra-pop--label" style={{ color: item.color }}>
                                    {item.label}
                                </span>
                                <span className="extra-pop--params">
                                    {status === "pending" ? (
                                        <>
                                            <i className="quality-spinner" />
                                            检测中
                                        </>
                                    ) : disabled ? (
                                        "不可用"
                                    ) : (
                                        item.params
                                    )}
                                </span>
                            </button>
                        ))}

                        <div className="extra-pop--foot">
                            {probing
                                ? "正在向各音源确认这首歌的可用档位…"
                                : "已按这首歌实际可取的档位裁剪"}
                        </div>
                    </div>
                </>
            ) : null}
        </div>
    );
}

/**
 * 平台胶囊：标签色跟平台品牌色。
 *
 * ## 显示的是「实际取址平台」，不是歌单来源平台
 * 用户要的是「这首歌最终是从哪个平台的接口拿到地址的」。汽水歌单里的歌跨平台兜底
 * 到网易云成功时，这里必须显示「网易云」—— 显示「汽水」会让人误以为汽水能直接播放。
 *
 * 数据来自主进程回传的 `actualPlatform`：渲染侧推不出来（`sourceId` 里的脚本 id 是随机串、
 * 中转代理域名与平台无关），详见 `@renderer/core/media-source/store`。
 *
 * 未取址（起播前 / 缓存起播 / 失败 / 本地音乐）时 `resolveMeta` 为 `null`，
 * 退回歌曲自身平台 —— 有信息总比空着好。
 *
 * ## 为什么要比对 `songPlatform`
 * `currentResolveMetaStore` 只在**取址成功/失败**时改写，切歌那一刻不清空。
 * 于是「上一首跨平台兜底到网易云 → 切到下一首」的头几百毫秒里，store 里还留着
 * 上一首的 `actualPlatform`，胶囊会闪一下「网易云」再变成正确的平台 ——
 * 正好是本需求要消除的「显示错平台」。所以只认 `songPlatform` 与当前曲平台一致的那份元信息。
 */
function PlatformPill() {
    const currentMusic = useCurrentMusic();
    const rawMeta = currentResolveMetaStore.useValue();

    if (!currentMusic?.platform) {
        return null;
    }

    /**
     * 只认当前这首歌的元信息（`songPlatform + songId` 双条件，见 `pickActualSongSource`）。
     * 只比平台不够：同平台切歌时 meta 里还是上一首的 actualPlatform，会闪一下错平台。
     */
    const { platform, crossPlatform } = resolvePillPlatform(currentMusic, rawMeta);
    const meta = getPlatformMeta(platform);

    return (
        <div className="extra-btn">
            <span
                className="platform-tag"
                title={crossPlatform ? `${meta.name}（跨平台补源）` : meta.name}
            >
                {/*
                 * 只放原生 app icon：平台名会占掉一截宽度，播放条这里用不上。
                 *
                 * 尺寸 16px：改造前的渲染尺寸其实不是 14px —— `index.scss` 里
                 * `.extra-btn svg` 的 `width/height: 22px` 优先级高过
                 * `.platform-icon--logo` 的 68%，把 logo 撑到了 22px，色块却还是 14px，
                 * 于是看起来「一枚图标压在一个小方块上、还比旁边的按钮大」。
                 * 现在是 22px 的 75%（≈16px）的**完整 app icon**（色块 16、logo 内缩 68%），
                 * 尺寸与右侧其它按钮不在一个量级，但方块本身反而更整。
                 */}
                <PlatformIcon platform={platform} size={16} />
            </span>
        </div>
    );
}

/** 播放队列 */
function PlaylistBtn() {
    const { t } = useTranslation();
    return (
        <div
            className="extra-btn"
            title={t("media.playlist")}
            role="button"
            onClick={() => {
                if (getCurrentPanel()?.type === "PlayList") {
                    hidePanel();
                } else {
                    showPanel("PlayList", {
                        coverHeader: musicDetailShownStore.getValue(),
                    });
                }
            }}
        >
            <SvgAsset iconName="playlist"></SvgAsset>
        </div>
    );
}

/** Folia：切换成整窗歌词可视化模式（同窗口，尺寸不变） */
function FoliaBtn() {
    return (
        <div
            className="extra-btn folia-entry-btn"
            title="Folia 歌词可视化"
            role="button"
            onClick={() => enterFoliaMode("main")}
        >
            <span className="folia-entry-letter">F</span>
        </div>
    );
}

/** 音源：按脚本去重列出，点一个就把该脚本提到最前并重取地址 */
function SourcePill() {
    const { currentMusic, uniqueSources, activeScriptId, activeName, pickSource, nameOf } =
        useSourcePicker();
    const [open, setOpen] = useState(false);
    /** 弹层内是否切到「播放失败记录」视图（与播放页源弹层同一套实现） */
    const [showLog, setShowLog] = useState(false);
    /** 「查找其它版本」小窗（复用播放页同一个 VersionFinder 组件） */
    const [showVersionFinder, setShowVersionFinder] = useState(false);
    const { t } = useTranslation();

    const session = resolveSessionStore.useValue();
    const unread = resolveFailureUnreadStore.useValue();
    const rawMeta = currentResolveMetaStore.useValue();
    const songKey = songKeyOf(currentMusic);

    /**
     * 底部「当前平台」必须与 `PlatformPill` 同口径：**实际取址平台优先**，
     * 取不到才回落歌曲自身（歌单来源）平台；跨平台时补一行「歌单来源：xxx」解释差异。
     * 判定与 `PlatformPill` 共用 `resolvePillPlatform`，避免再次出现「图标网易云 / 文字 QQ」。
     */
    const { platform, sourcePlatform, crossPlatform } = resolvePillPlatform(currentMusic, rawMeta);
    const platformName = getPlatformMeta(platform).name;
    const sourcePlatformName = getPlatformMeta(sourcePlatform).name;
    const showSourceHint = Boolean(sourcePlatform) && crossPlatform;

    /** 复用同一套 VersionFinder 搜索基准（已替代时回退到最初原版） */
    const { baseMusic: versionBaseMusic } = useVersionBaseMusic(currentMusic);

    /** 只认当前这首歌的会话，预加载不算 */
    const resolving = Boolean(session && session.songKey === songKey && session.active);

    /** 弹层关掉时顺手把日志视图复位，下次点开还是音源列表 */
    const close = () => {
        setOpen(false);
        setShowLog(false);
    };

    return (
        <div className="extra-btn extra-pop-anchor">
            <span
                className="source-tag"
                title={activeName || "音源"}
                onClick={() => setOpen((prev) => !prev)}
            >
                {resolving ? <i className="source-spin" /> : "源"}
                {unread > 0 ? (
                    <em className="source-dot">{unread > 99 ? "99+" : unread}</em>
                ) : null}
            </span>

            {open ? (
                <>
                    <div className="extra-pop-mask" onClick={close} />
                    <div className="extra-pop extra-pop--source">
                        {showLog ? (
                            <ResolveLogView onBack={() => setShowLog(false)} />
                        ) : (
                            <>
                                <div className="extra-pop--head">
                                    <span className="extra-pop--head-label">已导入音源</span>
                                </div>

                                {uniqueSources.length === 0 ? (
                                    <div className="extra-pop--empty">还没有导入音源</div>
                                ) : (
                                    uniqueSources.map((source) => {
                                        const isActive =
                                            Boolean(activeScriptId) &&
                                            source.scriptId === activeScriptId;
                                        return (
                                            <button
                                                key={source.scriptId}
                                                className="extra-pop--item"
                                                data-active={isActive}
                                                onClick={async () => {
                                                    close();
                                                    await pickSource(source);
                                                }}
                                            >
                                                <span className="extra-pop--label">{nameOf(source)}</span>
                                                {isActive ? (
                                                    <span className="extra-pop--badge">使用中</span>
                                                ) : null}
                                            </button>
                                        );
                                    })
                                )}

                                {/*
                                 * 底部固定一行：当前平台 + 查看日志。
                                 *
                                 * **始终显示**，不再按 `unread > 0 || logCount > 0` 藏起来 ——
                                 * 藏起来的结果是「没有失败时用户根本不知道有这个功能」，
                                 * 而这条恰恰是排查播放问题的入口，得让人看得见。
                                 * 没有记录时点进去，日志视图自己会显示「还没有失败记录」。
                                 */}
                                <div className="extra-pop--logbar">
                                    <span
                                        className="extra-pop--logbar-platform"
                                        title={
                                            showSourceHint
                                                ? t("music_bar.song_source", {
                                                      platform: sourcePlatformName,
                                                  })
                                                : platformName
                                        }
                                    >
                                        当前平台：{platformName}
                                        {showSourceHint ? (
                                            <span className="extra-pop--logbar-source">
                                                {t("music_bar.song_source", {
                                                    platform: sourcePlatformName,
                                                })}
                                            </span>
                                        ) : null}
                                    </span>
                                    <div className="extra-pop--logbar-actions">
                                        <button
                                            type="button"
                                            className="extra-pop--log"
                                            onClick={() => setShowLog(true)}
                                        >
                                            {t("resolve_log.view")}
                                            {unread > 0 ? (
                                                <em className="extra-pop--log-dot">
                                                    {unread > 99 ? "99+" : unread}
                                                </em>
                                            ) : null}
                                        </button>
                                        <button
                                            type="button"
                                            className="extra-pop--log"
                                            disabled={!versionBaseMusic}
                                            title={t("version_finder.entry_hint")}
                                            onClick={() => {
                                                if (!versionBaseMusic) {
                                                    return;
                                                }
                                                // 关掉「源」弹层再开小窗，避免两个浮层叠在一起
                                                setOpen(false);
                                                setShowLog(false);
                                                setShowVersionFinder(true);
                                            }}
                                        >
                                            {t("version_finder.entry")}
                                        </button>
                                    </div>
                                </div>
                            </>
                        )}
                    </div>
                </>
            ) : null}

            {/* 复用播放页同一个 VersionFinder 组件（portal 到 body，不受播放条弹层裁剪） */}
            {showVersionFinder && versionBaseMusic ? (
                <VersionFinder
                    originalMusic={versionBaseMusic}
                    onClose={() => setShowVersionFinder(false)}
                />
            ) : null}
        </div>
    );
}

/** 桌面歌词开关 */
function LyricBtn() {
    const enableDesktopLyric = useAppConfig("lyric.enableDesktopLyric");
    const { t } = useTranslation();

    return (
        <div
            className={classNames({
                "extra-btn": true,
                highlight: enableDesktopLyric,
            })}
            role="button"
            onClick={async () => {
                appWindowUtil.setLyricWindow(!enableDesktopLyric);
            }}
        >
            <SvgAsset
                iconName={isCN() ? "lyric" : "lyric-en"}
                title={t("music_bar.desktop_lyric")}
            ></SvgAsset>
        </div>
    );
}
