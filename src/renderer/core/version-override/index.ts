/**
 * @file renderer/core/version-override/index.ts
 * @description
 * 「查找其它版本」的**本地覆盖记录**（R5）。
 *
 * ## 定位
 * 用户在播放页选用了某个平台上的同曲异版（例如另一个平台 / 另一个专辑的同一首歌）后，
 * 需要把「原歌曲 → 替代版本」的映射**只存在本地**：不调任何平台写接口、不修改平台收藏。
 * 重启应用后仍要生效，因此记录落在 `localStorage`（Electron 渲染层按用户目录持久化）。
 *
 * ## 为什么用 `platform:id` 作稳定 key
 * - 队列、歌单、播放历史里保存的都是 `{ platform, id }` 这两项；
 * - 平台内部的「版本」本来就是不同 `id`，用 `platform:id` 不会互相串；
 * - 恢复原版本时按这个 key 精确删除，不会误删别的歌。
 *
 * ## 双侧索引
 * 记录同时按**原 key**和**替代 key**建索引：
 * - 打开「查找其它版本」时按当前歌曲（可能是原版，也可能是已替代版本）反查记录；
 * - 选用后队列里的项已经是替代版本，只有按替代 key 才能找回「原版是谁」，从而支持恢复。
 */

/** 覆盖记录（一条 = 一次「原 → 替代」） */
export interface IVersionOverrideRecord {
    /** 原歌曲稳定 key（`platform:id`） */
    originalKey: string;
    /** 替代版本稳定 key（`platform:id`） */
    replacementKey: string;
    /** 原歌曲完整元信息（恢复时用它换回） */
    original: IMusic.IMusicItem;
    /** 替代版本完整元信息（选用时用它替换） */
    replacement: IMusic.IMusicItem;
    /** 最近一次写入时间（毫秒） */
    updatedAt: number;
}

interface IVersionOverrideState {
    version: 1;
    /** 原 key → 记录 */
    byOriginalKey: Record<string, IVersionOverrideRecord>;
    /** 替代 key → 原 key（反查用） */
    byReplacementKey: Record<string, string>;
}

/** localStorage 键（带版本号，将来结构变更时可直接丢弃旧数据） */
export const VERSION_OVERRIDE_STORAGE_KEY = "melodock.version-override.v1";

type OverrideListener = (records: IVersionOverrideRecord[]) => void;

const listeners = new Set<OverrideListener>();

function emptyState(): IVersionOverrideState {
    return { version: 1, byOriginalKey: {}, byReplacementKey: {} };
}

/**
 * 取一首歌的稳定 key。
 *
 * 平台与 id 都是协议字段，不允许缺失；缺失时返回空串，调用方应当把空串当作「不参与覆盖」。
 */
export function musicItemKey(item: IMusic.IMusicItem | null | undefined): string {
    if (!item) {
        return "";
    }
    const platform = typeof item.platform === "string" ? item.platform : "";
    const id = item.id === undefined || item.id === null ? "" : String(item.id);
    if (!platform || !id) {
        return "";
    }
    return `${platform}:${id}`;
}

function readRaw(): string | null {
    try {
        return localStorage.getItem(VERSION_OVERRIDE_STORAGE_KEY);
    } catch {
        // localStorage 不可用（隐私模式 / 单测环境未注入）：退化成「没有覆盖」
        return null;
    }
}

/**
 * 读取当前全部覆盖记录。
 *
 * **永不抛异常**：数据损坏（旧版本结构 / 手工改坏）时直接当作空表，
 * 避免「本地收藏正常但播放页一打开就白屏」这种更难查的故障。
 */
export function readVersionOverrides(): IVersionOverrideRecord[] {
    const raw = readRaw();
    if (!raw) {
        return [];
    }
    try {
        const parsed = JSON.parse(raw) as Partial<IVersionOverrideState> | null;
        if (!parsed || parsed.version !== 1) {
            return [];
        }
        const byOriginal = parsed.byOriginalKey;
        if (!byOriginal || typeof byOriginal !== "object") {
            return [];
        }
        return Object.values(byOriginal).filter(isUsableRecord);
    } catch {
        return [];
    }
}

function isUsableRecord(value: unknown): value is IVersionOverrideRecord {
    if (!value || typeof value !== "object") {
        return false;
    }
    const record = value as Partial<IVersionOverrideRecord>;
    return (
        typeof record.originalKey === "string" &&
        typeof record.replacementKey === "string" &&
        Boolean(record.original) &&
        Boolean(record.replacement) &&
        typeof record.updatedAt === "number"
    );
}

