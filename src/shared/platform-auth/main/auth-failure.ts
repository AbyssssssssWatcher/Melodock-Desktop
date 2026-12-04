/**
 * @file platform-auth/main/auth-failure.ts
 * @description
 * **兼容 shim**：判定逻辑已于 T05 下沉到 `@shared/platform-http/main/verdict`。
 *
 * 为什么下沉：`platformRequest` 需要返回 `verdict`，而架构 CS 规则规定
 * 「P0-A/B 绝不 import P0-D」——判定逻辑不能待在 `platform-auth`（P0-D）。
 * 本文件保留全部原有导出，T03/T23 及既有单测的 import 路径无需改动。
 *
 * 新增代码请直接 import `@shared/platform-http/main/verdict`。
 */

export {
    classifyResponse,
    isAuthFailure,
    isHeaderOrParamError,
    shouldBackoff,
    shouldMarkExpired,
    VERDICT_ACTION,
} from "@shared/platform-http/main/verdict";

export type {
    IVerdictPayload,
    RequestAction,
    RequestVerdict,
} from "@shared/platform-http/main/verdict";
