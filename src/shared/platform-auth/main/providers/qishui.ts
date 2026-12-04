/**
 * @file platform-auth/main/providers/qishui.ts
 * @description
 * 汽水音乐 provider（**抖音扫码授权**，1.2.0 从空实现换成真实现）。
 *
 * ## 协议（三步，全部走统一请求桥）
 *
 * | 步骤 | operation | 关键点 |
 * | --- | --- | --- |
 * | 出码 | `login_qr_key` → `login_qr_create {key}` | 返回 `{ key }` 与 `{ imageUrl }`（`data:image/png;base64,...`） |
 * | 轮询 | `login_qr_check {key}` | `state`: `waiting` / `scanned` / `confirmed` / `expired` / `error` |
 * | 取消 | `login_qr_cancel {key}` | 关弹窗时清理包内的 pending 会话 |
 *
 * ## 凭证怎么落到 `CredentialService`
 *
 * `login_qr_check` 返回 `confirmed` 时，**包已经把会话写进 `sessions` 镜像**
 * （`auth.check()` 里 `sessions.set(...)`）。provider 把它读出来，包成
 * `payload.session = JSON.stringify(session)` 交给上层 —— 形状与
 * `remote-api/index.ts` 的 `decodeQishuiSession` 严格对应，**不要扁平化**。
 *
 * ## 三条硬约束
 *
 * 1. **轮询节奏由上层控制**（`QrSessionManager` + `PLATFORM_POLL_INTERVAL_MS.qishui = 1500`），
 *    本文件**绝不** `setInterval`；
 * 2. **二维码有效期**用基类的表（`PLATFORM_QR_TTL_MS.qishui = 300000`，包内
 *    `expires = now + 300000` 同值），这里不覆盖；
 * 3. **日志里不出现 ticket / accessCode / guard** —— 只记状态名。
 *
 * ## `verified: false`
 *
 * 能力已实现，但**还没在真机上把「扫码 → 落盘 → 重启恢复」跑通**。
 * UI 会显示「未实测」标记（`getLoginablePlatforms()` 的 `verified` 字段）。
 * 真机验证通过后改成 `true` 即可。
 */

import { AbstractPlatformProvider, type IRawQrCode } from "../provider-base";
import {
    resolveProviderBridge,
    type IProviderBridge,
} from "../remote-bridge-port";
import type {
    CredentialVerdict,
    IProviderCredential,
    IProviderDeps,
    IProviderPollResult,
    IProviderUserInfo,
} from "../types";

/** 汽水会话（桥解码器认的那个形状，字段名与包一致） */
interface IQishuiSession {
    deviceId: string;
    userId: string;
    user?: { id?: string; nickname?: string; avatar?: unknown };
    [key: string]: unknown;
}

/** provider 构造参数 */
export interface IQishuiProviderOptions extends IProviderDeps {
    /** 注入的桥（单测用；缺省惰性取生产实现） */
    bridge?: IProviderBridge | null;
}

/**
 * 从 payload 里解出会话（形状不对就返回 null）。
 *
 * @param raw 明文凭证
 * @returns 会话或 null
 */
function readSession(raw: IProviderCredential): IQishuiSession | null {
    const text = raw?.payload?.session;
    if (typeof text !== "string" || !text) {
        return null;
    }
    try {
        const parsed = JSON.parse(text) as IQishuiSession;
        return parsed && typeof parsed === "object" && parsed.userId ? parsed : null;
    } catch {
        return null;
    }
}

/** 抖音头像可能是对象（`{urls,uri,...}`），取不到字符串就放弃 */
function avatarText(value: unknown): string | undefined {
    if (typeof value === "string") {
        return value.trim() || undefined;
    }
    if (value && typeof value === "object") {
        const urls = (value as { urls?: unknown }).urls;
        if (Array.isArray(urls)) {
            const first = urls.find((item) => typeof item === "string");
            return typeof first === "string" ? first : undefined;
        }
    }
    return undefined;
}

