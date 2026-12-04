/**
 * @file renderer/core/echo/report-singleton.ts
 * @description
 * 回响报告的**生产取数装配**（唯一 import Dexie 的地方）。
 *
 * `report.ts` 保持 Dexie-free（否则 `tsx --test` 加载即炸），生产环境在此注入：
 * - `loadEvents`：`playEvents.where("startedAt").between(...)`（走 `startedAt` 索引），
 *   查出后先按「同一段播放」去重（`dedup.ts`）再补全字段；**刻意不提供 `countEvents`** ——
 *   `report.ts` 的 `loadRange()` 本来就无条件先调 `loadEvents`，条数直接取返回数组的
 *   `length` 即可（同源、同口径），再实现一次计数只会把整段区间多读一遍；
 * - `firstSeenAt`：端口是**同步**签名，所以本模块维护一份内存快照（每次取数前刷新一次）。
 *   刷新成本 = 一张「去重歌曲」小表的全量读取，且报告本身有缓存，实际调用很少。
 *
 * 去重只发生在取数侧：用户 IndexedDB 里的历史重复行保留原样（非破坏性），
 * 其它直接读 `playEvents` 的模块不受影响。
 */

import musicSheetDB from "@/renderer/core/db/music-sheet-db";
import { DEFAULT_FAVORITE_SHEET_ID } from "@/renderer/core/db/migrations/v3";
import { dedupPlayEvents } from "./dedup";
import { createEchoReport, type IEchoReportService, type IEchoReportSource } from "./report";

/** 首次播放时间内存快照（端口要求同步读取） */
const firstSeenCache = new Map<string, number>();

/**
 * 「我喜欢」里每首歌的收藏时间快照（毫秒）。
 *
 * `IEchoReportSource.newFavoriteCount` 是**同步**端口，而收藏时间在
 * IndexedDB 里只能异步读 —— 与 `firstSeenCache` 同一个套路：每次取数前
 * 刷新一次，端口里只做同步过滤。
 */
let favoriteTimeCache: number[] = [];

/**
 * 刷新收藏时间快照。
 *
 * 只认歌单项上的字符串键 `timeStamp`（Symbol 键会被 IndexedDB 丢掉，
 * 见 `music-sheet/backend` 的注释）；老收藏没有该字段，不参与统计。
 */
async function refreshFavoriteTimes(): Promise<void> {
    try {
        const sheet = await musicSheetDB.sheets.get(DEFAULT_FAVORITE_SHEET_ID);
        const list = Array.isArray(sheet?.musicList) ? sheet.musicList : [];
        favoriteTimeCache = list
            .map((item) => Number((item as Record<string, unknown>)?.timeStamp))
            .filter((ts) => Number.isFinite(ts));
    } catch {
        favoriteTimeCache = [];
    }
}

/**
 * 刷新首次播放快照。
 */
async function refreshFirstSeen(): Promise<void> {
    try {
        const rows = await musicSheetDB.playFirstSeen.toArray();
        firstSeenCache.clear();
        for (const row of rows) {
            firstSeenCache.set(row.key, row.firstPlayedAt);
        }
    } catch {
        // 快照刷新失败不影响报告主体：新发现占比会偏小，但不阻塞渲染
    }
}

/**
 * 给缺专辑 / 封面的历史事件补上快照。
 *
 * v5 之前的 `playEvents` 不写 `album`，更早的写入路径也可能没带 `artwork`，
 * 导致「常听专辑」为空、回响榜单全都是占位图 —— 但歌曲本身在 `musicStore`
 * （在线）或 `localMusicStore`（本地）里是有这些信息的。
 *
 * 这里只为**确实缺失**的事件做一次批量读取；新事件都带全字段时直接返回，
 * 零额外开销。
 *
 * @param events 原始事件
 * @returns 补全后的事件（不改原对象）
 */
