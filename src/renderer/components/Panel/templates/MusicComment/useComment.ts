/**
 * @file Panel/templates/MusicComment/useComment.ts
 * @description
 * 歌曲评论的数据层（**只读**）。
 *
 * ## 为什么换成 `PlatformAdapter`
 *
 * 以前走 `PluginManager.callPluginDelegateMethod(musicItem, "getMusicComments", ...)`
 * —— 那是落雪音源脚本的接口，而所有落雪脚本**都不实现** `getMusicComments`，
 * 所以面板永远是空的（而且被当成「加载完了、没有评论」）。
 * 现在改走内置适配器：`wy` / `tx` / `kw` 三家都有真实评论，`kg` 没有。
 *
 * ## 问的是「实际播放平台」，不是歌单来源平台
 *
 * 一首网易云的歌可能实际是从 QQ 音乐播出来的（跨平台兜底）。评论属于**平台侧数据**，
 * 必须问实际播放的那个平台。`useActualSongSource` 负责这件事，并校验取址元信息
 * 是不是当前这首歌（切歌瞬间 store 里还是上一首的 meta）。
 *
 * 源平台**没有评论接口**（`kg` / `qishui` / 插件音源）时，会跨平台找同一首歌
 * （与角标评论数同一条匹配链路，见 `song-social.ts`）—— 否则会出现
 * 「角标显示 12 万条、点开却是无法获取评论」的自相矛盾。
 *
 * ## 三态必须分开
 *
 * `IRemoteCommentPage.ok === false` 和 `comments.length === 0` 是两件事：
 * - `ok === false` → 平台不支持 / 请求失败 → **`unavailable`** → 「无法获取评论」
 * - `ok === true` + 空数组 → 平台明确说没评论 → **`empty`** → 「暂无评论」
 *
 * 不分开的话，「网络挂了」和「真的没人评论」在界面上长得一模一样，
 * 用户会以为是歌冷门，实际是请求失败。
 *
 * ## 翻页失败不毁整页
 *
 * 第 2 页以后失败时，已加载的评论必须留着，只在底部显示「加载失败，点击重试」。
 * 翻到一半整页变成错误态，用户会觉得「刚才明明有评论」。
 *
 * ## 排序
 *
 * - `hot`（默认）/ `time` 由调用方切换，**切换即重置分页并重新从第 1 页拉**
 *   （混着两种排序的列表没有意义）；
 * - `sort` 会透传给适配器（`tx` 真排序，`wy` / `kw` 忽略），同时每一页到达后
 *   统一过一遍 `sortComments` —— 否则网易云 / 酷我的切换按钮是装饰
 *   （它们的接口没有排序参数，见 `sort-comments.ts`）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { RequestStateCode } from "@/common/constant";
import PlatformAdapter from "@shared/platform-adapter/renderer";
import type {
    CommentSort,
    IRemoteComment,
    IRemoteCommentPage,
    SheetPlatform,
} from "@shared/platform-adapter/main/types";
import { toSheetPlatform } from "@/renderer/core/artist";
import { useActualSongSource } from "@/renderer/core/media-source/useActualSongSource";
import { resolveCommentSourceFor } from "@/renderer/core/media-source/useSongSocial";
import { supportsComments } from "@/renderer/core/media-source/song-social";
import { sortComments } from "./sort-comments";

/**
 * 每页条数。
 *
 * 取 20 是各平台都能接受的值：`tx` 的 `pagesize` 上限只有 25（26 以上被静默降级成 10 条），
 * `kw` 上限 30，`wy` 上限 100。统一 20 不用为每个平台写一份换算。
 */
export const COMMENT_PAGE_SIZE = 20;

/** 评论面板的界面状态 */
export type CommentState = "loading" | "ok" | "empty" | "unavailable" | "error";

/** `useComment` 的返回 */
export interface ICommentResult {
    /** 已加载的评论（翻页是追加，不是替换） */
    comments: IRemoteComment[];
    /** 界面状态（决定渲染「暂无评论」还是「无法获取评论」） */
    state: CommentState;
    /** 平台声明的评论总数（拿不到时 `undefined`；有值才显示） */
    total?: number;
    /** 底部加载器状态（保留原有 `RequestStateCode` 语义，`BottomLoadingState` 直接用） */
    requestStateCode: RequestStateCode;
    /** 翻页失败（已加载的评论仍在，底部显示「加载失败，点击重试」） */
    pageFailed: boolean;
    /** 当前排序口径 */
    sort: CommentSort;
    /** 切换排序（会重置分页并重新从第 1 页拉） */
    setSort: (sort: CommentSort) => void;
    /** 加载下一页（到底 / 加载中 / 失败待重试都不会重复发请求） */
    loadMore: () => void;
    /** 首屏失败后的整页重试 */
    retry: () => void;
}

