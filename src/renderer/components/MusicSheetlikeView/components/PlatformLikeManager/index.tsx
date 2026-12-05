/**
 * @file components/MusicSheetlikeView/components/PlatformLikeManager/index.tsx
 * @description
 * 「平台♥️歌曲管理」小窗：把原来那个「拉取平台我喜欢」按钮升级成**可配置的管理弹窗**。
 *
 * ## 三块内容
 *
 * 1. **顶部**：功能说明 + 「开启同步功能」胶囊开关
 *    （直接读写既有配置 `playMusic.syncFavoriteToPlatform`，不新造开关）；
 * 2. **中部**：6 个平台（MD / QQ / 网易云 / 汽水 / 酷狗 / 波点）的原版 SVG 图标列表，
 *    可**拖动上下排序**、可**勾选**「要不要拉取这家的『我喜欢』」（MD 是目标，勾选框禁用）；
 * 3. **底部**：「同步」按钮 —— 点它才真正调用 `runLikedMerge` 拉取合并。
 *
 * ## 语义（与 `core/like-sync` 的分工）
 *
 * - **顺序**：用户拖拽出的平台顺序就是「合并进 MD 时各平台块的拼接顺序」
 *   （取代 T04b 的固定时间轴顺序）；顺序 / 勾选 / 开关全部持久化。
 * - **勾选过滤**：只有勾选的平台参与拉取合并，未勾选的一家请求都不发。
 * - **关闭同步**：`runLikedMerge({ syncEnabled:false })` 会把新条目归属 `md`，
 *   且（本模块）不向任何平台写请求。
 *
 * ## 持久化
 *
 * - 顺序 + 勾选：`platform-like-settings.ts` 的 store（`window.localStorage`，与
 *   `fallback-mirror` / `liked-source-record` 同一套路）；
 * - 同步开关：复用既有配置键（`AppConfig`）。
 *
 * ## 弹窗容器
 *
 * 与「清理重复项」小窗同一个框架：调用方 `showModal("Base", { children: <PlatformLikeManagerDialog/> })`，
 * 这里只负责内容，**不自造弹层**（见 `LikedDuplicates/index.tsx`）。
 */

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "react-toastify";

import Base from "@/renderer/components/Modal/templates/Base";
import { hideModal, showModal } from "@/renderer/components/Modal";
import PlatformIcon from "@/renderer/components/PlatformIcon";
import SvgAsset from "@/renderer/components/SvgAsset";
import { startDrag } from "@/renderer/components/DragReceiver";
import useAppConfig from "@/hooks/useAppConfig";
import AppConfig from "@shared/app-config/renderer";
import PlatformAuth from "@shared/platform-auth/renderer";
import { RequestStateCode } from "@/common/constant";
import MusicSheet, { defaultSheet } from "@/renderer/core/music-sheet";
import {
    PLATFORM_LIKE_MD,
    getPlatformLikeSettingsStore,
    isPullableLikePlatform,
    movePlatformInOrder,
    readPlatformLikeSyncEnabled,
    resolvePullPlatformOrder,
} from "@renderer/core/like-sync/platform-like-settings";
import { runLikedMerge } from "@renderer/core/like-sync/merge-liked";

import "./index.scss";

/** 拖拽数据的 tag（与 `MusicList` 的 `"musiclist"` 隔开，互不串台） */
const DRAG_TAG = "platform-like-order";

/**
 * 本次会话已经提示过「登录失效」的平台。
 *
 * 弹窗可能被反复打开；同一个失效平台只提示一次，避免每次进来都弹。
 */
const expiredPromptedPlatforms = new Set<string>();

/**
 * 弹一次「大范围重置排序」确认（`Reconfirm`），返回用户是否确认。
 *
 * ## 为什么每次点「同步」都弹
 *
 * 「平台♥️歌曲管理 → 同步」是**大范围操作**：它会按平台顺序重置本地「我喜欢」的整表排序，
 * 用户此前手动拖出来的歌曲顺序会丢失。所以每次点「同步」都先明确警示一次，避免误触。
 *
 * ## 三条结算路径（对齐仓库既有的 `askShrinkDecision` 范式）
 *
 * `Reconfirm` 的「取消」按钮走 `onCancel`，但右上角 × / 遮罩 / Esc 等**任何关闭方式**
 * 只会触发组件卸载（`onClose`）——若只监听 `onCancel` 会永久悬挂。这里用 `settled` guard
 * 保证「取消 / × / 遮罩 / Esc」一律按**取消（false）**结算，只有点「确认」才 `true`。
 *
 * @param title 弹窗标题（调用方给 i18n 文案）
 * @param content 弹窗正文（调用方给 i18n 文案）
 * @returns `true` = 用户确认继续；`false` = 取消 / 关闭（**不执行任何重置**）
 */
