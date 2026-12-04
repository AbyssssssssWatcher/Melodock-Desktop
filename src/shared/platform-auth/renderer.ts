/**
 * @file src/shared/platform-auth/renderer.ts
 * @description
 * 渲染进程侧的 `platform-auth` 客户端：只是 `window["@shared/platform-auth"]` 的类型化包装。
 *
 * ## 为什么只能 `import type`
 *
 * `main/index.ts` 会把 `axios`（重试/代理）和 `node:fs`（密文落盘）一起带进来 ——
 * 渲染进程直接 import 它，打包阶段就会炸（`fs` 在 browser target 下不存在）。
 * 所以这里只允许 `import type`（编译后被完全擦除），运行时只碰 `window` 上的桥对象。
 *
 * ## 事件订阅必须返回取消函数
 *
 * `onQrStateChanged` / `onAccountsChanged` 都返回 `() => void`：
 * 扫码弹窗每开关一次就 `on` 一次，不取消就是稳定的内存泄漏
 * （旧回调仍持有已卸载组件的 setState，React 会报 "state update on unmounted component"）。
 * preload 侧对应地 `ipcRenderer.removeListener`，两端必须成对。
 *
 * ## 错误契约（两类方法**故意**不同）
 *
 * | 类别 | preload 未注入时 | 理由 |
 * | --- | --- | --- |
 * | 7 个异步方法 | **返回 rejected Promise** | 调用方写 `.then().catch()` 也能兜住；同步 throw 会漏掉没包 try/catch 的地方（例如 `useEffect` 里直接 `.then()`），在渲染期炸成白屏 |
 * | 2 个事件订阅 | **同步 throw** | 它们必须**同步**返回取消函数，没法用 Promise 表达失败 |
 *
 * 两种情况的报错文案一致，都指向同一个修复动作（去 `src/preload/index.ts` 补 import），
 * 所以「同步 throw 会更吵」的担心不成立 —— 该响的时候一样响，只是不再炸在渲染期。
 */

import type { ICapabilities } from "./main/index";
import type { IQrSessionState } from "./main/types";

/** preload 暴露的桥形态（与 `preload.ts` 的 `exposeInMainWorld` 一一对应） */
interface IPlatformAuthBridge {
    startQrLogin: (platform: OnlinePlatform, method?: string) => Promise<IQrSessionState>;
    closeQrLogin: (sessionId: string) => Promise<void>;
    refreshQrCode: (sessionId: string) => Promise<IQrSessionState | null>;
    getAccounts: () => Promise<IAccount.IPlatformAccount[]>;
    logout: (platform: OnlinePlatform) => Promise<IAccount.IPlatformAccount>;
    getCapabilities: () => Promise<ICapabilities>;
    checkLogin: (platform: OnlinePlatform) => Promise<IAccount.IPlatformAccount>;
    onQrStateChanged: (cb: (state: IQrSessionState) => void) => () => void;
    onAccountsChanged: (cb: (accounts: IAccount.IPlatformAccount[]) => void) => () => void;
}

/** 桥在 window 上的挂载键（与 preload 的通道前缀一致） */
const BRIDGE_KEY = "@shared/platform-auth";

/**
 * 取桥对象。
 *
 * preload 未加载时给出**明确报错**，否则这个缺口只会在用户点「登录」时才暴露成
 * 一句看不懂的 `Cannot read properties of undefined`。
 *
 * @returns 桥对象
 * @throws {Error} preload 未加载
 */
function getBridge(): IPlatformAuthBridge {
    const bridge = (window as unknown as Record<string, IPlatformAuthBridge | undefined>)[BRIDGE_KEY];
    if (!bridge) {
        throw new Error(
            "platform-auth preload 未加载：检查 src/preload/index.ts 是否 import 了 @shared/platform-auth/preload",
        );
    }
    return bridge;
}

/**
 * 把「同步取桥可能抛错」收敛成「返回 rejected Promise」。
 *
 * 为什么需要它：`PlatformAuth.getAccounts().catch(...)` 这种写法，
 * 如果 `getBridge()` 是同步抛错，`.catch` 根本没机会执行 —— 异常会冒到调用栈顶，
 * 在 React 渲染期就是一个白屏。包一层之后，「preload 缺失」与「IPC 失败」
 * 对调用方是同一种形态（rejected promise），可以统一处理。
 *
 * @param run 真正调用桥函数的逻辑
 * @returns 桥函数的结果；取桥失败时返回 rejected Promise
 */
