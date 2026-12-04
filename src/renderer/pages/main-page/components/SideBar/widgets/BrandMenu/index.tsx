/**
 * @file 左上角品牌区的下拉弹窗
 * @description
 * 点侧栏顶部的「头像 + 昵称」弹出的面板，内容自上而下：
 *
 * ```
 * MeloDock（内置身份，标「默认」；logo 可点换头像，行尾「重置」仅自定义过头像时出现）
 * 已登录平台账号（头像 + 昵称 + 平台图标，行尾「退出」）
 * —————— 分隔线 ——————
 * ＋ 添加账号
 * ```
 *
 * 交互约定：
 * - 点账号行 = 把左上角那块换成该平台的头像 + 昵称 / 平台名；
 * - 点 **MeloDock 行** = 换回内置身份（写 `"__melo__"`，见 `MELO_BRAND_PLATFORM`）。
 *   它取代了旧版底部的「恢复默认」按钮 —— 一个功能只留一个入口；
 * - MeloDock 的 **logo 位单独可点**（`stopPropagation`），换用户自己的图片当头像；
 * - `expired` 的账号行点下去是**重新扫码**，不是设成展示身份 ——
 *   拿一个凭证已失效的身份当门面，后面的日推/收藏会一直鉴权失败；
 * - 「退出」/「重置」按钮 `stopPropagation`，否则会连带触发整行的「设为展示」。
 *
 * 这个组件是纯展示 + 回传意图，**不直接调 `PlatformAuth` / `AppConfig`**：
 * 订阅与副作用统一放 `SideBar`，避免同一个账号列表出现两份真相。
 */

import "./index.scss";
import { memo, useEffect, useState } from "react";
import Condition from "@/renderer/components/Condition";
import PlatformIcon from "@/renderer/components/PlatformIcon";
import SvgAsset from "@/renderer/components/SvgAsset";
import albumImg from "@/assets/imgs/album-cover.jpg";
import brandLogoImg from "@/assets/imgs/logo.png";
import { setFallbackAlbum } from "@/renderer/utils/img-on-error";
import { isAccountUsable, resolveAccountName } from "@/renderer/utils/platform-account";

interface IBrandMenuProps {
    /** 要在下拉里列出的账号（已过滤 `guest` 并按固定顺序排好） */
    accounts: IAccount.IPlatformAccount[];
    /** 配置里存着的「左上角展示身份」（`""` / `__melo__` / 平台 key） */
    brandAccountPlatform: string;
    /** MeloDock 行是否处于「当前展示」态（由账号可用性推出来，不是直接读配置） */
    meloActive: boolean;
    /** MeloDock 的自定义头像 dataURL，空串 = 用默认渐变 logo */
    meloAvatar: string;
    /** 点了「添加账号」 */
    onAddAccount: () => void;
    /** 点了某个 `expired` 账号（重新扫码登录） */
    onRelogin: (platform: OnlinePlatform) => void;
    /** 点了某个 `loggedIn` 账号（设为左上角展示身份） */
    onSelectBrand: (platform: OnlinePlatform) => void;
    /** 点了 MeloDock 行（换回内置身份） */
    onSelectMelo: () => void;
    /** 点了 MeloDock 的 logo 位（换自定义头像） */
    onChangeMeloAvatar: () => void;
    /** 点了 MeloDock 行尾的「重置」（清掉自定义头像） */
    onResetMeloAvatar: () => void;
    /** 点了某行的「退出」 */
    onLogout: (platform: OnlinePlatform, nickname: string) => void;
}

/**
 * 品牌下拉弹窗。
 *
 * @param props 见 {@link IBrandMenuProps}
 * @returns 弹窗元素
 */
