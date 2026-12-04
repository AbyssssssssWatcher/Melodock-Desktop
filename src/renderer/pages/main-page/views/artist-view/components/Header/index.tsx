/**
 * @file artist-view/components/Header/index.tsx
 * @description
 * 歌手页标题区：**左侧歌手写真大图 + 右侧信息区**（用户明确要求「封面图片是歌手图片」）。
 *
 * ## 信息区五行
 *
 * 1. 平台标签 + 歌手名（平台标签跟着**当前页签**变）；
 * 2. 别名（`Jay Chou` 这种），空则不渲染；
 * 3. 统计（`共 N 首歌曲 · M 张专辑`），**有才显示**；
 * 4. 简介，默认最多 3 行，可展开 / 收起；
 * 5. 操作按钮行（收藏 / 批量管理，或批量模式下的另一组按钮）—— 由页面通过
 *    `actions` 传入，这里只管位置。
 *
 * ## 简介折叠为什么要量高度
 *
 * 改造前是「无脑加 `data-fold` + 点击切属性」：简介本来就不长时也点得动，
 * 但点了没有任何视觉变化（没超出 3 行，展开跟收起长得一样），用户以为坏了。
 * 现在只在 `scrollHeight > clientHeight`（真的被截断）时才出现「展开」按钮，
 * 且按钮文字会跟着变成「收起」。
 *
 * 注意测量时机：**必须在收起态量**。展开态下元素高度等于内容高度，
 * 永远量不出溢出，按钮会在展开后自己消失。
 */

