/**
 * @file artist-view/hooks/useArtistPlatforms.ts
 * @description
 * 顶部平台页签的数据源：**搜到几个平台就有几个页签**。
 *
 * ## 解析链路
 *
 * 1. 有歌手名 → `resolveArtistAllPlatforms(name)`，按 `tx → kw → wy` 返回
 *    每个能匹配上的平台（一个平台最多一条，同名匹配的质量优先）；
 * 2. 一个都没匹配上（或压根没有名字）→ 退回地址里的 `platform + id`，
 *    因为它们至少能撑起一个页签，页面不至于白屏。
 *
 * ## 竞态
 *
 * 换歌手（`name` 变化）时旧请求要作废，走 `artist-request-guard` 的同一套机制
 * （key 固定为 `"tabs"`）：只有最后一轮解析的结果算数。
 */

import { useEffect, useRef, useState } from "react";
import {
    resolveArtistAllPlatforms,
    type IResolvedArtist,
} from "@/renderer/core/artist";
import {
    buildFallbackTab,
    toPlatformTabs,
    type IArtistPlatformTab,
} from "./artist-platforms";
import { createArtistRequestGuard } from "./artist-request-guard";

/** 守卫 key：页签解析只有一个维度 */
const TABS_REQUEST_KEY = "tabs";

/** 空页签表（固定引用：换歌手的过渡帧里不会让下游 memo 反复失效） */
const EMPTY_TABS: IArtistPlatformTab[] = [];

/** 入参：地址与 query 里的信息（全部可能是空串） */
export interface IUseArtistPlatformsOptions {
    /** 歌手名（query 优先、`history.state` 兜底） */
    name?: string;
    /** 地址里的平台（URL 原文，可能非法） */
    platform?: string;
    /** 地址里的歌手 id（URL 原文） */
    id?: string;
    /** query 里的头像（兜底页签用） */
    avatar?: string;
}

/** 出参 */
export interface IUseArtistPlatformsResult {
    /** 页签列表（解析中为空数组） */
    tabs: IArtistPlatformTab[];
    /** 是否还在解析 */
    loading: boolean;
}

/**
 * 解析平台页签。
 *
 * @param options 地址与 query 里的信息
 * @returns 页签列表 + 加载态
 */
export default function useArtistPlatforms(
    options: IUseArtistPlatformsOptions,
): IUseArtistPlatformsResult {
    const { name = "", platform = "", id = "", avatar = "" } = options;

    const [tabs, setTabs] = useState<IArtistPlatformTab[]>([]);
    const [loading, setLoading] = useState(true);

    /**
     * 「这批页签属于哪个歌手」的指纹。
     *
     * 换歌手时路由参数变了、组件不会重挂，effect 又要等 `resolveArtistAllPlatforms`
     * 回来才更新 `tabs` —— 中间这段时间里 `tabs` 还是**上一个歌手**的平台 + id。
     * 直接用会把上一个歌手的 id 拿去拉详情（拉回来的是别人的歌），所以指纹一变
     * 就立刻把这些页签作废。
     */
    const identity = `${name.trim()}\u0000${platform}\u0000${id}\u0000${avatar}`;
    const [tabsIdentity, setTabsIdentity] = useState(identity);
    const identityMatched = tabsIdentity === identity;
    if (!identityMatched) {
        // 渲染期同步作废：本帧就按「没有页签 + 加载中」渲染，旧页签一次都不露面
        setTabsIdentity(identity);
        setTabs(EMPTY_TABS);
        setLoading(true);
    }

    const guardRef = useRef<ReturnType<typeof createArtistRequestGuard> | null>(null);
    if (!guardRef.current) {
        guardRef.current = createArtistRequestGuard();
    }
    const guard = guardRef.current;

    useEffect(() => {
        guard.revive();
        return () => {
            guard.dispose();
        };
    }, [guard]);

    useEffect(() => {
        const keyword = name.trim();
        /** 地址兜底页签：直链进来 / 三家都搜不到时唯一的页签 */
        const fallback = buildFallbackTab({ platform, id, name: keyword, avatar });
        const token = guard.claim(TABS_REQUEST_KEY);

        if (!keyword) {
            // 没有名字就没法「按名字跨平台搜」，只能信地址里的那一对
            setTabs(fallback ? [fallback] : EMPTY_TABS);
            setLoading(false);
            return;
        }

        setLoading(true);
        void (async () => {
            let resolved: IResolvedArtist[] = [];
            try {
                resolved = await resolveArtistAllPlatforms(keyword);
            } catch {
                // 单平台失败 `resolveArtistAllPlatforms` 已经吞掉了；这里只兜桥没装好
                resolved = [];
            }

            if (!guard.accept(TABS_REQUEST_KEY, token)) {
                return;
            }

            const next = toPlatformTabs(resolved);
            setTabs(
                next.length > 0 ? next : fallback ? [fallback] : EMPTY_TABS,
            );
            setLoading(false);
        })();
    }, [name, platform, id, avatar, guard]);

    // 指纹对不上时对外一律当成「一个页签都没有，正在解析」
    return identityMatched ? { tabs, loading } : { tabs: EMPTY_TABS, loading: true };
}