/**
 * 汽水 provider。
 */
export class QishuiProvider extends AbstractPlatformProvider {
    readonly platform = "qishui" as const;

    readonly displayName = "汽水音乐";

    /** `tier 1` = 出现在登录入口（设置页可见） */
    readonly tier = 1 as const;

    /** 能力已实现，真机联调未完成 */
    readonly verified = false;

    private readonly injectedBridge: IProviderBridge | null | undefined;

    /**
     * @param options 依赖（可选）
     */
    constructor(options: IQishuiProviderOptions = {}) {
        super(options);
        this.injectedBridge = options.bridge;
    }

    /**
     * 取桥（注入优先，否则惰性解析）。
     *
     * @returns 桥
     * @throws 桥不可用时抛固定文案错误（由上层转成 `WJ-6001`）
     */
    private bridge(): IProviderBridge {
        const bridge = this.injectedBridge ?? resolveProviderBridge("qishui");
        if (!bridge) {
            throw new Error("汽水音乐登录暂不可用（请求桥未就绪）");
        }
        return bridge;
    }

    /**
     * 出码：`login_qr_key` → `login_qr_create`。
     *
     * @returns 二维码内容（`imageUrl` 是 data URL）
     */
    protected async requestQrCode(): Promise<IRawQrCode> {
        const bridge = this.bridge();
        const keyResult = await bridge.request<{ key?: string }>("login_qr_key");
        if (!keyResult.ok) {
            throw new Error(`汽水音乐出码失败（${keyResult.error?.code ?? "unknown"}）`);
        }
        const key = String(keyResult.data?.key ?? "").trim();
        if (!key) {
            throw new Error("汽水音乐出码返回缺少 key");
        }
        const imageResult = await bridge.request<{ imageUrl?: string }>("login_qr_create", { key });
        if (!imageResult.ok) {
            throw new Error(`汽水音乐二维码生成失败（${imageResult.error?.code ?? "unknown"}）`);
        }
        const qrImageUrl = String(imageResult.data?.imageUrl ?? "").trim();
        if (!qrImageUrl) {
            throw new Error("汽水音乐二维码生成失败：没有 imageUrl");
        }
        // `qrContent` 留空：汽水直接给 PNG，本地不需要再渲染一遍文本码
        return { qrContent: "", qrImageUrl, pollKey: key };
    }

    /**
     * 单次轮询。
     *
     * @param pollKey `login_qr_key` 拿到的 key
     * @returns 轮询结果
     */
    async pollQrCode(pollKey: string): Promise<IProviderPollResult> {
        const bridge = this.injectedBridge ?? resolveProviderBridge("qishui");
        if (!bridge) {
            return { status: "error", code: "WJ-6001", message: "汽水音乐登录暂不可用" };
        }
        if (!pollKey) {
            return { status: "expired" };
        }
        try {
            const result = await bridge.request<{ state?: string }>("login_qr_check", {
                key: pollKey,
            });
            if (!result.ok) {
                // 网络 / 风控类失败不判过期（用户的码可能还能扫），交给上层继续轮询
                return {
                    status: "error",
                    code: "WJ-6002",
                    message: "汽水音乐登录状态查询失败",
                };
            }
            const state = String(result.data?.state ?? "").toLowerCase();
            if (state === "waiting" || state === "new") {
                return { status: "waiting" };
            }
            if (state === "scanned") {
                return { status: "scanned" };
            }
            if (state === "expired") {
                return { status: "expired" };
            }
            if (state === "error" || state === "refused") {
                return { status: "error", code: "WJ-6004", message: "汽水音乐拒绝了本次授权" };
            }
            if (state === "confirmed") {
                // 包在 confirmed 时已把会话写进 sessions 镜像，这里直接读
                const session = this.readMirrorSession(bridge);
                if (!session) {
                    return {
                        status: "error",
                        code: "WJ-6003",
                        message: "汽水音乐授权成功但会话读取失败",
                    };
                }
                return {
                    status: "success",
                    raw: { payload: { session: JSON.stringify(session) } },
                };
            }
            return { status: "waiting" };
        } catch {
            return { status: "error", code: "WJ-6002", message: "汽水音乐登录状态查询失败" };
        }
    }

