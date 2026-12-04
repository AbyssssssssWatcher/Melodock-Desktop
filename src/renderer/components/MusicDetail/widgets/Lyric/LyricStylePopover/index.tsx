import { useEffect, useRef, useState } from "react";
import AppConfig from "@shared/app-config/renderer";
import useAppConfig from "@/hooks/useAppConfig";
import { getSystemFonts, type ISystemFont } from "@shared/system-font/renderer";
import "./index.scss";

interface IProps {
    /** 关闭弹窗 */
    onClose: () => void;
}

/** 对齐方式 */
const ALIGN_OPTIONS: Array<{ value: "left" | "center" | "right"; label: string }> = [
    { value: "left", label: "左对齐" },
    { value: "center", label: "居中" },
    { value: "right", label: "右对齐" },
];

/**
 * 歌词外观设置（点歌词右下角的按钮弹出）
 *
 * 字号、行高用滑块；字体是「系统已安装字体」的下拉框，直接读注册表，
 * 不写死几个预设。
 */
export default function LyricStylePopover(props: IProps) {
    const { onClose } = props;

    const fontSize = useAppConfig("theme.lyricFontSize") as number;
    const fontFamily = useAppConfig("theme.lyricFontFamily") as string;
    const align = useAppConfig("theme.lyricAlign") as "left" | "center" | "right";
    const lineHeight = useAppConfig("theme.lyricLineHeight") as number;

    /** 系统字体列表 */
    const [fonts, setFonts] = useState<ISystemFont[]>([]);

    useEffect(() => {
        let cancelled = false;
        getSystemFonts().then((list) => {
            if (!cancelled) {
                setFonts(list);
            }
        });
        return () => {
            cancelled = true;
        };
    }, []);

    const ref = useRef<HTMLDivElement>(null);

    // 点外面关闭
    useEffect(() => {
        const handler = (event: MouseEvent) => {
            if (!ref.current?.contains(event.target as Node)) {
                onClose();
            }
        };
        const timer = setTimeout(() => {
            document.addEventListener("mousedown", handler);
        }, 0);
        return () => {
            clearTimeout(timer);
            document.removeEventListener("mousedown", handler);
        };
    }, [onClose]);

    return (
        <div className="lyric-style-popover" ref={ref}>
            <div className="lyric-style--section">
                <div className="lyric-style--head">
                    <span>字号</span>
                    <span className="lyric-style--value">
                        {Number(fontSize ?? 1.15).toFixed(2)}
                    </span>
                </div>
                <input
                    type="range"
                    className="lyric-style--slider"
                    min={0.9}
                    max={2.2}
                    step={0.05}
                    value={Number(fontSize ?? 1.15)}
                    onChange={(event) =>
                        AppConfig.setConfig({
                            "theme.lyricFontSize": Number(event.target.value),
                        })
                    }
                />
            </div>

            <div className="lyric-style--section">
                <div className="lyric-style--head">
                    <span>行高</span>
                    <span className="lyric-style--value">
                        {Number(lineHeight ?? 1.55).toFixed(2)}
                    </span>
                </div>
                <input
                    type="range"
                    className="lyric-style--slider"
                    min={1}
                    max={2.4}
                    step={0.05}
                    value={Number(lineHeight ?? 1.55)}
                    onChange={(event) =>
                        AppConfig.setConfig({
                            "theme.lyricLineHeight": Number(event.target.value),
                        })
                    }
                />
            </div>

            <div className="lyric-style--section">
                <div className="lyric-style--head">
                    <span>字体</span>
                </div>
                <select
                    className="lyric-style--select"
                    value={fontFamily ?? "system"}
                    onChange={(event) =>
                        AppConfig.setConfig({
                            "theme.lyricFontFamily": event.target.value,
                        })
                    }
                >
                    <option value="system">跟随系统</option>
                    {/* 支持中文的排前面，一眼就能挑到 */}
                    <optgroup label="中文字体">
                        {fonts
                            .filter((font) => font.cjk)
                            .map((font) => (
                                <option key={font.value} value={font.value}>
                                    {font.label}
                                </option>
                            ))}
                    </optgroup>
                    <optgroup label="其它字体">
                        {fonts
                            .filter((font) => !font.cjk)
                            .map((font) => (
                                <option key={font.value} value={font.value}>
                                    {font.label}
                                </option>
                            ))}
                    </optgroup>
                </select>
                {fonts.length === 0 ? (
                    <p className="lyric-style--hint">没读到系统字体</p>
                ) : null}
            </div>

            <div className="lyric-style--section">
                <div className="lyric-style--head">
                    <span>对齐</span>
                </div>
                <div className="lyric-style--chips">
                    {ALIGN_OPTIONS.map((item) => (
                        <button
                            key={item.value}
                            className="lyric-style--chip"
                            data-active={align === item.value}
                            onClick={() =>
                                AppConfig.setConfig({ "theme.lyricAlign": item.value })
                            }
                        >
                            {item.label}
                        </button>
                    ))}
                </div>
            </div>
        </div>
    );
}
