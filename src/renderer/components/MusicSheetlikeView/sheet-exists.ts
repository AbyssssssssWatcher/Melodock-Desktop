/**
 * @file components/MusicSheetlikeView/sheet-exists.ts
 * @description
 * 「这个歌单有哪些能力」的**纯判定**（零 React、零 store、零 IO）。
 *
 * ## 为什么需要
 * `MusicSheetlikeView` 的 6 个使用方里，只有 `local-sheet` 传的是 `musicSheetsStore`
 * 出来的真实歌单；其余 5 个传的都是**临时造的虚拟歌单**：
 *
 * | 使用方 | musicSheet.id 来源 | 在库里？ |
 * | --- | --- | --- |
 * | `local-sheet` | store 行的 id（`nanoid()` / `"favorite"`） | 是 |
 * | `remote-sheet` | URL 里的平台歌单 id | 否 |
 * | `album-view` | URL 里的专辑 id | 否 |
 * | `toplist-detail` | 榜单 id | 否 |
 * | `recently-play` | 固定字面量 `"recently-play"` | 否 |
 * | `feed-view` | 固定字面量 `feed:<kind>` | 否 |
 *
 * 虚拟歌单点「编辑 → 保存」的后果（`core/music-sheet/backend/index.ts` 的 `updateSheet`）：
 * Dexie `.update(不存在的 id)` 是 no-op，但紧接着的 `produce` 在 `findIndex === -1` 时
 * `draft.push(newData)`，而 EditSheet 传的 `newData` 只有 `{ title, description }`
 * （**没有 id / platform**）→ 内存里多出一条没有身份的**幽灵歌单**。
 *
 * ## ⚠️ 别再用单一 `readOnly` 布尔
 * 曾经用一个 `readOnly` 把三件不相关的事捆在一起，代价是：
 * 1. **订阅 / 聚合歌单的「编辑」按钮从来没显示过** —— 而用户明确要求过
 *    「订阅歌单点开后可以编辑名称和简介；聚合歌单还能增删订阅源」；
 * 2. 「批量」入口被一并藏掉，连带丢了批量播放 / 批量添加 / 批量下载 ——
 *    这三项对任何歌单都成立。用户说的「订阅歌单不可编辑」指的是**不能增删歌曲**，
 *    不是不能选几首播放 / 加歌单 / 下载。
 *
 * 所以拆成三个独立能力：
 *
 * | 能力 | 判定 |
 * | --- | --- |
 * | `canEditMeta` 改名 / 简介 / 聚合订阅源 | 库里有真实行 |
 * | `canRemoveSongs` 批量删除 + 行内删除 | 库里有真实行 **且** 不是「订阅」语义（内容以远端为准） |
 * | `canChangeCover` 换封面（写 `customCover`） | 库里有真实行 |
 *
 * ## 「订阅」语义 = `(type, aggregateMode)` 两维决定
 *
 * 用户新定义把两类歌单彻底分开：
 *
 * | 用户说法 | 落库形态 | 内容跟谁走 | 能否增删歌曲 |
 * | --- | --- | --- | --- |
 * | **收藏** | `type: "local"`，或 `type: "aggregate"` + `aggregateMode: "snapshot"`（缺省） | 本地快照 | **能** |
 * | **订阅** | `type: "subscribed"`，或 `type: "aggregate"` + `aggregateMode: "subscribe"` | 远端 / 源歌单 | 不能 |
 *
 * 关键点：**聚合不再是「恒只读」**。`aggregateMode` 缺省（`undefined`，含全部老数据）
 * 一律按 `snapshot` 处理 → 聚合歌单默认变成**可编辑的本地快照**，这正是收藏语义；
 * 只有显式 `aggregateMode === "subscribe"` 的聚合才继续只读。
 * 因此不要写 `type === "aggregate" → 只读` 这种单维判断。
 *
 * 「批量」入口不在这里 —— 它对所有歌单恒开。
 */

import { FAVORITE_SHEET_ID } from "@/common/constant";

