import { RequestStateCode } from "@/common/constant";
import { useEffect, useRef, useState } from "react";
import PluginManager from "@shared/plugin-manager/renderer";
import PlatformAdapter from "@shared/platform-adapter/renderer";
import type { IRemoteSheet, SheetPlatform } from "@shared/platform-adapter/main/types";
import { buildSheetUrl } from "@/renderer/core/music-sheet/sheet-url";
import {
    planSheetChannels,
    toSheetItemPatch,
    type SheetChannel,
} from "@/renderer/core/music-sheet/sheet-source";

/**
 * 内置平台（走 platform-adapter 公开接口，不需要插件）。
 *
 * ⚠️ 2026-11 补：kg / kw / qishui 也加进来了。在此之前它们落进下面的插件分支，
 * 而落雪脚本不实现 `getMusicSheetInfo` → 页面永远「未命名 / 共 0 首」
 * （用户实测：酷狗、酷我的歌单点开全是空）。
 *
 * ⚠️ 2026-12 补：`bodian` 也加进来。波点同样有内置适配器，且**没有可拼接的歌单
 * 分享链接**（`buildSheetUrl` 对它有意识地返回 `null`）—— 留在插件分支里
 * 只能得到一个永远点开的空页面（用户反馈「波点猜你喜欢的歌单点开没有内容」）。
 *
 * ⚠️ 这张集合与 `core/music-sheet/sheet-url.ts` 的 `SHEET_URL_PLATFORMS`
 * （wy / tx / kg / kw / qishui 五家）**不是**同一件事：这里是「有内置适配器、
 * 不需要插件」的集合；其余平台走插件的 `getMusicSheetInfo`。
 */
const BUILTIN_SHEET_PLATFORMS = new Set(["wy", "tx", "kg", "kw", "qishui", "bodian"]);

/**
 * 按平台 + id 拉一张远端歌单（内置平台专用）。
 *
 * ## 为什么要有「通道回落」而不是只挑一条
 *
 * - 虚拟 id（汽水 `scene-` / 波点 `discover-`）**只能**直取；
 * - 汽水真实歌单可以拼链接，但 SSR 分享页只给前 158 首，直取能拿全量；
 * - 波点真实歌单**拼不出链接**，只能直取；
 * - wy / tx / kg / kw 走链接解析即可，直取留作兜底（个别平台直取实现受限）。
 *
 * 所以按 {@link planSheetChannels} 排出的两条通道**任一有歌就用它**：
 * 这样「平台能拼链接、但某个 id 只能直取」与「直取挂了、链接还能用」两种情况
 * 都不会退化成空页面。
 *
 * @param platform 平台 key（调用方已确认在 {@link BUILTIN_SHEET_PLATFORMS} 里）
 * @param id 平台侧歌单 id 或虚拟 id
 * @returns 歌单（含曲目）；两条通道都没有结果时为 `null`
 */
async function loadBuiltinSheet(platform: string, id: string): Promise<IRemoteSheet | null> {
    const channels: SheetChannel[] = planSheetChannels(platform, id);

    for (const channel of channels) {
        const sheet = channel === "direct"
            ? await loadSheetDirect(platform, id)
            : await loadSheetByUrl(platform, id);
        if (sheet && sheet.songs.length > 0) {
            return sheet;
        }
    }
    return null;
}

/**
 * 「按 id 直取」通道：`PlatformAdapter.getSheetDetail`。
 *
 * 适配器与主进程都**不 reject**（失败收敛成空歌单），这里仍然包一层 try：
 * 桥缺失之类的意外不应该把整页打成「加载中」。
 *
 * @param platform 平台 key
 * @param id 平台侧歌单 id
 * @returns 歌单；失败 / 空结果为 `null`
 */
