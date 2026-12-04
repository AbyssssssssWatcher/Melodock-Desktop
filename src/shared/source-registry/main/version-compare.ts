/**
 * @file source-registry/main/version-compare.ts
 * @description
 * 音源脚本版本号比较（W6 同名去重专用）。
 *
 * 为什么不用 `semver` 包：
 * 1. 音源脚本的 `@version` 由作者随意写，出现 `v1.0`、`1.2.3.4`、`2.0.0-beta`
 *    这种非标准 semver 是常态，`semver` 会直接抛错；
 * 2. 这里只需要三态结果（更新 / 相同 / 更旧 / 不可比较），不需要 range / diff；
 * 3. 仓库不引入新依赖，纯函数也便于单测锁定。
 *
 * 比较规则（与 PRD「同名保留 version 高者」一致）：
 * - 忽略大小写的前缀 `v` / `V`（`v1.2.0` ≡ `1.2.0`）；
 * - 主体按 `.` 切分，**逐段按数值**比较（因此 `1.2.10 > 1.2.9`，字符串比较会相反）；
 * - 段数不同时缺省按 0 补齐（`1.2` ≡ `1.2.0`）；
 * - 预发布后缀（`-alpha.1` / `-beta`）**低于**同数字的正式版；同为预发布时按
 *   semver 规则：数字标识符按数值、字母标识符按 ASCII，数字 < 字母，前缀相同则短者小；
 * - `+build` 元数据不参与比较（`1.0.0+build.1` ≡ `1.0.0+build.2`）；
 * - 空串 / 全空白 / 主体出现非数字段（如 `latest`、`1.x`）→ `null`（不可解析，
 *   调用方据此**保守保留旧版**，绝不猜测「更新」）。
 */

/** 解析后的版本号 */
export interface IParsedScriptVersion {
    /** 数字主体（逐段） */
    segments: number[];
    /** 预发布标识符（无预发布为 null） */
    prerelease: string[] | null;
}

/** 比较结果：-1 = a 更旧，0 = 相同，1 = a 更新，null = 无法比较 */
export type TVersionCompareResult = -1 | 0 | 1 | null;

/** 纯数字段 */
const NUMERIC_SEGMENT = /^\d+$/;

/**
 * 把版本字符串解析成可比较结构。
 *
 * @param input 原始版本号（可以是 `undefined` / `null` / 空串）
 * @returns 解析结果；不可解析返回 null
 */
export function parseScriptVersion(input?: string | null): IParsedScriptVersion | null {
    if (typeof input !== "string") {
        return null;
    }
    let text = input.trim();
    if (!text) {
        return null;
    }
    // 剥掉 v / V 前缀（脚本作者常见写法）
    if (text[0] === "v" || text[0] === "V") {
        text = text.slice(1).trim();
        if (!text) {
            return null;
        }
    }

    // build metadata 不参与比较
    const plusAt = text.indexOf("+");
    if (plusAt >= 0) {
        text = text.slice(0, plusAt).trim();
        if (!text) {
            return null;
        }
    }

    // 预发布后缀
    let prerelease: string[] | null = null;
    const dashAt = text.indexOf("-");
    if (dashAt >= 0) {
        const tail = text.slice(dashAt + 1).trim();
        text = text.slice(0, dashAt).trim();
        if (!text) {
            return null;
        }
        if (tail) {
            const parts = tail
                .split(".")
                .map((part) => part.trim())
                .filter((part) => part.length > 0);
            prerelease = parts.length > 0 ? parts : null;
        }
    }

    const rawSegments = text.split(".");
    const segments: number[] = [];
    for (const raw of rawSegments) {
        const part = raw.trim();
        // 非数字段视为不可解析（如 `1.x` / `latest`），不做「尽力而为」的猜测
        if (!NUMERIC_SEGMENT.test(part)) {
            return null;
        }
        const value = Number(part);
        if (!Number.isFinite(value)) {
            return null;
        }
        segments.push(value);
    }
    if (segments.length === 0) {
        return null;
    }
    return { segments, prerelease };
}

/**
 * 比较两组预发布标识符（仅在两段都存在时调用）。
 *
 * @param left 左侧标识符
 * @param right 右侧标识符
 * @returns -1 / 0 / 1
 */
function comparePrerelease(left: string[], right: string[]): -1 | 0 | 1 {
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
        const a = left[index];
        const b = right[index];
        // 前缀相同时，字段更少的一方更小（`1.0.0-alpha` < `1.0.0-alpha.1`）
        if (a === undefined) {
            return -1;
        }
        if (b === undefined) {
            return 1;
        }
        const aNumeric = NUMERIC_SEGMENT.test(a);
        const bNumeric = NUMERIC_SEGMENT.test(b);
        if (aNumeric && bNumeric) {
            const diff = Number(a) - Number(b);
            if (diff !== 0) {
                return diff < 0 ? -1 : 1;
            }
            continue;
        }
        // 数字标识符优先级低于字母标识符（semver 约定）
        if (aNumeric) {
            return -1;
        }
        if (bNumeric) {
            return 1;
        }
        if (a !== b) {
            return a < b ? -1 : 1;
        }
    }
    return 0;
}

/**
 * 比较两个音源脚本版本号。
 *
 * @param a 版本 a
 * @param b 版本 b
 * @returns `a < b` → -1；`a === b` → 0；`a > b` → 1；任一侧无法解析 → null
 */
export function compareScriptVersions(
    a?: string | null,
    b?: string | null,
): TVersionCompareResult {
    const left = parseScriptVersion(a);
    const right = parseScriptVersion(b);
    if (!left || !right) {
        return null;
    }

    const length = Math.max(left.segments.length, right.segments.length);
    for (let index = 0; index < length; index += 1) {
        // 缺省段按 0 处理：`1.2` ≡ `1.2.0`
        const l = left.segments[index] ?? 0;
        const r = right.segments[index] ?? 0;
        if (l !== r) {
            return l < r ? -1 : 1;
        }
    }

    // 数字主体相同：预发布 < 正式
    if (left.prerelease && !right.prerelease) {
        return -1;
    }
    if (!left.prerelease && right.prerelease) {
        return 1;
    }
    if (left.prerelease && right.prerelease) {
        return comparePrerelease(left.prerelease, right.prerelease);
    }
    return 0;
}

/**
 * 一个版本是否「看起来有值」（只做非空判断，不校验可解析性）。
 *
 * 用于实现 PRD 表格里「有版本 / 无版本」的语义：作者写了版本号但写坏了，
 * 仍算「有版本」，只是无法比较 → 调用方保守保留旧版。
 *
 * @param version 版本号
 * @returns 非空返回 true
 */
export function hasScriptVersion(version?: string | null): boolean {
    return typeof version === "string" && version.trim().length > 0;
}