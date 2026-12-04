import type { CSSProperties, MouseEvent } from "react";
import "./index.scss";

/**
 * 音质徽标（胶囊）。
 *
 * ## 为什么要有这个组件
 * 「音质」在三个地方出现：播放页档位切换、播放条胶囊、歌曲列表的音质列。
 * 抽之前是两份 JSX + 一份新的会变成第三份，最容易被复制错的是
 * **颜色/描边必须来自档位**（`color` + `borderColor` 同时设置）——
 * 只设文字色的话胶囊会退化成「彩色文字」，看着就不是一个体系。
 *
 * 所以这里只做一件窄事：把「档位名 + 档位色」渲染成同一颗胶囊。
 * 几何形状由 `index.scss` 的 `.quality-badge` 统一定义，
 * 调用方既有的类名（`.quality-tag` / `.pc-quality`）继续挂在同一个元素上，
 * 各自页面里的定位与交互样式**一行不动**，因此视觉零变化。
 *
 * ## 为什么区分 `span` / `button`
 * - 播放页那颗原本就是 `<button>`：换成 `span` 会丢掉键盘可达性（Tab 能聚焦）；
 * - 播放条那颗原本就是 `<span>` 且带 onClick：换成 `button` 会吃到浏览器/全局
 *   的按钮重置样式（`background` / `border` / `font`），播放条会变样；
 * - 列表里是纯展示，既不可点也不需要焦点。
 *
 * 元素类型由调用方决定，而不是这里按「有没有 onClick」猜。
 */
export interface IQualityBadgeProps {
    /** 徽标文案（档位名，如「无损」「Hi-Res」） */
    label: string;
    /** 档位色：同时作为文字色与描边色 */
    color: string;
    /** 悬浮说明（实测参数 / 取值来源） */
    title?: string;
    /**
     * 渲染成什么元素
     * - `span`（默认）：列表展示、播放条胶囊
     * - `button`：播放页档位切换（保留原本的按钮语义）
     */
    as?: "span" | "button";
    /** 调用方既有的类名（保持原页面的样式落到同一个元素上） */
    className?: string;
    /** 点击回调；不传即为纯展示 */
    onClick?: (event: MouseEvent<HTMLElement>) => void;
}

/**
 * 渲染一颗音质胶囊。
 *
 * @param props 档位名、档位色、可选的元素类型与点击回调
 * @returns 音质胶囊元素
 */
export default function QualityBadge(props: IQualityBadgeProps) {
    const { label, color, title, as = "span", className, onClick } = props;

    /** 颜色与描边必须同时给，只给文字色会退化成「彩色文字」而不是胶囊 */
    const style: CSSProperties = { color, borderColor: color };
    const badgeClassName = className ? `quality-badge ${className}` : "quality-badge";

    if (as === "button") {
        return (
            <button
                type="button"
                className={badgeClassName}
                style={style}
                title={title}
                onClick={onClick}
            >
                {label}
            </button>
        );
    }

    return (
        <span className={badgeClassName} style={style} title={title} onClick={onClick}>
            {label}
        </span>
    );
}
