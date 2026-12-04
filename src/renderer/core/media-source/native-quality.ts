/**
 * @file renderer/core/media-source/native-quality.ts
 * @description
 * 原生档位（脚本 `qualitys`）的选择与持久化（R8 方案 A）。
 *
 * ## 与四档的关系（兼容层）
 * - `currentQuality` 仍只存 `low/standard/high/super`（R1 语义），供下载设置、
 *   Folia 宿主、legacy MF 插件等仍按四档的模块使用；
 * - 本文件新增 `nativeQualityPreference`：按 `platform::scriptId` 记住用户选的
 *   **原生档位 key**。选中档位时通过 `setQuality(..., exactNative: key)` 精确定档，
 *   不做降档、不跨平台。
 *
 * 未设置偏好时默认取脚本声明的**最高档**（按落雪 9 档排序，未知 key 追加在后）。
 */
import { sortNativeQualities, nativeQualityColor, nativeQualityToUserQuality } from "@/common/quality-meta";
import { getUserPreference, setUserPreference } from "@renderer/utils/user-perference";

/**
 * 偏好键：平台 + 脚本（同一脚本换平台各自记）。
 *
 * @param platform 平台 key
 * @param scriptId 脚本 id（拿不到时用 "default"）
 * @returns 稳定键
 */
export function nativeQualityPreferenceKey(
    platform?: string | null,
    scriptId?: string | null,
): string {
    return `${platform || ""}::${scriptId || "default"}`;
}

/**
 * 纯函数：把一次选择写入偏好映射（不碰 localStorage，便于单测）。
 *
 * @param map 旧映射
 * @param platform 平台
 * @param scriptId 脚本 id
 * @param nativeQuality 原生 key
 * @returns 新映射（不修改入参）
 */
export function upsertNativeQualityPreference(
    map: Record<string, string> | null | undefined,
    platform: string | null | undefined,
    scriptId: string | null | undefined,
    nativeQuality: string,
): Record<string, string> {
    return {
        ...(map ?? {}),
        [nativeQualityPreferenceKey(platform, scriptId)]: nativeQuality,
    };
}

/**
 * 纯函数：从偏好映射读某平台+脚本的档位。
 *
 * @param map 映射
 * @param platform 平台
 * @param scriptId 脚本 id
 * @returns 原生 key；没有返回 undefined
 */
export function readNativeQualityPreferenceFrom(
    map: Record<string, string> | null | undefined,
    platform: string | null | undefined,
    scriptId: string | null | undefined,
): string | undefined {
    const value = map?.[nativeQualityPreferenceKey(platform, scriptId)];
    return typeof value === "string" && value ? value : undefined;
}

/**
 * 读取全部原生档位偏好（容错：旧值损坏时返回空对象）。
 *
 * @returns `platform::scriptId -> nativeKey`
 */
export function getNativeQualityPreferenceMap(): Record<string, string> {
    const value = getUserPreference("nativeQualityPreference");
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        return {};
    }
    return value as Record<string, string>;
}

/**
 * 读某平台+脚本当前选择的原生档位。
 *
 * @param platform 平台
 * @param scriptId 脚本 id
 * @returns 原生 key；未设置返回 undefined
 */
export function getNativeQualityPreference(
    platform?: string | null,
    scriptId?: string | null,
): string | undefined {
    return readNativeQualityPreferenceFrom(getNativeQualityPreferenceMap(), platform, scriptId);
}

/**
 * 写某平台+脚本的原生档位偏好（合并写入，不覆盖其它平台）。
 *
 * @param platform 平台
 * @param scriptId 脚本 id
 * @param nativeQuality 原生 key
 */
export function setNativeQualityPreference(
    platform: string | null | undefined,
    scriptId: string | null | undefined,
    nativeQuality: string,
): void {
    const map = upsertNativeQualityPreference(
        getNativeQualityPreferenceMap(),
        platform,
        scriptId,
        nativeQuality,
    );
    setUserPreference("nativeQualityPreference", map);
}

/**
 * 面板行（纯数据，供 hook 映射成 `IQualityMenuItem`）。
 */
export interface INativeQualityRow {
    /** 原生 key（面板名称原文） */
    key: string;
    label: string;
    color: string;
    rank: number;
    params: string;
    natives: readonly string[];
    /** 兼容用的四档 */
    request: IMusic.IQualityKey;
}

/**
 * 由脚本声明的 `qualitys` 生成面板行（R8）。
 *
 * 名称直接用 key 原文；未知 key 原样追加在后；颜色按 key。
 *
 * @param declared 脚本声明的档位
 * @returns 行数组（高 → 低）
 */
export function buildNativeQualityRows(declared: readonly string[] | undefined): INativeQualityRow[] {
    return sortNativeQualities(declared).map((key, index) => ({
        key,
        label: key,
        color: nativeQualityColor(key),
        rank: 1000 - index,
        params: "",
        natives: [key],
        request: nativeQualityToUserQuality(key),
    }));
}

/**
 * 计算「点这一档」要传给 `setQuality` 的参数（纯函数）。
 *
 * 脚本声明列表里有这个 key → `exactNative: key`；否则（兜底四档行）不传原生档位，
 * 保持旧行为、避免无谓的精确请求。
 *
 * @param declared 脚本声明的档位
 * @param nativeKey 行 key
 * @returns 参数；无声明时 nativeQuality 为 undefined
 */
export function buildNativeQualityPick(
    declared: readonly string[] | undefined,
    nativeKey: string,
): { nativeQuality?: string; userQuality: IMusic.IQualityKey } {
    const ordered = sortNativeQualities(declared);
    const isDeclared = ordered.includes(nativeKey);
    return {
        nativeQuality: isDeclared ? nativeKey : undefined,
        userQuality: nativeQualityToUserQuality(nativeKey),
    };
}

/**
 * 未设置偏好时的默认档位：脚本声明的**最高档**。
 *
 * @param declared 脚本声明的 qualitys
 * @returns 最高档 key；无声明返回 undefined
 */
export function pickDefaultNativeQuality(declared: readonly string[] | undefined): string | undefined {
    return sortNativeQualities(declared)[0];
}

/**
 * 计算当前应选中的原生档位（纯函数）：
 * 偏好命中声明列表 → 用它；否则 → 最高档。
 *
 * @param declared 脚本声明的 qualitys
 * @param stored 已保存的偏好（可空）
 * @returns 选中的原生 key；无声明返回 undefined
 */
export function resolveNativeQualitySelection(
    declared: readonly string[] | undefined,
    stored?: string | null,
): string | undefined {
    const ordered = sortNativeQualities(declared);
    if (ordered.length === 0) {
        return undefined;
    }
    if (stored && ordered.includes(stored)) {
        return stored;
    }
    return ordered[0];
}