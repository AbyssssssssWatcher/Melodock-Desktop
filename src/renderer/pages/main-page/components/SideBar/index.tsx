import ListItem from "./widgets/ListItem";
import SvgAsset from "@/renderer/components/SvgAsset";
import "./index.scss";
import MySheets from "./widgets/MySheets";
import StarredSheets from "./widgets/StarredSheets";
import { useMatch, useNavigate } from "react-router";
import { useTranslation } from "react-i18next";
import type { SvgAssetIconNames } from "@/renderer/components/SvgAsset";
import { defaultSheet } from "@/renderer/core/music-sheet";
import { localPluginName } from "@/common/constant";
import logger from "@shared/logger/renderer";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "react-toastify";
import Condition from "@/renderer/components/Condition";
import AppConfig from "@shared/app-config/renderer";
import useAppConfig from "@/hooks/useAppConfig";
import { hideModal, showModal } from "@/renderer/components/Modal";
import PlatformAuth from "@shared/platform-auth/renderer";
import albumImg from "@/assets/imgs/album-cover.jpg";
import brandLogoImg from "@/assets/imgs/logo.png";
import {
    MELO_BRAND_PLATFORM,
    findBrandAccount,
    pickAccountsForMenu,
    resolveAccountName,
} from "@/renderer/utils/platform-account";
import {
    AVATAR_FILE_EXTENSIONS,
    AVATAR_MAX_BYTES,
    estimateDataUrlBytes,
    shrinkImageDataUrl,
} from "@/renderer/utils/avatar-image";
import { dialogUtil } from "@shared/utils/renderer";
import BrandMenu from "./widgets/BrandMenu";

interface ISideBarItem {
    iconName: SvgAssetIconNames;
    title: string;
    route: string;
}

/**
 * 首次拉取账号快照的**重试间隔**（ms，下标 0 = 立即）。
 *
 * 存在的原因见下面 `useEffect` 的注释：主进程先建窗口、后才注册 `get-accounts` 的
 * IPC handler（`src/main/index.ts` 的 `showMainWindow()` 在 `setupPlatformAuth()` 之前），
 * 渲染进程可能比 handler 先就位，首拉会拿到一个「No handler registered」的 reject。
 *
 * 合计约 3.3s 的退避窗口，正常情况下第一次就成功、一次重试都不会发生；
 * 真到了重试用尽，说明 IPC 根本没起来，多等也无意义。
 */
const ACCOUNTS_BOOTSTRAP_RETRY_DELAYS: readonly number[] = [0, 150, 400, 900, 1800];

/**
 * 侧边栏
 *
 * 结构对齐无界音乐：顶部品牌区 + 分组导航（发现 / 我的音乐 / 系统）。
 * 与 MeloDock 原版的差别：菜单项改为圆角胶囊选中态；新增「首页」作为每日推荐入口，
 * 以及原版缺失的「设置」入口。
 *
 * ## 顶部品牌区（账号展示位）
 *
 * 品牌区是一块**占满侧栏宽度**的「头像 + 昵称」展示位（高度比最初的
 * 「28px 方块 + 文字」版本高 20%）：圆形头像 40px、右侧两行文字
 * （第一行昵称 / 第二行平台名），最右一个下拉箭头。
 *
 * 点一下向下弹 {@link BrandMenu}，里面有：
 * - **MeloDock**（排在第一位，伪装成平台账号；标「默认」，logo 可点换成用户自己的图）；
 * - 已登录的平台账号；
 * - 「添加账号」。
 *
 * 配置项 `normal.brandAccountPlatform` 存选择结果，取值语义见
 * `renderer/utils/platform-account.ts` 的 `MELO_BRAND_PLATFORM`：
 * `""` = 没选过、`"__melo__"` = 主动选了 MeloDock、其它 = 平台 key。
 * 三种取值在**界面表现**上不会有突兀差异，老用户（存的是 `""` / `"wy"` / `"tx"`）
 * 升级后看到的还是同一套东西。
 *
 * ⚠️ 品牌区带 `-webkit-app-region: drag`（拖窗口用，顶栏现在只横跨右侧内容列，
 * 窗口左上角这块是唯一的拖拽把手）。可点击元素必须显式加回 `no-drag`，否则鼠标
 * 事件被窗口拖拽吞掉、点了没反应 —— 样式见 `index.scss` 的 `.side-bar--brand-inner`。
 * 品牌区的 padding 留白仍然是 drag 区。
 */
