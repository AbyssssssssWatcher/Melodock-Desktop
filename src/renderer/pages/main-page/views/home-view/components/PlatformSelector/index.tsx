/**
 * @file home-view/components/PlatformSelector/index.tsx
 * @description
 * 首页「平台选择器容器」（取代原「回响」入口卡的位置）。
 *
 * ## 职责
 *
 * 卡片**中间**放一排平台图标（复用全站已有的 Dock 放大 / 切换涟漪视觉），
 * 用来切换下方内容区的数据来源：
 * - **MD**：本地内容（我的收藏 / 我的订阅 / 专辑）；
 * - **在线平台**（wy / tx / kg / qishui / bodian）：该平台的账号内容。
 *
 * ## 两态（需求 4 / 5）
 *
 * - **未登录任何平台**：不渲染任何图标，卡片正中间显示「登录在线平台」按钮，
 *   点击弹出平台登录框；此时下方内容区走 MD 本地数据。
 * - **已登录**：渲染 `MD 图标 + 已登录平台图标`（未登录的平台不出现）。
 *
 * ## 动画与内容解耦（需求 3）
 *
 * 图标条（`.platform-filter`）在鼠标悬停时会 **放大 + 上浮**，而它的放大是写
 * `width / height`（真实布局尺寸）。如果不做处理，图标长高会把整张卡撑高、
 * 下方内容跟着往上/往下抖。
 *
 * 这里把图标条放进一个 **固定高度的 stage**（`.home-platform-selector__stage`），
 * 图标条居中并允许溢出（`overflow: visible`）—— 放大/上浮只在这层里溢出，
 * stage 高度恒定，**下方内容不再随动画移动**。
 */

import { useMemo, useRef, type CSSProperties, type MouseEvent } from "react";
import brandLogoImg from "@/assets/imgs/logo.png";
import { showModal } from "@renderer/components/Modal";
import { getPlatformLabel } from "@renderer/components/PlatformIcon";
import {
    getNativePlatformLogo,
    type SvgComponent,
} from "@renderer/components/PlatformIcon/nativeLogos";
import { SwitchRippleLayer } from "@renderer/components/PlatformFilter/SwitchRippleLayer";
import { useDockMagnify } from "@renderer/components/PlatformFilter/useDockMagnify";
import { useSwitchRipple } from "@renderer/components/PlatformFilter/useSwitchRipple";
import "@renderer/components/PlatformFilter/index.scss";
import {
    HOME_MD_PLATFORM,
    isHomeOnlinePlatform,
    selectorIconPlatforms,
    shouldShowPlatformLogin,
    type HomeOnlinePlatform,
    type HomeSelectedPlatform,
} from "@renderer/core/home-feed/platform-modules";
import EchoCollage, { useEchoCollageCovers } from "../EchoCollage";
import "./index.scss";

/**
 * MD 图标的品牌色。
 *
 * 只用于**切换涟漪颜色 / 选中环墨色**；MD 的方块底由完整 App 图标 `logo.png`
 * 自带（原版紫粉渐变），CSS 里对 `[data-platform="md"]` 走透明底 —— 不要拿它铺方块底，
 * 否则会盖住原版的渐变底色。
 */
const MD_TILE_BACKGROUND = "#6a5cff";
const MD_TILE_INK = "#ffffff";
/** MD 选择器上的展示名（`getPlatformLabel` 没有 md 这一项，这里单独给） */
const MD_LABEL = "MeloDock";

/** 一枚图标条条目的渲染描述 */
interface ISelectorEntry {
    platform: HomeSelectedPlatform;
    label: string;
    background: string;
    ink: string;
    /** 有原生 SVG 图标时用它；MD 用品牌图片，留空 */
    Logo?: SvgComponent;
}

/** 选择器属性 */
export interface IPlatformSelectorProps {
    /** 当前选中的来源 */
    value: HomeSelectedPlatform;
    /** 已登录的在线平台（决定渲染哪些图标 / 是否显示登录按钮） */
    loggedIn: HomeOnlinePlatform[];
    /** 切换来源 */
    onChange: (platform: HomeSelectedPlatform) => void;
}

/**
 * 首页平台选择器容器。
 *
 * @param props 组件属性
 * @returns 选择器卡片
 */