function confirmResetLikedOrder(title: string, content: ReactNode): Promise<boolean> {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (value: boolean): void => {
            if (settled) {
                return;
            }
            settled = true;
            resolve(value);
        };
        showModal("Reconfirm", {
            title,
            content,
            onCancel: () => finish(false),
            onConfirm: () => {
                // 先结算 true 再关窗：卸载触发的 onClose 会被 settled 吞掉
                finish(true);
                hideModal();
            },
            // 兜底：× / 遮罩 / Esc / 其它 hideModal → 组件卸载 → 按取消结算
            onClose: () => finish(false),
        });
    });
}

/**
 * 弹窗属性。
 */
export interface IPlatformLikeManagerDialogProps {
    /** 要合并进哪个歌单（默认「我喜欢」） */
    sheetId?: string;
    /**
     * 初始本地条目（可选）。
     *
     * 弹窗内部优先用 `useMusicSheet(sheetId)` 的实时列表（合并后列表会自动刷新），
     * 这个入口只为「万一 hook 还没就绪」时兜底一个初值。
     */
    localSongs?: IMusic.IMusicItem[];
}

/** 一行的渲染数据 */
interface IPlatformRow {
    /** 平台 key（`md` / `wy` / `tx` / `kg` / `qishui` / `bodian`） */
    key: string;
    /** 是否可勾选（`md` 是目标，不可勾选） */
    selectable: boolean;
}

/**
 * 渲染一个平台图标：MD 用品牌 logo，其余用原版 SVG（`PlatformIcon`，无原生图标时退化非空文字兜底）。
 *
 * @param props `platform` 平台 key
 * @returns 图标元素
 */
function PlatformLikeIcon(props: { platform: string }) {
    const { platform } = props;
    // md 也交给 PlatformIcon（内部用「实色方块 + 68% 白色字形」渲染，与其它平台一致）
    return <PlatformIcon platform={platform} size={26} />;
}

/**
 * 「平台♥️歌曲管理」小窗。
 *
 * @param props 见 {@link IPlatformLikeManagerDialogProps}
 * @returns 弹窗内容
 */
