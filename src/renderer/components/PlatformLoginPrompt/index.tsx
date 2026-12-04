/**
 * @file components/PlatformLoginPrompt/index.tsx
 * @description
 * 「登录音乐平台账号后…」占位卡（首页账号卡片区 / 收藏专辑页共用）。
 *
 * 首页四区现在是**多平台账号聚合**结果（wy/tx/kg），占位卡不再特指 QQ 音乐：
 * 默认走通用文案、不画平台图标、打开登录弹窗让用户选平台。
 * 需要指定平台的老调用方（收藏专辑页）仍可传 `platform: "tx"`，行为与改造前一致。
 *
 * ## 按钮行为
 *
 * 直接开平台登录弹窗（`showModal("PlatformAuth", payload)`），
 * 与侧栏「添加账号」是同一条路径 —— MeloDock 目前没有独立的「账号页」。
 */

import PlatformIcon from "../PlatformIcon";
import SvgAsset from "../SvgAsset";
import { showModal } from "../Modal";
import "./index.scss";

export interface IPlatformLoginPromptProps {
    /** 提示文案（默认通用文案，不特指某个平台） */
    message?: string;
    /**
     * 指定的登录平台。
     *
     * - 不传 = 兼容老调用方，按 QQ 音乐展示（图标 + 预选平台）；
     * - 传 `null` = 多平台通用占位（不画图标、不预选平台），首页账号卡片区用；
     * - 传具体平台 = 指定平台占位。
     */
    platform?: OnlinePlatform | null;
    /** 额外 class（调用方控制外边距等） */
    className?: string;
}

/**
 * 未登录占位卡。
 *
 * @param props 组件属性
 * @returns 占位卡
 */
export default function PlatformLoginPrompt(props: IPlatformLoginPromptProps) {
    const { message = "登录音乐平台账号后显示", className } = props;
    // `undefined` 与 `null` 必须分开：前者是老调用方（默认 QQ），后者是显式通用占位
    const platform = props.platform === undefined ? "tx" : props.platform;

    return (
        <div className={`platform-login-prompt ${className ?? ""}`.trim()}>
            {platform ? <PlatformIcon platform={platform} size={22} /> : null}
            <span className="platform-login-prompt--text">{message}</span>
            <button
                type="button"
                className="platform-login-prompt--button"
                onClick={() => {
                    showModal("PlatformAuth", platform ? { initialPlatform: platform } : undefined);
                }}
            >
                去登录
                <SvgAsset iconName="chevron-right" size={12} />
            </button>
        </div>
    );
}
