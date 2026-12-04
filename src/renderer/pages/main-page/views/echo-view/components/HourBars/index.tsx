/**
 * @file echo-view/components/HourBars/index.tsx
 * @description 24 小时听歌分布（纯 SVG，T45；**不引图表库**）。
 *
 * 峰值柱用实心品牌色，其余柱降透明度 —— 一眼能看出「你最常在几点听歌」。
 * 柱子入场做一次自下而上的生长动画（只跑一次，不做循环）。
 */
interface IHourBarsProps {
    /** 长度 24 的计数 */
    histogram: number[];
}

/** 视图尺寸 */
const WIDTH = 640;
const HEIGHT = 150;
const BAR_GAP = 4;
/** 底部刻度占用的高度 */
const AXIS_HEIGHT = 18;

/**
 * 24 根柱。
 *
 * @param props 属性
 */
export default function HourBars(props: IHourBarsProps) {
    const data = props.histogram.length === 24 ? props.histogram : new Array(24).fill(0);
    const max = Math.max(1, ...data);
    const peakHour = data.indexOf(Math.max(...data));
    const slot = WIDTH / 24;
    const barWidth = slot - BAR_GAP;
    const chartHeight = HEIGHT - AXIS_HEIGHT;

    return (
        <div className="echo-chart echo-chart--hours">
            <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} role="img" aria-label="24 小时听歌分布">
                {/* 两条基准线：一半高度与峰值，给柱子一个可读的尺度 */}
                <line
                    x1={0}
                    x2={WIDTH}
                    y1={chartHeight / 2}
                    y2={chartHeight / 2}
                    className="echo-chart__grid"
                />
                {data.map((count, hour) => {
                    const height = count === 0 ? 2 : Math.max(4, (count / max) * (chartHeight - 8));
                    return (
                        <g key={hour}>
                            <rect
                                x={hour * slot + BAR_GAP / 2}
                                y={chartHeight - height}
                                width={barWidth}
                                height={height}
                                rx={3}
                                className="echo-chart__bar"
                                data-peak={hour === peakHour && count > 0}
                                data-dim={count === 0}
                                style={{ animationDelay: `${hour * 18}ms` }}
                            >
                                <title>{`${hour} 点：${count} 次`}</title>
                            </rect>
                        </g>
                    );
                })}
                {[0, 6, 12, 18].map((hour) => (
                    <text
                        key={hour}
                        x={hour * slot + slot / 2}
                        y={HEIGHT - 4}
                        textAnchor="middle"
                        className="echo-chart__tick"
                    >
                        {hour} 点
                    </text>
                ))}
                <text x={WIDTH - slot / 2} y={HEIGHT - 4} textAnchor="middle" className="echo-chart__tick">
                    23 点
                </text>
            </svg>
        </div>
    );
}
