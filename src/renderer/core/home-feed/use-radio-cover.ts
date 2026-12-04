/**
 * @file renderer/core/home-feed/use-radio-cover.ts
 * @description
 * React hook：给首页「无限播放卡」取「该平台自己无限播放队列的第一首歌封面」。
 *
 * 数据 / 缓存逻辑都在 {@link file://./radio-covers.ts}，本文件只负责：
 * 1. **平台切换不串图**：state 里同时记录 key，渲染时只有 `resolved.key === 当前 key`
 *    才返回封面 —— 切到 QQ 的那一帧绝不会先闪一下 wy 的封面；
 * 2. **刷新可重取**：订阅封面缓存版本号，`clearRadioCoverCache()` 后自动重取；
 * 3. **卸载安全**：异步回来后组件已卸载 / 平台已切换的结果直接丢弃。
 */

import { useEffect, useState, useSyncExternalStore } from "react";
import type { HomeOnlinePlatform } from "./platform-modules";
import type { RadioShuffleChannel } from "./radio-cards";
import {
    getRadioCoverCacheVersion,
    loadRadioCover,
    radioCoverKeyOf,
    readRadioCover,
    subscribeRadioCoverCache,
} from "./radio-covers";

/**
 * 取某平台无限播放卡的封面。
 *
 * @param platform 当前选中的在线平台（MD / 非法值传 `null`）
 * @param channel 该卡片的取歌通道（没有无限播放卡时传 `null`）
 * @returns 归一后的封面 URL；取不到 / 未就绪时为 `undefined`（调用方走主题渐变兜底）
 */
export function useRadioCardCover(
    platform: HomeOnlinePlatform | null | undefined,
    channel: RadioShuffleChannel | null | undefined,
): string | undefined {
    // 清空缓存时版本号自增 → 触发下面的 effect 重取
    const version = useSyncExternalStore(
        subscribeRadioCoverCache,
        getRadioCoverCacheVersion,
        getRadioCoverCacheVersion,
    );

    const key = radioCoverKeyOf(platform, channel);

    /**
     * 已经解析出的封面。**必须带 key**：平台 / 通道变化后，旧 state 还在，
     * 渲染时用 `resolved.key === key` 过滤掉，避免跨平台串图。
     */
    const [resolved, setResolved] = useState<{
        key: string | null;
        cover?: string;
    }>({ key: null });

    useEffect(() => {
        if (!key || !platform || !channel) {
            setResolved({ key: null });
            return;
        }

        // 命中缓存（含「该平台暂无封面」的失败缓存）→ 直接回填，不发请求
        const cached = readRadioCover(platform, channel);
        if (cached.hit) {
            setResolved({ key, cover: cached.cover });
            return;
        }

        // 未命中：先清掉旧图（同一平台的旧 key 也不留），再异步取
        setResolved({ key });
        let active = true;
        void loadRadioCover(platform, channel).then((cover) => {
            if (active) {
                setResolved({ key, cover });
            }
        });
        return () => {
            active = false;
        };
    }, [key, platform, channel, version]);

    if (!key || resolved.key !== key) {
        return undefined;
    }
    return resolved.cover;
}