import { CSSProperties, ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { IRemoteArtist } from "@shared/platform-adapter/main/types";
import albumImg from "@/assets/imgs/album-cover.jpg";
import { getPlatformName } from "@/common/platform-meta";
import Tag from "@/renderer/components/Tag";
import { setFallbackAlbum } from "@/renderer/utils/img-on-error";
import {
    buildArtistPartialNote,
    buildArtistStats,
    resolveArtistAlias,
    resolveArtistTotal,
} from "../../hooks/artist-page";
import "./index.scss";

interface IHeaderProps {
    /** 平台 key（URL 原文） */
    platform?: string;
    /**
     * 歌手名兜底。
     *
     * 详情回来之前先用路由 query 里的名字渲染 —— 直链 / 刷新进页面时
     * `history.state` 会丢，但 query 一直在，用户至少能立刻看见「点的是谁」。
     */
    fallbackName?: string;
    /** 头像兜底（同上，来自路由 query） */
    fallbackAvatar?: string;
    /** 接口返回的歌手详情（未回来时为 `null`） */
    detail: IRemoteArtist | null;
    /** 列表里实际展示的条数（用来判断「共 979 首」与「展示 30 首」的差额） */
    shownCount: number;
    /** 还能不能再加载（`state === PARTLY_DONE`） */
    hasMore: boolean;
    /**
     * 是否在统计行后面追加「展示热门前 N 首」这句小字。
     *
     * 改造后这条信息由**「最热歌曲」分区底部的说明行**承担（那里离列表更近，
     * 而且「全部歌曲」分区有自己的口径），默认关掉，避免同一句话在页头和列表底部各说一遍。
     */
    showPartialNote?: boolean;
    /**
     * 简介下方的操作按钮行（收藏 / 批量管理，或批量模式下的另一组按钮）。
     *
     * 由页面传进来而不是在这里写死：Header 只负责排布位置，
     * 多选状态、收藏数量这些属于页面的状态，不该渗进展示组件。
     */
    actions?: ReactNode;
}

/**
 * 简介最多显示几行。
 *
 * 通过 CSS 变量喂给样式表（`-webkit-line-clamp: var(--artist-desc-lines)`），
 * 这样「视觉截断行数」只有一个来源：改这里，样式跟着变，不用两边对齐。
 */
const DESCRIPTION_CLAMP_LINES = 3;

export default function Header(props: IHeaderProps) {
    const {
        platform,
        fallbackName,
        fallbackAvatar,
        detail,
        shownCount,
        hasMore,
        showPartialNote = true,
        actions,
    } = props;
    const { t } = useTranslation();

    const name = (detail?.name || fallbackName || "").trim();
    const avatar = detail?.avatar || fallbackAvatar || "";

    const alias = resolveArtistAlias(detail);
    const stats = buildArtistStats(detail);
    /**
     * 「展示热门前 30 首」。
     *
     * `共 979 首歌曲` 与列表里的 30 行对不上，用户会以为列表漏了；
     * 补一句小字说明是**平台只开放了热门前 N 首**，而不是我们没加载出来。
     * 只在「总数 > 展示数 且 不会再加载」时出现 —— 还能继续加载时不必解释。
     */
    const partialNote = showPartialNote
        ? buildArtistPartialNote({
            total: resolveArtistTotal(detail),
            shownCount,
            hasMore,
        })
        : null;
    const description = detail?.description ?? "";

    const descriptionRef = useRef<HTMLDivElement | null>(null);
    /** 是否真的被截断（收起态量出来的结果） */
    const [clamped, setClamped] = useState(false);
    /** 用户是否展开了简介 */
    const [expanded, setExpanded] = useState(false);

    // 换歌手（简介变了）时回到收起态，否则会把上一个歌手的展开状态带过来
    useEffect(() => {
        setExpanded(false);
    }, [description]);

    /**
     * 量「收起态有没有溢出」。
     *
     * 展开态下量不出东西（`scrollHeight === clientHeight`），所以展开时直接跳过，
     * 让 `clamped` 保留收起时的结论 —— 展开按钮本身要靠它才能继续显示。
     *
     * 监听 `resize`：Electron 窗口可缩放，宽度变了行数也会变，
     * 不重量会出现「宽屏下明明没截断却还显示展开」这种反向问题。
     */
    useEffect(() => {
        if (expanded) {
            return;
        }
        const element = descriptionRef.current;
        if (!element) {
            setClamped(false);
            return;
        }
        const measure = () => {
            const current = descriptionRef.current;
            if (!current) {
                return;
            }
            setClamped(current.scrollHeight - current.clientHeight > 1);
        };
        measure();
        window.addEventListener("resize", measure);
        return () => {
            window.removeEventListener("resize", measure);
        };
    }, [description, expanded]);

    return (
        <div className="artist-view--header">
            <div className="artist-view--header-photo">
                <img
                    draggable={false}
                    src={avatar || albumImg}
                    alt={name || t("media.media_type_artist")}
                    onError={setFallbackAlbum}
                />
            </div>

            <div className="artist-view--header-info">
                <div className="artist-view--header-title-row">
                    <Tag>{getPlatformName(platform)}</Tag>
                    <h1 className="artist-view--header-title">
                        {name || t("media.unknown_artist")}
                    </h1>
                </div>

                {alias.length > 0 ? (
                    <div className="artist-view--header-alias" title={alias.join(" · ")}>
                        {alias.join(" · ")}
                    </div>
                ) : null}

                {stats.length > 0 || partialNote ? (
                    <div className="artist-view--header-stats">
                        {stats.map((item) => (
                            <span key={item}>{item}</span>
                        ))}
                        {/* 小字注：共 979 首，但平台只开放热门前 30 首 */}
                        {partialNote ? (
                            <span className="artist-view--header-partial">{partialNote}</span>
                        ) : null}
                    </div>
                ) : null}

                {description ? (
                    <div className="artist-view--header-description-wrap">
                        <div
                            ref={descriptionRef}
                            className="artist-view--header-description"
                            data-fold={!expanded}
                            style={
                                {
                                    "--artist-desc-lines": DESCRIPTION_CLAMP_LINES,
                                } as CSSProperties
                            }
                        >
                            {description}
                        </div>
                        {clamped || expanded ? (
                            <button
                                type="button"
                                className="artist-view--header-description-toggle"
                                onClick={() => {
                                    setExpanded((value) => !value);
                                }}
                            >
                                {expanded ? "收起" : "展开"}
                            </button>
                        ) : null}
                    </div>
                ) : null}

                {actions}
            </div>
        </div>
    );
}