/** 判定只需要 id（结构化类型，不绑死 `IDBMusicSheetItem`） */
export interface ISheetIdLike {
    /** 歌单 id */
    id?: string;
}

/** 一个歌单页能做什么 */
export interface ISheetCapabilities {
    /** 能否编辑元信息（改名 / 简介 / 聚合订阅源） */
    canEditMeta: boolean;
    /** 能否删除歌曲（批量删除 + 行内删除） */
    canRemoveSongs: boolean;
    /** 能否更换封面（写 `customCover`） */
    canChangeCover: boolean;
}

/** `resolveSheetCapabilities` 的入参 */
export interface ISheetCapabilityInput {
    /** 歌单类型（`local` / `favorite` / `subscribed` / `aggregate`，虚拟歌单为 `undefined`） */
    type?: string;
    /**
     * 聚合形态（仅 `type === "aggregate"` 时有意义）。
     *
     * `undefined` / `"snapshot"` = 聚合为收藏（本地快照，**可增删歌曲**）；
     * `"subscribe"` = 聚合为订阅（跟随源歌单同步，只读）。
     *
     * 缺省必须按 `snapshot` 处理：老数据没有这个字段，升级后应直接变成可编辑。
     */
    aggregateMode?: AggregateMode;
    /** 该歌单 id 是否存在于 `musicSheetsStore` 中 */
    existsInStore: boolean;
    /** 显式覆盖「编辑元信息」（`undefined` = 按 `existsInStore` 推断） */
    canEditMetaProp?: boolean;
    /** 显式覆盖「换封面」（`undefined` = 按 `existsInStore` 推断） */
    canChangeCoverProp?: boolean;
}

/**
 * 该歌单 id 是否存在于库中。
 *
 * 库里的歌单 id 只有两类取值：`nanoid()`（21 字符随机串）与固定字面量 `"favorite"`；
 * 专辑 / 榜单 / 平台歌单的 id 是平台侧的数字或短串，实际不可能撞上。
 *
 * @param id 当前页面的歌单 id（可能为 `undefined`：专辑 / 榜单首帧还没拿到详情）
 * @param sheets 库里的全量歌单（`MusicSheet.frontend.useAllSheets()`）
 * @returns 是否存在
 */
export function isSheetInStore(
    id?: string,
    sheets?: readonly ISheetIdLike[] | null,
): boolean {
    if (typeof id !== "string" || !id) {
        return false;
    }
    return (sheets ?? []).some((sheet) => sheet?.id === id);
}

/**
 * 解析一个歌单页的三项能力。
 *
 * - `canEditMeta` / `canChangeCover`：只要有真实行就允许，订阅 / 聚合也允许
 *   （用户明确要求能改名 + 换封面）；虚拟歌单不允许（会产幽灵数据）。
 * - `canRemoveSongs`：只有真实行里**「收藏」语义**的歌单允许删歌
 *   （`local` / `favorite` / `aggregate` + `snapshot`）；「订阅」语义
 *   （`subscribed` / `aggregate` + `subscribe`）一律不许。
 *
 * @param input 入参
 * @returns 能力表
 *
 * @example
 * // 收藏（本地歌单）
 * resolveSheetCapabilities({ type: "local", existsInStore: true })
 * // { canEditMeta: true, canRemoveSongs: true, canChangeCover: true }
 *
 * @example
 * // 订阅歌单（真实行，内容以远端为准）
 * resolveSheetCapabilities({ type: "subscribed", existsInStore: true })
 * // { canEditMeta: true, canRemoveSongs: false, canChangeCover: true }
 *
 * @example
 * // 聚合为收藏（`aggregateMode` 缺省 = 快照，可增删）
 * resolveSheetCapabilities({ type: "aggregate", existsInStore: true })
 * // { canEditMeta: true, canRemoveSongs: true, canChangeCover: true }
 *
 * @example
 * // 聚合为订阅（跟随源歌单同步，只读）
 * resolveSheetCapabilities({ type: "aggregate", aggregateMode: "subscribe", existsInStore: true })
 * // { canEditMeta: true, canRemoveSongs: false, canChangeCover: true }
 *
 * @example
 * // 虚拟歌单（平台歌单 / 专辑 / 榜单 / 最近播放 / feed）
 * resolveSheetCapabilities({ existsInStore: false })
 * // { canEditMeta: false, canRemoveSongs: false, canChangeCover: false }
 */