function BrandMenu(props: IBrandMenuProps) {
    const {
        accounts,
        brandAccountPlatform,
        meloActive,
        meloAvatar,
        onAddAccount,
        onRelogin,
        onSelectBrand,
        onSelectMelo,
        onChangeMeloAvatar,
        onResetMeloAvatar,
        onLogout,
    } = props;

    /**
     * MeloDock 自定义头像加载失败标记。
     *
     * 配置里的 dataURL 可能是坏的（手改配置、旧版本写坏的数据）。失败后必须
     * 回落到渐变 logo —— 若交给通用的 `setFallbackAlbum`，MeloDock 的 logo 位
     * 会变成一张专辑封面，看起来像「选错了账号」。
     */
    const [meloAvatarBroken, setMeloAvatarBroken] = useState(false);
    /** 头像换了（含重置为空串）就把失败标记清掉，否则新图永远显不出来 */
    useEffect(() => {
        setMeloAvatarBroken(false);
    }, [meloAvatar]);

    /** 真正能渲染出来的 MeloDock 头像地址，空串 = 画渐变 logo */
    const meloAvatarSrc = meloAvatarBroken ? "" : meloAvatar;

    return (
        <div
            className="brand-menu-container backdrop-color shadow"
            role="menu"
            /**
             * 弹窗内部的 mousedown 不往外冒。
             *
             * 侧栏外侧挂的是「点外部关闭」的捕获监听（`contains` 已能兜住），
             * 这里再拦一道是为了防止以后有人在更外层加拖拽/选中逻辑时被误触。
             */
            onMouseDown={(event) => {
                event.stopPropagation();
            }}
        >
            <div className="brand-menu--accounts">
                {/*
                 * MeloDock 伪装成一个平台账号排在第一位：它是「内置」身份，
                 * 不是登录出来的，所以标一个「默认」而不是「退出」。
                 */}
                <div
                    className="brand-menu--account brand-menu--account-melo"
                    role="menuitem"
                    data-active={meloActive}
                    title="在左上角显示 MeloDock"
                    onClick={onSelectMelo}
                >
                    <div
                        className="brand-menu--avatar-slot"
                        role="button"
                        title="点击更换头像"
                        onClick={(event) => {
                            // 只换头像，不要连带选中这一行
                            event.stopPropagation();
                            onChangeMeloAvatar();
                        }}
                    >
                        <Condition condition={Boolean(meloAvatarSrc)}>
                            <img
                                className="brand-menu--avatar"
                                src={meloAvatarSrc}
                                onError={() => setMeloAvatarBroken(true)}
                                alt=""
                            />
                        </Condition>
                        <Condition condition={!meloAvatarSrc}>
                            {/* 默认头像 = 定稿品牌 logo（与左上角那块是同一张图） */}
                            <img
                                className="brand-menu--avatar-melo"
                                src={brandLogoImg}
                                alt=""
                            />
                        </Condition>
                        {/* 悬停才浮出来的铅笔角标：暗示「这个 logo 能点」 */}
                        <span className="brand-menu--avatar-edit" aria-hidden="true">
                            <SvgAsset iconName="pencil-square" size={10} />
                        </span>
                    </div>
                    <div className="brand-menu--account-text">
                        <div className="brand-menu--account-name-row">
                            <span className="brand-menu--account-name">MeloDock</span>
                            <span className="brand-menu--account-tag">默认</span>
                        </div>
                    </div>
                    {/* 只有换过头像才给「重置」，否则这一项没有可回退的东西 */}
                    <Condition condition={Boolean(meloAvatar)}>
                        <div
                            className="brand-menu--account-logout"
                            role="button"
                            title="恢复默认头像"
                            onClick={(event) => {
                                event.stopPropagation();
                                onResetMeloAvatar();
                            }}
                        >
                            重置
                        </div>
                    </Condition>
                    <Condition condition={meloActive}>
                        <span className="brand-menu--account-active">
                            <SvgAsset iconName="check" size={13} />
                        </span>
                    </Condition>
                </div>

                {accounts.map((account) => {
                    const usable = isAccountUsable(account);
                    const active = usable && account.platform === brandAccountPlatform;
                    const nickname = resolveAccountName(account);

                    return (
                        <div
                            className="brand-menu--account"
                            key={account.platform}
                            role="menuitem"
                            data-active={active}
                            title={
                                usable
                                    ? `在左上角显示「${nickname}」`
                                    : "登录已失效，点击重新扫码"
                            }
                            onClick={() => {
                                if (usable) {
                                    onSelectBrand(account.platform);
                                } else {
                                    onRelogin(account.platform);
                                }
                            }}
                        >
                            <img
                                className="brand-menu--avatar"
                                src={account.avatarUrl || albumImg}
                                onError={setFallbackAlbum}
                                alt=""
                            />
                            <div className="brand-menu--account-text">
                                <div className="brand-menu--account-name-row">
                                    <span className="brand-menu--account-name">
                                        {nickname}
                                    </span>
                                    <PlatformIcon platform={account.platform} size={13} />
                                </div>
                                <Condition condition={!usable}>
                                    <span className="brand-menu--account-hint">
                                        登录已失效，点击重新登录
                                    </span>
                                </Condition>
                            </div>
                            <Condition condition={active}>
                                <span className="brand-menu--account-active">
                                    <SvgAsset iconName="check" size={13} />
                                </span>
                            </Condition>
                            <div
                                className="brand-menu--account-logout"
                                role="button"
                                title="退出登录"
                                onClick={(event) => {
                                    // 不拦住就会先触发整行的「设为展示」
                                    event.stopPropagation();
                                    onLogout(account.platform, nickname);
                                }}
                            >
                                退出
                            </div>
                        </div>
                    );
                })}
            </div>
            <div className="brand-menu--divider" />

            <div
                className="brand-menu--action"
                role="menuitem"
                onClick={onAddAccount}
            >
                <span className="brand-menu--action-icon">
                    <SvgAsset iconName="plus" size={14} />
                </span>
                <span>添加账号</span>
            </div>
        </div>
    );
}

export default memo(BrandMenu);
