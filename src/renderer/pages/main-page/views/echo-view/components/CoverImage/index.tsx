/**
 * @file echo-view/components/CoverImage/index.tsx
 * @description 回响里的封面图：有地址就出图，没地址或加载失败就落到主题化占位图。
 *
 * 为什么不在各处直接写 `<img>`：
 * - 本地歌曲 / 平台图挂掉时 `<img>` 会留下一个裂图图标，比没有图更难看；
 * - 占位图必须跟着主题色走（用户可自定义主题色），只能由 `DefaultCover` 现场绘制。
 */

import { useEffect, useState } from "react";
import DefaultCover, { type DefaultCoverVariant } from "@/renderer/components/DefaultCover";
import { toCoverUrl } from "../../utils/cover";

interface ICoverImageProps {
    /** 封面地址（`file://` / `http(s)://` 均支持） */
    artwork?: string;
    /**
     * 次选地址：主图缺失或加载失败时再试一次。
     *
     * 歌手卡用它实现「歌手照片 → 歌曲封面」的两级回退：
     * 平台头像常被防盗链挡住，挡掉之后不该直接掉到占位图。
     */
    fallbackArtwork?: string;
    /** 占位图类型 */
    variant?: DefaultCoverVariant;
    /** 追加类名（尺寸、定位由调用方决定） */
    className?: string;
    /** img 的 alt（装饰性封面传空串） */
    alt?: string;
}

/**
 * 封面图 / 占位图。
 *
 * @param props 属性
 */
export default function CoverImage(props: ICoverImageProps) {
    const { artwork, fallbackArtwork, variant = "song", className, alt = "" } = props;
    const [failed, setFailed] = useState(false);
    const [fallbackFailed, setFallbackFailed] = useState(false);

    useEffect(() => {
        setFailed(false);
        setFallbackFailed(false);
    }, [artwork, fallbackArtwork]);

    const url = toCoverUrl(artwork);
    if (url && !failed) {
        return (
            <img
                className={className}
                src={url}
                alt={alt}
                loading="lazy"
                draggable={false}
                onError={() => setFailed(true)}
            />
        );
    }

    const fallbackUrl = toCoverUrl(fallbackArtwork);
    if (fallbackUrl && !fallbackFailed) {
        return (
            <img
                className={className}
                src={fallbackUrl}
                alt={alt}
                loading="lazy"
                draggable={false}
                onError={() => setFallbackFailed(true)}
            />
        );
    }

    return <DefaultCover variant={variant} className={className} />;
}