export default function PlatformSelector(props: IPlatformSelectorProps) {
    const { value, loggedIn, onChange } = props;

    /** 图标行：Dock 放大要拿它的静止几何中心当指针基准，挂在外层容器上 */
    const rowRef = useRef<HTMLDivElement>(null);
    useDockMagnify(rowRef);
    const { ring, begin } = useSwitchRipple();

    /**
     * 常听前三首封面（本月回响统计）。
     *
     * 选择器容器就是原来「回响卡」的那张卡，背景效果必须保留：
     * 有几张铺几张，一张都没有时由卡片自己的主题渐变兜底（**不能变回纯灰**）。
     */
    const collageCovers = useEchoCollageCovers();

    const showLogin = shouldShowPlatformLogin(loggedIn);

    /** 要渲染的图标条目（MD 在前，其后是已登录平台） */
    const entries = useMemo<ISelectorEntry[]>(() => {
        return selectorIconPlatforms(loggedIn).map((platform) => {
            if (platform === HOME_MD_PLATFORM) {
                return {
                    platform,
                    label: MD_LABEL,
                    background: MD_TILE_BACKGROUND,
                    ink: MD_TILE_INK,
                };
            }
            if (!isHomeOnlinePlatform(platform)) {
                // selectorIconPlatforms 只会给合法平台，这里只是类型收窄
                return {
                    platform,
                    label: String(platform),
                    background: "#888888",
                    ink: "#ffffff",
                };
            }
            const native = getNativePlatformLogo(platform);
            return {
                platform,
                label: getPlatformLabel(platform, false),
                background: native?.background ?? "#888888",
                ink: native?.ink ?? "#ffffff",
                Logo: native?.Logo,
            };
        });
    }, [loggedIn]);

    /**
     * 点击一枚图标：先起切换涟漪，再把选择交出去。
     *
     * @param event 点击事件（用 `currentTarget` 取点击那一刻的图标中心）
     * @param entry 被点的条目
     * @param selected 是否已是选中态
     */
    const handleSelect = (
        event: MouseEvent<HTMLButtonElement>,
        entry: ISelectorEntry,
        selected: boolean,
    ) => {
        if (!selected) {
            const rect = event.currentTarget.getBoundingClientRect();
            begin(entry.platform, entry.background, {
                x: rect.left + rect.width / 2,
                y: rect.top + rect.height / 2,
            });
        }
        onChange(entry.platform);
    };

    return (
        <section className="home-platform-selector" data-empty={showLogin ? "true" : "false"}>
            {/*
             * 背景层：常听前三首封面拼贴（与回响入口卡同一套效果）。
             * 单独包一层 `overflow: hidden` 的定位层 —— 外层必须 `overflow: visible`
             * 才能让图标条的 Dock 放大溢出，直接在外层裁会把放大切掉。
             */}
            <span className="home-platform-selector__bg" aria-hidden="true">
                <EchoCollage covers={collageCovers} />
            </span>

            {/* 这张卡只承载平台选择器本身，不显示任何标题文案 */}

            {/*
             * 固定高度 stage：图标放大/上浮只在该层溢出，撑不高卡片，
             * 下方内容因此完全不随动画移动（需求 3）。
             *
             * ⚠️ 图标条容器**始终挂载**（登录前只是空 + display:none）。原因：
             * `useDockMagnify` 的 effect 依赖的是 rowRef（引用稳定），若登录后才把 rail
             * 首次挂载，effect 早已在 rowRef.current 为 null 时跑过、不会再补挂监听，
             * Dock 放大就永久失效。始终挂载同一个 DOM 节点即可避免。
             */}
            <div className="home-platform-selector__stage">
                {showLogin ? (
                    <button
                        type="button"
                        className="home-platform-selector__login"
                        onClick={() => {
                            showModal("PlatformAuth", {});
                        }}
                    >
                        登录在线平台
                    </button>
                ) : null}

                <div
                    className="platform-filter home-platform-selector__rail"
                    ref={rowRef}
                    data-empty={showLogin ? "true" : "false"}
                    role="group"
                    aria-label="选择平台"
                >
                    {entries.map((entry) => {
                        const selected = entry.platform === value;
                        const Logo = entry.Logo;
                        return (
                            <button
                                key={entry.platform}
                                type="button"
                                className="platform-filter--item"
                                data-platform={entry.platform}
                                data-selected={selected ? "true" : "false"}
                                data-logged-in="true"
                                aria-pressed={selected}
                                title={entry.label}
                                style={
                                    {
                                        "--i-bg": entry.background,
                                        "--i-ink": entry.ink,
                                    } as CSSProperties
                                }
                                onClick={(event) => {
                                    handleSelect(event, entry, selected);
                                }}
                            >
                                <span className="platform-filter--tile">
                                    {entry.platform === HOME_MD_PLATFORM || !Logo ? (
                                        <img
                                            className="platform-filter--logo home-platform-selector__md-logo"
                                            src={brandLogoImg}
                                            alt=""
                                            draggable={false}
                                        />
                                    ) : (
                                        <Logo className="platform-filter--logo" aria-hidden="true" />
                                    )}
                                </span>
                            </button>
                        );
                    })}
                </div>
            </div>

            {/* 切换涟漪覆盖层（与全站平台筛选器共用同一视觉） */}
            <SwitchRippleLayer ring={ring} />
        </section>
    );
}