    /**
     * 读桥里的同步会话镜像（不走网络）。
     *
     * @param bridge 桥
     * @returns 会话或 null（形状不对也返回 null）
     */
    private readMirrorSession(bridge: IProviderBridge): IQishuiSession | null {
        try {
            const raw = bridge.sessionSnapshot?.();
            if (!raw || typeof raw !== "object") {
                return null;
            }
            const session = raw as IQishuiSession;
            return session.userId ? session : null;
        } catch {
            return null;
        }
    }

    /**
     * 取用户信息。
     *
     * @param raw 明文凭证
     * @returns 昵称 / 头像 / id
     */
    async getUserInfo(raw: IProviderCredential): Promise<IProviderUserInfo> {
        const session = readSession(raw);
        if (!session) {
            return { nickname: "" };
        }
        return {
            nickname: String(session.user?.nickname ?? "").trim(),
            avatarUrl: avatarText(session.user?.avatar),
            userId: String(session.userId ?? "").trim() || undefined,
        };
    }

    /**
     * 校验登录态（**轻量服务端校验**，不再只看本地 `expiresAt`）。
     *
     * ## 判定口径（必须严格分级，避免把网络抖动误判成掉登录）
     *
     * 1. 解不出带 `userId` 的会话 → `expired`（本地凭证明明坏了，重登没得商量）；
     * 2. 本地 `expiresAt` 已过 → `unknown`（只说明 access code 要续期，包有能力自行续，
     *    这里不拿旧 code 去打服务端，沿用改造前的口径）；
     * 3. 桥缺失（主进程装配异常 / 单测环境）→ `unknown`，**不能** `expired`
     *    —— 否则一次基础设施故障会把所有用户踢下线；
     * 4. 发一条最轻的 `user_playlists{limit:1,offset:0}`（与拉「我喜欢」同源，
     *    见 `platform-adapter/main/adapters/qishui.ts` 的 `findLikedPlaylist`）；
     *    - `ok === true` → `valid`；
     *    - `ok === false && error.code === "auth-required"` → `expired`
     *      （**只有服务端明确说未授权才算掉登录**）；
     *    - 其它失败码（网络 / 超时 / 5xx / 限流 / 未知）→ `unknown`；
     *    - 抛异常 → `unknown`。
     *
     * `index.ts` 的 `checkLogin` 对 `unknown` 保持原状态（只对 `expired` 调
     * `markExpired`），所以这里的分级直接决定「会不会误掉登录」。
     *
     * @param raw 明文凭证
     * @returns 结论
     */
    async checkLogin(raw: IProviderCredential): Promise<CredentialVerdict> {
        const session = readSession(raw);
        if (!session) {
            return "expired";
        }
        const expiresAt = Number(session.expiresAt);
        if (Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt < Date.now()) {
            // 过期只说明 access code 要续期，包有能力自行续；这里仍算「不确定」
            return "unknown";
        }
        const bridge = this.injectedBridge ?? resolveProviderBridge("qishui");
        if (!bridge) {
            // 桥不可用 ≠ 登录失效：保持原状态，等下次启动 / 下次进区再校验
            return "unknown";
        }
        try {
            const result = await bridge.request<unknown>("user_playlists", {
                limit: 1,
                offset: 0,
            });
            if (result.ok === true) {
                return "valid";
            }
            if (result.error?.code === "auth-required") {
                return "expired";
            }
            // 网络 / 超时 / 限流 / 5xx / 未知失败码：一律不确定，绝不误掉登录
            return "unknown";
        } catch {
            return "unknown";
        }
    }
}
