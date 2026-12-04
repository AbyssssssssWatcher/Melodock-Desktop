/**
 * @file 平台账号扫码登录弹窗
 * @description
 * 版面照 Folia 桌面版的登录窗口做：**左边一列平台、右边一块二维码 + 一段话**。
 *
 * ```
 * ┌───────────────┬──────────────────────────────────────────────┐
 * │ 网易云  已登录 │  ● 登录到 QQ音乐                      ✕      │
 * │ QQ音乐  未登录 │                                              │
 * │ 酷狗    未登录 │   ┌────────┐  用手机微信扫码登录              │
 * │               │   │  二维码  │  扫完在手机上点确认             │
 * │               │   └────────┘  [微信扫码] [手机 QQ 扫码]      │
 * └───────────────┴──────────────────────────────────────────────┘
 * ```
 *
 * 与旧版（先选平台、再进二维码页）的区别：平台选择不再是一个独立步骤，而是常驻的左栏，
 * 换平台 = 点左栏另一行，二维码立刻换掉。
 *
 * ## 几条硬约束（踩过的坑，改版面时别踩回去）
 *
 * 1. **关弹窗必须 `closeQrLogin(sessionId)`**：不关的话主进程会一直轮询到
 *    `expiresAt + 30s`，用户关掉弹窗后还在偷偷打平台接口。
 *    这里用「卸载时清理」兜住所有关闭路径（右上角 ×、点遮罩、ESC、代码里 `hideModal()`），
 *    而不是只在某个按钮的 `onClick` 里调一次。
 * 2. **`onQrStateChanged` 的取消函数必须存下来**：弹窗开关几次不取消就是几个监听器。
 * 3. **`state.qr` 在 `qr_shown` 之前是 `undefined`**：直接读 `.qrContent` 会崩，
 *    所以下面统一先取 `session?.qr` 再判空。
 * 4. `expired` 是**终态但会话还在**：刷新按钮走 `refreshQrCode(sessionId)` 复用同一个
 *    `sessionId`，**不关弹窗**（P0-17 验收 4）。
 * 5. **换登录方式 = 重开一次会话**：`tx` 的微信码和手机 QQ 码是两张不同的码，
 *    不能在同一条轮询链上换（旧会话必须 `close`，否则两条链同时推状态）。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { QRCodeCanvas } from "qrcode.react";
import PlatformAuth from "@shared/platform-auth/renderer";
import type { ICapabilities } from "@shared/platform-auth/main/index";
import type { IQrSessionState } from "@shared/platform-auth/main/types";
import "./index.scss";
import { hideModal } from "../..";
import Base from "../Base";
import PlatformIcon from "@/renderer/components/PlatformIcon";
import SvgAsset from "@/renderer/components/SvgAsset";
import albumImg from "@/assets/imgs/album-cover.jpg";
import { setFallbackAlbum } from "@/renderer/utils/img-on-error";
import { getPlatformMeta, getPlatformName } from "@/common/platform-meta";
import {
    formatQrExpiry,
    resolveAccountName,
    sortLoginablePlatforms,
    type ILoginablePlatformInfo,
} from "@/renderer/utils/platform-account";
import { resolveQrScanAppName } from "./login-copy";

interface IPlatformAuthProps {
    /**
     * 直接进入某个平台的扫码阶段（下拉里点「登录已失效」的账号行时用）。
     * 不传则停在「选一个平台」的空态，等用户点左栏。
     */
    initialPlatform?: OnlinePlatform;
}

/** 二维码画布边长（px）。176 = Folia 登录窗口里的尺寸，30cm 外也能扫 */
const QR_CODE_SIZE = 176;

/** 状态为 `requesting` 时用的占位会话（还没有 sessionId） */
function createPendingSession(platform: OnlinePlatform): IQrSessionState {
    return {
        sessionId: "",
        platform,
        status: "requesting",
        updatedAt: Date.now(),
    };
}

/**
 * 造一个本地兜底错误态。
 *
 * 桥本身抛错（IPC 未注册 / 主进程未注入）时没有任何 `QR_STATE_CHANGED` 事件可等，
 * 必须自己构造一个 `error` 会话，否则弹窗会永远停在「正在获取二维码…」。
 *
 * @param platform 平台
 * @param message 面向用户的失败原因
 * @param sessionId 已知的会话 id（为空表示会话都没建起来）
 * @returns 错误态会话
 */
