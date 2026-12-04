import { useRef, useState } from "react";
import SvgAsset from "@/renderer/components/SvgAsset";
import trackPlayer from "@renderer/core/track-player";
import "./index.scss";

/**
 * 音量控件
 *
 * 一个喇叭图标 + 旁边一个小箭头：
 * 点喇叭 = 静音切换，点箭头 = 展开竖直滑条（避免误触）。
 * 滑条视觉和播放进度条一致：细轨道 + 主色填充 + 小圆点，只是竖向、更短。
 */
export default function PlayerVolume() {
    const [volume, setVolume] = useState<number>(() => {
        return (trackPlayer.volume ?? 1) * 100;
    });
    const [muted, setMuted] = useState(false);
    const [open, setOpen] = useState(false);
    const lastVolumeRef = useRef(volume);
    const trackRef = useRef<HTMLDivElement>(null);

    /** 设置音量（0-100） */
    const applyVolume = (next: number) => {
        const clamped = Math.max(0, Math.min(100, next));
        setVolume(clamped);
        trackPlayer.setVolume(clamped / 100);
        if (clamped > 0) {
            lastVolumeRef.current = clamped;
            setMuted(false);
        }
    };

    /** 按鼠标位置算音量：竖条从下往上 */
    const percentFromEvent = (clientY: number) => {
        const rect = trackRef.current?.getBoundingClientRect();
        if (!rect || rect.height === 0) {
            return 0;
        }
        return Math.max(0, Math.min(1, (rect.bottom - clientY) / rect.height)) * 100;
    };

    const onTrackDown = (event: React.MouseEvent) => {
        event.stopPropagation();
        applyVolume(percentFromEvent(event.clientY));

        const onMove = (e: MouseEvent) => applyVolume(percentFromEvent(e.clientY));
        const onUp = () => {
            window.removeEventListener("mousemove", onMove);
            window.removeEventListener("mouseup", onUp);
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
    };

    const displayVolume = muted ? 0 : volume;

    return (
        <div
            className="player-volume"
            onMouseEnter={() => setOpen(true)}
            onMouseLeave={() => setOpen(false)}
            onWheel={(event) => {
                // 鼠标停在音量上就能用滚轮微调
                event.preventDefault();
                applyVolume(volume + (event.deltaY < 0 ? 4 : -4));
                setOpen(true);
            }}
        >
            <button
                className="pc-btn"
                title={muted ? "取消静音" : "静音"}
                onClick={() => {
                    if (muted) {
                        applyVolume(lastVolumeRef.current || 60);
                    } else {
                        lastVolumeRef.current = volume;
                        setVolume(0);
                        trackPlayer.setVolume(0);
                        setMuted(true);
                    }
                }}
            >
                <SvgAsset
                    iconName={
                        muted || volume === 0 ? "speaker-x-mark" : "speaker-wave"
                    }
                />
            </button>

            {open ? (
                <>
                    <div className="player-volume--panel">
                        <div
                            className="player-volume--track"
                            ref={trackRef}
                            onMouseDown={onTrackDown}
                        >
                            <div
                                className="player-volume--fill"
                                style={{ height: `${displayVolume}%` }}
                            />
                            <div
                                className="player-volume--thumb"
                                style={{ bottom: `${displayVolume}%` }}
                            />
                        </div>
                    </div>
                </>
            ) : null}
        </div>
    );
}