/** 评论来源（平台 + 该平台上的歌曲 id） */
interface ICommentTarget {
    platform: SheetPlatform;
    id: string;
}

/**
 * 评论数据 hook。
 *
 * @param musicItem 面板收到的歌曲（可能是任意来源，不一定是当前播放的那首）
 * @returns 评论列表 + 界面状态 + 加载/重试
 */
export default function useComment(musicItem?: IMusic.IMusicItem): ICommentResult {
    // 实际播放来源：跨平台兜底时是目标平台；meta 不属于这首时退回歌曲自身
    const source = useActualSongSource(musicItem);
    const sheetPlatform = toSheetPlatform(source.platform);
    const songId = source.id;

    /**
     * 真正要去问的评论来源。
     *
     * - `undefined`：**还在跨平台解析**（首屏保持 loading，别先闪「无法获取评论」）
     * - `null`：没有可用的评论平台（插件音源 / 匹配不到同曲）
     * - 对象：该平台的歌曲 id
     *
     * 源平台自带评论能力（wy / tx / kw）时同步确定，不发任何搜索请求；
     * 只有 kg / qishui 这种没有评论接口的来源才需要跨平台找同曲 ——
     * 否则会出现「角标显示 12 万条评论、点开却是无法获取评论」的自相矛盾。
     */
    const [commentTarget, setCommentTarget] = useState<ICommentTarget | null | undefined>(
        undefined,
    );

    const [comments, setComments] = useState<IRemoteComment[]>([]);
    const [state, setState] = useState<CommentState>("loading");
    const [total, setTotal] = useState<number | undefined>(undefined);
    const [sort, setSort] = useState<CommentSort>("hot");
    const [requestStateCode, setRequestStateCode] = useState<RequestStateCode>(
        RequestStateCode.PENDING_FIRST_PAGE,
    );
    const [pageFailed, setPageFailed] = useState(false);

    /** 下一次要拉的页码（1-based） */
    const pageRef = useRef(1);
    /** 是否有请求在飞：挡住连点与 IntersectionObserver 的重复触发 */
    const loadingRef = useRef(false);
    /**
     * 请求代次。
     *
     * 切歌时 +1，所有旧请求回来时发现 `runId !== runRef.current` 就整包丢弃 ——
     * 否则慢网的上一首评论会在切歌后**追加**到新歌的列表里。
     */
    const runRef = useRef(0);

    /**
     * 拉某一页并合并进状态。
     *
     * @param page 页码（1-based）
     * @param runId 发起时的请求代次
     */
    const fetchPage = useCallback(
        async (page: number, runId: number) => {
            const isFirstPage = page === 1;

            // 还在解析跨平台来源：保持 loading（不要先闪一下「无法获取评论」）
            if (commentTarget === undefined) {
                setState("loading");
                setRequestStateCode(RequestStateCode.PENDING_FIRST_PAGE);
                return;
            }
            // 没有任何平台能问（插件音源 / 匹配不到同曲）→ 明确「无法获取」，不要空列表糊过去
            if (commentTarget === null) {
                setState("unavailable");
                setRequestStateCode(RequestStateCode.FINISHED);
                return;
            }
            if (loadingRef.current) {
                return;
            }
            loadingRef.current = true;
            setPageFailed(false);
            setRequestStateCode(
                isFirstPage
                    ? RequestStateCode.PENDING_FIRST_PAGE
                    : RequestStateCode.PENDING_REST_PAGE,
            );

            try {
                const result: IRemoteCommentPage = await PlatformAdapter.getComments(
                    commentTarget.platform,
                    commentTarget.id,
                    page,
                    COMMENT_PAGE_SIZE,
                    sort,
                );

                // 已经切歌 / 重试过了：这一包结果作废（含错误分支，别污染新状态）
                if (runId !== runRef.current) {
                    return;
                }

                // ① 平台不支持 / 请求失败
                if (!result.ok) {
                    if (isFirstPage) {
                        setComments([]);
                        setState("unavailable");
                        setRequestStateCode(RequestStateCode.FINISHED);
                    } else {
                        // 翻页失败：保留已有评论，只标记底部重试
                        setPageFailed(true);
                        setRequestStateCode(RequestStateCode.PARTLY_DONE);
                    }
                    return;
                }

                if (typeof result.total === "number") {
                    setTotal(result.total);
                }

                const pageComments = sortComments(result.comments ?? [], sort);

                // ② 平台明确说没有评论
                if (isFirstPage && pageComments.length === 0) {
                    setComments([]);
                    setState("empty");
                    setRequestStateCode(RequestStateCode.FINISHED);
                    return;
                }

                // ③ 追页拿到空页：以空页为准（平台说 hasMore 但其实没有了，别死循环）
                if (pageComments.length === 0) {
                    setState("ok");
                    setRequestStateCode(RequestStateCode.FINISHED);
                    return;
                }

                // ④ 正常有数据
                setComments((prev) => prev.concat(pageComments));
                setState("ok");
                if (result.hasMore) {
                    pageRef.current = page + 1;
                    setRequestStateCode(RequestStateCode.PARTLY_DONE);
                } else {
                    setRequestStateCode(RequestStateCode.FINISHED);
                }
            } catch {
                // 走适配器桥本身抛错（preload 缺失 / IPC 异常）：和「平台不支持」在
                // 界面上都是「无法获取评论」，但这里保留 `error` 以便提供重试入口
                if (runId !== runRef.current) {
                    return;
                }
                if (isFirstPage) {
                    setComments([]);
                    setState("error");
                    setRequestStateCode(RequestStateCode.FINISHED);
                } else {
                    setPageFailed(true);
                    setRequestStateCode(RequestStateCode.PARTLY_DONE);
                }
            } finally {
                // 只有「当前代次」的请求才有资格解锁：旧请求回来不能清掉新请求的锁
                if (runId === runRef.current) {
                    loadingRef.current = false;
                }
            }
        },
        [commentTarget, sort],
    );

    /**
     * 解析「评论应该问哪个平台」。
     *
     * - 源平台自带评论能力（`wy` / `tx` / `kw`）→ 同步确定，一次搜索都不发；
     * - 否则（`kg` / `qishui` / 插件音源）→ 跨平台搜同曲，**与角标数字同源**
     *   （`useSongSocial` 里也是这么找的），避免「有评论数但打不开评论」。
     */
    useEffect(() => {
        if (!sheetPlatform || !songId) {
            setCommentTarget(null);
            return;
        }
        if (supportsComments(sheetPlatform)) {
            setCommentTarget({ platform: sheetPlatform, id: songId });
            return;
        }

        /**
         * 取址还没完成、源平台又没有评论能力（汽水 / 酷狗）：先别搜索。
         *
         * 等取址链路把它映射到 wy / tx 后，`source.platform` 会变成那个平台，
         * 这个 effect 会以「有评论能力」的路径重跑，一次搜索都不用发。
         * 取址未完成就抢着搜网易云，会把取址自己依赖的搜索配额打满（405）。
         */
        if (!source.fromResolveMeta) {
            setCommentTarget(null);
            return;
        }

        let cancelled = false;
        setCommentTarget(undefined);
        resolveCommentSourceFor({
            platform: sheetPlatform,
            id: songId,
            title: musicItem?.title,
            artist: musicItem?.artist,
            duration: musicItem?.duration,
        })
            .then((target) => {
                if (!cancelled) {
                    setCommentTarget(target ?? null);
                }
            })
            .catch(() => {
                if (!cancelled) {
                    setCommentTarget(null);
                }
            });

        return () => {
            cancelled = true;
        };
    }, [
        sheetPlatform,
        songId,
        source.fromResolveMeta,
        musicItem?.title,
        musicItem?.artist,
        musicItem?.duration,
    ]);

    /**
     * 首屏：跟着「实际播放来源」重来一遍。
     *
     * 依赖是平台 + id（字符串），不是 `musicItem` 对象身份 ——
     * 切歌时对象会变，但更重要的是取址完成后 `actualPlatform/actualId` 会变，
     * 那时必须重新拉一次（否则会一直显示原平台的评论）。
     */
    useEffect(() => {
        const runId = runRef.current + 1;
        runRef.current = runId;
        loadingRef.current = false;
        pageRef.current = 1;

        setComments([]);
        setTotal(undefined);
        setPageFailed(false);
        setState("loading");
        setRequestStateCode(RequestStateCode.PENDING_FIRST_PAGE);

        void fetchPage(1, runId);
    }, [fetchPage]);

    /** 加载下一页（只在「还有下一页」时才有意义） */
    const loadMore = () => {
        if (loadingRef.current) {
            return;
        }
        if (requestStateCode !== RequestStateCode.PARTLY_DONE) {
            return;
        }
        void fetchPage(pageRef.current, runRef.current);
    };

    /** 首屏失败后整页重试 */
    const retry = () => {
        const runId = runRef.current + 1;
        runRef.current = runId;
        loadingRef.current = false;
        pageRef.current = 1;

        setComments([]);
        setTotal(undefined);
        setPageFailed(false);
        setState("loading");
        setRequestStateCode(RequestStateCode.PENDING_FIRST_PAGE);

        void fetchPage(1, runId);
    };

    return {
        comments,
        state,
        total,
        requestStateCode,
        pageFailed,
        sort,
        setSort,
        loadMore,
        retry,
    };
}
