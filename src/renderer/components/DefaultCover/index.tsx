/**
 * @file renderer/components/DefaultCover/index.tsx
 * @description 缺封面时的占位图：**代码实时绘制**，颜色全部取自主题 CSS 变量。
 *
 * ## 为什么不用 png / jpg
 * 内置图片是死色（旧的黄底唱片图在白蓝主题里非常突兀），而且主题色可以由用户
 * 自定义，任何静态图都不可能跟上。这里用 SVG + `var(--primaryColor)` 等变量，
 * 主题切换、深浅模式、用户自选色都会**即时**生效，不需要重新出图。
 *
 * ## 图形
 * - `song`  ：黑胶唱片 + 音符（歌曲封面）
 * - `album` ：唱片 + 双层中心环（专辑封面）
 * - `artist`：人像剪影（歌手头像）
 * - `sheet` ：叠放的两张卡片（歌单封面）
 */

import "./index.scss";

/** 占位图类型 */
export type DefaultCoverVariant = "song" | "album" | "artist" | "sheet";

interface IDefaultCoverProps {
    /** 图形类型（默认歌曲） */
    variant?: DefaultCoverVariant;
    /** 外层追加类名（尺寸、圆角由调用方决定） */
    className?: string;
}

/** 唱片 + 中心标签 */
function DiscGlyph(props: { withNote: boolean }) {
    const { withNote } = props;
    return (
        <g>
            <circle className="default-cover__disc" cx="50" cy="50" r="31" />
            <circle className="default-cover__groove" cx="50" cy="50" r="26.5" />
            <circle className="default-cover__groove" cx="50" cy="50" r="22.5" />
            <circle className="default-cover__groove" cx="50" cy="50" r="18.5" />
            <circle className="default-cover__gloss" cx="50" cy="50" r="31" />
            <circle className="default-cover__label" cx="50" cy="50" r="10.5" />
            {withNote ? (
                <g className="default-cover__note">
                    <ellipse cx="47" cy="54.6" rx="3.4" ry="2.6" transform="rotate(-18 47 54.6)" />
                    <rect x="49.4" y="43.4" width="1.5" height="11.2" rx="0.75" />
                    <path d="M50.9 43.6c2.4 0.5 4 1.6 4.3 3.6" />
                </g>
            ) : (
                <>
                    <circle className="default-cover__label-inner" cx="50" cy="50" r="6.2" />
                    <circle className="default-cover__hole" cx="50" cy="50" r="1.7" />
                </>
            )}
        </g>
    );
}

/** 人像剪影 */
function ArtistGlyph() {
    return (
        <g>
            <circle className="default-cover__halo" cx="50" cy="50" r="30" />
            <circle className="default-cover__figure" cx="50" cy="41" r="10.5" />
            <path
                className="default-cover__figure"
                d="M50 55c-11.4 0-19.2 7.6-20.8 17.6a30 30 0 0 0 41.6 0C69.2 62.6 61.4 55 50 55Z"
            />
        </g>
    );
}

/** 叠放卡片 */
function SheetGlyph() {
    return (
        <g>
            <rect className="default-cover__card default-cover__card--back" x="24" y="27" width="46" height="46" rx="9" />
            <rect className="default-cover__card" x="30" y="33" width="46" height="46" rx="9" />
            <rect className="default-cover__bar" x="38" y="44" width="22" height="3.2" rx="1.6" />
            <rect className="default-cover__bar" x="38" y="52" width="30" height="3.2" rx="1.6" />
            <circle className="default-cover__dot" cx="65" cy="66" r="5" />
            <path className="default-cover__play" d="M63.4 63.6 67.4 66l-4 2.4Z" />
        </g>
    );
}

/**
 * 默认封面。
 *
 * @param props 属性
 */
export default function DefaultCover(props: IDefaultCoverProps) {
    const { variant = "song", className } = props;
    return (
        <div
            className={className ? `default-cover ${className}` : "default-cover"}
            data-variant={variant}
            aria-hidden="true"
        >
            <svg
                className="default-cover__art"
                viewBox="0 0 100 100"
                preserveAspectRatio="xMidYMid slice"
                role="presentation"
            >
                {variant === "artist" ? <ArtistGlyph /> : null}
                {variant === "sheet" ? <SheetGlyph /> : null}
                {variant === "song" ? <DiscGlyph withNote /> : null}
                {variant === "album" ? <DiscGlyph withNote={false} /> : null}
            </svg>
        </div>
    );
}