function buildState(records: IVersionOverrideRecord[]): IVersionOverrideState {
    const state = emptyState();
    for (const record of records) {
        state.byOriginalKey[record.originalKey] = record;
        state.byReplacementKey[record.replacementKey] = record.originalKey;
    }
    return state;
}

function writeRecords(records: IVersionOverrideRecord[]): void {
    // 同一首原曲只能有一条记录：先按原 key 去重，避免历史脏数据叠加
    const unique = new Map<string, IVersionOverrideRecord>();
    for (const record of records) {
        unique.set(record.originalKey, record);
    }
    const list = [...unique.values()];
    try {
        localStorage.setItem(VERSION_OVERRIDE_STORAGE_KEY, JSON.stringify(buildState(list)));
    } catch {
        // 写不进去（配额 / 隐私模式）时只影响「重启后仍生效」，不影响本次播放
    }
    for (const listener of listeners) {
        listener(list);
    }
}

/** 订阅覆盖记录变化（用于播放页刷新「已替代」标记）。返回取消订阅函数。 */
export function subscribeVersionOverride(listener: OverrideListener): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/** 按**原歌曲** key 查记录 */
export function getOverrideByOriginalKey(key: string): IVersionOverrideRecord | null {
    if (!key) {
        return null;
    }
    return readVersionOverrides().find((record) => record.originalKey === key) ?? null;
}

/** 按**替代版本** key 查记录 */
export function getOverrideByReplacementKey(key: string): IVersionOverrideRecord | null {
    if (!key) {
        return null;
    }
    return readVersionOverrides().find((record) => record.replacementKey === key) ?? null;
}

/**
 * 解析一首歌对应的覆盖记录。
 *
 * 先按原 key 查，再按替代 key 查 —— 因为队列里的项可能已经被替换成替代版本。
 */
export function findOverrideForItem(
    item: IMusic.IMusicItem | null | undefined,
): IVersionOverrideRecord | null {
    const key = musicItemKey(item);
    if (!key) {
        return null;
    }
    return getOverrideByOriginalKey(key) ?? getOverrideByReplacementKey(key);
}

/**
 * 内部解析：用「原 key → 记录」映射把一首歌换成替代版本。
 *
 * **只查原 key**，不查替代 key —— 已经是替代版本的项必须原样返回，
 * 否则 A→B、B→C 两条记录共存时会链式替换（播放 A 变成 C）。
 * 防链的源头在 `setVersionOverride`（写入时就清掉链）。
 */
function resolveWithLookup(
    item: IMusic.IMusicItem,
    byOriginalKey: Map<string, IVersionOverrideRecord>,
): IMusic.IMusicItem {
    const key = musicItemKey(item);
    if (!key) {
        return item;
    }
    const record = byOriginalKey.get(key);
    if (!record || record.replacementKey === key) {
        return item;
    }
    return record.replacement;
}

/**
 * **统一 override 解析点**（R5 收口）。
 *
 * 任何起播入口（`playMusic` / `playIndex` / `playMusicWithReplaceQueue` / `setCurrentMusic`）
 * 都必须经过它：按原曲稳定 key（`platform:id`）查覆盖记录，命中就返回替代版本。
 *
 * - 已经是替代版本的项原样返回（幂等，可在多个入口重复调用）；
 * - 没有记录 / 无 platform+id 时原样返回。
 *
 * @param item 歌曲（可为 `null`，用于 `setCurrentMusic(null)`）
 * @returns 替代版本或原值
 */
export function applyVersionOverride(item: IMusic.IMusicItem): IMusic.IMusicItem;
export function applyVersionOverride(
    item: IMusic.IMusicItem | null | undefined,
): IMusic.IMusicItem | null | undefined;
export function applyVersionOverride(
    item: IMusic.IMusicItem | null | undefined,
): IMusic.IMusicItem | null | undefined {
    if (!item) {
        return item;
    }
    const key = musicItemKey(item);
    if (!key) {
        return item;
    }
    const record = getOverrideByOriginalKey(key);
    if (!record || record.replacementKey === key) {
        return item;
    }
    return record.replacement;
}

/**
 * 批量版本解析（`setMusicQueue` 专用）。
 *
 * 队列可能有几千首，**只读一次 localStorage**，再在内存 Map 里查。
 * 无记录时直接返回原数组引用（避免无谓的 store 更新 / 写盘）。
 *
 * @param items 队列
 * @returns 替换后的新数组（无变化时返回原数组）
 */
