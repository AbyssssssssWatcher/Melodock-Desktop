/**
 * @file platform-auth/main/providers/bodian.ts
 * @description
 * 波点音乐 provider（**扫码授权**，1.2.0 新增）。
 *
 * ## 协议（与汽水几乎同形，细节不同）
 *
 * | 步骤 | operation | 关键点 |
 * | --- | --- | --- |
 * | 出码 | `login_qr_key` → `login_qr_create {key}` | `{ key }` → `{ imageUrl }`（包内用 `qrcode` 生成的 data URL） |
 * | 轮询 | `login_qr_check {key}` | `state`: `waiting` / `scanned` / `confirmed` / `expired` |
 * | 取消 | `login_qr_cancel {key}` | 关弹窗时清包内 pending |
 *
 * ## ⚠️ 轮询间隔必须 ≥ 2 秒
 *
 * 包文档明确要求「间隔至少两秒调用 `login_qr_check`」，低于它会被平台风控。
 * 本文件不自己定节奏 —— 由 `provider-base` 的 `PLATFORM_POLL_INTERVAL_MS.bodian = 2000`
 * 保证（`QrSessionManager` 会再夹一次 `MIN_POLL_INTERVAL_MS`）。
 *
 * ## 二维码有效期
 *
 * 用基类查表（`PLATFORM_QR_TTL_MS.bodian = 300000`），与包内
 * `QR_TTL_MS = 5 * 60 * 1000` 一致，这里不覆盖。
 *
 * ## `verified: false`
 *
 * 与汽水同理：能力已实现，真机「扫码 → 落盘 → 重启恢复」待联调。
 */

import { AbstractPlatformProvider, type IRawQrCode } from "../provider-base";
import { resolveProviderBridge, type IProviderBridge } from "../remote-bridge-port";
import type {
    CredentialVerdict,
    IProviderCredential,
    IProviderDeps,
    IProviderPollResult,
    IProviderUserInfo,
} from "../types";

/** 波点会话（与包的 `BodianSession` 同形） */
interface IBodianSession {
    uid: string;
    token: string;
    user?: { id?: string; nickname?: string; avatarUrl?: string };
    [key: string]: unknown;
}

/** provider 构造参数 */
export interface IBodianProviderOptions extends IProviderDeps {
    /** 注入的桥（单测用） */
    bridge?: IProviderBridge | null;
}

/**
 * 从 payload 里解出会话。
 *
 * @param raw 明文凭证
 * @returns 会话或 null
 */
function readSession(raw: IProviderCredential): IBodianSession | null {
    const text = raw?.payload?.session;
    if (typeof text !== "string" || !text) {
        return null;
    }
    try {
        const parsed = JSON.parse(text) as IBodianSession;
        return parsed && typeof parsed === "object" && parsed.uid && parsed.token ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * 波点 provider。
 */
export class BodianProvider extends AbstractPlatformProvider {
    readonly platform = "bodian" as const;

    readonly displayName = "波点音乐";

    /** 出现在登录入口 */
    readonly tier = 1 as const;

    /** 能力已实现，真机联调未完成 */
    readonly verified = false;

    private readonly injectedBridge: IProviderBridge | null | undefined;

    /**
     * @param options 依赖（可选）
     */
    constructor(options: IBodianProviderOptions = {}) {
        super(options);
        this.injectedBridge = options.bridge;
    }

    /**
     * 取桥。
     *
     * @returns 桥
     * @throws 桥不可用时抛固定文案错误
     */
    private bridge(): IProviderBridge {
        const bridge = this.injectedBridge ?? resolveProviderBridge("bodian");
        if (!bridge) {
            throw new Error("波点音乐登录暂不可用（请求桥未就绪）");
        }
        return bridge;
    }

    /**
     * 出码。
     *
     * @returns 二维码（`imageUrl` 是 data URL）
     */
    protected async requestQrCode(): Promise<IRawQrCode> {
        const bridge = this.bridge();
        const keyResult = await bridge.request<{ key?: string }>("login_qr_key");
        if (!keyResult.ok) {
            throw new Error(`波点音乐出码失败（${keyResult.error?.code ?? "unknown"}）`);
        }
        const key = String(keyResult.data?.key ?? "").trim();
        if (!key) {
            throw new Error("波点音乐出码返回缺少 key");
        }
        const imageResult = await bridge.request<{ imageUrl?: string }>("login_qr_create", { key });
        if (!imageResult.ok) {
            throw new Error(`波点音乐二维码生成失败（${imageResult.error?.code ?? "unknown"}）`);
        }
        const qrImageUrl = String(imageResult.data?.imageUrl ?? "").trim();
        if (!qrImageUrl) {
            throw new Error("波点音乐二维码生成失败：没有 imageUrl");
        }
        return { qrContent: "", qrImageUrl, pollKey: key };
    }

    /**
     * 单次轮询（**间隔由上层保证 ≥2s**）。
     *
     * @param pollKey `login_qr_key` 拿到的 key
     * @returns 轮询结果
     */
    async pollQrCode(pollKey: string): Promise<IProviderPollResult> {
        const bridge = this.injectedBridge ?? resolveProviderBridge("bodian");
        if (!bridge) {
            return { status: "error", code: "WJ-6001", message: "波点音乐登录暂不可用" };
        }
        if (!pollKey) {
            return { status: "expired" };
        }
        try {
            const result = await bridge.request<{ state?: string }>("login_qr_check", {
                key: pollKey,
            });
            if (!result.ok) {
                return { status: "error", code: "WJ-6002", message: "波点音乐登录状态查询失败" };
            }
            const state = String(result.data?.state ?? "").toLowerCase();
            if (state === "waiting") {
                return { status: "waiting" };
            }
            if (state === "scanned") {
                return { status: "scanned" };
            }
            if (state === "expired") {
                return { status: "expired" };
            }
            if (state === "confirmed") {
                const session = this.readMirrorSession(bridge);
                if (!session) {
                    return {
                        status: "error",
                        code: "WJ-6003",
                        message: "波点音乐授权成功但会话读取失败",
                    };
                }
                return {
                    status: "success",
                    raw: { payload: { session: JSON.stringify(session) } },
                };
            }
            return { status: "waiting" };
        } catch {
            return { status: "error", code: "WJ-6002", message: "波点音乐登录状态查询失败" };
        }
    }

    /**
     * 读同步会话镜像。
     *
     * @param bridge 桥
     * @returns 会话或 null
     */
    private readMirrorSession(bridge: IProviderBridge): IBodianSession | null {
        try {
            const raw = bridge.sessionSnapshot?.();
            if (!raw || typeof raw !== "object") {
                return null;
            }
            const session = raw as IBodianSession;
            return session.uid && session.token ? session : null;
        } catch {
            return null;
        }
    }

    /**
     * 取用户信息（走本地会话，不发请求）。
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
            avatarUrl: String(session.user?.avatarUrl ?? "").trim() || undefined,
            userId: String(session.uid ?? "").trim() || undefined,
        };
    }

    /**
     * 校验登录态（本地判据）。
     *
     * @param raw 明文凭证
     * @returns 结论
     */
    async checkLogin(raw: IProviderCredential): Promise<CredentialVerdict> {
        return readSession(raw) ? "valid" : "expired";
    }
}