export function resolveSheetCapabilities(input: ISheetCapabilityInput): ISheetCapabilities {
    const { type, aggregateMode, existsInStore } = input;

    // 「订阅」语义：订阅歌单 + 聚合订阅。**聚合快照（含缺省）是本地内容，可增删**。
    // ⚠️ 这里必须正向判 `=== "subscribe"`，不能写成 `aggregateMode !== "snapshot"`：
    // 老数据根本没有这个字段（`undefined`），否定式会把 `undefined` 也算成订阅，
    // 结果是「聚合依旧恒只读」，与本批要的语义完全相反。
    const aggregateSubscribed = type === "aggregate" && aggregateMode === "subscribe";
    const remoteBacked = type === "subscribed" || aggregateSubscribed;

    const canEditMeta =
        typeof input.canEditMetaProp === "boolean" ? input.canEditMetaProp : existsInStore;

    const canChangeCover =
        typeof input.canChangeCoverProp === "boolean"
            ? input.canChangeCoverProp
            : existsInStore;

    return {
        canEditMeta,
        // 订阅（含聚合订阅）的内容以远端 / 源歌单为准：即便有真实行也不许删歌；
        // 聚合快照是本地的：和本地歌单一样能删
        canRemoveSongs: existsInStore && !remoteBacked,
        canChangeCover,
    };
}

/** 删歌该走哪条路：`favorite` = 「我喜欢」（要同步取消平台收藏）；`sheet` = 普通歌单 */
export type RemoveMusicTarget = "favorite" | "sheet";

/**
 * 判断「从当前歌单批量移除歌曲」应该落到哪个本地 API。
 *
 * ## 为什么「我喜欢」必须单独走一条路
 *
 * 「我喜欢」在数据库里就是一张普通歌单（id 固定 `favorite`），所以通用删除
 * `removeMusicFromSheet(items, sheetId)` 能删掉它 —— 但那条路径**只改本地**。
 * 而「我喜欢」的语义是「平台账号里的收藏」，用户点♥️时我们已经把收藏同步到了
 * 平台（见 `@renderer/core/like-sync`），删除时若只删本地，两边就永久不一致：
 * 界面上歌没了、平台账号里还在。
 *
 * 行内垃圾桶没有这个问题：`MusicList` 的 `resolveCanRemoveFromSheet` 先判
 * `musicSheet.id === defaultSheet.id` 直接返回 `false`（「我喜欢」里取消收藏就等于
 * 从歌单移除，走♥️那条路）。**只有批量入口会绕过它**（批量按钮对所有「本地语义」
 * 歌单恒开，见 `canRemoveSongs`），所以这里补一道。
 *
 * ⚠️ 别把它并回通用删除：`removeMusicFromFavorite` 会 `await` 本地写库成功之后再
 * fire-and-forget 通知平台，顺序反了就会出现「平台已取消、本地还在」。
 *
 * @param sheetId 当前歌单 id（可能缺失：虚拟歌单 / 调用方没拿到）
 * @returns `favorite` = 走 `removeMusicFromFavorite`；其余一律 `sheet`
 */
export function resolveRemoveMusicTarget(sheetId?: string | null): RemoveMusicTarget {
    // 用共享常量而不是字面量：`default-sheet.ts` 的 `id` **直接引用这同一个常量**，
    // 所以两边是「同源」而不是「碰巧同值」—— 改常量时两边一起变，不会静默分叉。
    return sheetId === FAVORITE_SHEET_ID ? "favorite" : "sheet";
}
