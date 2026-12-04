/**
 * @file components/PlatformFilterBar/index.tsx
 * @description
 * **平台筛选条（页面语义）**：排行榜 / 歌单漫游 / 搜索页共用的一排原生平台图标。
 *
 * 与首页的 `components/PlatformFilter` 是同一份视觉（都渲染
 * `PlatformFilter/rail.tsx` 的 `PlatformFilterRail`）：
 * 46px 原生 app icon、悬停弹簧放大 + 邻居让位、选中白色外环、**没有「全部」按钮**。
 * 区别只在语义：
 *
 * | | `PlatformFilter`（首页 / 专辑页） | `PlatformFilterBar`（本组件） |
 * | --- | --- | --- |
 * | 平台集合 | 账号侧 wy / tx / kg，按登录态画灰 | 调用方给什么铺什么（通常四家） |
 * | 选择 | 单选，`value` + `onChange` | 单选，`selected` + `onChange` |
 * | 「全部」 | 没有（状态层只有中间态 `all`） | 没有 |
 *
 * ## 关于「全部」
 *
 * 排行榜 / 歌单漫游原来就是「四家单选分页」，本来没有「全部」，所以改成图标条后
 * 语义不变（默认选中第一个平台 = `wy`，与改造前一致）。
 *
 * 搜索页原来是**多选**（勾选框，默认全选），2026-11-19 用户要求与首页一致改成
 * **单选**：没有「全部」，每次只显示当前那一家（默认落第一个已登录平台，见
 * `search-view/store/search-platform.ts`）。原来那个 `multiple` 开关因此删掉 ——
 * 只剩单选一种语义，少一个分支就少一种「两处行为不一致」的可能。
 *
 * ## 白名单
 *
 * 只渲染 `nativeLogos.ts` 里有原生图标的平台 —— 没有图标的 key 会被跳过，
 * 绝不拿别的平台的图标顶替（`mg` / `bilibili` 这类没有素材的平台因此不会出现）。
 */

import { useMemo } from "react";

import { getNativePlatformLogo } from "../PlatformIcon/nativeLogos";
import { PlatformFilterRail } from "../PlatformFilter/rail";
import "./index.scss";

/** 平台筛选条属性 */
export interface IPlatformFilterBarProps {
    /** 要渲染的平台 key（顺序 = 渲染顺序） */
    platforms: readonly string[];
    /** 当前选中的平台（单选：0 项 = 还没落值，1 项 = 选中） */
    selected: readonly string[];
    /** 点击某个平台（点已选中的平台是空操作，调用方不必自己去重） */
    onChange: (platform: string) => void;
    /** 无障碍分组名（`aria-label`） */
    ariaLabel: string;
    /** 外层附加类名 */
    className?: string;
}

/**
 * 平台筛选条。
 *
 * @param props 组件属性
 * @returns 图标行
 */
export default function PlatformFilterBar(props: IPlatformFilterBarProps) {
    const { platforms, selected, onChange, ariaLabel, className } = props;

    /** 选中的平台集合（数组 → Set：每个图标都要查一次） */
    const picked = useMemo(() => new Set(selected), [selected]);

    /**
     * 渲染用的图标表：按 `platforms` 的顺序查原生图标，跳过没有素材的平台。
     *
     * 用 `useMemo` 是因为 `PlatformFilterRail` 的 `logos` 会参与每个图标的渲染，
     * 每次渲染新建数组会让 `map` 内部全部重算（虽然 React 结果一样，但没必要）。
     */
    const logos = useMemo(
        () =>
            platforms
                .map((platform) => getNativePlatformLogo(platform))
                .filter((logo): logo is NonNullable<typeof logo> => logo !== undefined),
        [platforms],
    );

    return (
        <PlatformFilterRail
            className={`platform-filter-bar ${className ?? ""}`.trim()}
            ariaLabel={ariaLabel}
            logos={logos}
            isSelected={(platform) => picked.has(platform)}
            onSelect={(platform) => {
                /* 单选：点已选中的平台是空操作（与改造前的 tab 一致，不重新取数） */
                if (picked.has(platform)) {
                    return;
                }
                onChange(platform);
            }}
        />
    );
}