import { useMemo } from "react";
import { toast } from "react-toastify";
import { useAllSources, useScripts, SourceRegistryClient } from "@shared/source-registry/renderer";
import { currentResolveMetaStore } from "@renderer/core/media-source/store";
import { useCurrentMusic } from "@renderer/core/track-player/hooks";
import trackPlayer from "@renderer/core/track-player";

/**
 * 音源选择器（播放页 / 主页播放条共用）
 *
 * ## 为什么要抽出来
 * 播放页的「源」弹窗和主页播放条的「源」按钮**必须是同一套语义**：
 * 同一条去重规则、同一个 scriptId 判定、同一段「提到最前再重新取址」的逻辑。
 * 抄两份的话，改一处忘一处就会出现「播放页显示使用中、播放条显示另一个」。
 *
 * ## 三条规则（都是踩过坑的）
 * 1. **按 scriptId 去重**：一个脚本声明 5 个平台，按 platform 列会重复 5 次；
 * 2. **「使用中」按 scriptId 判**：列表按脚本去重后只留第一条源（`::wy`），
 *    拿 sourceId 精确比对，命中 tx 时永远匹配不上；
 * 3. **切源 = 把该脚本的源整体提到 order 最前**，再重新取一次地址。
 */
export function useSourcePicker() {
    const currentMusic = useCurrentMusic();
    const { sources } = useAllSources();
    const { scripts } = useScripts();
    const resolveMeta = currentResolveMetaStore.useValue();

    /**
     * scriptId → 展示名。
     *
     * 脚本注册时 name 的过渡值是内部 id（形如 `s-1793689924216-1ehn`），
     * 只有初始化成功才会被脚本自报的名称覆盖。初始化失败的脚本会一直
     * 保留这个 id，直接显示就是一串字母数字。这里做一次兜底。
     */
    const scriptNameMap = useMemo(() => {
        const map = new Map<string, string>();
        const idLike = /^s-\d+-[a-z0-9]+$/i;
        for (const script of scripts) {
            const name = script.name?.trim();
            if (name && !idLike.test(name)) {
                map.set(script.scriptId, name);
            }
        }
        return map;
    }, [scripts]);

    /** 真正命中的源 id（格式 `${scriptId}::${sourceKey}`） */
    const activeSourceId = resolveMeta?.sourceId ?? "";

    const activeSource =
        sources.find((item) => item.sourceId === activeSourceId) ??
        // 兜底：源被停用/重排后列表里可能已找不到这一条，用前缀找回它属于哪个脚本
        sources.find(
            (item) =>
                activeSourceId.startsWith(`${item.scriptId}::`) &&
                activeSourceId.endsWith(`::${item.sourceKey}`),
        ) ??
        null;

    /** 当前命中的脚本 id（不是源 id） */
    const activeScriptId = activeSource?.scriptId ?? "";

    const activeName =
        (activeSource && scriptNameMap.get(activeSource.scriptId)) ||
        activeSource?.displayName ||
        "";

    /** 按脚本去重：同一个脚本只出一条 */
    const uniqueSources = useMemo(() => {
        const seen = new Set<string>();
        return sources.filter((item) => {
            if (seen.has(item.scriptId)) {
                return false;
            }
            seen.add(item.scriptId);
            return true;
        });
    }, [sources]);

    /**
     * 手动指定用哪个脚本取音频。
     *
     * 做法：把这个脚本下的源全部提到顺序最前，然后重新取址。
     * 取不到就提示，并让播放器按原顺序自动换源。
     */
    const pickSource = async (picked: (typeof sources)[number]) => {
        const pickedIds = sources
            .filter((item) => item.scriptId === picked.scriptId)
            .map((item) => item.sourceId);
        const rest = sources
            .filter((item) => item.scriptId !== picked.scriptId)
            .map((item) => item.sourceId);

        try {
            await SourceRegistryClient.setSourceOrder([...pickedIds, ...rest]);
            // 重新按新顺序取一次地址
            await trackPlayer.setQuality(
                currentMusic?.quality ?? ("standard" as IMusic.IQualityKey),
            );
            toast.success(`已切换到「${scriptNameMap.get(picked.scriptId) ?? picked.displayName}」`);
        } catch {
            toast.error(
                `「${scriptNameMap.get(picked.scriptId) ?? picked.displayName}」取不到这首歌，已自动换源`,
            );
        }
    };

    /** 脚本名（拿不到就用源的展示名） */
    const nameOf = (source: (typeof sources)[number]): string =>
        scriptNameMap.get(source.scriptId) ?? source.displayName;

    return {
        currentMusic,
        resolveMeta,
        uniqueSources,
        activeScriptId,
        activeName,
        activeSource,
        pickSource,
        nameOf,
    };
}