async function enrichEvents(events: IEcho.IPlayEvent[]): Promise<IEcho.IPlayEvent[]> {
    const missing = events.filter((event) => !event.album || !event.artwork);
    if (missing.length === 0) {
        return events;
    }

    const keyOf = (event: IEcho.IPlayEvent): string => `${event.platform}\u0000${event.musicId}`;
    const keys = [...new Set(missing.map(keyOf))].map((key) => {
        const [platform, id] = key.split("\u0000");
        return [platform, id] as [string, string];
    });

    const metaMap = new Map<string, { album?: string; artwork?: string }>();
    const collect = (
        rows: Array<IMusic.IMusicItem | undefined>,
        pairs: Array<[string, string]>,
    ): void => {
        rows.forEach((row, index) => {
            if (!row) {
                return;
            }
            const key = `${pairs[index][0]}\u0000${pairs[index][1]}`;
            const prev = metaMap.get(key);
            const album = row.album || prev?.album;
            const artwork = row.artwork || prev?.artwork;
            if (album || artwork) {
                metaMap.set(key, { album, artwork });
            }
        });
    };

    try {
        // 在线歌曲 → musicStore；本地歌曲 → localMusicStore（同一复合主键）
        collect(await musicSheetDB.musicStore.bulkGet(keys), keys);
        const remaining = keys.filter((key) => !metaMap.has(`${key[0]}\u0000${key[1]}`));
        if (remaining.length > 0) {
            collect(await musicSheetDB.localMusicStore.bulkGet(remaining), remaining);
        }
    } catch {
        // 读歌曲表失败就保持原样：页面退化成占位图，不影响其它统计
        return events;
    }

    if (metaMap.size === 0) {
        return events;
    }
    return events.map((event) => {
        if (event.album && event.artwork) {
            return event;
        }
        const meta = metaMap.get(keyOf(event));
        if (!meta) {
            return event;
        }
        return {
            ...event,
            album: event.album ?? meta.album,
            artwork: event.artwork ?? meta.artwork,
        };
    });
}

/**
 * 推荐来源的虚拟歌单标题。
 *
 * key 必须与 `metrics/seventeen.ts` 的聚合键一致（`recommend:<recommendId>`）。
 * 这些「歌单」只存在于回响统计里，`sheets` 表查不到，所以名称写死在这里。
 */
const VIRTUAL_SHEET_TITLES: Record<string, string> = {
    "recommend:daily": "每日推荐",
    "recommend:shuffle": "刷歌",
};

/** Dexie 取数端口 */
export const dexieEchoSource: IEchoReportSource = {
    async loadEvents(fromMs, toMs) {
        // 先刷新快照：本会话刚写入的 firstSeen / 收藏时间也要能读到
        await refreshFirstSeen();
        await refreshFavoriteTimes();
        const rows = await musicSheetDB.playEvents
            .where("startedAt")
            .between(fromMs, toMs, true, true)
            .toArray();
        // 历史脏数据：早期 recorder 一次播放写出 3 条重复行（id 不同，其余一致）。
        // 这里只做「取数口径」上的非破坏性去重，绝不删改 IndexedDB 里的任何行。
        // 必须在 enrichEvents 之前：去重键只用原始四字段，补全的 album/artwork 不参与判据。
        return enrichEvents(dedupPlayEvents(rows));
    },
    // 刻意不实现 countEvents（IEchoReportSource 里是可选端口）：
    // report.ts 的 loadRange() 已无条件先调上面的 loadEvents 拿到去重数组，
    // 条数直接取 events.length 即可；再补一次区间查询只会把整段区间多读一遍。
    /** 首次播放时间内存快照（端口要求同步读取） */
    firstSeenAt(key) {
        return firstSeenCache.get(key);
    },
    /**
     * 区间内「新收藏」数（同步端口，读的是 `refreshFavoriteTimes` 的快照）。
     *
     * 老收藏没有 `timeStamp` 字段 → 不计入，不会把历史收藏全算成本月新增。
     */
    newFavoriteCount(fromMs, toMs) {
        return favoriteTimeCache.filter((ts) => ts >= fromMs && ts <= toMs).length;
    },
    async sheetMeta(ids) {
        const meta: Record<string, { title?: string; artwork?: string }> = {};
        try {
            const rows = await musicSheetDB.sheets.bulkGet(ids);
            rows.forEach((row) => {
                if (!row) {
                    return;
                }
                meta[row.id] = {
                    title: row.title,
                    // 用户自定义封面优先（订阅歌单同步时不会覆盖到它）
                    artwork: row.customCover || row.artwork,
                };
            });
        } catch {
            // 查不到就返回空对象：页面显示「未知歌单」而不是整页失败
        }

        /**
         * 推荐来源是**虚拟歌单**（库里没有对应记录），名称在代码里固定。
         * 不加这一段，日推/刷歌的播放会在榜单里显示成「未知歌单」。
         */
        for (const id of ids) {
            if (!meta[id] && VIRTUAL_SHEET_TITLES[id]) {
                meta[id] = { title: VIRTUAL_SHEET_TITLES[id] };
            }
        }
        return meta;
    },
};

/** 生产报告服务（单例） */
export const EchoReport: IEchoReportService = createEchoReport({ source: dexieEchoSource });

export type { IEchoReportService };
