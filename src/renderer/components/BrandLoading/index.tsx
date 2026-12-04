import { memo } from "react";
import type { CSSProperties } from "react";
import "./index.scss";

/**
 * 品牌加载动画：三个音符从左到右依次跳一下，无限循环。
 *
 * ## 为什么不用第三方动画库
 *
 * 只有一条 `translateY` 的 keyframes，纯 CSS 就够；引一个库等于给首屏多加几十 KB
 * 和一层 React 状态。动画的节奏、延迟、停顿全在 `index.scss` 里，改视觉不用碰组件。
 *
 * ## 为什么容器高度固定
 *
 * 音符上跳时 `translateY` 是负值，位移不参与布局；但容器高度必须是 `size`，
 * 否则把它塞进 `Loading` / `BottomLoadingState` 这类行内场景时，动画一跑容器
 * 就跟着抖一下（表现为「加载时整块内容上下跳」）。宽度由三个音符自己撑开
 * （`height: 100%` + `aspect-ratio: 1`），不需要写死。
 *
 * ## 无障碍
 *
 * `role="status"` + `aria-live="polite"`：读屏软件能念出 `label`（默认「加载中」）。
 * 只放图形不放文字时，视觉上是一段装饰动画，但语义上是「正在加载」。
 */

interface IBrandLoadingProps {
    /**
     * 单个音符的边长（px，也等于容器高度）。三个音符并排，整块宽度约 `size × 3.4`。
     *
     * @default 24
     */
    size?: number;
    /**
     * 读屏用的文案（不可见）。视觉上的文字请用 `text`。
     *
     * @default "加载中"
     */
    label?: string;
    /** 音符颜色；不传用主题主色（`--primaryColor`）。 */
    color?: string;
    /** 额外的类名（调用方要微调间距 / 对齐时用）。 */
    className?: string;
}

/** 一个八分音符（图形来自品牌 mark 的竖笔杆 + 符头，`viewBox` 24×24）。 */
const NOTE_PATH =
    "M9 18.75a2.75 2.75 0 1 1-5.5 0 2.75 2.75 0 0 1 5.5 0Zm0 0V5.5l9-1.9v3.2l-9 1.9M18 15.75a2.75 2.75 0 1 1-5.5 0 2.75 2.75 0 0 1 5.5 0Z";

/** 背景 / 前景都用 `currentColor`，颜色只由根节点的 `color` 决定。 */
const NOTE_SVG = (
    <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path
            d={NOTE_PATH}
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
        />
    </svg>
);

function BrandLoading(props: IBrandLoadingProps) {
    const { size = 24, label = "加载中", color, className } = props;

    /**
     * 尺寸走 CSS 变量：SCSS 里用它算高度、间距与音符宽度，
     * 组件只负责把 `size` 变成 `--brand-loading-size`。
     */
    const style = {
        "--brand-loading-size": `${size}px`,
        ...(color ? { color } : {}),
    } as CSSProperties;

    return (
        <span
            className={className ? `brand-loading ${className}` : "brand-loading"}
            style={style}
            role="status"
            aria-live="polite"
            aria-label={label}
        >
            <span className="brand-loading--note" aria-hidden="true">
                {NOTE_SVG}
            </span>
            <span className="brand-loading--note" aria-hidden="true">
                {NOTE_SVG}
            </span>
            <span className="brand-loading--note" aria-hidden="true">
                {NOTE_SVG}
            </span>
        </span>
    );
}

export default memo(BrandLoading);
