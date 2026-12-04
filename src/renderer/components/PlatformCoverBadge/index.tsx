/**
 * @file components/PlatformCoverBadge/index.tsx
 * @description
 * **封面右上角的平台来源角标**：20×20 圆角小方块 + 该平台的原生 app icon。
 *
 * ## 为什么需要它
 *
 * 多平台混排的卡片（首页「猜你喜欢」/「收藏歌单」/「私藏专辑」、搜索结果的
 * 专辑与歌单、歌单漫游墙）里，同一个名字可能来自 wy / tx / kg 三家。
 * 原来只有歌单卡在「作者」那一行放了一个 12px 的自绘小圆点，歌曲卡 / 专辑卡
 * 要么没有、要么只有一个看不出是谁家的彩色圆点。
 *
 * 现在统一挪到**封面右上角**（用户指定位置）：封面是卡片里最大的一块，
 * 角标固定在那里既醒目，也不会因为标题长度变化而漂移。
 *
 * ## 尺寸与可读性
 *
 * - 20×20、`border-radius: 6px`（固定 px 而不是相对值：角标尺寸恒定，不需要跟着放大）；
 * - 半透明黑底 `rgba(0,0,0,.45)` + 细白内描边 —— 浅色封面、深色封面、花封面都读得清；
 * - 图标本体只占中间 16px（外框 padding 2px），像一枚贴在封面上的小贴纸。
 *
 * ## 什么时候不渲染
 *
 * 只在**已知平台**（`nativeLogos.ts` 里登记了原生图标的平台）时渲染。
 * 本地音乐 / 未知平台 / 插件音源没有官方图标 → 返回 `null`，**不留空角标**。
 */

import { getPlatformLabel } from "../PlatformIcon";
import { getNativePlatformLogo } from "../PlatformIcon/nativeLogos";
import "./index.scss";

/** 角标属性 */
export interface IPlatformCoverBadgeProps {
    /** 来源平台 key（`wy` / `tx` / `kg` / `kw` / `qishui` …） */
    platform?: string;
    /** 外层附加类名（调用方通常用来覆盖定位） */
    className?: string;
}

/**
 * 封面平台角标。
 *
 * @param props 组件属性
 * @returns 角标元素；该平台没有原生图标时返回 `null`
 */
export default function PlatformCoverBadge(props: IPlatformCoverBadgeProps) {
    const { platform, className } = props;
    const logo = getNativePlatformLogo(platform);

    if (!logo) {
        return null;
    }

    const { Logo } = logo;

    return (
        <span
            className={`platform-cover-badge ${className ?? ""}`.trim()}
            data-platform={platform}
            /* 视觉标注而已：整块卡片才是按钮，读屏有标题，不需要重复朗读平台名 */
            aria-hidden="true"
            title={getPlatformLabel(platform, false)}
        >
            <Logo className="platform-cover-badge--logo" />
        </span>
    );
}