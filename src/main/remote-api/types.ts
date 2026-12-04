/**
 * @file src/main/remote-api/types.ts
 * @description
 * 统一请求桥的**契约**（三平台同形，上层不需要知道是哪一家）。
 *
 * ## 为什么三家的错误码要收敛成同一套
 *
 * 三个第三方包各自定义了自己的 `code`（汽水 6 个、波点 7 个、酷狗干脆是裸对象），
 * 上层（`platform-adapter` 的适配器、`like-sync` 兜底链路）不该为每家写一遍分支。
 * 所以这里定 6 个固定 code，**多一个都不行**：
 *
 * | code | 含义 | 调用方该做什么 |
 * | --- | --- | --- |
 * | `unsupported` | 操作不在白名单 / 平台不支持 | 静默跳过，不重试 |
 * | `invalid-response` | 响应无法解析（含包内部抛的任何未知异常） | 记日志，别重试 |
 * | `auth-required` | 未登录 / 会话失效 | 引导登录 |
 * | `unavailable` | 平台临时不可用（风控 / 地区限制 / 令牌刷新失败） | 可稍后重试 |
 * | `network` | 网络层失败 | 可重试 |
 * | `not-playable` | 资源不可播（只有加密音频等） | 换源，不要重试同一资源 |
 *
 * ## 安全约定（跨层硬约束）
 *
 * `message` **永远是本文件里的一句固定英文**，绝不携带上游文案 —— 汽水 / 波点的
 * fetch 异常可能把带凭证的 URL 塞进 `error.message`，一旦原样回传就等于把凭证
 * 越过了主进程边界。上游细节只写主进程日志，且只写 `operation` / `status` /
 * `error_code` 三个字段（见 `IRemoteApiLogger`）。
 *
 * 本文件刻意**不 import 任何 Electron / 第三方包**：它要能被单测直接加载。
 */

/** 支持统一桥的三个平台（`wy` / `tx` 走既有 `platform-http`，不在这里） */
export type RemotePlatform = "qishui" | "bodian" | "kugou";

/** 跨层只允许出现这六个错误码 */
export type RemoteErrorCode =
    | "unsupported"
    | "invalid-response"
    | "auth-required"
    | "unavailable"
    | "network"
    | "not-playable";

/** 一次请求的结果（判别联合，`ok` 为 false 时一定有 `error`） */
export type IRemoteApiResult<T = unknown> =
    | { ok: true; data: T }
    | {
          ok: false;
          error: {
              /** 收敛后的固定 code */
              code: RemoteErrorCode;
              /** 固定英文文案（见 `REMOTE_ERROR_MESSAGES`），不含上游内容 */
              message: string;
              /** 平台业务码（纯数字串，≤12 位；不是数字就丢弃） */
              upstreamCode?: string;
          };
      };

/** 每个 code 对应的**唯一**英文文案（不随平台/操作变化） */
export const REMOTE_ERROR_MESSAGES: Readonly<Record<RemoteErrorCode, string>> = Object.freeze({
    unsupported: "This operation is not available for the platform",
    "invalid-response": "The platform returned an unusable response",
    "auth-required": "Sign in to the platform first",
    unavailable: "The platform is temporarily unavailable",
    network: "The platform could not be reached",
    "not-playable": "The track is not playable",
});

/** 所有 code 的运行时可枚举清单（单测用它做穷尽性断言） */
export const REMOTE_ERROR_CODES: readonly RemoteErrorCode[] = Object.freeze([
    "unsupported",
    "invalid-response",
    "auth-required",
    "unavailable",
    "network",
    "not-playable",
]);

/** 桥的状态快照（`status()` 的返回，永不抛错） */
export interface IRemoteApiStatus {
    /** 桥自身是否可用（模块能否加载 / 实例能否构建） */
    available: boolean;
    /** 当前是否有可用的登录态 */
    authenticated: boolean;
    /** 不可用原因（**固定文案**，不含凭证 / 路径 / 上游原文） */
    error: string | null;
}

/** 统一请求桥（三平台实现同一个接口） */
export interface IRemoteApiBridge {
    /** 平台标识 */
    readonly platform: RemotePlatform;
    /**
     * 发一次请求。
     *
     * **永不抛异常**：任何失败都收敛成 `{ ok: false, error }`。
     *
     * @param operation 操作名（必须在 `allowlist.ts` 的白名单里）
     * @param params 平台参数（原样交给包；undefined 值由包自行忽略）
     * @returns 统一结果
     */
    request<T = unknown>(
        operation: string,
        params?: Record<string, unknown>,
    ): Promise<IRemoteApiResult<T>>;
    /** 取状态快照（同步、永不抛错） */
    status(): IRemoteApiStatus;
    /**
     * 取**同步会话镜像**的当前值（可选能力；汽水 / 波点实现，酷狗没有镜像）。
     *
     * 用途：扫码成功后包已经把会话写进镜像（`sessions.set`），provider 要把它
     * 包成 `payload.session` 交给 `CredentialService`。没有这个出口，provider
     * 只能再发一次网络请求才拿得到会话，而且拿不全（`login_status` 只回用户资料）。
     *
     * ⚠️ 返回值含凭证，**只在主进程内存里转手**，不进日志、不进 IPC。
     *
     * @returns 会话对象或 null
     */
    sessionSnapshot?(): unknown;
    /** 释放资源（可选；三家目前都没有长连接，保留给后续） */
    dispose?(): void;
}

