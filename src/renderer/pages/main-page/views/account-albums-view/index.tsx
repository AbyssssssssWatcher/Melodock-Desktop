/**
 * @file account-albums-view/index.tsx
 * @description
 * 「专辑」页：**按平台分组列出收藏的专辑**（`/main/account-albums`）。
 *
 * ## 数据从哪来
 *
 * - 在线平台：`loadAccountAlbums({ platform })`（`@renderer/core/account-feed`）
 *   —— 每个**已登录**平台各取一页，wy / tx / kg 走账号收藏专辑聚合器；
 * - MD 本地：`groupLocalAlbums(localMusicListStore.getValue())`
 *   （`@renderer/core/home-feed/md-library`，同一口径见首页 MD「专辑」模块）。
 *
 * ## 布局（2026-12 用户需求）
 *
 * 去掉顶部平台筛选器，改成**同一页从上到下按平台分组**：
 * - 每组的标题是平台名（本地组叫「本地」）；
 * - **只有该平台有收藏（取到非空列表）才显示该组**，否则整组隐藏；
 * - 平台顺序固定 wy → tx → kg → qishui → bodian，本地组排最后。
 * 分组 / 过滤 / 排序的判定收在纯函数 `./album-groups` 里，有单测。
 *
 * ## 为什么取消「一次拉全量 + 本地切片」
 *
 * 之前用一个平台筛选值拉「全量」再本地分页。现在没有筛选器了，展示的是**每个平台各自的
 * 完整一页**；跨平台轮转合并会把每家截断（`limit` 同时是每家请求上限），分组后每组
 * 反而只剩几十条。所以改成**按平台分别取数**，每组都是该平台自己的完整一页。
 *
 * ## 详情页复用
 *
 * 点在线专辑卡 → `/main/album/<platform>/<album id>`（现有 `album-view`）；
 * 点本地专辑卡 → `/main/local-music`（本地音乐的专辑视图）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import PlatformAuth from "@shared/platform-auth/renderer";
import type { IRemoteAlbumBrief } from "@shared/platform-adapter/main/types";
import { getPlatformMeta } from "@/common/platform-meta";
import Loading from "@/renderer/components/Loading";
import PlatformLoginPrompt from "@/renderer/components/PlatformLoginPrompt";
import SvgAsset from "@/renderer/components/SvgAsset";
import { loadAccountAlbums } from "@renderer/core/account-feed";
import {
    getLoggedInAccountPlatforms,
    toAccountAlbumItem,
} from "@renderer/core/home-feed/account-cards";
import {
    groupLocalAlbums,
    type ILocalAlbumGroup,
} from "@renderer/core/home-feed/md-library";
import localMusicListStore from "@renderer/core/local-music/store";
import AlbumGrid from "../artist-view/components/AlbumGrid";
import { buildAlbumGroups, type IAlbumGroupView } from "./album-groups";
import "./index.scss";

/**
 * 每个平台一次拉多少条。
 *
 * 适配器上限是 100（`normalizeAccountFeedLimit`），这里按上限取 —— 专辑摘要很轻，
 * 一次拉满能让「某平台收藏很多」时不用再翻页。
 */
const FETCH_LIMIT = 100;

/** 页面状态 */
type PageStatus = "loading" | "ready" | "needLogin" | "error" | "empty";

/**
 * 「专辑」（按平台分组）页。
 *
 * @returns 页面元素
 */
