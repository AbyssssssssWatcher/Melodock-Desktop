/**
 * @file featured-actions.ts
 * @description
 * 首页「推荐」区的**动作判定**（纯逻辑，零依赖，可在 node 单测里直接 import）。
 *
 * ## 为什么单独一个文件
 *
 * `AccountCards` 组件依赖 React / router / Dexie，无法离线单测；而「推荐区该不该出
 * 『播放全部』」是这一区的唯一分叉点，规则本身必须可断言：
 *
 * - **歌曲流**（`cardKind === "song"`）→ 标题旁出「播放全部」，点击把这一区所有单曲
 *   作为队列播放（与卡片本身的点击共用同一个 `playSongs`）；
 * - **歌单墙**（`cardKind === "sheet"`）→ **不提供**「播放全部」。歌单要逐张点开，
 *   「一次播所有歌单的第一页」既不是用户预期，也会打出一串平台请求。
 *
 * 混合形态（两边都有）保守地**不提供**：这不是当前任何平台会出现的形状
 * （聚合器按「首个有数据平台的 `itemType`」决定整份形态），真出现了也应当由
 * 产品先定义语义，而不是让 UI 猜。
 */

/** 推荐区卡片的最小形态（只关心 `cardKind`） */
export interface IFeaturedCardLike {
    cardKind?: "song" | "sheet";
}

/**
 * 把推荐区的卡片按形态切成两组。
 *
 * 返回类型用交叉收窄（`T & { cardKind: "song" }`），调用方拿到 `songs` 后
 * 不用再写一次类型谓词就能直接当歌曲用（与原来的 `filter(isSong)` 等价）。
 *
 * @param items 推荐区条目
 * @returns `songs` / `sheets` 两个子集（保持原顺序）
 */
export function splitFeaturedCards<T extends IFeaturedCardLike>(
    items: readonly T[],
): { songs: Array<T & { cardKind: "song" }>; sheets: Array<T & { cardKind: "sheet" }> } {
    const songs: Array<T & { cardKind: "song" }> = [];
    const sheets: Array<T & { cardKind: "sheet" }> = [];
    for (const item of items) {
        if (item?.cardKind === "song") {
            songs.push(item as T & { cardKind: "song" });
        } else if (item?.cardKind === "sheet") {
            sheets.push(item as T & { cardKind: "sheet" });
        }
        // 没有 cardKind 的条目（脏数据）两边都不收：宁可不画/不播，也不要猜形态
    }
    return { songs, sheets };
}

/**
 * 推荐区是否应该显示「播放全部」。
 *
 * 触发条件：**这一区全是单曲且至少有一首**。
 *
 * @param items 推荐区条目
 * @returns 需要「播放全部」时为 true
 */
export function shouldOfferPlayAll(items: readonly IFeaturedCardLike[]): boolean {
    const { songs, sheets } = splitFeaturedCards(items);
    return songs.length > 0 && sheets.length === 0;
}