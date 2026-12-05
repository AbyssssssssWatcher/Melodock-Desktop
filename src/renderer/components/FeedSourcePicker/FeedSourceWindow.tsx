/**
 * @file renderer/components/FeedSourcePicker/FeedSourceWindow.tsx
 * @description
 * 「来源」**小窗**（由 `FeedSourceEntry` 通过 `showModal("Base", …)` 打开）。
 *
 * ## 三栏共用一个窗口
 * - `daily`：网易云 / QQ / 酷狗 / 波点 / **MD**（本地候选池）；
 * - `hot` / `new`：只有实现了 `getFeed` 的网易云 / QQ / 酷狗（波点与 MD 没有热歌 / 新歌语义）。
 *
 * 可选来源、配置键、勾选与拖动顺序的**纯逻辑**都在
 * `@renderer/core/home-feed/feed-sources`（有单测），这里只负责「改了就落盘」。
 *
 * ## 落盘时机
 * 每次勾选 / 拖动**立即写配置**（不攒批）：窗口开着时用户随时可能关掉应用，
 * 攒批会丢最后一笔。真正的「重新取数」只在窗口关闭时触发一次 `onChanged`
 * —— 拖动顺序 / 勾选都可能连改好几次，每改一次就重拉一遍日推是浪费请求。
 *
 * ## 至少保留一个来源
 * `toggleFeedSourceItem` 在「会清空全部」时返回 `null`，这里据此拒绝并提示，
 * **绝不落一份空配置**（空配置 = 这一栏永远取不到歌）。
 */

import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import AppConfig from "@shared/app-config/renderer";
import PlatformAuth from "@shared/platform-auth/renderer";
import Base from "@renderer/components/Modal/templates/Base";
import { hideModal } from "@renderer/components/Modal";
import { getPlatformName } from "@/common/platform-meta";
import {
    buildFeedSourceItems,
    getFeedSourceConfigKey,
    moveFeedSourceItem,
    readFeedSources,
    serializeFeedSourceItems,
    toggleFeedSourceItem,
    type FeedKind,
    type IFeedSourceItem,
} from "@renderer/core/home-feed";
import type { IAppConfig } from "@/types/app-config";

import FeedSourcePicker from "./index";
import "./index.scss";

/** 来源 key → 展示名：`md` 固定品牌名，其余走平台表 */
function labelOfSource(key: string): string {
    return key === "md" ? "MD" : getPlatformName(key);
}

export interface IFeedSourceWindowProps {
    /** 栏目（决定可选来源与配置键） */
    kind: FeedKind;
    /** 窗口关闭且期间改过配置时触发一次（调用方据此清缓存 + 重取） */
    onChanged?: (next: string[]) => void;
}

export default function FeedSourceWindow(props: IFeedSourceWindowProps) {
    const { kind, onChanged } = props;
    const { t } = useTranslation();

    /**
     * 行列表：初值取当前配置（`readFeedSources` 永不抛异常，脏配置回落到全部来源）。
     *
     * 不订阅 `useAppConfig`：窗口打开期间配置只会被本窗口改，而 `setConfig` 要经主进程
     * 广播回来，中间有异步窗口 —— 跟着广播走会把手上的拖动顺序冲掉。
     */
    const [items, setItems] = useState<IFeedSourceItem[]>(() =>
        buildFeedSourceItems(kind, readFeedSources(kind)),
    );
    /** 刚拒绝了「取消最后一个来源」 */
    const [rejected, setRejected] = useState(false);
    /** 当前未登录的平台（仅每日推荐需要：账号日推必须登录） */
    const [notLoggedIn, setNotLoggedIn] = useState<string[]>([]);

    /** 期间是否改过配置（没改就不必让调用方重取） */
    const dirtyRef = useRef(false);
    /** 用 ref 持有最新值，卸载时不必把回调 / 列表进依赖 */
    const onChangedRef = useRef(onChanged);
    onChangedRef.current = onChanged;
    const itemsRef = useRef(items);
    itemsRef.current = items;

    // 登录态：每日推荐的平台来源必须登录才有账号日推；hot / new 是公共 feed，不需要
    useEffect(() => {
        if (kind !== "daily") {
            return;
        }
        let cancelled = false;

        const apply = (accounts: IAccount.IPlatformAccount[]) => {
            if (cancelled) {
                return;
            }
            const loggedIn = new Set<string>();
            for (const account of accounts ?? []) {
                if (account?.status === "loggedIn" && account?.platform) {
                    loggedIn.add(account.platform);
                }
            }
            setNotLoggedIn(
                itemsRef.current
                    .map((item) => item.key)
                    .filter((key) => key !== "md" && !loggedIn.has(key)),
            );
        };

        void PlatformAuth.getAccounts()
            .then(apply)
            .catch(() => {
                // 读不到账号就不标「未登录」：标错比不标更糟（会让人以为勾了没生效）
            });

        let unsubscribe: (() => void) | undefined;
        try {
            unsubscribe = PlatformAuth.onAccountsChanged(apply);
        } catch {
            unsubscribe = undefined;
        }

        return () => {
            cancelled = true;
            unsubscribe?.();
        };
    }, [kind]);

    /** 关闭时统一通知一次（没改过就不通知，避免白重取一次） */
    useEffect(
        () => () => {
            if (dirtyRef.current) {
                onChangedRef.current?.(serializeFeedSourceItems(itemsRef.current));
            }
        },
        [],
    );

    const persist = (next: IFeedSourceItem[]) => {
        setItems(next);
        dirtyRef.current = true;
        AppConfig.setConfig({
            [getFeedSourceConfigKey(kind)]: serializeFeedSourceItems(next),
        } as IAppConfig);
    };

    const handleToggle = (key: string) => {
        const next = toggleFeedSourceItem(items, key);
        if (!next) {
            setRejected(true);
            return;
        }
        setRejected(false);
        persist(next);
    };

    const handleMove = (fromIndex: number, toIndex: number) => {
        const next = moveFeedSourceItem(items, fromIndex, toIndex);
        if (!next) {
            return;
        }
        persist(next);
    };

    return (
        <div className="modal--feed-source-window shadow backdrop-color">
            <Base.Header>{t("feed.source_window_title")}</Base.Header>

            <p className="feed-source-window--desc">
                {t(
                    kind === "daily"
                        ? "feed.source_window_desc_daily"
                        : "feed.source_window_desc_public",
                )}
            </p>

            <div className="feed-source-window--body">
                <FeedSourcePicker
                    items={items}
                    labelOf={labelOfSource}
                    unavailableKeys={notLoggedIn}
                    unavailableLabel={t("feed.source_not_logged_in")}
                    onToggle={handleToggle}
                    onMove={handleMove}
                />
            </div>

            <div className="feed-source-window--footer">
                <span className="feed-source-window--hint" data-rejected={rejected}>
                    {rejected ? t("feed.source_at_least_one") : t("feed.source_drag_hint")}
                </span>
                <button
                    type="button"
                    className="feed-source-window--done"
                    onClick={() => hideModal()}
                >
                    {t("feed.source_done")}
                </button>
            </div>
        </div>
    );
}