/** 主进程日志口（只允许写不含凭证的短字段） */
export interface IRemoteApiLogger {
    /** 正常信息 */
    info(message: string, extra?: unknown): void;
    /** 可恢复的异常（风控、单次失败） */
    warn(message: string, extra?: unknown): void;
    /** 不可恢复（模块加载失败等） */
    error(message: string, extra?: unknown): void;
}

/** 上游失败的结构化摘要（**这是唯一允许进日志的形态**） */
export interface IUpstreamFailureSummary {
    /** 操作名 */
    operation: string;
    /** HTTP / 业务 status（拿不到就不写这个键） */
    status?: number;
    /** 平台错误码（只保留纯数字串） */
    errorCode?: string;
    /** 异常种类（只取类名 / `object`，不取 message） */
    kind: string;
}

/** 上游业务码只接受纯数字串，长度 ≤12 —— 防止把整段文案当码塞进 IPC */
const UPSTREAM_CODE_PATTERN = /^\d{1,12}$/;

/**
 * 构造一个失败结果。
 *
 * @param code 固定错误码
 * @param upstreamCode 平台业务码（会被校验，非纯数字直接丢弃）
 * @returns 失败结果
 */
export function remoteFailure(
    code: RemoteErrorCode,
    upstreamCode?: string | number,
): IRemoteApiResult<never> {
    const normalized =
        typeof upstreamCode === "number"
            ? String(upstreamCode)
            : typeof upstreamCode === "string"
              ? upstreamCode.trim()
              : "";

    return {
        ok: false,
        error: {
            code,
            // 文案只能来自固定表：**不要**在这里拼上游 message
            message: REMOTE_ERROR_MESSAGES[code],
            ...(UPSTREAM_CODE_PATTERN.test(normalized) ? { upstreamCode: normalized } : {}),
        },
    };
}

/**
 * 构造一个成功结果。
 *
 * @param data 数据
 * @returns 成功结果
 */
export function remoteSuccess<T>(data: T): IRemoteApiResult<T> {
    return { ok: true, data };
}

/**
 * 把任意异常收敛成跨层可接受的 6 个 code。
 *
 * ## 只读三个字段，别的一概不碰
 *
 * 上游异常的 `message` / `url` / `config` / `cookie` 字段都可能带凭证，
 * 所以这里**只**取 `code`（字符串形态的业务码）与数字 `status`，
 * 再按固定映射表转码。命中不了的一律 `invalid-response`。
 *
 * @param error 包抛出的任意值
 * @returns 固定 code + 可选业务码
 */
export function classifyUpstreamError(error: unknown): {
    code: RemoteErrorCode;
    upstreamCode?: string;
} {
    if (!error || typeof error !== "object") {
        return { code: "invalid-response" };
    }
    const record = error as Record<string, unknown>;
    const rawCode = record.code;
    const upstreamCode =
        typeof rawCode === "string"
            ? rawCode
            : typeof rawCode === "number"
              ? String(rawCode)
              : undefined;

    switch (upstreamCode) {
        case "unsupported":
            return { code: "unsupported" };
        case "auth-required":
            return { code: "auth-required" };
        case "unavailable":
            // 波点把「地区限制」独立成一个码（`region-restricted`），
            // 语义上是「现在拿不到」，归到 `unavailable`（可稍后重试 / 换源），
            // 不要伪装成 `not-playable` —— 后者会让上层永久放弃这首歌。
        case "region-restricted":
            return { code: "unavailable" };
        case "network":
            return { code: "network" };
        case "not-playable":
            return { code: "not-playable" };
        case "invalid-response":
            return { code: "invalid-response" };
        default:
            return { code: "invalid-response" };
    }
}

/**
 * 把上游异常压成**可以进日志**的摘要。
 *
 * ⚠️ 返回值里**没有** `message`：上游 message 可能包含带凭证的 URL。
 *
 * @param operation 操作名
 * @param error 包抛出的任意值
 * @returns 结构化摘要
 */
export function summarizeUpstreamFailure(
    operation: string,
    error: unknown,
): IUpstreamFailureSummary {
    const summary: IUpstreamFailureSummary = {
        operation,
        kind: error instanceof Error ? error.name : "object",
    };
    if (!error || typeof error !== "object") {
        return summary;
    }

    const record = error as Record<string, unknown>;
    const rawStatus = record.status;
    if (typeof rawStatus === "number" && Number.isFinite(rawStatus)) {
        summary.status = rawStatus;
    }

    // 业务码可能藏在三个地方（各家包的形状不同），只认纯数字串
    const candidates = [
        record.errorCode,
        (record.body as Record<string, unknown> | undefined)?.error_code,
        (record.body as Record<string, unknown> | undefined)?.errcode,
    ];
    for (const candidate of candidates) {
        const text =
            typeof candidate === "string"
                ? candidate
                : typeof candidate === "number"
                  ? String(candidate)
                  : "";
        if (UPSTREAM_CODE_PATTERN.test(text.trim())) {
            summary.errorCode = text.trim();
            break;
        }
    }

    return summary;
}
