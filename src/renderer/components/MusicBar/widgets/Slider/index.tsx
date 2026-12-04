import { useEffect, useRef, useState } from "react";
import "./index.scss";
import trackPlayer from "@renderer/core/track-player";
import { useProgress } from "@renderer/core/track-player/hooks";
import { secondsToDuration } from "@/common/time-util";

/**
 * 播放进度条。
 *
 * 位置在**播放控件下方**，两端带「已播放 / 剩余」时间。
 * 之前压在播放条顶部、宽度铺满整窗、用 `window.innerWidth` 算点击位置 ——
 * 播放条缩短到内容列之后那种算法就不准了，所以改成按轨道自身的
 * `getBoundingClientRect()` 计算，拖到哪儿就是哪儿。
 */
export default function Slider() {
    const { currentTime, duration } = useProgress();
    const trackRef = useRef<HTMLDivElement>(null);
    /** 拖动中的临时比例（null = 没有在拖） */
    const [seekPercent, setSeekPercent] = useState<number | null>(null);
    const seekRef = useRef<number | null>(null);
    const draggingRef = useRef(false);

    const safeDuration = isFinite(duration) && duration > 0 ? duration : 0;
    const percent =
        seekPercent !== null
            ? seekPercent
            : safeDuration > 0
                ? Math.min(1, Math.max(0, currentTime / safeDuration))
                : 0;

    useEffect(() => {
        const ratioOf = (clientX: number): number => {
            const rect = trackRef.current?.getBoundingClientRect();
            if (!rect || rect.width <= 0) {
                return 0;
            }
            return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
        };

        const onMove = (event: MouseEvent): void => {
            if (!draggingRef.current) {
                return;
            }
            const ratio = ratioOf(event.clientX);
            seekRef.current = ratio;
            setSeekPercent(ratio);
        };
        const onUp = (): void => {
            if (!draggingRef.current) {
                return;
            }
            draggingRef.current = false;
            const ratio = seekRef.current;
            if (ratio !== null && safeDuration > 0) {
                trackPlayer.seekTo(safeDuration * ratio);
            }
            setSeekPercent(null);
            seekRef.current = null;
        };

        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
        return () => {
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("mouseup", onUp);
        };
    }, [safeDuration]);

    const elapsed = secondsToDuration(currentTime || 0);
    const remaining = `-${secondsToDuration(Math.max(0, safeDuration - (currentTime || 0)))}`;

    return (
        <div className="music-bar--progress">
            <span className="music-bar--time">{elapsed}</span>

            <div
                className="music-bar--slider"
                ref={trackRef}
                onMouseDown={(event) => {
                    if (safeDuration <= 0) {
                        return;
                    }
                    draggingRef.current = true;
                    const rect = event.currentTarget.getBoundingClientRect();
                    const ratio = Math.min(
                        1,
                        Math.max(0, (event.clientX - rect.left) / rect.width),
                    );
                    seekRef.current = ratio;
                    setSeekPercent(ratio);
                }}
            >
                <div className="bar"></div>
                <div className="active-bar" style={{ width: `${percent * 100}%` }}></div>
            </div>

            <span className="music-bar--time music-bar--time-right">{remaining}</span>
        </div>
    );
}
