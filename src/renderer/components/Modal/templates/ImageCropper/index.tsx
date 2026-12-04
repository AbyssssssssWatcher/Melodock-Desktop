import { useCallback, useEffect, useRef, useState } from "react";
import Base from "../Base";
import { hideModal } from "../..";
import "./index.scss";

interface IProps {
    /** 原图地址（本地文件走 melodock-file:// 协议） */
    src: string;
    /** 输出图片的边长（正方形），默认 512 */
    outputSize?: number;
    /**
     * 取景形状，默认 `square`（歌单封面）。
     *
     * `circle` 用于**头像**：最终头像由 CSS `border-radius: 50%` 裁成圆，
     * 而预览框是方的，用户看不出四个角会被切掉。此时在框上叠一个内切圆
     * 取景环，圆内即「最终生效范围」，圆外压暗 —— 所见即所得。
     *
     * ⚠️ 导出仍是正方形图（与现有头像 CSS 圆形裁切天然一致），
     * 这里只做视觉指示，不改导出格式，避免动到 JPEG / 体积压缩链路。
     */
    shape?: "square" | "circle";
    /** 裁剪完成回调，参数是 dataURL */
    onDone?: (dataUrl: string) => void;
}

/** 预览框边长（CSS 像素） */
const FRAME = 280;
/** 最大放大倍数 */
const MAX_ZOOM = 4;

/**
 * 图片裁剪器（方形）。
 *
 * 用法：`showModal("ImageCropper", { src, onDone })`。
 * 交互：拖动平移、滚轮缩放；预览用 canvas 实时重绘，确定后按同一套
 * 变换在离屏 canvas 上以 `outputSize` 重绘并导出 dataURL。
 *
 * 为什么用 canvas 而不是 CSS transform：导出时要把"看到的那一块"
 * 精确还原成一张新图，canvas 的变换矩阵和绘制参数是同一套，
 * 不会出现预览和结果对不上的问题。
 */
