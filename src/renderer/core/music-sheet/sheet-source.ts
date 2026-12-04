/**
 * @file sheet-source.ts
 * @description
 * 「按平台 + 平台侧 id 打开一张远端歌单」时，应该用哪条取数通道。
 *
 * ## 背景（本文件存在的直接原因）
 *
 * 网络歌单页（`/main/musicsheet/:platform/:id`）一直只走 `parseSheet(拼出来的链接)`。
 * 这条链路对 wy / tx / kg / kw 是成立的，但对另外两类**不成立**：
 *
 * 1. **拼不出链接的平台**：波点（`bodian`）没有公开的歌单分享格式，
 *    `buildSheetUrl` 返回 `null`，`parseSheet` 恒 `WJ-2004` → 页面永远 0 首；
 * 2. **虚拟 id**：汽水「推荐场景」是 `scene-<id>`、波点「为你推荐」是
 *    `discover-<index>` —— 它们不是真实歌单 id，拼成链接后上游按歌单查必然为空。
 *    这两类 id 的真实取数方式写在适配器的 `getSheetDetail` 里
 *    （汽水 `feed{queue:'fm',scene}`、波点 `ai_playlist_detail{index}`）。
 *
 * 汽水的**真实**歌单理论上能拼链接，但 SSR 分享页只给前 158 首；
 * 适配器的 `getSheetDetail`（`playlist_detail` + `playlist_tracks` 翻页）能拿全量，
 * 所以汽水也统一走直取。
 *
 * ## 为什么判定放在纯函数里
 *
 * 页面 hook（`usePluginSheetMusicList`）依赖 React / 全局 `history`，无法离线单测；
 * 而「该不该直取」是这张页面的**唯一分叉点**，把它抽成纯函数后，
 * 「scene-/discover- 不能被拼成链接」这条规则才有可断言的护栏。
 *
 * ⚠️ 别在这里维护第二张「能拼链接的平台」白名单：直接用 {@link canBuildSheetUrl}
 * （与 `buildSheetUrl` 同一实现），否则两处漂移就是又一次「拼错平台」事故。
 */

import { canBuildSheetUrl } from "./sheet-url";

/**
 * 即使能拼出链接、也优先走「按 id 直取」的平台。
 *
 * - `qishui`：SSR 分享页只给前 158 首，`getSheetDetail` 能翻页拿全量；
 * - `bodian`：没有可拼接的链接格式（`buildSheetUrl` 本来就返回 null，
 *   列在这里只是让意图显式，避免将来有人给它补一个链接格式后行为悄悄变回去）。
 */
export const SHEET_DIRECT_PLATFORMS: ReadonlySet<string> = new Set(["qishui", "bodian"]);

/**
 * 虚拟歌单 id 的前缀：不是平台真实歌单，必须由适配器 `getSheetDetail` 解引用。
 *
 * - `scene-<sceneId>`：汽水推荐场景（`feed_modes`），点开 = 以该场景起一条私人 FM；
 * - `discover-<index>`：波点「为你推荐」专属歌单，点开 = `ai_playlist_detail{index}`。
 */
const VIRTUAL_SHEET_ID_PATTERN = /^(?:scene|discover)-/;

/**
 * 这个 id 是不是「虚拟歌单 id」（不是平台侧真实歌单编号）。
 *
 * @param id Folia / 首页卡片带来的歌单 id
 * @returns 是虚拟 id 时为 true
 */
export function isVirtualSheetId(id: string | null | undefined): boolean {
    const value = typeof id === "string" ? id.trim() : "";
    return VIRTUAL_SHEET_ID_PATTERN.test(value);
}

/**
 * 打开这张歌单时是否应该走 `PlatformAdapter.getSheetDetail`（而不是拼链接 + `parseSheet`）。
 *
 * 三条命中任一即直取：
 * 1. 该平台拼不出可同步的链接（波点）；
 * 2. 该平台虽然能拼链接，但直取更完整（汽水）；
 * 3. id 是虚拟 id（`scene-` / `discover-`），任何平台都拼不出能打开它的链接。
 *
 * @param platform 平台 key
 * @param id 平台侧歌单 id（或虚拟 id）
 * @returns 需要直取时为 true
 */
export function shouldFetchSheetDirect(
    platform: string | null | undefined,
    id: string | null | undefined,
): boolean {
    const key = typeof platform === "string" ? platform.trim().toLowerCase() : "";
    if (!key) {
        return false;
    }
    if (!canBuildSheetUrl(key)) {
        return true;
    }
    if (SHEET_DIRECT_PLATFORMS.has(key)) {
        return true;
    }
    return isVirtualSheetId(id);
}

/**
 * 打开这张歌单的**取数通道**（有序）。
 *
 * - `url`：`buildSheetUrl` → `PlatformAdapter.parseSheet`（分享链接解析）；
 * - `direct`：`PlatformAdapter.getSheetDetail`（按平台 + id 直取）。
 */
export type SheetChannel = "url" | "direct";

/**
 * 给一张歌单排好取数通道的**顺序**。
 *
 * 两条通道都会尝试（见页面 hook 的 `loadBuiltinSheet`）：第一条返回空歌单时
 * 自动走第二条 —— 这既是「虚拟 id / 波点只能直取」的解法，也是
 * 「解析链路临时失败」时的兜底。全部为空时页面显示空态并**结束加载**（不白屏）。
 *
 * @param platform 平台 key
 * @param id 平台侧歌单 id
 * @returns 有序通道；平台 / id 缺失时为空数组（调用方直接回空态）
 */
export function planSheetChannels(
    platform: string | null | undefined,
    id: string | null | undefined,
): SheetChannel[] {
    const key = typeof platform === "string" ? platform.trim() : "";
    const value = typeof id === "string" ? id.trim() : "";
    if (!key || !value) {
        return [];
    }
    return shouldFetchSheetDirect(key, value) ? ["direct", "url"] : ["url", "direct"];
}

/**
 * 适配器 `getSheetDetail` 的返回 → 页面需要的歌单展示字段（纯映射）。
 *
 * 只在**有值**时返回对应键，避免把 `undefined` 写进 `sheetItem` 覆盖掉
 * 卡片带进来的标题 / 封面（进入页面时 `history.state.usr.sheetItem` 可能已经有值）。
 *
 * @param detail 远端歌单（`IRemoteSheet` 的最小结构）
 * @returns 可直接展开进 `setSheetItem` 的字段
 */
export function toSheetItemPatch(detail: {
    title?: string;
    artwork?: string;
    description?: string;
    songs?: readonly IMusic.IMusicItem[];
} | null | undefined): {
    title?: string;
    artwork?: string;
    description?: string;
    musicList?: IMusic.IMusicItem[];
} {
    if (!detail) {
        return {};
    }
    const patch: {
        title?: string;
        artwork?: string;
        description?: string;
        musicList?: IMusic.IMusicItem[];
    } = {};
    const title = typeof detail.title === "string" ? detail.title.trim() : "";
    if (title) {
        patch.title = title;
    }
    if (detail.artwork) {
        patch.artwork = detail.artwork;
    }
    if (detail.description) {
        patch.description = detail.description;
    }
    if (Array.isArray(detail.songs)) {
        patch.musicList = [...detail.songs];
    }
    return patch;
}