export default function PlatformLikeManagerDialog(props: IPlatformLikeManagerDialogProps) {
    const { sheetId = defaultSheet.id, localSongs = [] } = props;
    const { t } = useTranslation();

    /** 配置 store（模块级单例） */
    const store = useMemo(() => getPlatformLikeSettingsStore(), []);

    /** 顺序 + 勾选（组件内镜像一份，交互后立即落盘并 setState） */
    const [settings, setSettings] = useState(() => store.get());

    /** 「开启同步功能」开关（复用既有配置键，reactive） */
    const syncEnabled = useAppConfig("playMusic.syncFavoriteToPlatform") !== false;

    /** 正在同步（禁用按钮 / 图标） */
    const [busy, setBusy] = useState(false);

    /**
     * 实时的「我喜欢」列表：合并之后 `addMusicToSheet` 会触发 `refetchSheetDetail`，
     * `useMusicSheet` 收到回调后这里自动更新（与「清理重复项」同款，不要缓存进 state）。
     */
    const [musicSheet, pendingState] = MusicSheet.frontend.useMusicSheet(sheetId);
    const entries = musicSheet?.musicList ?? localSongs;
    const loading = pendingState !== RequestStateCode.FINISHED && entries.length === 0;

    /**
     * 组件挂载时，让开关的初值以配置为准（万一 `useAppConfig` 首次读到脏值）。
     *
     * 这里只用 `readPlatformLikeSyncEnabled` 兜底，不写回（避免挂载即改用户配置）。
     */
    useEffect(() => {
        // 仅在「hook 值与真实配置不一致」的极端情况下同步一次
        const real = readPlatformLikeSyncEnabled();
        if (real !== syncEnabled) {
            AppConfig.setConfig({ "playMusic.syncFavoriteToPlatform": real });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    /**
     * 打开弹窗时主动校验「勾选中的平台」的登录态（W4）。
     *
     * 汽水这类平台的会话可能在手机端退出 / 被风控后失效，只靠本地 `expiresAt`
     * 发现不了。这里对每个勾选平台发一次轻量校验（`qishui.checkLogin` 内部走
     * `user_playlists{limit:1}`）：
     * - 只有 **服务端明确 expired** 才弹一次「登录已失效」并引导重登；
     * - 网络异常 / `unknown` 一律不提示（主进程保持原登录态，避免误踢）。
     *
     * 校验在后台进行，**不阻塞**弹窗渲染，也不影响底部「同步」按钮。
     */
    useEffect(() => {
        const platforms = settings.enabled.filter((platform) =>
            isPullableLikePlatform(platform),
        );
        if (platforms.length === 0) {
            return;
        }
        void (async () => {
            await Promise.all(
                platforms.map(async (platform) => {
                    if (expiredPromptedPlatforms.has(platform)) {
                        return;
                    }
                    let status: IAccount.IPlatformAccount["status"] | undefined;
                    try {
                        const account = await PlatformAuth.checkLogin(
                            platform as OnlinePlatform,
                        );
                        status = account?.status;
                    } catch {
                        // 网络 / 桥异常 = 不确定：不打扰用户
                        return;
                    }
                    if (status !== "expired") {
                        return;
                    }
                    expiredPromptedPlatforms.add(platform);
                    const label = t(`like_sync.platform.${platform}`, {
                        defaultValue: platform,
                    });
                    toast.warn(
                        <div className="platform-like-manager-toast">
                            <span>
                                {t("like_sync.login_expired_tip", { platform: label })}
                            </span>
                            <button
                                type="button"
                                style={{
                                    marginLeft: 12,
                                    border: "none",
                                    background: "transparent",
                                    color: "var(--primaryColor)",
                                    fontWeight: 600,
                                    cursor: "pointer",
                                }}
                                onClick={() => {
                                    showModal("PlatformAuth", {
                                        initialPlatform: platform as OnlinePlatform,
                                    });
                                }}
                            >
                                {t("like_sync.login_expired_action")}
                            </button>
                        </div>,
                        { autoClose: 8000 },
                    );
                }),
            );
        })();
        // 只在打开弹窗时校验一次（之后 `settings.enabled` 变化不重复打扰）
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    /** 切换同步开关（复用既有配置键；关闭后 `runLikedMerge`/同步链路都会 fail-closed） */
    const toggleSync = (): void => {
        AppConfig.setConfig({ "playMusic.syncFavoriteToPlatform": !syncEnabled });
    };

    /** 勾选 / 取消勾选某个可拉取平台（立即落盘） */
    const togglePlatform = (key: string): void => {
        if (!isPullableLikePlatform(key)) {
            return;
        }
        setSettings(store.toggle(key));
    };

    /** 拖拽排序：把 `fromIndex` 那行移到 `toIndex`（立即落盘） */
    const reorder = (fromIndex: number, toIndex: number): void => {
        if (fromIndex === toIndex) {
            return;
        }
        setSettings(store.setOrder(movePlatformInOrder(settings.order, fromIndex, toIndex)));
    };

    /**
     * 把失败平台列表转成一句人话（每家带上自己的原因）—— 与旧 `LikedMerge` 同口径。
     */
    const describeFailedPlatforms = (failed: Array<{ platform: string; reason: string }>): string =>
        failed
            .map((item) =>
                t(`like_sync.merge_failed_reason.${item.reason}`, {
                    platform: t(`like_sync.platform.${item.platform}`, {
                        defaultValue: item.platform,
                    }),
                }),
            )
            .join(t("like_sync.merge_separator"));

    /** 把「部分读取」的平台转成一句人话 */
    const describePartialPlatforms = (
        partial: Array<{ platform: string; got: number; total?: number }>,
    ): string =>
        partial
            .map((item) =>
                t("like_sync.merge_partial_item", {
                    platform: t(`like_sync.platform.${item.platform}`, {
                        defaultValue: item.platform,
                    }),
                    got: item.got,
                    total: typeof item.total === "number" ? item.total : item.got,
                }),
            )
            .join(t("like_sync.merge_separator"));

    /**
     * 点「同步」：只拉勾选的平台、按用户拖拽顺序拼接；关闭同步时条目归属 MD。
     */
    const handleSync = async (): Promise<void> => {
        if (busy) {
            return;
        }
        if (settings.enabled.length === 0) {
            // 一家都没勾：没有任何可拉取的平台，明确提示，不发请求
            toast.info(t("like_sync.platform_manager_no_platform"));
            return;
        }
        /**
         * **大范围操作：先弹一次确认警示。**
         *
         * 点「同步」会按平台顺序重置本地「我喜欢」的整表排序（用户手动拖动的歌曲顺序会丢失）。
         * 取消 / 关闭（× / 遮罩 / Esc）→ 一律不执行；只有点「确认」才继续。
         * 自动同步路径不会走到这里，因此不受影响。
         *
         * 先 `setBusy(true)` 再弹窗：既禁用「同步」按钮，也防止确认框开着时被重复点击叠加多个弹窗。
         */
        setBusy(true);
        const confirmed = await confirmResetLikedOrder(
            t("like_sync.reset_order_confirm_title"),
            t("like_sync.reset_order_confirm_desc"),
        );
        if (!confirmed) {
            setBusy(false);
            return;
        }
        try {
            // 先把最新的顺序 / 勾选落盘（万一用户是拖完立刻点同步）
            store.save(settings);

            const result = await runLikedMerge(entries, {
                platforms: settings.enabled,
                /**
                 * 传给编排层的顺序 = **可拉取平台的相对顺序**（去掉 `md`）。
                 *
                 * `settings.order` 是弹窗里 6 个平台（含 `md`）的展示顺序；`md` 是「本地归属」
                 * 伪平台，没有远端「我喜欢」可拉。用 {@link resolvePullPlatformOrder} 去掉它、
                 * 并按用户拖拽的相对先后补齐，才是「执行 / 拼接」该用的平台顺序。
                 *
                 * ⚠️ 这**不是**跨平台兜底顺序（`LIKE_FALLBACK_ORDER`），两者语义不同、禁止混用。
                 */
                platformOrder: resolvePullPlatformOrder(settings.order),
                syncEnabled,
                /**
                 * 大范围操作（已弹确认）：允许按平台顺序**重置整表排序**。
                 * 无新增时也会把整表按用户拖拽的平台顺序重排落库（「改顺序后点同步生效」）。
                 */
                resetOrder: true,
            });

            if (!result.written) {
                toast.error(t("like_sync.merge_write_failed"));
                return;
            }
            if (result.error === "fetch_failed") {
                toast.error(t("like_sync.merge_error"));
                return;
            }

            const { toAdd, existing, duplicates, failedPlatforms, partialPlatforms } = result.plan;
            if (toAdd.length === 0 && existing.length === 0 && failedPlatforms.length === 0) {
                toast.info(t("like_sync.merge_empty"));
                return;
            }

            /**
             * 有平台失败 / 部分读取时用 `toast.warn`（黄色、停留更久），否则用 `toast.info`。
             *
             * 用户要求「任一平台失败时要给用户可见结果，不能静默」：失败信息本来就在
             * {@link failedPlatforms} 里（含平台名 + 归类原因，见 `describeFailedPlatforms`），
             * 但整条提示如果还是 info 蓝条，容易被当成「普通的同步完成」划过去。升级成
             * warn 至少让「有平台没同步成功」这件事显眼。
             */
            const hasIssues = failedPlatforms.length > 0 || partialPlatforms.length > 0;
            const pushToast = hasIssues ? toast.warn : toast.info;
            pushToast(
                <div className="platform-like-manager-toast">
                    <div>
                        {t("like_sync.merge_summary", {
                            added: toAdd.length,
                            existing: existing.length,
                            duplicates: duplicates.length,
                        })}
                    </div>
                    {failedPlatforms.length > 0 ? (
                        <div className="platform-like-manager-toast--warn">
                            {t("like_sync.merge_failed_platforms", {
                                platforms: describeFailedPlatforms(failedPlatforms),
                            })}
                        </div>
                    ) : null}
                    {partialPlatforms.length > 0 ? (
                        <div className="platform-like-manager-toast--warn">
                            {t("like_sync.merge_partial_platforms", {
                                platforms: describePartialPlatforms(partialPlatforms),
                            })}
                        </div>
                    ) : null}
                </div>,
            );
        } catch {
            // `runLikedMerge` 契约是永不抛；这里兜住「依赖实现违约」
            toast.error(t("like_sync.merge_error"));
        } finally {
            setBusy(false);
        }
    };

    /** 由归一后的 order 生成「行的展示数据」（勾选状态查 enabled） */
    const rows: IPlatformRow[] = settings.order.map((key) => ({
        key,
        selectable: isPullableLikePlatform(key),
    }));

    const renderRow = (row: IPlatformRow, index: number) => {
        const checked = row.selectable && settings.enabled.includes(row.key);
        const label =
            row.key === PLATFORM_LIKE_MD
                ? "MeloDock"
                : t(`like_sync.platform.${row.key}`, { defaultValue: row.key });

        return (
            <div
                className="platform-like-manager--row"
                key={row.key}
                data-platform={row.key}
                data-checked={checked ? "true" : "false"}
                onDragOver={(event) => {
                    // 允许放置（本弹窗自己的拖拽在 onDrop 里按 tag 校验；外来拖拽不会误触排序）
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                }}
                onDrop={(event) => {
                    event.preventDefault();
                    const from = Number(event.dataTransfer.getData("itemIndex"));
                    const tag = event.dataTransfer.getData("itemTag");
                    if (tag !== DRAG_TAG || !Number.isInteger(from)) {
                        return;
                    }
                    reorder(from, index);
                }}
            >
                {/* 拖拽手柄：复用仓库既有 `DragReceiver` 的 `startDrag` 数据协议（不引新依赖） */}
                <span
                    className="platform-like-manager--handle"
                    role="button"
                    tabIndex={-1}
                    draggable={!busy}
                    title={t("like_sync.platform_manager_drag_hint")}
                    aria-label={t("like_sync.platform_manager_drag_hint")}
                    onDragStart={(event) => {
                        startDrag(event, index, DRAG_TAG);
                    }}
                >
                    <SvgAsset iconName="list-bullet" size={16}></SvgAsset>
                </span>

                {/* 勾选框：MD 是目标，禁用（但仍可拖动参与排序） */}
                <input
                    className="platform-like-manager--checkbox"
                    type="checkbox"
                    checked={checked}
                    disabled={!row.selectable || busy}
                    aria-label={label}
                    onChange={() => togglePlatform(row.key)}
                />

                <span className="platform-like-manager--icon">
                    <PlatformLikeIcon platform={row.key} />
                </span>
                <span className="platform-like-manager--name">{label}</span>
                {!row.selectable ? (
                    <span className="platform-like-manager--badge">
                        {t("like_sync.platform_manager_md_badge")}
                    </span>
                ) : null}
            </div>
        );
    };

    return (
        <div className="modal--platform-like-manager shadow backdrop-color">
            <Base.Header>{t("like_sync.platform_manager_title")}</Base.Header>

            {/* 功能说明 */}
            <div className="platform-like-manager--desc">{t("like_sync.platform_manager_desc")}</div>

            {/* 同步开关（胶囊） */}
            <div className="platform-like-manager--switch-row">
                <span className="platform-like-manager--switch-label">
                    {t("like_sync.platform_manager_sync_switch")}
                </span>
                <button
                    type="button"
                    role="switch"
                    aria-checked={syncEnabled}
                    className="platform-like-manager--switch"
                    data-on={syncEnabled ? "true" : "false"}
                    disabled={busy}
                    onClick={toggleSync}
                >
                    <span className="platform-like-manager--switch-knob" aria-hidden="true" />
                    <span className="platform-like-manager--switch-text">
                        {syncEnabled
                            ? t("like_sync.platform_manager_switch_on")
                            : t("like_sync.platform_manager_switch_off")}
                    </span>
                </button>
            </div>

            {/* 平台顺序提示 */}
            <div className="platform-like-manager--hint">
                {t("like_sync.platform_manager_order_hint")}
            </div>

            {/* 平台列表 */}
            <div className="platform-like-manager--body">
                {loading ? (
                    <div className="platform-like-manager--empty">
                        {t("like_sync.platform_manager_loading")}
                    </div>
                ) : (
                    rows.map(renderRow)
                )}
            </div>

            {/* 底部：同步按钮 */}
            <div className="platform-like-manager--footer">
                <button
                    type="button"
                    className="platform-like-manager--sync"
                    disabled={busy || loading}
                    onClick={() => {
                        void handleSync();
                    }}
                >
                    {busy
                        ? t("like_sync.merge_running")
                        : t("like_sync.platform_manager_sync_button")}
                </button>
            </div>
        </div>
    );
}