async function loadSheetDirect(platform: string, id: string): Promise<IRemoteSheet | null> {
    try {
        const detail = await PlatformAdapter.getSheetDetail(platform as SheetPlatform, id);
        if (!detail || !Array.isArray(detail.songs) || detail.songs.length === 0) {
            return null;
        }
        return detail;
    } catch {
        return null;
    }
}

/**
 * 「拼链接再解析」通道：`buildSheetUrl` → `PlatformAdapter.parseSheet`。
 *
 * 链接**只用来让 `parseSheet` 自己识别出平台 + 歌单 id**，不落库、不参与判断分支。
 * 所以「能不能拼出链接」不承担任何语义：拼不出来只说明这张平台的歌单
 * 在 MD 里只能直取（波点），不是用户态错误。
 *
 * @param platform 平台 key
 * @param id 平台侧歌单 id
 * @returns 歌单；拼不出链接 / 解析失败 / 空结果时为 `null`
 */
async function loadSheetByUrl(platform: string, id: string): Promise<IRemoteSheet | null> {
    try {
        const sheetUrl = buildSheetUrl(platform, id);
        if (!sheetUrl) {
            return null;
        }
        const parsed = await PlatformAdapter.parseSheet(sheetUrl);
        if (parsed.kind !== "sheet") {
            return null;
        }
        // 未登录时平台会给降级内容（例如私密歌单只返回部分）；空歌单交给下一条通道
        return parsed.sheet;
    } catch {
        return null;
    }
}

