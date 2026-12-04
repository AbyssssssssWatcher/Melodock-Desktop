/**
 * @file aggregate-mode.ts
 * @description
 * 聚合歌单的**形态判定**（纯函数），供「新增聚合歌单」与「编辑聚合歌单」两个弹窗共用。
 *
 * ## 产品口径（用户原话归纳）
 * - **收藏** = 本地快照，可自由增删歌曲，之后不再跟随源歌单变化；
 * - **订阅** = 在线歌单，启动 / 打开 / 点「更新」时同步源歌单的增删（1 分钟节流），用户不能手动改。
 *
 * 聚合歌单是「多个歌单的组合」，它的形态由**来源的形态**决定，不能随便选：
 *
 * | 所选来源 | 允许的形态 | 为什么 |
 * | --- | --- | --- |
 * | 全是订阅歌单 | `snapshot` / `subscribe` 二选一（默认 `subscribe`） | 来源都有真实链接，两种聚合都成立 |
 * | 全是收藏歌单 | 只能是 `snapshot` | 收藏歌单没有 `sourcePlatform / sourceListId`，写进 `aggregateSources` 只能用占位平台，刷新链路取不到内容 |
 * | 混选 | 只能是 `snapshot` | 只要掺了一个收藏歌单，整条聚合链就断了一个环 |
 *
 * 所以「聚合为订阅」的按钮**只在全选订阅时出现**——这不是简化，是数据约束。
 *
 * ## 为什么不放在弹窗组件里
 * 判定逻辑要能被单测覆盖（React 组件跑不进 `node:test`），而且两个弹窗必须同口径；
 * 组件里各写一份迟早漂移。
 */

/**
 * 聚合来源歌单的最小信息。
 *
 * 只声明判定与转换真正用到的字段（`id` 必须是**库里的行 id**，不是远端歌单 id）：
 * 弹窗拿到的类型是 `IMusic.IDBMusicSheetItem`，结构上满足这里即可，
 * 避免让纯函数依赖完整行类型（`musicList` 里是 thin refs，这里也用不上）。
 */
export interface IAggregateSheetLike {
    /** 库里的歌单行 id */
    id: string;
    /** 歌单名（聚合来源的快照名） */
    title: string;
    /** 歌单类型，缺省视为 `local` */
    type?: SheetType;
    /** 聚合形态（仅 `type === "aggregate"` 有意义） */
    aggregateMode?: AggregateMode;
    /** 订阅源平台（仅订阅歌单有） */
    sourcePlatform?: OnlinePlatform;
    /** 订阅源远端 id（仅订阅歌单有） */
    sourceListId?: string;
    /** 封面 */
    artwork?: string;
    /**
     * 曲目（落库形态是 thin refs，只用来显示「N 首」）。
     *
     * 声明成 `ReadonlyArray<unknown>`：这里只数长度，不读内容，
     * 但聚合入参必须是完整曲目（走 `getSheetSongsForMerge` 水合），两者不要混。
     */
    musicList?: ReadonlyArray<unknown>;
}

/** 混选（订阅 + 收藏）时的提示 */
export const AGGREGATE_HINT_MIXED =
    "包含收藏歌单，将聚合为本地收藏，不再跟随链接更新";

/** 全收藏时的提示 */
export const AGGREGATE_HINT_ALL_COLLECTION = "所选均为收藏歌单，将生成可编辑的本地收藏";

/** 全订阅时两种形态都可选，供分段控件渲染 */
export const AGGREGATE_MODE_OPTIONS: ReadonlyArray<{
    value: AggregateMode;
    title: string;
    desc: string;
}> = [
    {
        value: "snapshot",
        title: "聚合为收藏",
        desc: "本地快照，可编辑",
    },
    {
        value: "subscribe",
        title: "聚合为订阅",
        desc: "跟随源歌单持续同步，只读",
    },
];

/** 形态判定结果 */
export interface IAggregateModeResolution {
    /** 默认形态（用户没手动改时用它） */
    mode: AggregateMode;
    /** 允许用户选择的形态；空数组 = 不允许选（界面不显示选择器） */
    options: AggregateMode[];
    /** 给用户的一句话解释（全订阅时为空，因为选择器本身已经说明了） */
    hint?: string;
}

