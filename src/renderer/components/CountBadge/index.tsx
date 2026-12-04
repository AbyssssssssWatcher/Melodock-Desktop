/**
 * @file renderer/components/CountBadge/index.tsx
 * @description
 * 图标右上角的数字角标（用户给的参考图：数字叠在图标右上角，无底色，白字）。
 *
 * ## 只有文案，没有逻辑
 *
 * 「要不要显示、显示成什么」由调用方决定：
 * - 评论数：`formatBadgeCount(count)`（`123456 → 12w+`，100 万以上封顶 `99w+`）
 * - 收藏数：`parseCountText(favoriteText)` → `formatBadgeCount(...)`（平台给的是
 *   `"5700w+"` 这种字符串，要先还原成数字才能封顶）
 *
 * 组件本身拿 `text` 空值就返回 `null` —— 不占位、不渲染 `0`。
 *
 * ## 父级必须是 `position: relative`
 *
 * 角标是绝对定位的，贴着图标右上角并**向图标外沿压出几像素**（参考图里数字
 * 有一点压住图标边）。调用方负责给按钮 / 图标容器加 `position: relative`，
 * 并且**不能**给容器加 `overflow: hidden`（会把外溢的角标裁掉）。
 */
import "./index.scss";

export interface ICountBadgeProps {
    /** 已经算好的文案（`formatBadgeCount` / `parseCountText` 的结果） */
    text?: string | null;
    /** 额外类名（调用方要单独微调位置时用） */
    className?: string;
}

export default function CountBadge(props: ICountBadgeProps): JSX.Element | null {
    const { text, className } = props;

    // 没有数字就整块不渲染：不留空位、不显示 0
    if (!text) {
        return null;
    }

    return <span className={className ? `count-badge ${className}` : "count-badge"}>
        {text}
    </span>;
}