function bridgeCall<T>(run: (bridge: IPlatformAuthBridge) => Promise<T>): Promise<T> {
    let bridge: IPlatformAuthBridge;
    try {
        bridge = getBridge();
    } catch (err) {
        return Promise.reject(err);
    }
    try {
        return run(bridge);
    } catch (err) {
        // 桥函数本身同步抛错（理论上不会：preload 里全是 ipcRenderer.invoke）
        return Promise.reject(err);
    }
}

/**
 * 平台登录客户端。
 *
 * 所有方法都遵循「**未登录是正常态**」：主进程侧读操作永不抛错，
 * 这里只做透传，不做二次判空（否则两边判据会分叉）。
 */
const PlatformAuth = {
    /**
     * 开始扫码登录。
     *
     * 返回的快照可能已经是 `error`（出码失败）—— 调用方要判 `status`，
     * 不要假定 `qr` 一定存在。
     *
     * @param platform 平台（`wy` / `tx` / `kg`）
     * @param method 登录方式 id（`capabilities.loginablePlatforms[].methods` 之一；空 = 默认通道）
     * @returns 会话快照
     */
    startQrLogin: (platform: OnlinePlatform, method = ""): Promise<IQrSessionState> =>
        bridgeCall((bridge) => bridge.startQrLogin(platform, method)),

    /**
     * 关闭扫码会话（关弹窗即调用，主进程立刻停止轮询并作废轮询键）。
     *
     * @param sessionId 会话 id
     */
    closeQrLogin: (sessionId: string): Promise<void> =>
        bridgeCall((bridge) => bridge.closeQrLogin(sessionId)),

    /**
     * 刷新二维码：**复用同一个 sessionId**（过期后不关弹窗）。
     *
     * @param sessionId 会话 id
     * @returns 新快照；会话已不存在时返回 null（此时应重新 `startQrLogin`）
     */
    refreshQrCode: (sessionId: string): Promise<IQrSessionState | null> =>
        bridgeCall((bridge) => bridge.refreshQrCode(sessionId)),

    /**
     * 取全部账号（每个平台一行，未登录是 `status: "guest"` 的完整对象）。
     *
     * @returns 账号数组
     */
    getAccounts: (): Promise<IAccount.IPlatformAccount[]> =>
        bridgeCall((bridge) => bridge.getAccounts()),

    /**
     * 登出：删密文 + 降级 `guest`。
     *
     * @param platform 平台
     * @returns 更新后的账号
     */
    logout: (platform: OnlinePlatform): Promise<IAccount.IPlatformAccount> =>
        bridgeCall((bridge) => bridge.logout(platform)),

    /**
     * 取能力信息（加密后端 / 是否可持久化 / 可登录平台）。
     *
     * `persistable === false` 时 UI 要提示「本机不支持安全存储，重启后需重新登录」。
     *
     * @returns 能力信息
     */
    getCapabilities: (): Promise<ICapabilities> => bridgeCall((bridge) => bridge.getCapabilities()),

    /**
     * 主动校验登录态。
     *
     * 网络异常时主进程**保持原状态**（不会误判成过期），所以这里不需要额外容错。
     *
     * @param platform 平台
     * @returns 更新后的账号
     */
    checkLogin: (platform: OnlinePlatform): Promise<IAccount.IPlatformAccount> =>
        bridgeCall((bridge) => bridge.checkLogin(platform)),

    /**
     * 订阅扫码状态变更。
     *
     * ⚠️ 与上面 7 个方法不同：preload 未注入时**同步抛错**，
     * 因为必须同步拿到取消函数（没法用 Promise 表达）。调用点请自行 try/catch 或
     * 放在 `useEffect` 里（effect 内的同步异常会被 React 捕获并上报，不会白屏）。
     *
     * @param cb 回调（每次状态迁移都会收到完整快照）
     * @returns **取消订阅函数**（组件卸载时必须调用）
     */
    onQrStateChanged: (cb: (state: IQrSessionState) => void): (() => void) =>
        getBridge().onQrStateChanged(cb),

    /**
     * 订阅账号变更（登录成功 / 登出 / 失效都会推一次全量）。
     *
     * ⚠️ 同 `onQrStateChanged`：preload 未注入时同步抛错。
     *
     * @param cb 回调
     * @returns **取消订阅函数**
     */
    onAccountsChanged: (cb: (accounts: IAccount.IPlatformAccount[]) => void): (() => void) =>
        getBridge().onAccountsChanged(cb),
};

export default PlatformAuth;
export type { IPlatformAuthBridge, ICapabilities, IQrSessionState };
