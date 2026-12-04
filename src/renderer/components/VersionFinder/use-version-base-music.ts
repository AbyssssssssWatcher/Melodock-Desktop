/**
 * @file components/VersionFinder/use-version-base-music.ts
 * @description
 * 「查找其它版本」的**搜索基准歌曲**（播放页与播放条共用）。
 *
 * 用户选定替代版本后，当前播放的是替代版本；此时再打开「查找其它版本」，
 * 搜索 / 恢复的基准必须是**最初那首原版**，否则连续换两次版本会把「原版」丢掉。
 * 本 hook 把这段「按原曲 key 反查 override 并订阅变化」的逻辑收成一处，
 * 避免播放页与播放条各写一份。
 */

import { useEffect, useState } from "react";
import {
    findOverrideForItem,
    musicItemKey,
    subscribeVersionOverride,
    type IVersionOverrideRecord,
} from "@renderer/core/version-override";

export interface IVersionBaseMusicResult {
    /** 应当作为「查找其它版本」基准的歌曲（已替代时回退到最初原版；没有歌时为 null） */
    baseMusic: IMusic.IMusicItem | null;
    /** 当前歌曲命中的覆盖记录（没有则为 null） */
    overrideRecord: IVersionOverrideRecord | null;
}

/**
 * 订阅当前歌曲的版本覆盖记录，得出搜索基准。
 *
 * @param currentMusic 当前播放歌曲
 */
export function useVersionBaseMusic(
    currentMusic: IMusic.IMusicItem | null | undefined,
): IVersionBaseMusicResult {
    const key = musicItemKey(currentMusic ?? null);
    const [record, setRecord] = useState<IVersionOverrideRecord | null>(() =>
        findOverrideForItem(currentMusic ?? null),
    );

    useEffect(() => {
        setRecord(findOverrideForItem(currentMusic ?? null));
        return subscribeVersionOverride(() => {
            setRecord(findOverrideForItem(currentMusic ?? null));
        });
    }, [key]);

    return {
        baseMusic: record?.original ?? currentMusic ?? null,
        overrideRecord: record,
    };
}