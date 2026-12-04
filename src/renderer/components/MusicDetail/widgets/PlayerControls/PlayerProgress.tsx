import { useCallback, useRef, useState } from "react";
import trackPlayer from "@renderer/core/track-player";
import { useProgress } from "@renderer/core/track-player/hooks";
import "./index.scss";

/**
 * 把秒数格式化成 mm:ss。
 *
 * @param seconds 秒（可为小数）
 * @returns 形如 03:24
 */
function formatTime(seconds: number): string {
    if (!isFinite(seconds) || seconds < 0) {
        return "00:00";
    }
    const total = Math.floor(seconds);
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * 播放页的进度条（对齐 QQ音乐）
 *
 * 只在中间区域占一小段，不横跨整窗；左右两侧分别是已播放和剩余时间。
 * 拖动时先本地预览，松手才真正 seek，避免拖动过程中反复请求。
 */
export default function PlayerProgress() {
    const { currentTime, duration } = useProgress();

    /** 拖动中的预览比例（0-1）；null 表示没在拖 */
    const [dragPercent, setDragPercent] = useState<number | null>(null);
    const barRef = useRef<HTMLDivElement>(null);

    const safeDuration = isFinite(duration) && duration > 0 ? duration : 0;
    const played = dragPercent !== null ? dragPercent * safeDuration : currentTime;
    const percent = safeDuration > 0 ? Math.min(1, Math.max(0, played / safeDuration)) : 0;

    /** 按鼠标位置算比例 */
    const percentFromEvent = useCallback((clientX: number) => {
        const rect = barRef.current?.getBoundingClientRect();
        if (!rect || rect.width === 0) {
            return 0;
        }
        return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    }, []);

    const onMouseDown = (event: React.MouseEvent) => {
        if (!safeDuration) {
            return;
        }
        setDragPercent(percentFromEvent(event.clientX));

        const onMove = (e: MouseEvent) => {
            setDragPercent(percentFromEvent(e.clientX));
        };
        const onUp = (e: MouseEvent) => {
            const ratio = percentFromEvent(e.clientX);
            // seekTo 收的是「秒」
            trackPlayer.seekTo(ratio * safeDuration);
            setDragPercent(null);
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("mouseup", onUp);
        };

        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
    };

    return (
        <div className="player-progress">
            <span className="player-progress--time">{formatTime(played)}</span>
            <div
                className="player-progress--track"
                ref={barRef}
                onMouseDown={onMouseDown}
            >
                <div
                    className="player-progress--fill"
                    style={{ width: `${percent * 100}%` }}
                />
                <div
                    className="player-progress--thumb"
                    style={{ left: `${percent * 100}%` }}
                />
            </div>
            <span className="player-progress--time">
                {safeDuration ? `-${formatTime(safeDuration - played)}` : "--:--"}
            </span>
        </div>
    );
}