/**
 * 这张歌单是不是「订阅」语义。
 *
 * - `type === "subscribed"`：真订阅歌单；
 * - `type === "aggregate" && aggregateMode === "subscribe"`：聚合订阅（只读）。
 *
 * ⚠️ 聚合歌单在聚合弹窗里**不允许作为来源**（不能嵌套聚合），
 * 这里仍按形态给出正确答案，是为了 `buildAggregateSourceMeta` 之类
 * 万一被复用到别处时不至于把聚合订阅当成收藏。
 *
 * @param sheet 歌单
 * @returns 是否订阅语义
 */
export function isSubscribedLikeSheet(sheet: IAggregateSheetLike): boolean {
    if (sheet.type === "subscribed") {
        return true;
    }
    return sheet.type === "aggregate" && sheet.aggregateMode === "subscribe";
}

/**
 * 把全部歌单分成「我的订阅」与「我的收藏」两组（聚合弹窗的列表用）。
 *
 * - **排除聚合歌单**：聚合不能嵌套聚合（既会产生循环来源，也会让刷新链路越滚越大）；
 * - 收藏组里「我喜欢」（`type === "favorite"`）允许当来源，但**排在组内最后**并单独标注，
 *   因为它随时会被用户点红心改内容，形态上更接近「动态歌单」；
 * - 组内顺序保持传入顺序（调用方给的是侧栏顺序），只把 `favorite` 挪到末尾。
 *
 * @param sheets 全部歌单（`useAllSheets()` 的结果）
 * @returns 分组结果
 */
export function groupSheetsForAggregate(
    sheets: readonly IAggregateSheetLike[],
): { subscribed: IAggregateSheetLike[]; collection: IAggregateSheetLike[] } {
    const usable = sheets.filter((item) => item.type !== "aggregate");
    const subscribed = usable.filter((item) => isSubscribedLikeSheet(item));
    const collection = usable.filter((item) => !isSubscribedLikeSheet(item));

    const isFavorite = (item: IAggregateSheetLike) => item.type === "favorite";
    return {
        subscribed,
        collection: [
            ...collection.filter((item) => !isFavorite(item)),
            ...collection.filter((item) => isFavorite(item)),
        ],
    };
}

/**
 * 按所选来源判定聚合形态。
 *
 * @param selectedSheets 用户勾选的来源歌单（空数组 = 还没选）
 * @returns 默认形态 / 可选形态 / 提示文案
 */
export function resolveAggregateMode(
    selectedSheets: readonly IAggregateSheetLike[],
): IAggregateModeResolution {
    if (selectedSheets.length === 0) {
        // 一首没选时不显示选择器，也不提示（提示会闪一下又变，噪音）
        return { mode: "snapshot", options: [] };
    }

    const subscribedCount = selectedSheets.filter((item) => isSubscribedLikeSheet(item)).length;

    if (subscribedCount === selectedSheets.length) {
        // 全订阅：两种都成立，默认跟随源（用户的原话是「订阅=在线、自动同步」）
        return {
            mode: "subscribe",
            options: ["snapshot", "subscribe"],
        };
    }

    if (subscribedCount === 0) {
        // 全收藏：没有源链接，只能落成可编辑的本地收藏
        return {
            mode: "snapshot",
            options: [],
            hint: AGGREGATE_HINT_ALL_COLLECTION,
        };
    }

    // 混选：只要掺了收藏歌单，就断了「跟随链接更新」的可能
    return {
        mode: "snapshot",
        options: [],
        hint: AGGREGATE_HINT_MIXED,
    };
}

/**
 * 把一张来源歌单转换成写库用的 `aggregateSources` 条目。
 *
 * 订阅歌单有真实 `(sourcePlatform, sourceListId)`，直接照抄；
 * 收藏歌单 / 我喜欢**没有源信息**，只能写占位平台 `"wy"` + 本地行 id ——
 * 这也是「只有全订阅才允许聚合为订阅」的根因：这种占位来源刷新不出内容。
 *
 * @param sheet 来源歌单
 * @param now 时间戳（默认当前时间，单测可注入）
 * @returns 聚合来源元信息
 */
export function buildAggregateSourceMeta(
    sheet: IAggregateSheetLike,
    now: number = Date.now(),
): ISheet.IAggregateSourceMeta {
    const subscribedLike = isSubscribedLikeSheet(sheet);
    return {
        source: (subscribedLike ? sheet.sourcePlatform || "wy" : "wy") as
            ISheet.IAggregateSourceMeta["source"],
        sourceListId: (subscribedLike ? sheet.sourceListId : undefined) ?? sheet.id,
        name: sheet.title,
        cover: sheet.artwork,
        lastFetchedAt: now,
    };
}
