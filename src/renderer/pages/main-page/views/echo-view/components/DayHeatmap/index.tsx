/**
 * @file echo-view/components/DayHeatmap/index.tsx
 * @description 听歌日历热力（纯 SVG，T45；**不引图表库**）。
 *
 * 以 `generatedAt` 为终点往前铺 13 周（91 天），每格一天，透明度映射当天播放次数。
 * 右侧补一条「少 → 多」的图例，避免看的人把深浅理解为随机装饰。
 */
interface IDayHeatmapProps {
    /** "yyyy-MM-dd" → 次数 */
    heatmap: Record<string, number>;
    /** 终点时间（通常用报告 generatedAt） */
    until: number;
}

/** 每格边长与间距 */
const CELL = 13;
const GAP = 4;
/** 13 周 × 7 天 */
const WEEKS = 13;
const DAYS = WEEKS * 7;
/** 左侧星期标签占用的宽度 */
const LABEL_WIDTH = 18;
const WIDTH = LABEL_WIDTH + WEEKS * (CELL + GAP);
const HEIGHT = 7 * (CELL + GAP) + 4;

/** 只标周一 / 周三 / 周五，避免标签把图挤满 */
const WEEK_LABELS: Record<number, string> = { 0: "一", 2: "三", 4: "五", 6: "日" };

/**
 * 日期 → `yyyy-MM-dd`（本地时区）。
 *
 * @param date 日期
 * @returns 键
 */
function toKey(date: Date): string {
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * 日历热力。
 *
 * @param props 属性
 */
export default function DayHeatmap(props: IDayHeatmapProps) {
    const { heatmap, until } = props;
    const counts = Array.from({ length: DAYS }, (_unused, index) => {
        const date = new Date(until);
        date.setHours(0, 0, 0, 0);
        date.setDate(date.getDate() - (DAYS - 1 - index));
        return { key: toKey(date), count: heatmap[toKey(date)] ?? 0 };
    });
    const max = Math.max(1, ...counts.map((item) => item.count));

    return (
        <div className="echo-chart echo-chart--calendar">
            <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="img" aria-label="听歌日历热力">
                {Object.entries(WEEK_LABELS).map(([weekday, label]) => (
                    <text
                        key={weekday}
                        x={0}
                        y={Number(weekday) * (CELL + GAP) + CELL - 2}
                        className="echo-chart__tick"
                    >
                        {label}
                    </text>
                ))}
                {counts.map((item, index) => {
                    const week = Math.floor(index / 7);
                    const weekday = index % 7;
                    // 0 次也留一格极淡的底，让「没听歌的日子」是可见的事实而不是空洞
                    const intensity = item.count === 0 ? 0.07 : 0.22 + (item.count / max) * 0.78;
                    return (
                        <rect
                            key={item.key}
                            x={LABEL_WIDTH + week * (CELL + GAP)}
                            y={weekday * (CELL + GAP)}
                            width={CELL}
                            height={CELL}
                            rx={3.5}
                            className="echo-chart__cell"
                            style={{ opacity: intensity }}
                        >
                            <title>{`${item.key}：${item.count} 次`}</title>
                        </rect>
                    );
                })}
            </svg>
            <div className="echo-chart__legend" aria-hidden="true">
                <span>少</span>
                <i data-level="0" />
                <i data-level="1" />
                <i data-level="2" />
                <i data-level="3" />
                <span>多</span>
            </div>
        </div>
    );
}