export default function AccountAlbumsView() {
    const navigate = useNavigate();

    /** 已登录平台（顺序即分组顺序） */
    const [platforms, setPlatforms] = useState<string[]>([]);
    /** 平台 → 收藏专辑 */
    const [albumsByPlatform, setAlbumsByPlatform] = useState<
        Record<string, IRemoteAlbumBrief[]>
    >({});
    const [status, setStatus] = useState<PageStatus>("loading");

    /** 组件是否还挂着：异步回来时别 setState */
    const aliveRef = useRef(true);
    /** 请求序号：账号变更 / 重试时，晚到的旧响应必须丢掉 */
    const seqRef = useRef(0);

    /** 本地曲库（响应式：本地导入 / 删除后分组跟着更新） */
    const localMusic = localMusicListStore.useValue();

    /** MD 本地专辑分组（同一口径见首页 MD「专辑」模块） */
    const localAlbums = useMemo<ILocalAlbumGroup[]>(
        () => groupLocalAlbums(localMusic),
        [localMusic],
    );

    /**
     * 取数：先问已登录平台，再按平台分别拉收藏专辑。
     *
     * 未登录任何平台时也要带上本地专辑（纯本地用户仍能看到本地组）。
     */
    const load = useCallback(async () => {
        seqRef.current += 1;
        const seq = seqRef.current;
        setStatus("loading");

        try {
            const loggedIn = await getLoggedInAccountPlatforms();
            if (!aliveRef.current || seq !== seqRef.current) {
                return;
            }
            setPlatforms(loggedIn);

            if (loggedIn.length === 0) {
                setAlbumsByPlatform({});
                // 没登录任何平台：有本地专辑就当 ready（只出本地组），否则给登录引导
                setStatus(groupLocalAlbums(localMusicListStore.getValue()).length > 0
                    ? "ready"
                    : "needLogin");
                return;
            }

            const results = await Promise.all(
                loggedIn.map(async (platform) => {
                    const page = await loadAccountAlbums({
                        platform,
                        limit: FETCH_LIMIT,
                    });
                    const items: IRemoteAlbumBrief[] = [];
                    if (
                        page &&
                        !page.needLogin &&
                        page.available &&
                        Array.isArray(page.items)
                    ) {
                        const seen = new Set<string>();
                        for (const raw of page.items) {
                            const mapped = toAccountAlbumItem(raw);
                            if (!mapped) {
                                continue;
                            }
                            // 聚合器已按平台去重，这里再兜一层：同平台同一张专辑只画一遍
                            const key = `${mapped.platform}:${mapped.id}`;
                            if (seen.has(key)) {
                                continue;
                            }
                            seen.add(key);
                            items.push(mapped);
                        }
                    }
                    return [platform, items] as const;
                }),
            );

            if (!aliveRef.current || seq !== seqRef.current) {
                return;
            }

            const map: Record<string, IRemoteAlbumBrief[]> = {};
            for (const [platform, items] of results) {
                map[platform] = items;
            }
            setAlbumsByPlatform(map);

            const groups = buildAlbumGroups({
                platforms: loggedIn,
                albumsByPlatform: map,
                localAlbums: groupLocalAlbums(localMusicListStore.getValue()),
            });
            setStatus(groups.length > 0 ? "ready" : "empty");
        } catch (error) {
            if (!aliveRef.current || seq !== seqRef.current) {
                return;
            }
            console.warn("[account-albums] 加载收藏专辑失败", error);
            setAlbumsByPlatform({});
            setStatus("error");
        }
    }, []);

    useEffect(() => {
        aliveRef.current = true;
        return () => {
            aliveRef.current = false;
        };
    }, []);

    /** 挂载时取数 + 订阅账号变更（登录 / 退出后自动刷新） */
    useEffect(() => {
        void load();
        let unsubscribe: (() => void) | undefined;
        try {
            /**
             * `onAccountsChanged` 在桥未注入时是**同步 throw**
             * （见 `shared/platform-auth/renderer` 的约定），所以必须包 try。
             */
            unsubscribe = PlatformAuth.onAccountsChanged(() => {
                void load();
            });
        } catch (error) {
            console.warn("[account-albums] 订阅账号变更失败（本页不会自动刷新）", error);
        }
        return () => {
            unsubscribe?.();
        };
    }, [load]);

    /** 重试 */
    const retry = useCallback(() => {
        void load();
    }, [load]);

    /** 分组视图（过滤空组 + 本地组排最后） */
    const groups = useMemo<IAlbumGroupView[]>(
        () =>
            buildAlbumGroups({
                platforms,
                albumsByPlatform,
                localAlbums,
            }),
        [platforms, albumsByPlatform, localAlbums],
    );

    /**
     * 真正渲染用的状态。
     *
     * 以**分组结果**为准（而不是只看 `load()` 落下的 status）：本地曲库 / 收藏专辑可能在
     * 首次取数之后才就位（`localMusicListStore` 异步填充），那时 `groups` 会重新算出来，
     * 页面要能自动从「空态」切到「有内容」。`loading` / `error` 仍以请求状态为准。
     */
    const displayStatus: PageStatus =
        status === "loading"
            ? "loading"
            : status === "error"
              ? "error"
              : groups.length > 0
                ? "ready"
                : platforms.length === 0
                  ? "needLogin"
                  : "empty";

    /** 打开在线专辑详情页 */
    const openOnlineAlbum = useCallback(
        (album: IRemoteAlbumBrief) => {
            const params = new URLSearchParams();
            if (album.title) {
                params.set("title", album.title);
            }
            if (album.artwork) {
                params.set("artwork", album.artwork);
            }
            const query = params.toString();
            navigate(
                `/main/album/${album.platform}/${album.id}${query ? `?${query}` : ""}`,
            );
        },
        [navigate],
    );

    /** 本地专辑卡片网格（点击进本地音乐页） */
    const renderLocalGrid = (albums: readonly ILocalAlbumGroup[]) => (
        <div className="account-albums--local-grid">
            {albums.map((album) => (
                <button
                    key={album.key}
                    type="button"
                    className="account-albums--local-album"
                    title={`${album.title}${album.artist ? ` - ${album.artist}` : ""}`}
                    onClick={() => {
                        navigate("/main/local-music");
                    }}
                >
                    <div className="account-albums--local-cover">
                        {album.artwork ? (
                            <img src={album.artwork} alt="" loading="lazy" draggable={false} />
                        ) : (
                            <SvgAsset iconName="album" />
                        )}
                    </div>
                    <span className="account-albums--local-title">{album.title}</span>
                    <span className="account-albums--local-artist">
                        {album.artist}
                        {album.songCount > 0 ? ` · ${album.songCount} 首` : ""}
                    </span>
                </button>
            ))}
        </div>
    );

    return (
        <div id="page-container" className="page-container account-albums--container">
            <header className="account-albums--head">
                <h1 className="wj-t-large-title account-albums--title">专辑</h1>
                <p className="account-albums--subtitle">各音乐平台收藏的专辑，按平台分组</p>
            </header>

            {displayStatus === "loading" ? (
                <Loading />
            ) : displayStatus === "needLogin" ? (
                <PlatformLoginPrompt
                    platform={null}
                    message="登录音乐平台账号后查看收藏专辑"
                />
            ) : displayStatus === "error" ? (
                <div className="account-albums--state">
                    <p className="wj-t-subhead">暂时取不到收藏专辑</p>
                    <button type="button" className="account-albums--retry" onClick={retry}>
                        重试
                    </button>
                </div>
            ) : displayStatus === "empty" ? (
                <div className="account-albums--state">
                    <p className="wj-t-subhead">还没有收藏的专辑</p>
                    <p className="wj-t-caption">在音乐平台收藏专辑后会出现在这里</p>
                </div>
            ) : (
                <div className="account-albums--groups">
                    {groups.map((group) => (
                        <section
                            key={group.kind === "local" ? "__local__" : group.platform}
                            className="account-albums--group"
                        >
                            <h2 className="account-albums--group-title">
                                {group.kind === "local"
                                    ? "本地"
                                    : getPlatformMeta(group.platform).name}
                            </h2>
                            {group.kind === "local" ? (
                                renderLocalGrid(group.items)
                            ) : (
                                <AlbumGrid
                                    albums={group.items}
                                    showPlatform={false}
                                    onOpen={(album) => {
                                        openOnlineAlbum(album as IRemoteAlbumBrief);
                                    }}
                                />
                            )}
                        </section>
                    ))}
                </div>
            )}
        </div>
    );
}
