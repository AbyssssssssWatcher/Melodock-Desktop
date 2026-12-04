/**
 * @file components/ArtistLinks/index.tsx
 * @description
 * 「一行歌手名」的渲染器：把 `"周杰伦 / 杨瑞代"` 这种串拆成若干个可点击的
 * `ArtistLink`，中间用分隔符连起来。
 *
 * ## 为什么单独抽一个组件
 *
 * 全站有六处要显示歌手名（歌曲列表 / 播放栏 / 播放页歌词头部 / 播放列表面板 /
 * 歌单页头 / 首页 song-tile）。每处的**外层容器和样式都不一样**，但「怎么拆、
 * 怎么连」完全一样。所以这里只负责后半段：
 *
 * - **不渲染任何容器元素**（返回 Fragment），外层 div/span 与它的 class、title、
 *   `text-overflow: ellipsis` 全部留在调用方 —— 各处的布局一个像素都不会变；
 * - 拆分走 `splitArtistDisplayNames`（保留原名，只按分隔符拆），
 *   和点击后「拿名字去平台搜」的入口是同一份规则，不会出现「显示拆了、搜索没拆」的错位。
 *
 * ## 为什么空名返回 null 而不是占位符
 *
 * 占位符（`-`）的样式和气场各处不同（列表里用次级色、播放栏不打占位），
 * 交给调用方判断更准确：`{artist ? <ArtistLinks .../> : "-"}`。
 */

import { Fragment } from "react";
import type { SheetPlatform } from "@shared/platform-adapter/main/types";
import ArtistLink from "@/renderer/components/ArtistLink";
import { splitArtistDisplayNames } from "@/renderer/core/artist";

export interface IArtistLinksProps {
    /** 原始歌手串，可能含多个歌手（`A / B`、`A&B`、`A feat. B`…） */
    artist?: string | null;
    /**
     * **当前这首歌的歌名**，用于「歌名反查歌手」二次验证。
     *
     * 只靠歌手名会认错人，实测两例：`YOASOBI` 在 QQ 音乐被索引成 `YOASO BIRU`；
     * 用户点 `TARA`（韩国组合 T-ara）落到了另一个叫 `Tara` 的歌手。
     * 传了歌名之后，`ArtistLink` 会先用歌名查出这首歌真正归属的歌手名，再去跳转。
     *
     * 歌单页头那种「只有歌手名、没有具体歌曲」的场景传不了，行为退回单靠名字。
     */
    songTitle?: string | null;
    /** 多人之间的连接符，默认 `" / "`（与平台返回的原始格式一致） */
    separator?: string;
    /** 透传给每个 `ArtistLink` 的额外 class（一般不需要，样式由外层容器给） */
    className?: string;
}

export default function ArtistLinks(props: IArtistLinksProps) {
    const { artist, songTitle, separator = " / ", className } = props;
    const names = splitArtistDisplayNames(artist);

    if (!names.length) {
        return null;
    }

    return (
        <>
            {names.map((name, index) => (
                // `splitArtistDisplayNames` 已做去重，`name` 在一行里天然唯一，可直接当 key
                <Fragment key={name}>
                    {index > 0 ? separator : null}
                    <ArtistLink name={name} songTitle={songTitle} className={className} />
                </Fragment>
            ))}
        </>
    );
}