export default function usePluginSheetMusicList(
    platform: string,
    id: string,
    originalSheetItem?: IMusic.IMusicSheetItem | null, // 额外的输入
) {
    const [requestState, setRequestState] = useState<RequestStateCode>(
        RequestStateCode.IDLE,
    );
    const [sheetItem, setSheetItem] = useState<IMusic.IMusicSheetItem | null>({
        ...originalSheetItem,
        platform,
        id,
    });
    const [musicList, setMusicList] = useState<IMusic.IMusicItem[]>(
        originalSheetItem?.musicList ?? [],
    );

    // 当前正在搜索的信息
    const currentSheetItemRef = useRef<IMusic.IMusicSheetItem | null>(null);
    // 页码
    const currentPageRef = useRef(1);

    /**
     * 本次请求的身份判定：只比「平台 + id」。
     *
     * **为什么不能用 `isSameMedia(ref, originalSheetItem)`**：
     * `originalSheetItem` 来自 `history.state.usr.sheetItem`，
     * 而首页 / 排行榜 / 每日推荐 / 直接改 URL 进入时**它是 undefined**（这些入口不带 history.state），
     * 而 `isSameMedia(x, undefined)` 恒为 false → 响应被误判成「过期」丢弃 →
     * 上面已 `setRequestState(PENDING_FIRST_PAGE)`，于是页面**永久加载中**（catch 也进不去，因为没抛错）。
     *
     * 竞态守卫的正确语义是「丢弃过期响应」，比较对象必须是**本次请求的标识**（平台 + id），
     * 而不是可选的入口数据。
     */
    const isSameRequest = (item?: IMedia.IMediaBase | null): boolean =>
        item?.platform === platform && item?.id === id;

    const getSheetDetail = async () => {
        if (!isSameRequest(currentSheetItemRef.current)) {
            // 1.1 如果是切换了新的歌单
            // 恢复初始状态 并设置当前的歌曲项
            currentSheetItemRef.current = {
                ...originalSheetItem,
                platform,
                id,
            };
            setSheetItem(currentSheetItemRef.current);
            setMusicList(originalSheetItem?.musicList ?? []);
            currentPageRef.current = 1;
        } else if (requestState & RequestStateCode.PENDING_FIRST_PAGE) {
            // 1.2 如果是原有歌单，并且在loading中，返回
            return;
        }

        try {
            // 2. 设置初始状态
            setRequestState(
                currentPageRef.current === 1
                    ? RequestStateCode.PENDING_FIRST_PAGE
                    : RequestStateCode.PENDING_REST_PAGE,
            );
            // 3. 内置平台（wy / tx / kg / kw / qishui / bodian）走 platform-adapter，不依赖插件
            if (BUILTIN_SHEET_PLATFORMS.has(platform)) {
                /**
                 * 通道选择与回落在 {@link loadBuiltinSheet} 里：
                 * - 虚拟 id（汽水 `scene-` / 波点 `discover-`）与波点的真实歌单只能直取；
                 * - 汽水真实歌单直取（全量）优先，链接解析兜底；
                 * - wy / tx / kg / kw 仍走「拼链接 → parseSheet」，直取只在空结果时兜底。
                 *
                 * 历史故障（本函数存在的直接原因）：此前这里**只有**拼链接一条路，
                 * 于是 `scene-` / `discover-` 与波点所有歌单都被拼成一个打不开的链接，
                 * 页面永远「0 首」（用户反馈「汽水 / 波点猜你喜欢的歌单点开没有内容」）。
                 */
                const remoteSheet = await loadBuiltinSheet(platform, id);
                if (!isSameRequest(currentSheetItemRef.current)) {
                    // 出现竞态：这期间用户已切到别的歌单，结果直接舍弃
                    return;
                }
                if (!remoteSheet) {
                    // 两条通道都没拿到歌：保持空态并**结束加载**，不要一直转圈
                    setRequestState(RequestStateCode.FINISHED);
                    return;
                }
                const patch = toSheetItemPatch(remoteSheet);
                setSheetItem((prev) => ({
                    ...(prev ?? {}),
                    platform,
                    id,
                    // `patch` 的字段是可选的（空标题不覆盖卡片带来的标题），
                    // 这里显式回落，保证 `IMusic.IMusicSheetItem.title` 始终是字符串
                    title: patch.title ?? prev?.title ?? "",
                    artwork: patch.artwork ?? prev?.artwork,
                    description: patch.description ?? prev?.description,
                    musicList: patch.musicList ?? prev?.musicList ?? [],
                }));
                setMusicList([...(remoteSheet.songs ?? [])]);
                setRequestState(RequestStateCode.FINISHED);
                return;
            }

            // 3. 调用获取音乐详情接口
            const sheetItem = currentSheetItemRef.current;
            const result = await PluginManager.callPluginDelegateMethod(
                sheetItem,
                "getMusicSheetInfo",
                sheetItem,
                currentPageRef.current,
            );

            if (!isSameRequest(currentSheetItemRef.current)) {
                // 出现竞态 结果直接舍弃
                return;
            }
            if (result === null || result === undefined) {
                throw new Error();
            }
            // 3. 如果在页码为1的时候返回了sheetItem，重新设置下sheetItem
            if (result?.sheetItem && currentPageRef.current <= 1) {
                setSheetItem((prev) => ({
                    ...(prev ?? {}),
                    ...(result.sheetItem as IMusic.IMusicSheetItem),
                    // 用本次请求的 platform：originalSheetItem 在 URL 直达时是 undefined，
                    // 直接读它 .platform 会抛 TypeError（这行以前是个隐藏崩溃点）
                    platform,
                }));
            }
            // 4. 如果返回了音乐列表
            if (result?.musicList) {
                setMusicList((prev) => {
                    if (currentPageRef.current === 1) {
                        return result?.musicList ?? prev;
                    } else {
                        return [...prev, ...(result.musicList ?? [])];
                    }
                });
            }
            setRequestState(
                result.isEnd ? RequestStateCode.FINISHED : RequestStateCode.PARTLY_DONE,
            );
            currentPageRef.current += 1;
        } catch {
            setRequestState(
                currentPageRef.current === 1
                    ? RequestStateCode.FINISHED
                    : RequestStateCode.PARTLY_DONE,
            );
        }
    };

    useEffect(() => {
        if (platform && id) {
            getSheetDetail();
        }
    }, [platform, id]);

    return [requestState, sheetItem, musicList, getSheetDetail] as const;
}