export default function SideBar() {
    const navigate = useNavigate();
    const routePathMatch = useMatch("/main/:routePath");
    /**
     * 音源管理的二级 / 三级页（脚本详情、平台路由）也挂在同一个侧栏入口下：
     * 只匹配 `/main/:routePath` 时它们会让「音源管理」按钮失去高亮。
     * 这里用通配匹配把子路由一起算进去（`/main/platform-routing` 语义上也属于音源管理）。
     */
    const sourceManagerMatch = useMatch("/main/source-manager/*");
    const platformRoutingMatch = useMatch("/main/platform-routing/*");
    const { t } = useTranslation();

    const currentRoute = routePathMatch?.params?.routePath;
    const sheetIdMatch = useMatch(
        `/main/musicsheet/${encodeURIComponent(localPluginName)}/:sheetId`,
    );

    /** 品牌下拉是否展开 */
    const [brandMenuOpen, setBrandMenuOpen] = useState(false);
    /** 平台账号（登录 / 退出后由主进程事件推平，不靠用户手动刷新） */
    const [platformAccounts, setPlatformAccounts] = useState<IAccount.IPlatformAccount[]>([]);
    /** 品牌区根节点：判断「点击外部」用 */
    const brandRootRef = useRef<HTMLDivElement>();

    /**
     * 左上角展示的身份，取值 `""`（没选过）/ `"__melo__"`（选了 MeloDock）/ 平台 key。
     *
     * `useAppConfig` 的返回值类型是 `IAppConfig` 的值（`PartialOrNull`，
     * 可能 `null` / `undefined`），统一收敛成空串，后面只判真值。
     */
    const brandAccountPlatform = useAppConfig("normal.brandAccountPlatform") ?? "";
    /** MeloDock 的自定义头像（dataURL），空串 = 默认渐变 logo */
    const brandCustomAvatar = (useAppConfig("normal.brandCustomAvatar") ?? "").trim();
    /**
     * 品牌区头像加载失败标记。
     *
     * 自定义头像是用户自己塞进来的 dataURL，可能是坏的 / 被改过的配置文件，
     * 直接让 `<img>` 空着会留一个灰洞，所以失败后回落到「平台头像 → 专辑图」
     * （MeloDock 则回落到渐变 logo）。
     */
    const [brandAvatarFailed, setBrandAvatarFailed] = useState(false);

    /**
     * 账号快照 + 变更订阅。
     *
     * 只订一次（依赖 `[]`）：主进程的 `PlatformAuth` 是单例，登录成功 / 退出登录
     * 都会主动推 `accountsChanged`；跟着渲染重订反而会在两次 effect 之间漏事件。
     *
     * ⚠️ `onAccountsChanged` 返回的取消函数**必须**保存并在卸载时调用：
     * 侧栏是常驻组件，监听器泄漏会跟着整个会话一直活着。
     *
     * ## 为什么首次快照要「先订阅、再带重试地拉」
     *
     * 主进程的启动顺序是 `showMainWindow()`（`src/main/index.ts:244`）**先**、
     * `bootstrap()`（:246）**后**，而 `setupPlatformAuth()`（:353）才注册 IPC handler。
     * 也就是说渲染进程可能在 `get-accounts` 通道还不存在的时候就已经挂载完了。
     *
     * 这一枪打空的后果**不是**「晚点会自己好」：启动时的 `bootstrap()` 是**恢复**
     * 账号、不是**变更**账号，它不会广播 `accountsChanged`。所以只要首拉失败一次，
     * 侧栏就会整个会话停在「未登录」—— 用户看到的是「我明明登录过，重开就没了」，
     * 而这跟主进程「重启掉登录态」的 bug 症状**一模一样**，排查时极易误判。
     *
     * 因此：
     * 1. **先订阅再拉**：订阅是同步注册的，不会因为 IPC 没就绪而失败，先占住就不丢广播；
     * 2. **首拉失败按退避重试**：`get-accounts` 是 handler 注册顺序里的最后一步，
     *    所以「handler 存在 ⇒ bootstrap 已完成 ⇒ 返回值就是最终态」，一旦成功即可信、不必再拉；
     * 3. **事件优先**：拉取期间若已有广播到达，丢掉这次（可能已过期的）快照。
     */
    useEffect(() => {
        let disposed = false;
        /** 是否已经收到过广播（拉取回来时用它判断快照是否已过期） */
        let eventArrived = false;

        let unsubscribe: (() => void) | undefined;
        try {
            unsubscribe = PlatformAuth.onAccountsChanged((accounts) => {
                if (disposed) {
                    return;
                }
                eventArrived = true;
                setPlatformAccounts(Array.isArray(accounts) ? accounts : []);
            });
        } catch (error) {
            logger.logError("[platform-auth] 订阅账号变更失败", error);
        }

        /**
         * 拉一次账号快照，失败按 {@link ACCOUNTS_BOOTSTRAP_RETRY_DELAYS} 退避重试。
         */
        const loadAccounts = async () => {
            let lastError: unknown;

            for (let index = 0; index < ACCOUNTS_BOOTSTRAP_RETRY_DELAYS.length; index += 1) {
                if (disposed) {
                    return;
                }
                if (index > 0) {
                    await new Promise<void>((resolve) => {
                        window.setTimeout(resolve, ACCOUNTS_BOOTSTRAP_RETRY_DELAYS[index]);
                    });
                    if (disposed) {
                        return;
                    }
                }

                try {
                    const accounts = await PlatformAuth.getAccounts();
                    if (disposed) {
                        return;
                    }
                    // 拉取期间账号已经变过 → 广播比这次快照新，不要覆盖
                    if (!eventArrived) {
                        setPlatformAccounts(Array.isArray(accounts) ? accounts : []);
                    }
                    return;
                } catch (error) {
                    lastError = error;
                }
            }

            /**
             * 重试用尽仍失败：可能是 IPC 还没起来，也可能 preload 根本没注入。
             * 只记一次日志（不逐次刷），界面降级为「没有账号」，订阅仍然有效 ——
             * 之后用户真的登录时照样会推到界面上。
             */
            logger.logError(
                "[platform-auth] 读取平台账号失败（已重试）",
                lastError instanceof Error ? lastError : new Error(String(lastError)),
            );
        };

        loadAccounts();

        return () => {
            disposed = true;
            if (typeof unsubscribe === "function") {
                try {
                    unsubscribe();
                } catch {
                    // 卸载路径不抛错：此时抛出去没人能接
                }
            }
        };
    }, []);

    /**
     * 点外部 / ESC 关闭下拉。
     *
     * 沿用 `Header` 里搜索历史弹窗的做法：
     * - `mousedown` **捕获阶段**（第三个参数 true）：即便内部某处 `stopPropagation`
     *   也能收到；`blur` 那种方案在「点不抢焦点的空白区」时根本不触发；
     * - `contains` 把「点弹窗内部」排除掉，否则点账号行会先关弹窗、再吃不到这次 click；
     * - ESC 走普通 `keydown`，不碰全局 hotkeys（那条链路对 `event.target.dataset`
     *   很敏感，历史上出过整页崩的事故）。
     */
    useEffect(() => {
        if (!brandMenuOpen) {
            return undefined;
        }

        const handlePointerDown = (event: MouseEvent) => {
            const root = brandRootRef.current;
            if (!root) {
                return;
            }
            const target = event.target as Node | null;
            if (target && root.contains(target)) {
                return;
            }
            setBrandMenuOpen(false);
        };

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key !== "Escape") {
                return;
            }
            setBrandMenuOpen(false);
            event.stopPropagation();
        };

        document.addEventListener("mousedown", handlePointerDown, true);
        window.addEventListener("keydown", handleKeyDown);
        return () => {
            document.removeEventListener("mousedown", handlePointerDown, true);
            window.removeEventListener("keydown", handleKeyDown);
        };
    }, [brandMenuOpen]);

    /**
     * 打开扫码登录弹窗。
     *
     * @param platform 传了就直接进该平台的二维码阶段（`expired` 账号「重新登录」用）
     */
    const openPlatformAuthModal = useCallback((platform?: OnlinePlatform) => {
        setBrandMenuOpen(false);
        showModal("PlatformAuth", platform ? { initialPlatform: platform } : {});
    }, []);

    /** 把某个已登录账号设为左上角展示身份 */
    const selectBrandAccount = useCallback((platform: OnlinePlatform) => {
        AppConfig.setConfig({ "normal.brandAccountPlatform": platform });
        setBrandMenuOpen(false);
    }, []);

    /**
     * 换回内置的 MeloDock 身份。
     *
     * 这一行取代了旧版的「恢复默认」按钮：写 `"__melo__"` 而不是 `""`，
     * 这样「用户主动选了 MeloDock」和「从没选过」在配置里仍然可区分
     * （界面表现一样，见 `index.scss` / `platform-account.ts` 的说明）。
     */
    const selectMeloBrand = useCallback(() => {
        AppConfig.setConfig({ "normal.brandAccountPlatform": MELO_BRAND_PLATFORM });
        setBrandMenuOpen(false);
    }, []);

    /**
     * 换 MeloDock 的头像：选图 → 读成 dataURL → 超 200KB 就压到 256×256 → 写配置。
     *
     * 全部图像处理在 `renderer/utils/avatar-image.ts` 里；这里只管弹对话框、
     * 写配置和报错。**不自动把左上角切成 MeloDock** —— 用户可能只是想先换个图，
     * 当前展示的网易云身份不该被顺手顶掉。
     *
     * 弹窗不主动关：换完图用户还要在同一块面板里看到结果（头像立刻变）。
     */
    const changeMeloAvatar = useCallback(async () => {
        try {
            const picked = await dialogUtil.showOpenDialog({
                title: "选择 MeloDock 头像",
                buttonLabel: "下一步",
                properties: ["openFile"],
                filters: [{ name: "图片", extensions: [...AVATAR_FILE_EXTENSIONS] }],
            });
            if (picked.canceled || !picked.filePaths?.[0]) {
                return;
            }

            /**
             * 先裁剪再落盘：头像在侧栏是 40px 的正圆，用户原图可能是 4:3 的照片、
             * 主体还偏在一角 —— 直接 cover 会把脸裁掉。交给统一的 `ImageCropper`
             * （与歌单封面上传同一个组件）：拖动定位、滚轮缩放，确定后按 512 导出。
             */
            const filePath = picked.filePaths[0].replace(/\\/g, "/");
            const url = `melodock-file://local/?p=${encodeURIComponent(filePath)}`;
            showModal("ImageCropper", {
                src: url,
                outputSize: 512,
                // 头像是圆形展示，裁剪器叠一个内切圆取景环标出最终生效范围
                shape: "circle",
                onDone: async (dataUrl: string) => {
                    try {
                        // 裁剪器出的是 JPEG 512，通常已 <200KB；极少数细节图会超，再压一档
                        const finalUrl =
                            estimateDataUrlBytes(dataUrl) <= AVATAR_MAX_BYTES
                                ? dataUrl
                                : await shrinkImageDataUrl(dataUrl);
                        AppConfig.setConfig({ "normal.brandCustomAvatar": finalUrl });
                        setBrandAvatarFailed(false);
                        toast.success("头像已更新");
                    } catch (error) {
                        logger.logError("[brand] 写入自定义头像失败", error);
                        toast.error(
                            `设置头像失败：${(error as Error)?.message ?? "未知错误"}`,
                        );
                    }
                },
            });
        } catch (error) {
            logger.logError("[brand] 设置自定义头像失败", error);
            toast.error(`设置头像失败：${(error as Error)?.message ?? "未知错误"}`);
        }
    }, []);

    /** 清掉自定义头像，回到渐变 logo */
    const resetMeloAvatar = useCallback(() => {
        AppConfig.setConfig({ "normal.brandCustomAvatar": "" });
        setBrandAvatarFailed(false);
    }, []);

    /**
     * 退出登录（带二次确认）。
     *
     * 必须确认：退出后该平台的每日推荐、收藏等鉴权请求会一并失效，
     * 而用户往往只是想换个展示身份，并不想真的登出。
     */
    const logoutAccount = useCallback((platform: OnlinePlatform, nickname: string) => {
        showModal("Reconfirm", {
            title: "退出登录",
            content: `退出「${nickname}」后需要重新扫码才能继续使用该平台的每日推荐与收藏，确定退出吗？`,
            async onConfirm() {
                hideModal();
                try {
                    await PlatformAuth.logout(platform);
                } catch (error) {
                    logger.logError("[platform-auth] 退出登录失败", error);
                    toast.error(
                        `退出登录失败：${(error as Error)?.message ?? "未知错误"}`,
                    );
                }
            },
        });
    }, []);

    /** 下拉里要列的账号（滤掉 guest、按固定顺序排） */
    const menuAccounts = pickAccountsForMenu(platformAccounts);
    /**
     * 左上角当前展示的平台账号。
     *
     * 配置里存着的平台如果已经退出登录，这里返回 `undefined` —— 品牌区自动回落到
     * MeloDock，配置值**不清空**，用户重新登录后自动恢复。
     * 配置是 `""` / `"__melo__"` 时同样返回 `undefined`（它们指向内置身份）。
     */
    const brandAccount = findBrandAccount(platformAccounts, brandAccountPlatform);

    /**
     * 品牌区头像的候选地址。
     *
     * 优先级：平台账号头像 → MeloDock 自定义头像 → 空（空 = 显示品牌 logo 图片）。
     * 空串而不是 `undefined`，方便下面统一用真值判断。
     */
    const preferredAvatar = brandAccount
        ? brandAccount.avatarUrl || albumImg
        : brandCustomAvatar;
    /**
     * 真正交给 `<img>` 的地址。
     *
     * 加载失败时：平台账号退回专辑占位图（沿用全站惯例，`albumImg` 是打包进来的
     * 本地资源，不会再失败）；MeloDock 退回空串，让它露出品牌 logo ——
     * 用户自定义的图坏了，回到原品牌总比一个灰洞强。
     */
    const brandAvatarSrc = brandAvatarFailed
        ? brandAccount
            ? albumImg
            : ""
        : preferredAvatar;
    /** 唯一一行：昵称（MeloDock 是固定品牌名；接了平台账号就显示该账号昵称） */
    const brandDisplayName = brandAccount ? resolveAccountName(brandAccount) : "MeloDock";

    /**
     * 换了头像地址就把「加载失败」标记清掉。
     *
     * 不清的话，用户第一次选到一张坏图（失败 → 标记置位），再选一张好图时
     * 这个标记还在，新图永远显示不出来 —— 表现为「换头像没反应」。
     */
    useEffect(() => {
        setBrandAvatarFailed(false);
    }, [preferredAvatar]);

    /** 发现：内容浏览 */
    const discoverOptions: ISideBarItem[] = [
        { iconName: "sparkles", title: "首页", route: "home" },
        { iconName: "trophy", title: t("side_bar.toplist"), route: "toplist" },
        { iconName: "fire", title: t("side_bar.recommend_sheets"), route: "recommend-sheets" },
        // 「回响」入口：紧跟在「歌单漫游」下方，点击直接进 `/main/echo`
        { iconName: "dashboard-speed", title: "回响", route: "echo" },
    ];

    /** 我的音乐：个人内容（系统歌单「我喜欢」排第一，它在系统里的地位高于普通歌单） */
    const libraryOptions: ISideBarItem[] = [
        {
            iconName: "heart-outline",
            title: t("media.default_favorite_sheet_name"),
            route: `musicsheet/${encodeURIComponent(localPluginName)}/${encodeURIComponent(defaultSheet.id)}`,
        },
        { iconName: "clock", title: t("side_bar.recently_play"), route: "recently_play" },
        // 账号收藏的专辑（QQ 音乐）：首页「私藏专辑」的「更多」也落到这一页
        { iconName: "album", title: "专辑", route: "account-albums" },
        { iconName: "folder-open", title: t("side_bar.local_music"), route: "local-music" },
        { iconName: "array-download-tray", title: t("side_bar.download_management"), route: "download" },
        // T38：粘贴在线歌单链接 → 预览 → 收藏 / 存快照
        { iconName: "document-plus", title: "导入歌单", route: "import-sheet" },
    ];

    /** 渲染一组菜单项 */
    const renderGroup = (title: string, options: ISideBarItem[]) => (
        <div className="side-bar--group" key={title}>
            <div className="side-bar--group-title">{title}</div>
            {options.map((item) => (
                <ListItem
                    key={item.route}
                    iconName={item.iconName}
                    title={item.title}
                    selected={
                        // 系统歌单走 musicsheet/:platform/:id，第二个路由段匹配不上，单独判断
                        item.route.startsWith("musicsheet/")
                            ? sheetIdMatch?.params?.sheetId === defaultSheet.id
                            : currentRoute === item.route
                    }
                    onClick={() => {
                        navigate(`/main/${item.route}`);
                    }}
                ></ListItem>
            ))}
        </div>
    );

    return (
        <div className="side-bar-container">
            <div className="side-bar--brand" ref={brandRootRef}>
                <div
                    className="side-bar--brand-inner"
                    role="button"
                    aria-haspopup="menu"
                    aria-expanded={brandMenuOpen}
                    data-open={brandMenuOpen}
                    title={brandAccount ? `当前展示：${brandDisplayName}` : "账号"}
                    onClick={() => {
                        setBrandMenuOpen((prev) => !prev);
                    }}
                >
                    {/*
                     * 头像槽位。
                     *
                     * 三种情况：平台账号头像 → 用户自定义头像 → **品牌 logo**
                     * （`assets/imgs/logo.png`，随包打进渲染层，永远能显示）。
                     * 槽位自带的渐变底只在图片解码的那一帧露出来，不再承担「默认头像」
                     * 的职责 —— 品牌形象以定稿 logo 为准（2026-11-21）。
                     */}
                    <div className="side-bar--brand-avatar-slot" data-melo={!brandAccount}>
                        <Condition condition={Boolean(brandAvatarSrc)}>
                            <img
                                className="side-bar--brand-avatar"
                                src={brandAvatarSrc}
                                onError={() => setBrandAvatarFailed(true)}
                                alt=""
                            />
                        </Condition>
                        <Condition condition={!brandAvatarSrc}>
                            <img
                                className="side-bar--brand-avatar side-bar--brand-avatar-logo"
                                src={brandLogoImg}
                                alt=""
                            />
                        </Condition>
                    </div>

                    {/* 只显示昵称：平台归属（「内置账号」「网易云音乐」等）只在点开的品牌菜单里说，
                        左上角常驻两行会让侧栏显得吵，而且「内置账号」这个说法本身也不该出现。 */}
                    <div className="side-bar--brand-text">
                        <span className="side-bar--brand-name">{brandDisplayName}</span>
                    </div>

                    <span className="side-bar--brand-caret" aria-hidden="true">
                        <SvgAsset iconName="chevron-down" size={12} />
                    </span>
                </div>

                <Condition condition={brandMenuOpen}>
                    <BrandMenu
                        accounts={menuAccounts}
                        brandAccountPlatform={brandAccountPlatform}
                        meloActive={!brandAccount}
                        meloAvatar={brandCustomAvatar}
                        onAddAccount={() => {
                            openPlatformAuthModal();
                        }}
                        onRelogin={(platform) => {
                            openPlatformAuthModal(platform);
                        }}
                        onSelectBrand={selectBrandAccount}
                        onSelectMelo={selectMeloBrand}
                        onChangeMeloAvatar={changeMeloAvatar}
                        onResetMeloAvatar={resetMeloAvatar}
                        onLogout={logoutAccount}
                    />
                </Condition>
            </div>

            <div className="side-bar--scroll">
                {renderGroup("发现", discoverOptions)}
                {renderGroup("我的音乐", libraryOptions)}
                <MySheets></MySheets>
                <StarredSheets></StarredSheets>
            </div>

            {/* 底部固定四个入口：设置 · 主题 · 音源管理 · 插件管理 */}
            <div className="side-bar--footer">
                <div
                    role="button"
                    className="side-bar--footer-btn"
                    title="设置"
                    data-active={currentRoute === "setting"}
                    onClick={() => navigate("/main/setting")}
                >
                    <SvgAsset iconName="cog-8-tooth" />
                </div>
                <div
                    role="button"
                    className="side-bar--footer-btn"
                    title="皮肤设置"
                    /**
                     * 打开独立的皮肤设置窗口。
                     *
                     * 之前这里是个弹出层，控件多了以后被右侧内容区盖住，
                     * 而且主窗口的 backdrop-filter 会把弹层一起糊掉。
                     */
                    onClick={() => {
                        const bridge = (window as any)["@shared/skin-window"];
                        if (!bridge?.open) {
                            logger.logError(
                                "[skin] preload 桥未注入，检查 preload/index.ts",
                                new Error("window[@shared/skin-window] 不可用"),
                            );
                            return;
                        }
                        bridge.open();
                    }}
                >
                    <SvgAsset iconName="t-shirt-line" />
                </div>
                <div
                    role="button"
                    className="side-bar--footer-btn"
                    title="音源管理"
                    data-active={
                        currentRoute === "source-manager" ||
                        !!sourceManagerMatch ||
                        !!platformRoutingMatch
                    }
                    onClick={() => navigate("/main/source-manager")}
                >
                    <SvgAsset iconName="musical-note" />
                </div>
                {/*
                 * 插件管理入口已隐藏：插件能力没有测试/打磨过，不对外暴露。
                 * 路由 `/main/plugin-manager-view` 与页面本身保留（直链仍可用），
                 * 只是不再给入口 —— 想恢复时把这一段按钮加回来即可。
                 */}
            </div>
        </div>
    );
}
