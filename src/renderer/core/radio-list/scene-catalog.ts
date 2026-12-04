/**
 * @file renderer/core/radio-list/scene-catalog.ts
 * @description
 * 汽水「场景电台」目录的**纯数据层**（无 React / 无 IPC / 无副作用）。
 *
 * ## 数据来源（接口真实字段，不编数据）
 *
 * 车机协议 `feed_modes` → 包内 `createFeed().modes()` 返回已展平的数组：
 *
 * ```
 * [{ id: "1001", name: "通勤路上", group: "场景", coverUrl: {...} }]
 * ```
 *
 * - `id` = `feed_mode_block[].feed_mode[].entity.feed_mode.scene_mode.scene_mode_id`
 * - `name` = `...feed_mode.text`
 * - `group` = **`feed_mode_block[].title`**（接口自带的分组维度，就是本页的分类）
 *
 * 适配器 `mapSceneSheet()` 再把它映射成歌单摘要：`id = "scene-<id>"`、
 * `type = "radio"`、`personalFm = { mode:"SCENE_RCMD", scene:"<id>" }`，
 * `description` 里放的就是**分组名**。本模块只做「摘要 → 卡片」的还原与分组，
 * 数量、分组名全部来自接口，**拿不到就不编**。
 *
 * ## 播放口径
 *
 * 点一张场景卡 = 以 `SCENE_RCMD + scene` 起一条无限流（上游语义）。具体是
 * 进刷歌还是「拉一批固定队列」，由设置项 `playMusic.defaultPlayMode` 决定，
 * 这里只产出**纯参数计划**（{@link resolveScenePlayback}），真正调用播放器 /
 * 刷歌控制器的是页面层 —— 这样「点击后起播参数」可以直接单测。
 */

import type { IRemoteSheetBrief } from "@shared/platform-adapter/main/types";

/** 场景目录所属平台（汽水） */
export const SCENE_PLATFORM = "qishui";

/**
 * 一次要向平台要多少个场景。
 *
 * 适配器 `getAccountFeed` 的 `limit` 上限就是 100（`safeLimit`），
 * 按用户观察手机端约 39 个场景，100 足够「全部展示」且不会自行截断。
 */
export const SCENE_CATALOG_LIMIT = 100;

/** `fixed` 模式一次拉多少首当固定队列（与首页电台卡一致：30） */
export const SCENE_FIXED_QUEUE_LIMIT = 30;

/** 场景没有分组名时归到这一组（兜底标题，不冒充平台分组） */
export const SCENE_UNGROUPED_TITLE = "全部场景";

/** 一张场景卡（全部字段来自接口） */
export interface ISceneCard {
    /** 场景 id（纯数字，`feed_modes` 的 `scene_mode_id`） */
    scene: string;
    /** 场景名（`feed_mode.text`） */
    name: string;
    /** 分组名（`feed_mode_block[].title`；空串 = 接口没给分组） */
    group: string;
    /** 封面（接口没给就不填，UI 走占位图） */
    coverUrl?: string;
    /** 账号歌单摘要 id（`scene-<scene>`，与适配器一致） */
    itemId: string;
}

/** 一个场景分组（= 接口的一个 `feed_mode_block`） */
export interface ISceneGroup {
    /** 稳定的 React key / 单测断言用（分组名，未分组用兜底标题） */
    key: string;
    /** 展示用分组标题 */
    title: string;
    /** 该组下的场景卡（保持接口顺序） */
    scenes: ISceneCard[];
}

/**
 * 场景卡 → 列表卡的渲染数据（= `MusicSheetlikeItem` 真正会画的字段）。
 *
 * 抽成纯函数是为了让「卡片上到底显示什么」可以单测：标题来自 `feed_mode.text`、
 * 副标题（author 行）来自分组名、封面来自 `url_info`。缺哪个就不填哪个。
 */
export interface ISceneMediaItem {
    /** 卡片 id（`scene-<scene>`，点击时据此反查场景） */
    id: string;
    /** 平台（汽水） */
    platform: typeof SCENE_PLATFORM;
    /** 卡面标题 = 场景名 */
    title: string;
    /** 卡面副标题 = 分组名（接口没给则空串） */
    description: string;
    /** 封面（可能没有） */
    artwork?: string;
}

/** 进入刷歌模式（一直推新歌） */
export interface ISceneShufflePlan {
    kind: "shuffle";
    platform: typeof SCENE_PLATFORM;
    mode: "SCENE_RCMD";
    scene: string;
}

/** 拉一批歌当固定队列播放 */
export interface ISceneFixedPlan {
    kind: "fixed";
    platform: typeof SCENE_PLATFORM;
    mode: "SCENE_RCMD";
    scene: string;
    /** 一次拉多少首 */
    limit: number;
}

/** 点击场景卡后的播放计划（纯参数，页面层据此调用控制器） */
export type IScenePlaybackPlan = ISceneShufflePlan | ISceneFixedPlan;

/** 读取对象上的字符串字段（未知结构的安全读取） */
function readString(source: unknown, key: string): string {
    if (!source || typeof source !== "object") {
        return "";
    }
    const value = (source as Record<string, unknown>)[key];
    return typeof value === "string" ? value.trim() : "";
}

