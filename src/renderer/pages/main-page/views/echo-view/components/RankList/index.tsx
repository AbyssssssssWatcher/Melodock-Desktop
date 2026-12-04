/**
 * @file echo-view/components/RankList/index.tsx
 * @description 回响里的排行榜（T45）：序号 + 封面 + 主标题 + 副标题 + 右侧次数。
 *
 * 数据全部来自本地报告，不触发任何请求（封面图除外）。
 */
import CoverImage from "../CoverImage";

/** 一行榜单数据 */
export interface IRankListItem {
    /** 唯一键 */
    key: string;
    /** 主标题（歌名 / 歌手名） */
    title: string;
    /** 副标题（歌手 / 说明） */
    subtitle?: string;
    /** 右侧数字文案（"4 次"） */
    meta: string;
    /** 右侧数字下方的补充（"占 3%"） */
    metaSub?: string;
    /** 封面地址（本地 / 在线均可） */
    artwork?: string;
    /** 点击这一行（回响页用来播放该曲） */
    onClick?: () => void;
}

interface IRankListProps {
    items: IRankListItem[];
    /** 分栏数（宽屏下两列更紧凑） */
    columns?: 1 | 2;
    /** 空态文案 */
    emptyText?: string;
    /**
     * 第一条的名次（默认 1）。
     *
     * TOP 10 榜单只列 4–10 名时要传 4：左侧舞台已经占用了 1–3，
     * 这里再显示一遍既重复又会被误读成「第 1 名」。
     */
    startIndex?: number;
}

/** 名次 → 展示文案 */
const MEDAL = ["1", "2", "3"];

/**
 * 排行榜。
 *
 * @param props 属性
 */
export default function RankList(props: IRankListProps) {
    const { items, columns = 1, emptyText = "—", startIndex = 1 } = props;

    if (items.length === 0) {
        return <div className="echo-rank__empty">{emptyText}</div>;
    }

    return (
        <ol className="echo-rank" data-columns={columns}>
            {items.map((item, index) => {
                // 前三名才用强调色；从 4 名起一律普通数字
                const medal = startIndex === 1 ? MEDAL[index] : undefined;
                const rank = startIndex + index;
                return (
                    <li
                        className="echo-rank__row"
                        key={item.key}
                        data-clickable={item.onClick ? "true" : "false"}
                        onClick={item.onClick}
                    >
                        <span className="echo-rank__index" data-medal={medal ? "true" : "false"}>
                            {medal ?? rank}
                        </span>
                        <span className="echo-rank__cover">
                            <CoverImage artwork={item.artwork} variant="song" />
                        </span>
                        <span className="echo-rank__text">
                            <span className="echo-rank__title" title={item.title}>
                                {item.title}
                            </span>
                            {item.subtitle ? (
                                <span className="echo-rank__subtitle" title={item.subtitle}>
                                    {item.subtitle}
                                </span>
                            ) : null}
                        </span>
                        <span className="echo-rank__meta">
                            <span className="echo-rank__meta-main">{item.meta}</span>
                            {item.metaSub ? (
                                <span className="echo-rank__meta-sub">{item.metaSub}</span>
                            ) : null}
                        </span>
                    </li>
                );
            })}
        </ol>
    );
}
