/**
 * @file lx-runtime/main/host-context.ts
 * @description
 * 把「一次取址的取消信号 / 优先级」从编排层传到**脚本内部发起的 HTTP 请求**（R1-3）。
 *
 * ## 为什么需要
 * `resolve-orchestrator` 已经拿到了 `request.signal`，但脚本里的 `lx.request`
 * 是在脚本沙箱里被异步调用的，调用点看不到外层参数。没有这条上下文，
 * host 串行锁上排队的永远是 `priority: "high"` 且不带 signal 的请求：
 * 预加载被抢占时，它那条慢请求仍然占着 host 锁直到自己超时（15s），
 * 用户点了下一首却要等前一首的预加载超时。
 *
 * ## 为什么用 AsyncLocalStorage
 * 同一个脚本实例可能同时处理「预加载 A」和「播放 B」两条取址；在 bridge 实例上
 * 存一个「当前信号」会被后一条覆盖，预加载就永远拿不到 low / abort。AsyncLocalStorage
 * 让上下文跟着**异步调用链**走，两条链互不干扰。
 *
 * ## 边界
 * 只影响 `lx.request` 的排队优先级与 axios 的取消；脚本自己的业务逻辑无法被真正中断
 * （那是 vm 的能力边界），所以编排层仍然要在拿到结果后复核 signal。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { HostTaskPriority } from "./host-queue";

/** 一次取址在 host 队列上的上下文 */
export interface IHostRequestContext {
    /** 外部取消信号（预加载被抢占 / 用户切歌） */
    signal?: AbortSignal;
    /** 排队优先级：预加载 / 探测为 low，用户播放为 high */
    priority?: HostTaskPriority;
}

/** 进程级存储（不导出实例，避免调用方绕过 helper 读写） */
const storage = new AsyncLocalStorage<IHostRequestContext>();

/**
 * 在指定上下文中执行一段异步逻辑。
 *
 * @param context 上下文
 * @param fn 逻辑（返回值 / Promise 原样透传）
 * @returns `fn` 的返回值
 */
export function runWithHostRequestContext<T>(context: IHostRequestContext, fn: () => T): T {
    return storage.run(context, fn);
}

/**
 * 取当前异步链上的上下文。
 *
 * @returns 上下文；不在 `runWithHostRequestContext` 内时返回 undefined
 */
export function getHostRequestContext(): IHostRequestContext | undefined {
    return storage.getStore();
}