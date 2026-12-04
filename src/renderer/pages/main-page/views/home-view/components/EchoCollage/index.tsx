/**
 * @file home-view/components/EchoCollage/index.tsx
 * @description 「常听前三首封面拼贴」背景层（回响卡与首页平台选择器共用）。
 *
 * ## 来历
 *
 * 这段视觉最早写在首页「回响」入口卡（`components/EchoEntry`）里：把本月常听前三首的
 * 封面并排铺满卡片，再用宽羽化 + 大半径模糊融成一整块色雾，最后压一层跟随主题色的
 * 渐变遮罩（`color-mix(--cardTint)`），所以浅色 / 深色 / 换主题都会跟着变。
 *
 * 后来首页那张卡的位置改成了「平台选择器容器」。选择器**必须是同一张卡**，
 * 背景也跟着丢了（变成纯灰）。这里把那段效果抽成可复用组件，选择器容器直接用它。
 *
 * ## 兜底（不能又变回纯灰）
 *
 * - 有 1~3 张封面：有几张铺几张（不足 3 首就用现有的凑）；
 * - 一张都没有：本组件渲染 `null`，由容器自己的**主题渐变**兜底（见 `PlatformSelector` 的 scss）。
 */

import { useEffect, useState } from "react";
import { EchoReport } from "@renderer/core/echo/report-singleton";
import { toCoverUrl } from "@renderer/pages/main-page/views/echo-view/utils/cover";
import "./index.scss";

/** 拼贴最多用几张封面（回响卡历来取前三首） */
export const ECHO_COLLAGE_MAX_COVERS = 3;

/**
 * 读「本月常听」的封面（最多 {@link ECHO_COLLAGE_MAX_COVERS} 张，按常听次数排序）。
 *
 * 失败 / 没有播放记录 / 封面缺字段时返回空数组 —— 统计只是锦上添花，
 * **不能因为它报错而让首页报错或变慢**（回响入口卡一直是这个口径）。
 *
 * @returns 可直接放进 `background-image` 的封面地址
 */
export function useEchoCollageCovers(): string[] {
    const [covers, setCovers] = useState<string[]>([]);

    useEffect(() => {
        let alive = true;
        EchoReport.getEchoReport("MONTH")
            .then((stats) => {
                if (!alive) {
                    return;
                }
                const top = Array.isArray(stats?.topSongs) ? stats.topSongs : [];
                const resolved = top
                    .slice(0, ECHO_COLLAGE_MAX_COVERS)
                    .map((song) => toCoverUrl(song.artwork))
                    .filter((cover): cover is string => Boolean(cover));
                // 同一张封面重复出现（同一专辑的多首歌）只留一张，否则会看出重复纹理
                setCovers([...new Set(resolved)]);
            })
            .catch(() => {
                // 统计失败：安静地退化成主题渐变
            });
        return () => {
            alive = false;
        };
    }, []);

    return covers;
}

/**
 * 封面拼贴背景层。
 *
 * @param props.covers 要铺的封面（空数组时整体不渲染）
 * @param props.className 额外的定位类名
 * @returns 绝对定位的背景层 / `null`
 */
export default function EchoCollage(props: { covers: string[]; className?: string }) {
    const { covers, className } = props;
    if (!covers.length) {
        return null;
    }
    return (
        <span className={`echo-collage ${className ?? ""}`.trim()} aria-hidden="true">
            {covers.map((cover) => (
                <span
                    className="echo-collage__layer"
                    key={cover}
                    style={{ backgroundImage: `url(${cover})` }}
                />
            ))}
            <span className="echo-collage__scrim" />
        </span>
    );
}