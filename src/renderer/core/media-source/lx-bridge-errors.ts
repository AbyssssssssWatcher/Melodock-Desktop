/**
 * @file renderer/core/media-source/lx-bridge-errors.ts
 * @description
 * `lx-bridge` 的两个结构化错误，**单独一个文件**。
 *
 * 为什么拆出来：`media-source/index.ts` 需要 `instanceof` 判断这两个错误，
 * 但它不能 import `lx-bridge.ts`（后者 import `@shared/lx-runtime/renderer`，
 * 在 Node 单测里会拿到 `undefined` 的 bridge 直接炸）。
 * 把错误类型放在零依赖的小文件里，两边都能安全引用。
 */

/** 错误码：musicInfo 字段缺失（mapper bug） */
export const WJ_ERROR_INPUT_MISSING = "WJ-1014";
/** 错误码：被高优先级请求抢占（不是失败） */
export const WJ_ERROR_PREEMPTED = "WJ-1015";

/** 输入错误（mapper/调用方 bug，必须显性暴露） */
export class MediaSourceInputError extends Error {
    public readonly code = WJ_ERROR_INPUT_MISSING;

    public constructor(message: string) {
        super(message);
        this.name = "MediaSourceInputError";
    }
}

/** 被抢占信号（静默丢弃，不算失败） */
export class MediaSourcePreempted extends Error {
    public readonly code = WJ_ERROR_PREEMPTED;

    public constructor(message = "取址被更高优先级的请求抢占") {
        super(message);
        this.name = "MediaSourcePreempted";
    }
}
