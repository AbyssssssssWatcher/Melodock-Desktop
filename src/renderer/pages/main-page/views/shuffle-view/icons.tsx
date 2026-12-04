/**
 * @file pages/main-page/views/shuffle-view/icons.tsx
 * @description
 * 刷歌页需要、但项目 `src/assets/icons` 里**没有**的三个图标（内联手写）。
 *
 * 为什么不往 `assets/icons` 里加文件：那套图标是 `SvgAsset` 通过
 * `require("@/assets/icons/<name>.svg")` 动态加载的，加一个文件就要同步改
 * `SvgAssetIconNames` 联合类型，而这几个图标只服务于刷歌页 ——
 * 放在本目录用组件写，既不污染全局图标表，也不会提升 webpack 的动态 require 上下文。
 *
 * 线条宽度统一 1.6，和现有 heroicons 风格（1.5）基本一致，视觉上不打架。
 */

/** 图标公共 props */
interface IIconProps {
    /** 尺寸（px），默认 20 */
    size?: number;
}

/**
 * 房子（返回首页）。
 *
 * @param props 尺寸
 */
export function HomeIcon(props: IIconProps) {
    const size = props.size ?? 20;
    return (
        <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.6}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d="M3.5 10.4 12 3.6l8.5 6.8" />
            <path d="M5.9 9.5v9.1a1 1 0 0 0 1 1h3.2v-4.4h3.8v4.4h3.2a1 1 0 0 0 1-1V9.5" />
        </svg>
    );
}

/**
 * 汉堡菜单（右上角「菜单」）。
 *
 * @param props 尺寸
 */
export function MenuIcon(props: IIconProps) {
    const size = props.size ?? 20;
    return (
        <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.8}
            strokeLinecap="round"
            aria-hidden="true"
        >
            <path d="M4 7h16" />
            <path d="M4 12h16" />
            <path d="M4 17h16" />
        </svg>
    );
}

/**
 * 「不喜欢」：心形 + 一条斜线。
 *
 * 为什么不复用 `heart-outline` 再叠一条 CSS 斜线：斜线要跟着图标缩放、
 * 还要在 hover 变色时保持对齐，两个元素拼出来在不同尺寸下会错位。
 * 直接画在一个 SVG 里，尺寸变、颜色变都对得上。
 *
 * @param props 尺寸
 */
export function DislikeIcon(props: IIconProps) {
    const size = props.size ?? 20;
    return (
        <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.6}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
        >
            <path d="M20.5 8.4c0-2.3-1.9-4.2-4.2-4.2-1.7 0-3.2 1-3.9 2.5-.7-1.5-2.2-2.5-3.9-2.5-2.3 0-4.2 1.9-4.2 4.2 0 6.4 8.1 11.1 8.1 11.1s8.1-4.7 8.1-11.1z" />
            <path d="M3.4 3.4 20.6 20.6" />
        </svg>
    );
}