export default function ImageCropper(props: IProps) {
    const { src, outputSize = 512, shape = "square", onDone } = props;
    const isCircle = shape === "circle";

    const canvasRef = useRef<HTMLCanvasElement>(null);
    const imgRef = useRef<HTMLImageElement | null>(null);
    /** 图片原始尺寸 */
    const naturalRef = useRef({ w: 1, h: 1 });
    const [ready, setReady] = useState(false);
    const [zoom, setZoom] = useState(1);
    const [offset, setOffset] = useState({ x: 0, y: 0 });
    const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);

    /** 图片以 cover 方式填满预览框时的缩放比 */
    const coverScale = useCallback(() => {
        const { w, h } = naturalRef.current;
        return Math.max(FRAME / w, FRAME / h);
    }, []);

    /** 把偏移量限制在"图片始终盖满框"的范围内 */
    const clampOffset = useCallback(
        (next: { x: number; y: number }, currentZoom: number) => {
            const { w, h } = naturalRef.current;
            const s = coverScale() * currentZoom;
            const maxX = Math.max(0, (w * s - FRAME) / 2);
            const maxY = Math.max(0, (h * s - FRAME) / 2);
            return {
                x: Math.min(maxX, Math.max(-maxX, next.x)),
                y: Math.min(maxY, Math.max(-maxY, next.y)),
            };
        },
        [coverScale],
    );

    // 载图
    useEffect(() => {
        const img = new Image();
        img.onload = () => {
            imgRef.current = img;
            naturalRef.current = { w: img.naturalWidth || 1, h: img.naturalHeight || 1 };
            setReady(true);
        };
        img.onerror = () => setReady(false);
        img.src = src;
    }, [src]);

    // 重绘画布
    useEffect(() => {
        const canvas = canvasRef.current;
        const img = imgRef.current;
        if (!canvas || !img || !ready) {
            return;
        }
        const dpr = window.devicePixelRatio || 1;
        canvas.width = FRAME * dpr;
        canvas.height = FRAME * dpr;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
            return;
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, FRAME, FRAME);

        const { w, h } = naturalRef.current;
        const s = coverScale() * zoom;
        const dw = w * s;
        const dh = h * s;
        ctx.drawImage(
            img,
            FRAME / 2 - dw / 2 + offset.x,
            FRAME / 2 - dh / 2 + offset.y,
            dw,
            dh,
        );
    }, [ready, zoom, offset, coverScale]);

    const onWheel = (event: React.WheelEvent) => {
        event.preventDefault();
        const next = Math.min(MAX_ZOOM, Math.max(1, zoom * (event.deltaY < 0 ? 1.08 : 0.92)));
        setZoom(next);
        setOffset((prev) => clampOffset(prev, next));
    };

    const onMouseDown = (event: React.MouseEvent) => {
        dragRef.current = {
            x: event.clientX,
            y: event.clientY,
            ox: offset.x,
            oy: offset.y,
        };
    };

    useEffect(() => {
        const move = (event: MouseEvent) => {
            const drag = dragRef.current;
            if (!drag) {
                return;
            }
            setOffset(
                clampOffset(
                    {
                        x: drag.ox + (event.clientX - drag.x),
                        y: drag.oy + (event.clientY - drag.y),
                    },
                    zoom,
                ),
            );
        };
        const up = () => {
            dragRef.current = null;
        };
        window.addEventListener("mousemove", move);
        window.addEventListener("mouseup", up);
        return () => {
            window.removeEventListener("mousemove", move);
            window.removeEventListener("mouseup", up);
        };
    }, [zoom, clampOffset]);

    /** 按当前变换导出 */
    const exportImage = () => {
        const img = imgRef.current;
        if (!img) {
            return "";
        }
        const canvas = document.createElement("canvas");
        canvas.width = outputSize;
        canvas.height = outputSize;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
            return "";
        }
        const k = outputSize / FRAME;
        const { w, h } = naturalRef.current;
        const s = coverScale() * zoom * k;
        const dw = w * s;
        const dh = h * s;
        ctx.fillStyle = "#000";
        ctx.fillRect(0, 0, outputSize, outputSize);
        ctx.drawImage(
            img,
            outputSize / 2 - dw / 2 + offset.x * k,
            outputSize / 2 - dh / 2 + offset.y * k,
            dw,
            dh,
        );
        return canvas.toDataURL("image/jpeg", 0.88);
    };

    return (
        <Base defaultClose>
            <div className="image-cropper">
                <div className="components--modal-base-header">
                    <span>{isCircle ? "裁剪头像" : "裁剪封面"}</span>
                </div>

                <div className="image-cropper--body">
                    <div
                        className="image-cropper--frame"
                        onWheel={onWheel}
                        onMouseDown={onMouseDown}
                    >
                        <canvas ref={canvasRef} style={{ width: FRAME, height: FRAME }}></canvas>
                        {ready ? null : <div className="image-cropper--loading">加载中…</div>}
                        {isCircle ? (
                            <div
                                className="image-cropper--circle-guide"
                                aria-hidden="true"
                            ></div>
                        ) : null}
                    </div>

                    <div className="image-cropper--zoom">
                        <span>缩放</span>
                        <input
                            type="range"
                            min={1}
                            max={MAX_ZOOM}
                            step={0.01}
                            value={zoom}
                            onChange={(e) => {
                                const next = Number(e.target.value);
                                setZoom(next);
                                setOffset((prev) => clampOffset(prev, next));
                            }}
                        ></input>
                        <span className="image-cropper--zoom-value">
                            {Math.round(zoom * 100)}%
                        </span>
                    </div>

                    <p className="image-cropper--hint">
                        {isCircle
                            ? "圆形区域内为最终头像，拖动图片调整位置，滚轮或滑杆缩放"
                            : "拖动图片调整位置，滚轮或滑杆缩放"}
                    </p>
                </div>

                <div className="image-cropper--footer">
                    <button type="button" className="image-cropper--btn" onClick={hideModal}>
                        取消
                    </button>
                    <button
                        type="button"
                        className="image-cropper--btn image-cropper--btn-primary"
                        disabled={!ready}
                        onClick={() => {
                            const dataUrl = exportImage();
                            if (dataUrl) {
                                onDone?.(dataUrl);
                            }
                            hideModal();
                        }}
                    >
                        确定
                    </button>
                </div>
            </div>
        </Base>
    );
}