function createErrorSession(
    platform: OnlinePlatform,
    message: string,
    sessionId = "",
): IQrSessionState {
    return {
        sessionId,
        platform,
        status: "error",
        error: { code: "RENDERER_BRIDGE_ERROR", message },
        updatedAt: Date.now(),
    };
}

/**
 * 平台账号扫码登录弹窗。
 *
 * @param props 见 {@link IPlatformAuthProps}
 * @returns 弹窗元素
 */
export default function PlatformAuthModal(props: IPlatformAuthProps) {
    const { initialPlatform } = props;

    /** 左栏当前选中的平台（没有就是空态：右栏请用户先选一个） */
    const [chosen, setChosen] = useState<OnlinePlatform | null>(initialPlatform ?? null);
    /** 可登录平台（来自主进程 `getCapabilities()`，**不写死**） */
    const [capabilities, setCapabilities] = useState<ICapabilities | null>(null);
    const [capabilitiesLoading, setCapabilitiesLoading] = useState(false);
    const [capabilitiesError, setCapabilitiesError] = useState("");
    /** 各平台账号（左栏每行的「已登录 · 昵称」和右栏的账号面板都靠它） */
    const [accounts, setAccounts] = useState<IAccount.IPlatformAccount[]>([]);
    /** 当前扫码会话快照 */
    const [session, setSession] = useState<IQrSessionState | null>(null);
    /** 刷新 / 重试按钮是否在进行中（防止连点开出两条轮询链） */
    const [busy, setBusy] = useState(false);
    /** 倒计时用的「此刻」，只在本组件里跳秒，不影响任何全局时钟 */
    const [now, setNow] = useState(() => Date.now());
    /** 每个平台上次用的登录方式（换平台回来时还停在他选的那条通道上） */
    const [methods, setMethods] = useState<Record<string, string>>({});

    /** 当前会话 id（用于 `closeQrLogin` 与事件去重） */
    const sessionIdRef = useRef<string>("");
    /** 当前会话所属平台（用于过滤别的弹窗/上次遗留的事件） */
    const activePlatformRef = useRef<OnlinePlatform | null>(initialPlatform ?? null);
    /** 组件是否还挂着：`startQrLogin` 这类异步回来后要判，避免 setState on unmounted */
    const mountedRef = useRef(true);

    /**
     * 合并一份新快照。
     *
     * `updatedAt` 比较是为了防「乱序覆盖」：`startQrLogin()` 的 `await` 结果可能比
     * 事件推送更晚到，直接 `setSession` 会把已经走到 `qr_shown` 的状态打回 `requesting`。
     *
     * @param next 新快照
     */
    const applySession = useCallback((next: IQrSessionState) => {
        if (next.sessionId) {
            sessionIdRef.current = next.sessionId;
        }
        setSession((prev) => {
            if (prev && prev.sessionId === next.sessionId && prev.updatedAt > next.updatedAt) {
                return prev;
            }
            return next;
        });
    }, []);

    /**
     * 关掉主进程侧的当前会话。
     *
     * 幂等：`sessionIdRef` 先清空再调用，重复进这里不会重复 close。
     *
     * ⚠️ 这里必须 try/catch：`closeCurrentSession` 会在 effect 的清理函数里被调用，
     * 而 `PlatformAuth` 在 preload 未注入时是**同步抛错**的。清理函数里抛出去
     * 没人能接，React 会直接把整棵树卸载掉。
     */
    const closeCurrentSession = useCallback(() => {
        const sessionId = sessionIdRef.current;
        sessionIdRef.current = "";
        activePlatformRef.current = null;
        if (!sessionId) {
            return;
        }
        try {
            // `closeQrLogin` 的契约是「不抛错」，这里仍然兜一层：关弹窗路径上不该弹任何错
            PlatformAuth.closeQrLogin(sessionId).catch(() => undefined);
        } catch {
            // 桥不可用 = 主进程也没在轮询，无需处理
        }
    }, []);

    /** 拉账号（登录成功后左栏那行要立刻变成「已登录 · 昵称」） */
    const loadAccounts = useCallback(async () => {
        try {
            const list = await PlatformAuth.getAccounts();
            if (mountedRef.current) {
                setAccounts(Array.isArray(list) ? list : []);
            }
        } catch {
            // 读不到账号不影响登录本身，左栏退回「未登录」文案
        }
    }, []);

    /**
     * 开始一个平台的扫码会话。
     *
     * @param platform 平台
     * @param method 登录方式 id（空 = 该平台的默认通道）
     */
    const startLogin = useCallback(
        async (platform: OnlinePlatform, method = "") => {
            // 先关掉上一个：换平台、换登录方式都会走到这里
            closeCurrentSession();
            activePlatformRef.current = platform;
            setChosen(platform);
            setMethods((prev) => ({ ...prev, [platform]: method }));
            // 立刻「正在获取二维码…」，用户看不到任何空白过渡
            setSession(createPendingSession(platform));

            try {
                const next = await PlatformAuth.startQrLogin(platform, method);
                if (!mountedRef.current) {
                    // 出码期间用户把弹窗关了 → 补一次 close，别让主进程空转
                    if (next?.sessionId) {
                        PlatformAuth.closeQrLogin(next.sessionId).catch(() => undefined);
                    }
                    return;
                }
                if (next) {
                    applySession(next);
                }
            } catch (error) {
                if (!mountedRef.current) {
                    return;
                }
                setSession(
                    createErrorSession(
                        platform,
                        (error as Error)?.message || "获取二维码失败，请重试",
                    ),
                );
            }
        },
        [applySession, closeCurrentSession],
    );

    /**
     * 点左栏一行：已登录的看账号面板，没登录的直接出码。
     *
     * @param info 平台信息
     */
    const choosePlatform = useCallback(
        (info: ILoginablePlatformInfo) => {
            const account = accounts.find((item) => item.platform === info.platform);
            if (account && account.status !== "guest") {
                // 已登录：不进扫码，把这次会话收掉，右栏换成账号面板
                closeCurrentSession();
                setSession(null);
                setChosen(info.platform);
                return;
            }
            void startLogin(info.platform, methods[info.platform] ?? "");
        },
        [accounts, closeCurrentSession, methods, startLogin],
    );

    /**
     * 二维码状态订阅。
     *
     * 放在「卸载清理」effect **之前**声明：React 按声明顺序执行清理函数，
     * 这样卸载时先解订阅、再 `closeQrLogin`，`close` 触发的 `cancelled` 事件
     * 不会打到已经卸载的组件上。
     */
    useEffect(() => {
        let unsubscribe: (() => void) | undefined;
        try {
            unsubscribe = PlatformAuth.onQrStateChanged((next) => {
                if (!mountedRef.current || !next) {
                    return;
                }
                // 不是本弹窗正在处理的平台 → 忽略（别的会话 / 上一次遗留的推送）
                if (!activePlatformRef.current || next.platform !== activePlatformRef.current) {
                    return;
                }
                // sessionId 已知时必须是同一个会话；`refreshQrCode` 复用 sessionId，所以不会误杀
                if (sessionIdRef.current && next.sessionId !== sessionIdRef.current) {
                    return;
                }
                applySession(next);
            });
        } catch {
            /**
             * 桥不可用（preload 未注入）时 `onQrStateChanged` 同步抛错。
             * 降级后果：二维码能出但状态不会自动推进 —— 比整个弹窗崩掉好。
             */
            unsubscribe = undefined;
        }

        return () => {
            if (typeof unsubscribe === "function") {
                try {
                    unsubscribe();
                } catch {
                    // 卸载路径不抛错
                }
            }
        };
    }, [applySession]);

    /**
     * 卸载清理：必须放最后声明。
     *
     * 关弹窗的所有路径（右上角 ×、点遮罩、ESC、`hideModal()`）最终都会卸载本组件，
     * 所以「一定要 `closeQrLogin`」这条约束在这里兜最稳 —— 不用在每个按钮上重复写。
     */
    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            closeCurrentSession();
        };
    }, [closeCurrentSession]);

    /**
     * 拉可登录平台列表。
     *
     * 用 `getCapabilities()` 而不是写死 `["wy","tx","kg"]`：provider 的交付层级由主进程决定，
     * 写死会多出「点了必报错」的项。平台的扫码通道（`methods`）也在这里下发。
     */
    const loadCapabilities = useCallback(async () => {
        setCapabilitiesLoading(true);
        setCapabilitiesError("");
        try {
            const result = await PlatformAuth.getCapabilities();
            if (!mountedRef.current) {
                return;
            }
            if (!result) {
                setCapabilities(null);
                setCapabilitiesError("读取可登录平台失败");
                return;
            }
            setCapabilities(result);
        } catch (error) {
            if (!mountedRef.current) {
                return;
            }
            setCapabilities(null);
            setCapabilitiesError((error as Error)?.message || "读取可登录平台失败");
        } finally {
            if (mountedRef.current) {
                setCapabilitiesLoading(false);
            }
        }
    }, []);

    useEffect(() => {
        loadCapabilities();
        loadAccounts();
    }, [loadCapabilities, loadAccounts]);

    /** 带 `initialPlatform` 进来时：直接开扫码，不停在空态 */
    useEffect(() => {
        if (initialPlatform) {
            void startLogin(initialPlatform);
        }
        // 只在挂载时按初始平台开一次；之后换平台由用户点击驱动
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    /** 二维码有效期内每秒刷新剩余时间（`expired` 之后就不再跳了） */
    const qrStatusAlive = session?.status === "qr_shown" || session?.status === "scanning";
    useEffect(() => {
        if (!qrStatusAlive) {
            return undefined;
        }
        setNow(Date.now());
        const timer = window.setInterval(() => {
            setNow(Date.now());
        }, 1000);
        return () => {
            window.clearInterval(timer);
        };
    }, [qrStatusAlive, session?.sessionId]);

    /** 登录成功之后把账号列表刷新一遍（左栏那行要变成昵称 + 头像） */
    useEffect(() => {
        if (session?.status === "success") {
            void loadAccounts();
        }
    }, [session?.status, loadAccounts]);

    /**
     * 刷新二维码（过期 / 手动）。
     *
     * 复用 `sessionId`，弹窗不关。若主进程说会话已经不在了（返回 `null`），
     * 就重开一个 —— 否则用户点「刷新」会看到按钮转一圈什么都没变。
     */
    const handleRefresh = useCallback(async () => {
        const platform = activePlatformRef.current;
        const sessionId = sessionIdRef.current;
        setBusy(true);
        try {
            if (sessionId) {
                const next = await PlatformAuth.refreshQrCode(sessionId);
                if (!mountedRef.current) {
                    return;
                }
                if (next) {
                    applySession(next);
                    return;
                }
            }
            if (platform) {
                await startLogin(platform, methods[platform] ?? "");
            }
        } catch (error) {
            if (!mountedRef.current) {
                return;
            }
            if (platform) {
                setSession(
                    createErrorSession(
                        platform,
                        (error as Error)?.message || "刷新二维码失败，请重试",
                        sessionId,
                    ),
                );
            }
        } finally {
            if (mountedRef.current) {
                setBusy(false);
            }
        }
    }, [applySession, methods, startLogin]);

    /** 退出某个平台的登录 */
    const handleLogout = useCallback(
        async (platform: OnlinePlatform) => {
            setBusy(true);
            try {
                await PlatformAuth.logout(platform);
                await loadAccounts();
            } catch {
                // 登出失败不弹错：账号面板会照旧显示，用户能再点一次
            } finally {
                if (mountedRef.current) {
                    setBusy(false);
                }
            }
        },
        [loadAccounts],
    );

    // -----------------------------------------------------------------------
    // 派生数据
    // -----------------------------------------------------------------------

    const platforms = sortLoginablePlatforms(capabilities?.loginablePlatforms);
    const chosenInfo = platforms.find((item) => item.platform === chosen) ?? null;
    const chosenAccount = chosen ? accounts.find((item) => item.platform === chosen) ?? null : null;
    const platformName = chosen ? getPlatformName(chosen) : "";
    const brandColor = chosen ? getPlatformMeta(chosen).color : "var(--textTertiary)";
    const currentSession = session && chosen && session.platform === chosen ? session : null;
    const qrInfo = currentSession?.qr;
    /** 本地算出来的剩余毫秒；主进程还没推 `expired` 时先靠它兜住「码已经不能扫了」 */
    const remainingMs = qrInfo ? qrInfo.expiresAt - now : 0;
    const remainingText = formatQrExpiry(remainingMs);
    const loginMethods = chosenInfo?.methods ?? [];
    const activeMethod = chosen ? methods[chosen] ?? "" : "";
    /** 已登录、又没有正在进行的登录 → 右栏画账号面板 */
    const showAccount = !currentSession && Boolean(chosenAccount) && chosenAccount?.status !== "guest";
    const isSuccess = currentSession?.status === "success";

    // -----------------------------------------------------------------------
    // 左栏：一行一个平台
    // -----------------------------------------------------------------------

    /** 一行下面的那行小字：已登录是谁 / 未登录 / 登录已失效 */
    const renderRowNote = (info: ILoginablePlatformInfo) => {
        const account = accounts.find((item) => item.platform === info.platform);
        if (account?.status === "loggedIn") {
            return (
                <span className="platform-auth--row-note" data-tone="ok">
                    <i className="platform-auth--row-dot" />
                    {resolveAccountName(account)}
                </span>
            );
        }
        if (account?.status === "expired") {
            return (
                <span className="platform-auth--row-note" data-tone="warn">
                    登录已失效，点一下重新扫码
                </span>
            );
        }
        return <span className="platform-auth--row-note">未登录</span>;
    };

    const renderAside = () => {
        if (capabilitiesLoading && !capabilities) {
            return (
                <div className="platform-auth--aside-empty">
                    <div className="platform-auth--spinner" />
                </div>
            );
        }
        if (capabilitiesError) {
            return (
                <div className="platform-auth--aside-empty">
                    <span>{capabilitiesError}</span>
                    <button type="button" className="platform-auth--link" onClick={() => void loadCapabilities()}>
                        重试
                    </button>
                </div>
            );
        }
        if (platforms.length === 0) {
            return <div className="platform-auth--aside-empty">当前版本暂不支持扫码登录</div>;
        }
        return platforms.map((info) => {
            const account = accounts.find((item) => item.platform === info.platform);
            const selected = info.platform === chosen;
            return (
                <button
                    type="button"
                    key={info.platform}
                    className="platform-auth--row"
                    data-chosen={selected || undefined}
                    onClick={() => choosePlatform(info)}
                >
                    <i
                        className="platform-auth--row-bar"
                        aria-hidden
                        style={{ background: getPlatformMeta(info.platform).color }}
                    />
                    <PlatformIcon platform={info.platform} size={30} />
                    <span className="platform-auth--row-text">
                        <span className="platform-auth--row-name">{getPlatformName(info.platform)}</span>
                        {renderRowNote(info)}
                    </span>
                    {account?.avatarUrl ? (
                        <img
                            className="platform-auth--row-avatar"
                            src={account.avatarUrl}
                            onError={setFallbackAlbum}
                            alt=""
                        />
                    ) : null}
                </button>
            );
        });
    };

    // -----------------------------------------------------------------------
    // 右栏：那一块画（二维码 / 头像 / 空框）
    // -----------------------------------------------------------------------

    /** 二维码那块画：账号头像 / 等码、出码、已扫、过期、失败各一幅 */
    const renderQrPicture = () => {
        // 已登录的账号面板：这一块画的是人，不是码
        if (showAccount) {
            return chosenAccount?.avatarUrl ? (
                <img
                    className="platform-auth--tile-avatar"
                    src={chosenAccount.avatarUrl}
                    onError={setFallbackAlbum}
                    alt=""
                />
            ) : (
                <span className="platform-auth--tile-plate">
                    <SvgAsset iconName="user" size={38} />
                </span>
            );
        }

        const status = currentSession?.status ?? "requesting";

        if (status === "requesting") {
            return (
                <span className="platform-auth--tile-plate">
                    <span className="platform-auth--spinner" data-size="lg" />
                </span>
            );
        }

        if (status === "error") {
            return (
                <span className="platform-auth--tile-plate" data-tone="error">
                    <SvgAsset iconName="question-mark-circle" size={34} />
                </span>
            );
        }

        if ((status === "expired" || (status === "qr_shown" && remainingMs <= 0)) && !isSuccess) {
            return (
                <span className="platform-auth--tile-plate" data-tone="warn">
                    <SvgAsset iconName="clock" size={34} />
                </span>
            );
        }

        if (status === "cancelled") {
            return (
                <span className="platform-auth--tile-plate">
                    <SvgAsset iconName="x-mark" size={32} />
                </span>
            );
        }

        if (status === "success") {
            return (
                <img
                    className="platform-auth--tile-avatar"
                    src={currentSession?.account?.avatarUrl || albumImg}
                    onError={setFallbackAlbum}
                    alt=""
                />
            );
        }

        if (!qrInfo) {
            return (
                <span className="platform-auth--tile-plate">
                    <span className="platform-auth--spinner" data-size="lg" />
                </span>
            );
        }

        // qr_shown / scanning / confirmed：都画码，已扫之后压暗
        return (
            <>
                {qrInfo.qrImageUrl ? (
                    <img
                        className="platform-auth--qr-image"
                        data-dimmed={status !== "qr_shown" || undefined}
                        src={qrInfo.qrImageUrl}
                        alt={`${platformName}登录二维码`}
                    />
                ) : (
                    /**
                     * 网易云只给 `qrContent`（一个 URL），需要本地渲染。
                     * 用 canvas 而不是 img：不用把 base64 塞进 DOM，也方便调尺寸。
                     */
                    <QRCodeCanvas
                        value={qrInfo.qrContent}
                        size={QR_CODE_SIZE}
                        marginSize={2}
                        level="M"
                        style={{ opacity: status === "qr_shown" ? 1 : 0.18 }}
                    />
                )}
                {status !== "qr_shown" ? (
                    <span className="platform-auth--qr-mask">
                        <SvgAsset iconName={status === "scanning" ? "check-circle" : "rolling-1s"} size={30} />
                    </span>
                ) : null}
            </>
        );
    };

    /** 二维码那块画的底色：码要在白底上才扫得出来 */
    const tileOnWhite = Boolean(qrInfo) && !isSuccess && !showAccount;
    /** 正在等平台出码：只有这一刻才画那几圈扩散的光 */
    const isWaiting = !showAccount && (currentSession?.status ?? "requesting") === "requesting";

    // -----------------------------------------------------------------------
    // 右栏：标题 / 说明 / 按钮
    // -----------------------------------------------------------------------

    /** 一句话标题（Folia 的 headline：说「现在发生什么」，不是「请操作」） */
    const headline = (() => {
        if (!chosen) {
            return "选一个平台登录";
        }
        if (isSuccess) {
            return `已登录 ${platformName}`;
        }
        if (showAccount) {
            return resolveAccountName(chosenAccount);
        }
        switch (currentSession?.status) {
            case "requesting":
                return "正在获取二维码…";
            case "error":
                return "二维码获取失败";
            case "expired":
                return "二维码已失效";
            case "cancelled":
                return "扫码已取消";
            case "scanning":
                return "已扫码，请在手机上确认";
            case "confirmed":
                return "正在登录…";
            case "qr_shown":
                /*
                 * 扫码 App 与平台名不一定相同：汽水的码是抖音下发的，必须用抖音扫。
                 * 映射在 `./login-copy`（纯函数、可单测），其它平台仍用平台自己的名字。
                 */
                return loginMethods.length > 0
                    ? `用手机${activeMethod === "qq" ? " QQ" : "微信"}扫码登录`
                    : `用${resolveQrScanAppName(chosen, platformName)} App 扫码登录`;
            default:
                return `登录到 ${platformName}`;
        }
    })();

    /** 说明那一段：把「为什么/怎么办」写清楚，按钮负责动作 */
    const note = (() => {
        if (!chosen) {
            return "左侧选一个平台，扫一扫就能把歌单和日推接进来。";
        }
        if (isSuccess) {
            return `${platformName}账号已经接上，歌单和日推会自动同步。`;
        }
        if (showAccount) {
            const id = chosenAccount?.userId ? ` · ID: ${String(chosenAccount.userId)}` : "";
            return chosenAccount?.status === "expired"
                ? "登录已经失效，重新扫一次就能恢复。"
                : `${platformName}${id}`;
        }
        switch (currentSession?.status) {
            case "requesting":
                return "正在向平台申请二维码";
            case "error":
                return currentSession?.error?.message || "请重试";
            case "expired":
                return "点击刷新，不用重新选平台";
            case "cancelled":
                return "手机上点了取消，可以重新扫码";
            case "scanning":
                return "手机上点「确认」后会自动完成";
            case "confirmed":
                return "正在用这次授权换登录凭证";
            case "qr_shown":
                return remainingText ? `二维码 ${remainingText}后失效` : "二维码即将失效";
            default:
                return "";
        }
    })();

    /** 登录方式选择器（只有多通道平台才会出现） */
    const renderMethods = () => {
        if (loginMethods.length < 2) {
            return null;
        }
        return (
            <div className="platform-auth--methods" role="tablist" aria-label="登录方式">
                {loginMethods.map((method) => (
                    <button
                        type="button"
                        key={method.id}
                        role="tab"
                        aria-selected={activeMethod === method.id || (!activeMethod && method.id === loginMethods[0].id)}
                        className="platform-auth--method"
                        data-active={
                            (activeMethod === method.id || (!activeMethod && method.id === loginMethods[0].id)) || undefined
                        }
                        disabled={busy}
                        title={method.note}
                        onClick={() => {
                            if (busy || !chosen || activeMethod === method.id) {
                                return;
                            }
                            void startLogin(chosen, method.id);
                        }}
                    >
                        {method.label}
                    </button>
                ))}
            </div>
        );
    };

    /** 主按钮（一行，最多两个） */
    const renderActions = () => {
        if (!chosen) {
            return null;
        }
        if (isSuccess) {
            return (
                <button type="button" className="platform-auth--button" data-primary="true" onClick={() => hideModal()}>
                    完成
                </button>
            );
        }
        if (showAccount) {
            return (
                <>
                    <button
                        type="button"
                        className="platform-auth--button"
                        data-primary="true"
                        disabled={busy}
                        onClick={() => void startLogin(chosen, activeMethod)}
                    >
                        {chosenAccount?.status === "expired" ? "重新扫码" : "重新登录"}
                    </button>
                    <button
                        type="button"
                        className="platform-auth--button"
                        disabled={busy}
                        onClick={() => void handleLogout(chosen)}
                    >
                        退出登录
                    </button>
                </>
            );
        }
        if (currentSession?.status === "error" || currentSession?.status === "cancelled") {
            return (
                <button
                    type="button"
                    className="platform-auth--button"
                    data-primary="true"
                    disabled={busy}
                    onClick={() => void startLogin(chosen, activeMethod)}
                >
                    重试
                </button>
            );
        }
        if (currentSession?.status === "expired" || (currentSession?.status === "qr_shown" && remainingMs <= 0)) {
            return (
                <button
                    type="button"
                    className="platform-auth--button"
                    data-primary="true"
                    disabled={busy}
                    onClick={() => void handleRefresh()}
                >
                    刷新二维码
                </button>
            );
        }
        return null;
    };

    return (
        <Base withBlur={false}>
            <div
                className="modal--platform-auth-container shadow backdrop-color"
                style={{ ["--pa-tint" as string]: brandColor }}
                data-chosen={chosen ?? undefined}
                data-ring={isWaiting || undefined}
            >
                <aside className="platform-auth--aside">{renderAside()}</aside>

                <section className="platform-auth--main">
                    <header className="platform-auth--head">
                        <span className="platform-auth--head-mark" aria-hidden>
                            {chosen ? <PlatformIcon platform={chosen} size={22} /> : <SvgAsset iconName="user" size={18} />}
                        </span>
                        <h2 className="platform-auth--head-title">
                            {chosen ? `登录到 ${platformName}` : "登录到 MeloDock"}
                        </h2>
                        <button
                            type="button"
                            className="platform-auth--close"
                            title="关闭"
                            onClick={() => hideModal()}
                        >
                            <SvgAsset iconName="x-mark" size={16} />
                        </button>
                    </header>

                    <div className="platform-auth--body">
                        <div
                            className="platform-auth--tile"
                            data-white={tileOnWhite || undefined}
                            data-empty={!chosen || undefined}
                        >
                            {chosen ? renderQrPicture() : <SvgAsset iconName="user" size={38} />}
                        </div>

                        <div className="platform-auth--msg">
                            <h3 className="platform-auth--headline">{headline}</h3>
                            {note ? <p className="platform-auth--note">{note}</p> : null}
                            {renderMethods()}
                            <div className="platform-auth--actions">{renderActions()}</div>
                        </div>
                    </div>
                </section>
            </div>
        </Base>
    );
}