export function applyVersionOverrides(items: IMusic.IMusicItem[]): IMusic.IMusicItem[] {
    if (!Array.isArray(items) || items.length === 0) {
        return items;
    }
    const records = readVersionOverrides();
    if (records.length === 0) {
        return items;
    }
    const byOriginalKey = new Map<string, IVersionOverrideRecord>();
    for (const record of records) {
        // 同一原 key 取最新一条（readVersionOverrides 按写入顺序返回，后者覆盖前者）
        byOriginalKey.set(record.originalKey, record);
    }
    let changed = false;
    const next = items.map((item) => {
        const resolved = resolveWithLookup(item, byOriginalKey);
        if (resolved !== item) {
            changed = true;
        }
        return resolved;
    });
    return changed ? next : items;
}

/**
 * 写入一条覆盖记录。
 *
 * ## 防链（重要）
 * 调用方可能传来「已经是替代版本」的队列项当原曲。若直接按它建记录，
 * 会出现 A→B、B→C 两条记录共存，播放 A 时被链式替换成 C。
 * 所以这里先反查 `replacementKey === originalKey` 的记录，**回退到最初那首**；
 * 写入时再清掉所有与新记录首尾相交的旧记录，保证任意时刻一条链只有一条记录。
 *
 * @param original 原歌曲（**永远传最初那首**，不要传替代版本）
 * @param replacement 选用的替代版本
 * @returns 写入后的记录；参数非法（缺 platform/id 或两者相同）时返回 `null`
 */
export function setVersionOverride(
    original: IMusic.IMusicItem,
    replacement: IMusic.IMusicItem,
): IVersionOverrideRecord | null {
    let baseOriginal = original;
    let originalKey = musicItemKey(baseOriginal);
    const replacementKey = musicItemKey(replacement);
    if (!originalKey || !replacementKey) {
        return null;
    }

    const records = readVersionOverrides();
    // 防链第一步：传进来的「原曲」本身就是别的记录的替代版本 → 回退到最初原曲
    const upstream = records.find((item) => item.replacementKey === originalKey);
    if (upstream) {
        baseOriginal = upstream.original;
        originalKey = upstream.originalKey;
    }
    if (originalKey === replacementKey) {
        // 等价于「恢复原版本」，交给 clearVersionOverride
        return null;
    }

    const record: IVersionOverrideRecord = {
        originalKey,
        replacementKey,
        original: baseOriginal,
        replacement,
        updatedAt: Date.now(),
    };
    const rest = records.filter(
        // 同一首原曲覆盖旧的；同一替代版本也要清掉旧记录，避免「两个原曲指向同一替代版本」时恢复歧义
        (item) =>
            item.originalKey !== originalKey &&
            item.replacementKey !== replacementKey &&
            // 防链：新替代版本自己若还被登记为某条记录的原曲，一并清掉
            item.originalKey !== replacementKey &&
            // 防链：原曲若还是别的记录的替代版本，那条记录也清掉（已被 upstream 吸收）
            item.replacementKey !== originalKey,
    );
    writeRecords([...rest, record]);
    return record;
}

/**
 * 删除一条覆盖记录（恢复原版本）。
 *
 * @param originalKey 原歌曲稳定 key
 * @returns 被删除的记录；不存在时返回 `null`
 */
export function clearVersionOverride(originalKey: string): IVersionOverrideRecord | null {
    if (!originalKey) {
        return null;
    }
    const records = readVersionOverrides();
    const removed = records.find((record) => record.originalKey === originalKey) ?? null;
    if (!removed) {
        return null;
    }
    writeRecords(records.filter((record) => record.originalKey !== originalKey));
    return removed;
}

/**
 * 把队列中的某一项替换为指定的歌曲（纯函数，便于单测）。
 *
 * 只替换**第一处**匹配（播放队列本身按 key 唯一，重复项是另一个问题）。
 *
 * @param queue 播放队列
 * @param targetKey 要被替换的项 key（`platform:id`）
 * @param replacement 替换成什么
 * @returns 新数组（不修改入参）；未命中时返回 `null`
 */
export function replaceQueueItem(
    queue: readonly IMusic.IMusicItem[],
    targetKey: string,
    replacement: IMusic.IMusicItem,
): IMusic.IMusicItem[] | null {
    if (!targetKey || !queue.length) {
        return null;
    }
    const index = queue.findIndex((item) => musicItemKey(item) === targetKey);
    if (index < 0) {
        return null;
    }
    const next = queue.slice();
    next[index] = replacement;
    return next;
}

/** 判断两首歌是否是同一个版本（`platform` + `id` 相同） */
export function isSameVersion(
    left: IMusic.IMusicItem | null | undefined,
    right: IMusic.IMusicItem | null | undefined,
): boolean {
    const leftKey = musicItemKey(left);
    const rightKey = musicItemKey(right);
    return Boolean(leftKey) && leftKey === rightKey;
}