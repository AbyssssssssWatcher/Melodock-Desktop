/**
 * @file components/ArtistLink/index.tsx
 * @description
 * 可点击的歌手名。全站（歌曲列表 / 播放栏 / 详情面板 / 搜索页…）共用。
 *
 * ## 行为
 *
 * 点击 → 按 `tx → kw → wy` 优先级搜歌手 → 跳 `/main/artist/:platform/:id`。
 * 解析期间按钮进入 `data-loading`（禁用 + 转圈光标），避免连点打多轮请求。
 * 搜不到 → `data-failed` 红一下 + title 变成「未找到该歌手」，**不弹窗**。
 *
 * ## 为什么是按钮而不是 `<a>`
 *
 * 跳转目标是异步算出来的。用 `<a>` 得在跳转前拦 `preventDefault`，
 * 还会污染浏览器的链接状态栏；按钮语义更干净。
 *
 * ## 为什么强制 `type="button"`
 *
 * 这个组件会被塞进各种表单/可点击行里，默认 `type="submit"` 会触发表单提交。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "react-toastify";
import type { SheetPlatform } from "@shared/platform-adapter/main/types";
import { buildArtistPath, resolveArtist } from "@/renderer/core/artist";
import "./index.scss";

interface IArtistLinkProps {
    /** 歌手名（单个，不要传 `A / B`） */
    name?: string | null;
    /**
     * **当前这首歌的歌名** —— 只靠歌手名会认错人，这是必需的二次验证。
     *
     * 实测两例：`YOASOBI` 在 QQ 音乐被索引成 `YOASO BIRU`（点进去名字不对）；
     * 用户点 `TARA`（韩国组合 T-ara）落到另一个叫 `Tara` 的歌手。
     * 传了歌名后，会先用歌名查出这首歌真正归属的歌手名再跳转。
     * 拿不到歌名的场景（歌单页头）不传，行为退回单靠名字。
     */
    songTitle?: string | null;
    /** 额外 class，用于在列表里复刻原有的文本样式 */
    className?: string;
    /** 失败态持续时长（毫秒），默认 1200 */
    failedResetDelay?: number;
}

/** 失败态复位计时器句柄（组件销毁时清掉，避免 setState on unmounted） */
export default function ArtistLink(props: IArtistLinkProps) {
    const { name, songTitle, className, failedResetDelay = 1200 } = props;
    const navigate = useNavigate();
    const [loading, setLoading] = useState(false);
    const [failed, setFailed] = useState(false);
    const failedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    /** 卸载后不要再 setState */
    const aliveRef = useRef(true);

    useEffect(() => {
        aliveRef.current = true;
        return () => {
            aliveRef.current = false;
            if (failedTimer.current) {
                clearTimeout(failedTimer.current);
            }
        };
    }, []);

    const handleClick = useCallback(
        async (e: React.MouseEvent) => {
            // 阻止冒泡：列表行自己有点击行为（播放 / 选中），点歌手名不该顺带触发
            e.stopPropagation();
            e.preventDefault();

            const keyword = name?.trim();
            if (!keyword) {
                return;
            }

            setLoading(true);
            setFailed(false);
            try {
                // 传歌名 → 内部先用歌名反查权威歌手名，再跨平台按匹配质量挑
                const artist = await resolveArtist(keyword, songTitle?.trim() || undefined);
                if (!aliveRef.current) {
                    return;
                }
                if (!artist) {
                    setFailed(true);
                    // 只在**用户主动点了**的时候提示 —— 不会因为列表滚动而刷屏
                    toast.warn(`没有在 QQ 音乐 / 酷我 / 网易云找到歌手「${keyword}」`);
                    if (failedTimer.current) {
                        clearTimeout(failedTimer.current);
                    }
                    failedTimer.current = setTimeout(() => {
                        if (aliveRef.current) {
                            setFailed(false);
                        }
                    }, failedResetDelay);
                    return;
                }
                navigate(buildArtistPath(artist));
            } finally {
                if (aliveRef.current) {
                    setLoading(false);
                }
            }
        },
        [name, songTitle, navigate, failedResetDelay],
    );

    if (!name?.trim()) {
        return null;
    }

    return (
        <button
            type="button"
            className={`components--artist-link ${className ?? ""}`}
            data-loading={loading || undefined}
            data-failed={failed || undefined}
            title={failed ? `未找到歌手「${name}」` : `查看歌手：${name}`}
            onClick={handleClick}
        >
            {name}
        </button>
    );
}
