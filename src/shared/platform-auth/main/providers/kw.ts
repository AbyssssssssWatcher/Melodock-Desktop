/**
 * @file src/shared/platform-auth/main/providers/kw.ts
 * @description
 * 酷我音乐 provider —— **`tier: 2`（P1 预留，UI 只显示灰行）**。
 *
 * 按 PRD，酷我在 v2 只是「预留位」：设置页可以看到它，但点登录提示「暂不支持」。
 * 等 P1 再实现，届时只需把下面 4 个方法填上，上层状态机与 IPC 不需要任何改动
 * —— 这正是 Provider 抽象要买的东西。
 */

import { AbstractPlatformProvider, type IRawQrCode } from "../provider-base";
import type { CredentialVerdict, IProviderPollResult, IProviderUserInfo } from "../types";

/** 统一的「暂不支持」错误码（与 `src/types/error.d.ts` 的 `WJ-2004` 对齐） */
const NOT_SUPPORTED_CODE = "WJ-2004";

/**
 * 酷我 provider 占位。
 */
export class KwProvider extends AbstractPlatformProvider {
    readonly platform = "kw" as const;

    readonly displayName = "酷我音乐";

    readonly tier = 2 as const;

    readonly verified = false;

    /**
     * @returns 永不返回
     */
    protected async requestQrCode(): Promise<IRawQrCode> {
        throw new Error("酷我音乐登录暂不支持（P1 预留位）");
    }

    /**
     * @returns 固定的 error 状态
     */
    async pollQrCode(): Promise<IProviderPollResult> {
        return { status: "error", code: NOT_SUPPORTED_CODE, message: "酷我音乐登录暂不支持（P1 预留位）" };
    }

    /**
     * @returns 永不返回
     */
    async getUserInfo(): Promise<IProviderUserInfo> {
        throw new Error("酷我音乐登录暂不支持（P1 预留位）");
    }

    /**
     * @returns 永远是 unknown
     */
    async checkLogin(): Promise<CredentialVerdict> {
        return "unknown";
    }
}
