/**
 * @file artist-view/components/Tabs/index.tsx
 * @description
 * 下划线式页签（**不是胶囊**）。平台页签与分区页签共用这一个组件，只差一个 `stretch`。
 *
 * ## 为什么不做胶囊
 *
 * 用户明确说过胶囊导航已经被用滥了，并且要求「顶部页签整体宽度和内容页宽度一致，
 * 搜到几个平台就均分整个宽度」。所以这里是一条通栏的 1px 分隔线 + 选中项
 * 底部 2px 主题色条，视觉语言与 `MusicDetail` / 歌单页的 tab 一致。
 *
 * ## 两个形状，一套样式
 *
 * - `stretch`（平台页签）：每项 `flex: 1`，任意数量的平台都恰好铺满整条内容宽度；
 * - 不 stretch（分区页签）：按内容宽度左对齐，三个分区挨在一起。
 */

import "./index.scss";

/** 一个页签 */
export interface ITabItem {
    /** 稳定的 key（平台 key / 分区 key） */
    key: string;
    /** 展示文案 */
    label: string;
}

interface ITabsProps {
    /** 页签项（空数组时整块不渲染） */
    items: readonly ITabItem[];
    /** 当前选中项 */
    active: string;
    /** 点击回调（只会在真的换项时触发） */
    onChange: (key: string) => void;
    /** 是否均分整宽（平台页签 `true` / 分区页签 `false`） */
    stretch?: boolean;
    /** 无障碍名（`role="tablist"` 的 aria-label） */
    ariaLabel: string;
}

/**
 * 页签条。
 *
 * @param props 页签属性
 * @returns 页签条（没有项时返回 `null`）
 */
export default function Tabs(props: ITabsProps) {
    const { items, active, onChange, stretch = false, ariaLabel } = props;

    if (items.length === 0) {
        return null;
    }

    return (
        <div
            className="artist-view--tabs"
            role="tablist"
            aria-label={ariaLabel}
            data-stretch={stretch ? "true" : "false"}
        >
            {items.map((item) => (
                <button
                    key={item.key}
                    type="button"
                    role="tab"
                    aria-selected={item.key === active}
                    data-active={item.key === active ? "true" : "false"}
                    className="artist-view--tab"
                    onClick={() => {
                        // 点当前项不做任何事：避免多余的重新渲染和数据请求
                        if (item.key !== active) {
                            onChange(item.key);
                        }
                    }}
                >
                    {item.label}
                </button>
            ))}
        </div>
    );
}
