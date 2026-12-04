/**
 * @file renderer/core/folia/shared-loaders.ts
 * @description Folia 侧的**共享慢加载器**：曲库快照与 provider 取数合流到同一份结果。
 *
 * ## 问题
 *
 * 同一个日推 / 刷歌计算会被三处独立触发（见 `single-flight.ts` 的表）。
 * 慢网下三轮并发既拖长每一轮的真实耗时，又更容易撞平台限流 ——
 * 真机日志里「虚拟歌单取数超时（8000ms）」+ 同期大量重试就是这个形状。
 *
 * ## 做法
 *
 * 把这两个加载器包一层 {@link createSingleFlight} 后再对外提供：
 *
 * - {@link loadDailyShared}：合流 + 60 秒结果缓存（`loadDailyAll` 本身就有 60 秒缓存，
 *   这里只是把**在跑的那一轮**也合起来 —— 这才是缺的那一块）；
 * - {@link loadShuffleShared}：**只合流不缓存**。刷歌的语义是「每批都不一样」，
 *   缓存住就等于换不动了；合流只影响同一时刻的重复调用，不改变结果序列。
 *
 * ## 为什么不直接改 `loadDailyAll` / `nextShuffleBatch`
 *
 * 那两个模块是 MD 首页 / 刷歌页共用的基础设施，改动面太大。合流只在 Folia 这一侧
 * 需要（因为只有这里存在「快照预推 + 页面取数」的双触发）。
 */

import { loadDailyAll, type IDailyAllResult } from "@renderer/core/home-feed/daily-all";
import { nextShuffleBatch, type IRecommendBatch } from "@renderer/core/recommend";
import { createSingleFlight, type ISingleFlight } from "./single-flight";

/** 日推结果的类型（与 `loadDailyAll` 的返回一致） */
export type IDailyAllResultShared = IDailyAllResult;

/**
 * 日推：合流 + 60 秒缓存。
 *
 * 60 秒与 `loadDailyAll` 内部的缓存窗口保持一致，避免两层窗口错位。
 */
const dailyFlight = createSingleFlight<IDailyAllResultShared>({ ttlMs: 60_000 });

/**
 * 刷歌：只合流不缓存（每批结果本来就该不同）。
 *
 * 用 Map 按 size 分组：不同调用方要的条数不同（资料库 60、FM 若干），
 * 条数不同的批次本来就不是同一份数据，不能共享。
 */
const shuffleFlights = new Map<number, ISingleFlight<IRecommendBatch>>();

/**
 * 取「每日推荐」（与 MD 首页同源），并发调用共享同一轮。
 *
 * @returns 日推结果
 */
export function loadDailyShared(): Promise<IDailyAllResultShared> {
    return dailyFlight.run(() => loadDailyAll());
}

/**
 * 取一批「刷歌」候选，同一条数下的并发调用共享同一轮。
 *
 * @param size 需要多少首
 * @returns 刷歌批次
 */
export function loadShuffleShared(size: number): Promise<IRecommendBatch> {
    const key = Number.isFinite(size) && size > 0 ? Math.trunc(size) : 60;
    let flight = shuffleFlights.get(key);
    if (!flight) {
        flight = createSingleFlight<IRecommendBatch>({ ttlMs: 0 });
        shuffleFlights.set(key, flight);
    }
    return flight.run(() => nextShuffleBatch(key));
}

/**
 * 清空所有合流状态（**只给单测用**）。
 *
 * 生产代码不该调它：清掉缓存只会让下一轮重新打平台请求。
 */
export function resetFoliaSharedLoaders(): void {
    dailyFlight.clear();
    shuffleFlights.clear();
}