/**
 * 从账号 `featured` 的条目里还原场景卡。
 *
 * 只认**场景电台**（`type === "radio"` + `personalFm.mode === "SCENE_RCMD"` +
 * 纯数字 `scene`），普通歌单原样跳过 —— 场景目录页不该混进别的类型的卡。
 *
 * - 缺场景 id / 缺场景名 → 丢弃（脏数据不占卡片位）
 * - 同一场景 id 重复出现 → 只留第一张（接口分块可能重复）
 *
 * @param items `getAccountFeed("qishui", "featured")` 的 `items`
 * @returns 场景卡（保持接口顺序）
 */
export function extractSceneCards(items: unknown): ISceneCard[] {
    if (!Array.isArray(items)) {
        return [];
    }
    const cards: ISceneCard[] = [];
    const seen = new Set<string>();
    for (const raw of items) {
        if (!raw || typeof raw !== "object") {
            continue;
        }
        const item = raw as Partial<IRemoteSheetBrief> & Record<string, unknown>;
        if (item.type !== "radio") {
            continue;
        }
        const personalFm = item.personalFm;
        if (!personalFm || typeof personalFm !== "object") {
            continue;
        }
        if (personalFm.mode !== "SCENE_RCMD") {
            continue;
        }
        const scene = String(personalFm.scene ?? "").trim();
        if (!/^\d{1,30}$/.test(scene) || seen.has(scene)) {
            continue;
        }
        const name = readString(item, "title");
        if (!name) {
            continue;
        }
        seen.add(scene);
        const coverUrl = readString(item, "artwork");
        cards.push({
            scene,
            name,
            group: readString(item, "description"),
            ...(coverUrl ? { coverUrl } : {}),
            itemId: readString(item, "id") || `scene-${scene}`,
        });
    }
    return cards;
}

/**
 * 按接口自带的分组名分组（分组顺序 = 第一次出现顺序）。
 *
 * 没有分组的场景集中在最后，标题用 {@link SCENE_UNGROUPED_TITLE}；
 * 只有当**全部**场景都有分组时才不产生该兜底组。
 *
 * @param cards 场景卡
 * @returns 分组列表（每组至少一张卡）
 */
export function groupScenes(cards: readonly ISceneCard[]): ISceneGroup[] {
    const groups = new Map<string, ISceneGroup>();
    const ungrouped: ISceneCard[] = [];
    for (const card of cards) {
        if (!card.group) {
            ungrouped.push(card);
            continue;
        }
        const existing = groups.get(card.group);
        if (existing) {
            existing.scenes.push(card);
            continue;
        }
        groups.set(card.group, {
            key: card.group,
            title: card.group,
            scenes: [card],
        });
    }
    const result = Array.from(groups.values());
    if (ungrouped.length > 0) {
        result.push({
            key: SCENE_UNGROUPED_TITLE,
            title: SCENE_UNGROUPED_TITLE,
            scenes: ungrouped,
        });
    }
    return result;
}

/**
 * 场景卡 → 列表卡数据（{@link ISceneMediaItem}）。
 *
 * @param card 场景卡
 * @returns 渲染数据（封面缺省时不带 `artwork`，由 UI 走占位图）
 */
export function toSceneMediaItem(card: ISceneCard): ISceneMediaItem {
    return {
        id: card.itemId,
        platform: SCENE_PLATFORM,
        title: card.name,
        description: card.group,
        ...(card.coverUrl ? { artwork: card.coverUrl } : {}),
    };
}

/**
 * 标题旁的数量文案（只说接口真给了多少）。
 *
 * @param count 实际场景数
 * @returns 「共 N 个场景」/「暂无场景」
 */
export function sceneCatalogCountLabel(count: number): string {
    const safe = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    return safe > 0 ? `共 ${safe} 个场景` : "暂无场景";
}

/**
 * 点击场景卡要用的播放参数（按设置项决定「刷歌」还是「固定队列」）。
 *
 * 依据 `playMusic.defaultPlayMode`（`src/shared/app-config/default-app-config.ts`）：
 * - `"fixed"` → {@link ISceneFixedPlan}（拉一批歌当固定队列）
 * - 其它（含缺省 / 非法值）→ {@link ISceneShufflePlan}（刷歌，默认行为）
 *
 * @param scene 场景卡
 * @param defaultPlayMode 设置项原值（未知结构安全读取，非 `fixed` 一律走刷歌）
 * @param limit `fixed` 时一次拉多少首（默认 {@link SCENE_FIXED_QUEUE_LIMIT}）
 * @returns 播放计划
 */
export function resolveScenePlayback(
    scene: ISceneCard,
    defaultPlayMode: unknown,
    limit: number = SCENE_FIXED_QUEUE_LIMIT,
): IScenePlaybackPlan {
    const safeLimit =
        Number.isFinite(limit) && (limit as number) > 0
            ? Math.floor(limit as number)
            : SCENE_FIXED_QUEUE_LIMIT;
    if (defaultPlayMode === "fixed") {
        return {
            kind: "fixed",
            platform: SCENE_PLATFORM,
            mode: "SCENE_RCMD",
            scene: scene.scene,
            limit: safeLimit,
        };
    }
    return {
        kind: "shuffle",
        platform: SCENE_PLATFORM,
        mode: "SCENE_RCMD",
        scene: scene.scene,
    };
}