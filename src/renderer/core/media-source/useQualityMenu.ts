/**
 * @file renderer/core/media-source/useQualityMenu.ts
 * @description
 * 音质菜单的数据源（播放页与主页播放条共用）。
 *
 * ## R8：面板行来自**脚本声明的原生档位**
 * 当前使用中的脚本 + 当前平台声明了哪些 `qualitys`，就列哪些行；
 * 名称直接用脚本 key 原文（`128k` / `flac` / `master` …），不再做中文映射，
 * 也不再依赖「全档位探测」来删减行。
 *
 * ## 选中语义
 * - 用户选某档 → `trackPlayer.setQuality(四档兼容值, exactNative: key)`（现有 exactNative 机制）；
 * - 偏好按 `platform::scriptId` 持久化（`nativeQuality.ts`），未设置默认取脚本最高档；
 * - 旧 `currentQuality` 四档仍由 track-player 维护，下载 / Folia / MF 插件继续按四档走。
 *
 * ## 关闭全档位探测（R8）
 * 本 hook **不再**在展开菜单时调用 `probeTiersForSong`。行是否可用由脚本声明决定，
 * 不因探测失败而消失；保留 `tier-probe` 函数与开关（`next-tier-probe.ts`）。
 */
import { useMemo, useRef } from "react";
import { toast } from "react-toastify";
import trackPlayer from "@renderer/core/track-player";
import { useCurrentMusic } from "@renderer/core/track-player/hooks";
import { currentResolveMetaStore } from "./store";
import { useAllSources } from "@shared/source-registry/renderer";
import {
    describeMeasuredQuality,
    formatMeasuredParams,
    nativeQualityColor,
    sortNativeQualities,
    type IQualityTier,
} from "@/common/quality-meta";
import { inferNativeQualityFromMeasured } from "@shared/lx-runtime/main/measured-quality";
import {
    buildNativeQualityPick,
    buildNativeQualityRows,
    setNativeQualityPreference,
} from "./native-quality";

/** 菜单行 */
export interface IQualityMenuItem {
    tier: IQualityTier;
    /** 探测状态：R8 关闭全档位探测后恒为 ok（结构保留，播放页组件依赖） */
    status: "pending" | "ok" | "fail";
    /** 置灰（R8：脚本声明即视为可选，恒 false） */
    disabled: boolean;
}

/**
 * 音质菜单 hook。
 *
 * @param _enabled 菜单是否展开（R8 起不再触发探测，参数保留以兼容调用方）
 * @returns 当前档位、行列表、点击处理
 */
