/**
 * @file platform-adapter/main/errors.ts
 * @description
 * 适配器层的错误归一：**区分「用户输入问题」与「接口/网络问题」**（TASKS 验收 5）。
 *
 * 为什么必须区分：
 * - 链接无效（`WJ-2001`）→ UI 应提示「这不是有效的歌单链接，请检查」，重试无意义；
 * - 接口挂了（`WJ-2002`）→ UI 应提示「接口异常，稍后再试」，可以重试；
 * - 需要登录（`WJ-2003`）→ 引导登录，不是错误弹窗；
 * - 平台不支持（`WJ-2004`）→ 引导用别的平台。
 *
 * 错误码分段见 ARCHITECTURE §11（2xxx = 歌单解析/同步）。
 */

import { makeWjError, toWjError } from "@shared/utils/error";
import { PlatformHttpError } from "@shared/platform-http/main/index";
import type { IAdapterResponse } from "./types";

/**
 * 面向用户的平台名。
 *
 * `platform` 故意是 `string` 而不是 `SheetPlatform`：kg（以及将来的 kw）还没进
 * `SheetPlatform` 联合类型，但错误文案必须能翻译它们。未知平台回退成原值。
 */
export function platformDisplayName(platform: string): string {
    if (platform === "wy") {
        return "网易云音乐";
    }
    if (platform === "tx") {
        return "QQ 音乐";
    }
    if (platform === "kg") {
        return "酷狗音乐";
    }
    if (platform === "kw") {
        return "酷我音乐";
    }
    if (platform === "mg") {
        return "咪咕音乐";
    }
    if (platform === "hw") {
        return "华为音乐";
    }
    if (platform === "am") {
        return "Apple Music";
    }
    if (platform === "qishui") {
        return "汽水音乐";
    }
    return platform;
}

/**
 * 校验一次平台响应的 verdict，不通过就抛 `IWjError`。
 *
 * @param response 平台响应
 * @param platform 平台
 * @param context 上下文描述（拼进 `detail`，便于排查）
 * @throws {IWjError}
 */
export function assertVerdictOk(
    response: Pick<IAdapterResponse<unknown>, "verdict" | "status" | "url" | "rawText">,
    platform: string,
    context: string,
): void {
    const name = platformDisplayName(platform);
    if (response.verdict === "ok") {
        return;
    }
    const detail = `${context} | verdict=${response.verdict} status=${response.status} url=${response.url} | ${response.rawText.slice(0, 200)}`;

    if (response.verdict === "headerOrParam") {
        throw makeWjError(
            "WJ-2002",
            `${name}接口拒绝了本次请求（请求头/参数问题）`,
            detail,
        );
    }
    if (response.verdict === "rateLimited") {
        throw makeWjError("WJ-2002", `${name}请求过于频繁，请稍后再试`, detail);
    }
    if (response.verdict === "authFailed") {
        throw makeWjError("WJ-2003", `该歌单需要先登录${name}`, detail);
    }
    throw makeWjError("WJ-2002", `${name}接口返回异常，请稍后再试`, detail);
}

/**
 * 把任意异常归一成 `IWjError`（已经是 `IWjError` 就原样返回）。
 *
 * @param error 异常
 * @param platform 平台
 * @param context 上下文描述
 */
export function toAdapterError(error: unknown, platform: string, context: string): IWjErrorLike {
    // 已经是统一错误：直接用
    if (
        error &&
        typeof error === "object" &&
        typeof (error as { code?: unknown }).code === "string" &&
        /^WJ-\d{4}$/.test(String((error as { code: string }).code))
    ) {
        return error as IWjErrorLike;
    }

    const name = platformDisplayName(platform);
    if (error instanceof PlatformHttpError) {
        const detail = `${context} | kind=${error.kind} status=${error.status} url=${error.url} | ${error.snippet}`;
        if (error.kind === "parse") {
            return makeWjError("WJ-2002", `${name}返回内容无法解析，接口可能已变更`, detail);
        }
        if (error.kind === "timeout") {
            return makeWjError("WJ-2002", `${name}请求超时，请检查网络后重试`, detail);
        }
        if (error.kind === "network") {
            return makeWjError("WJ-2002", `无法连接${name}，请检查网络`, detail);
        }
        if (error.status === 404) {
            return makeWjError("WJ-2002", `${name}歌单不存在或已删除`, detail);
        }
        return makeWjError("WJ-2002", `${name}接口异常（HTTP ${error.status}），请稍后再试`, detail);
    }

    const normalized = toWjError(error, "WJ-2002", `${name}解析失败，请稍后再试`);
    return {
        code: normalized.code,
        message: normalized.message,
        detail: [context, normalized.detail].filter(Boolean).join(" | "),
    };
}

/** 结构等价于 `IWjError`（避免 d.ts 里的全局类型在本文件被当成运行时依赖） */
export interface IWjErrorLike {
    code: WjErrorCode;
    message: string;
    detail?: string;
}
