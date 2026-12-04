import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { toast } from "react-toastify";
import MusicSheetlikeView from "@/renderer/components/MusicSheetlikeView";
import SvgAsset from "@/renderer/components/SvgAsset";
import MusicSheet, { defaultSheet } from "@/renderer/core/music-sheet";
import { syncSheetNow } from "@/renderer/core/music-sheet/sync";
import { useTranslation } from "react-i18next";

/**
 * 本地歌单 / 订阅歌单 / 聚合歌单
 *
 * ## 同步策略（用户裁决：事件驱动 + 1 分钟节流，不再每分钟轮询）
 *
 * | 歌单类型 | 打开时 | 页头「更新」 | 同步内容 |
 * | --- | --- | --- | --- |
 * | `subscribed` 订阅 | 发一次网络同步 | 发一次网络同步 | 重新解析 `sourceUrl`，差集写入 |
 * | `aggregate + subscribe` 聚合订阅 | **本地**重算 | **本地**重算 | 读已订阅到本地的歌单内容合并 |
 * | `local` / `favorite` / 聚合快照 | 不同步 | 不渲染按钮 | —— |
 *
 * 三条硬性约束都由 `syncSheetNow` 统一保证，页面**不再自己写判断**：
 * 1. 同一歌单 1 分钟内只发一次网络请求 —— 这一分钟内点几次都只触发一次，不点就不触发；
 * 2. 被节流时返回 `throttled: true`，这里提示「等 1 分钟后再试」；
 * 3. 聚合订阅的重算是纯本地的（不发任何请求），所以它不受窗口限制，点一下立刻能看到最新结果。
 *
 * 「打开即同步」用 `openedRef` 去重，避免重渲染 / HMR 反复触发；
 * 真正的 1 分钟窗口判定在 `syncSheetNow` 里（`lastSyncedAt` + 内存里的上次尝试时间取大值），
 * 所以「刚启动时同步过的歌单」在这一步会被天然跳过 —— 不会重复打请求。
 */
export default function LocalSheet() {
    const { id } = useParams() ?? {};
    const [musicSheet, loading] = MusicSheet.frontend.useMusicSheet(id);
    const { t } = useTranslation();

    /** 已发起「打开即同步」的歌单 id（只防重渲染，节流判定不在这里） */
    const openedRef = useRef<string | null>(null);
    /** 本页是否有同步正在进行（有值时「更新」按钮禁用并显示「同步中…」） */
    const [syncing, setSyncing] = useState(false);

    /**
     * 这张歌单有没有「同步」这个概念。
     *
     * - 订阅歌单：按源链接同步；
     * - 聚合订阅：按本地已订阅歌单重算；
     * - 其它（本地 / 我喜欢 / 聚合快照）：内容是用户自己的，没有远端可同步。
     */
    const canSync =
        musicSheet?.type === "subscribed" ||
        (musicSheet?.type === "aggregate" && musicSheet?.aggregateMode === "subscribe");

    /**
     * 打开歌单触发一次同步（b / d）。
     *
     * 不 await、不提示：失败信息已经由同步器写进 `syncStatus` / `syncError`，
     * 列表角标与详情页都能读到，再弹一个 toast 反而干扰浏览。
     */
    useEffect(() => {
        const sheet = musicSheet;
        if (!sheet?.id || !canSync) {
            return;
        }
        if (openedRef.current === sheet.id) {
            return;
        }
        openedRef.current = sheet.id;
        void syncSheetNow(sheet.id, "open").catch(() => {
            // 同步入口内部已把失败落到歌单状态，这里只兜住「理论上不会发生」的意外
        });
    }, [musicSheet?.id, canSync]);

    /**
     * 页头「更新」按钮（c）。
     *
     * 1 分钟窗口由 `syncSheetNow` 保证；这里只负责把结果翻译成人话。
     */
    const handleManualSync = useCallback(async () => {
        const sheetId = musicSheet?.id;
        if (!sheetId || syncing) {
            return;
        }
        setSyncing(true);
        try {
            const result = await syncSheetNow(sheetId, "manual");
            if (result.throttled) {
                toast.info("同步太频繁，请等 1 分钟后再试");
            } else if (!result.synced) {
                toast.error(result.error ?? "同步失败，稍后会自动重试");
            } else if (result.changed) {
                toast.success("已同步最新内容");
            } else {
                toast.success("已是最新");
            }
        } finally {
            setSyncing(false);
        }
    }, [musicSheet?.id, syncing]);

    /**
     * 页头按钮组里的「更新」按钮（`MusicSheetlikeView` 的 `options` 插槽）。
     *
     * 只在有「同步」语义的歌单上渲染：给一张本地歌单摆一个「更新」等于告诉用户
     * 「这里能刷新点新歌」，而它其实什么都没有。
     */
    const headerOptions = useMemo(() => {
        if (!canSync) {
            return null;
        }
        return (
            <div
                role="button"
                data-type="normalButton"
                data-disabled={syncing}
                title="立即同步这个歌单（1 分钟内只能更新一次）"
                onClick={() => {
                    void handleManualSync();
                }}
            >
                <SvgAsset iconName="repeat-song"></SvgAsset>
                <span>{syncing ? "同步中…" : "更新"}</span>
            </div>
        );
    }, [canSync, syncing, handleManualSync]);

    const _musicSheet =
        id === defaultSheet.id
            ? {
                ...musicSheet,
                title: t("media.default_favorite_sheet_name"),
            }
            : musicSheet;

    return (
        <MusicSheetlikeView
            hidePlatform
            musicSheet={_musicSheet}
            state={loading}
            musicList={musicSheet?.musicList ?? []}
            options={headerOptions}
        ></MusicSheetlikeView>
    );
}