export function useQualityMenu(_enabled: boolean) {
    const currentMusic = useCurrentMusic();
    const resolveMeta = currentResolveMetaStore.useValue();
    const { sources } = useAllSources();

    /** 当前平台 */
    const platform = currentMusic?.platform;

    /** 当前使用中的脚本 id（`sourceId = ${scriptId}::${sourceKey}`） */
    const activeScriptId = useMemo(() => {
        const id = resolveMeta?.sourceId;
        if (!id || !id.includes("::")) {
            return undefined;
        }
        return id.split("::")[0] || undefined;
    }, [resolveMeta?.sourceId]);

    /** 当前平台的源（脚本 + legacy 视图中可见的源） */
    const platformSources = useMemo(
        () => sources.filter((item) => !platform || item.sourceKey === platform),
        [sources, platform],
    );

    /**
     * 优先用**当前脚本**的声明；拿不到命中脚本时退回当前平台各源的并集。
     * 这样缓存起播 / 还没写 resolveMeta 时也能列出可用档位（稳定播放优先）。
     */
    const effectiveSources = useMemo(() => {
        if (!activeScriptId) {
            return platformSources;
        }
        const byScript = platformSources.filter((item) => item.scriptId === activeScriptId);
        return byScript.length > 0 ? byScript : platformSources;
    }, [platformSources, activeScriptId]);

    const effectiveScriptId = effectiveSources[0]?.scriptId ?? "default";

    /** 脚本声明的原生档位（9 档排序，未知 key 追加） */
    const declared = useMemo(
        () => sortNativeQualities(effectiveSources.flatMap((item) => item.qualities ?? [])),
        [effectiveSources],
    );

    /** 实测参数（只读，不再为显示额外发请求） */
    const { tier: measuredTier } = describeMeasuredQuality(
        resolveMeta?.measured,
        resolveMeta?.measuredBytes,
    );
    const measuredDetail = formatMeasuredParams(
        resolveMeta?.measured,
        resolveMeta?.measuredBytes,
    );
    const detail = resolveMeta?.measured
        ? measuredDetail || describeMeasuredQuality(resolveMeta.measured, resolveMeta?.measuredBytes).detail
        : "还没读到编码参数";

    /** 面板行：脚本声明的每个 key 一行（名称原样、颜色按 key） */
    const nativeRows: IQualityMenuItem[] = useMemo(
        () =>
            buildNativeQualityRows(declared).map((row) => {
                const tier: IQualityTier = {
                    key: row.key,
                    label: row.label,
                    color: row.color,
                    rank: row.rank,
                    params: row.params,
                    natives: row.natives,
                    request: row.request,
                };
                return { tier, status: "ok" as const, disabled: false };
            }),
        [declared],
    );

    /**
     * 脚本没声明档位时的**唯一兜底**：一行不可选的“未知”。
     *
     * 不再用内置 6 档（标准/高品/无损/Hi-Res/母带）冒充：
     * 那些是“展示分档”，不是脚本真实支持的档位，列表里列出来会诱导用户
     * 去点一个不存在的档位，也解释不了“为什么点母带得到 MP3”。
     */
    const unknownRows: IQualityMenuItem[] = useMemo(
        () => [
            {
                tier: {
                    key: "unknown",
                    label: "未知",
                    color: "#9ca3af",
                    rank: 0,
                    params: "脚本未声明可用档位",
                    natives: [],
                    request: null,
                },
                status: "ok" as const,
                disabled: true,
            },
        ],
        [],
    );

    const rows = nativeRows.length > 0 ? nativeRows : unknownRows;

    /**
     * 徽标/面板选中：**只认实测**（R8 后续修复）。
     *
     * - 用 resolve meta 的 `format / measuredBytes` 反推真实原生档位；
     * - 不再优先 `meta.nativeQuality`：老缓存里它可能是历史脏值（master）；
     * - 没有实测 → `undefined`，下面统一显示“未知”，绝不回落到脚本最高档或内置 6 档。
     */
    const effectiveNative = inferNativeQualityFromMeasured(
        resolveMeta?.measured,
        resolveMeta?.measuredBytes,
    );

    const tier: IQualityTier = useMemo(() => {
        if (effectiveNative) {
            const matched = nativeRows.find((row) => row.tier.key === effectiveNative);
            if (matched) {
                return matched.tier;
            }
            // 实测档位可能不在当前脚本声明里（跨平台 / 脚本换版）——照实显示 key 原文
            return {
                key: effectiveNative,
                label: effectiveNative,
                color: nativeQualityColor(effectiveNative),
                rank: measuredTier.rank,
                params: measuredTier.params,
                natives: [effectiveNative],
                request: null,
            };
        }
        // 没有实测：显示“未知”，不要用内置 6 档名冒充
        return {
            key: "unknown",
            label: "未知",
            color: "#9ca3af",
            rank: 0,
            params: "尚未读到实际编码参数",
            natives: [],
            request: null,
        };
    }, [nativeRows, effectiveNative, measuredTier.rank, measuredTier.params]);

    /** R8：不再探测 */
    const probing = false;

    /**
     * 切档防抖：连续点击只发最后一次（既有行为，避免突发请求触发限流）。
     */
    const pickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const pickPending = useRef<IQualityTier | null>(null);

    const pick = (item: IQualityTier): Promise<void> => {
        if (!item.request) {
            return Promise.resolve();
        }
        pickPending.current = item;
        if (pickTimer.current) {
            clearTimeout(pickTimer.current);
        }
        return new Promise<void>((resolve) => {
            pickTimer.current = setTimeout(() => {
                const target = pickPending.current;
                pickPending.current = null;
                pickTimer.current = null;
                resolve();
                if (!target) {
                    return;
                }
                /**
                 * 原生档位：脚本声明列表里的行才传 exactNative。
                 * 兜底四档行（脚本未加载）沿用旧行为只传四档，避免无谓精确请求。
                 */
                const pickParams = buildNativeQualityPick(declared, target.natives[0] ?? target.key);
                const native = pickParams.nativeQuality;
                if (native && platform) {
                    // 记住「这个平台的这个脚本」用户选的档位，下一首继续用
                    setNativeQualityPreference(platform, effectiveScriptId, native);
                }
                void trackPlayer.setQuality(target.request!, native).catch(() => {
                    toast.warn(`这首取不到「${target.label}」，已保持原来的音质`);
                });
            }, 450);
        });
    };

    return {
        currentMusic,
        tier,
        detail,
        rows,
        probing,
        measured: resolveMeta?.measured,
        pick,
    };
}