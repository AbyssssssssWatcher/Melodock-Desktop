/**
 * 统一错误工具（T04）
 *
 * 为什么需要它：
 * 1. `Error` 跨 IPC 会被结构化克隆，`code`/`detail` 等自定义字段会**丢失**，
 *    于是主进程给的 `WJ-xxxx` 到了渲染进程就只剩一句 message，UI 无法做分类处理；
 * 2. 落雪脚本抛出的错误形态五花八门（字符串 / Error / 平台原始对象），
 *    需要一个归一化入口，保证 UI 永远拿到 `{ code, message, detail }`。
 *
 * 约定（ARCHITECTURE §11）：`IWjError { code, message, detail? }`，
 * 跨 IPC 用 `serializeError / deserializeError`，`detail` 保留原始错误码供用户复制。
 */

/** 带错误码的错误对象（主进程/渲染进程内部使用） */
export class WjError extends Error implements IWjError {
    public readonly code: WjErrorCode;
    public readonly detail?: string;

    constructor(code: WjErrorCode, message: string, detail?: string) {
        super(message);
        this.name = "WjError";
        this.code = code;
        this.detail = detail;
    }
}

/**
 * 构造一个统一错误对象（**不抛**，由调用方决定抛还是返回）。
 *
 * @param code 统一错误码
 * @param message 面向用户的中文提示
 * @param detail 平台/脚本原始错误码或附加信息
 */
export function makeWjError(code: WjErrorCode, message: string, detail?: string): WjError {
    return new WjError(code, message, detail);
}

/**
 * 判断任意值是否是带错误码的统一错误。
 *
 * @param value 任意值
 */
export function isWjError(value: unknown): value is WjError {
    return (
        value instanceof WjError ||
        (typeof value === "object" &&
            value !== null &&
            typeof (value as IWjError).code === "string" &&
            /^WJ-\d{4}$/.test((value as IWjError).code) &&
            typeof (value as IWjError).message === "string")
    );
}

/**
 * 把任意错误归一化为 `IWjError`。
 *
 * @param error 任意错误（Error / 字符串 / 平台原始对象）
 * @param fallbackCode 无法识别时使用的错误码
 * @param fallbackMessage 无法识别时使用的提示
 */
export function toWjError(
    error: unknown,
    fallbackCode: WjErrorCode = "WJ-2002",
    fallbackMessage = "操作失败，请稍后重试",
): IWjError {
    if (isWjError(error)) {
        return { code: error.code, message: error.message, detail: error.detail };
    }
    if (error instanceof Error) {
        return { code: fallbackCode, message: error.message || fallbackMessage, detail: error.stack };
    }
    if (typeof error === "string" && error.trim()) {
        return { code: fallbackCode, message: fallbackMessage, detail: error.trim() };
    }
    if (error && typeof error === "object") {
        const raw = error as Record<string, unknown>;
        const detail =
            typeof raw.msg === "string"
                ? raw.msg
                : typeof raw.message === "string"
                    ? raw.message
                    : safeStringify(raw);
        return { code: fallbackCode, message: fallbackMessage, detail };
    }
    return { code: fallbackCode, message: fallbackMessage };
}

/**
 * 序列化错误（跨 IPC）。
 *
 * @param error 任意错误
 * @param fallbackCode 无法识别时的错误码
 * @param fallbackMessage 无法识别时的提示
 */
export function serializeError(
    error: unknown,
    fallbackCode: WjErrorCode = "WJ-2002",
    fallbackMessage = "操作失败，请稍后重试",
): ISerializedWjError {
    const normalized = toWjError(error, fallbackCode, fallbackMessage);
    return {
        name: error instanceof Error ? error.name : "WjError",
        message: normalized.message,
        code: normalized.code,
        detail: normalized.detail,
        stack: error instanceof Error ? error.stack : undefined,
    };
}

/**
 * 反序列化错误（渲染进程侧）。
 *
 * @param serialized `serializeError` 的产出
 */
export function deserializeError(serialized: ISerializedWjError | null | undefined): IWjError {
    if (!serialized || typeof serialized !== "object") {
        return { code: "WJ-2002", message: "操作失败，请稍后重试" };
    }
    return {
        code: serialized.code ?? "WJ-2002",
        message: serialized.message || "操作失败，请稍后重试",
        detail: serialized.detail,
    };
}

/** 安全 JSON 化（循环引用/大对象不炸） */
function safeStringify(value: unknown): string {
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}
