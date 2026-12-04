/**
 * @file renderer/core/shuffle-pool/diagnostics.ts
 * @description
 * 池子库打不开时的**取证**与**人话文案**（不碰 Dexie、不碰 React，可单测）。
 *
 * ## 为什么需要这一层
 *
 * 1.1.5 真机报障只留下一句
 * `加载刷歌队列失败：UnknownError Internal error opening backing store for indexedDB.open.`
 * —— 这行字**三个问题一个都没答**：
 *
 * | 问题 | 谁答 |
 * | --- | --- |
 * | 是哪个库？ | 本文件的 `dbName` 字段 |
 * | 是不是"上一个进程还没退完"导致的瞬时失败？ | `attempts`（重试次数）+ `timestamp` |
 * | 环境侧的干扰因素（断网 / 配额）？ | `online` / `usageBytes` / `quotaBytes` |
 *
 * 后续真机已确认根因是**瞬时句柄竞争**（安装器强杀旧进程后立刻拉起新版本，
 * 见 `open-retry.ts` 文件头与 `installer/main.js` 的 `closeRunningApp`），
 * 所以 `attempts` 成了最关键的一列：`> 1` 就是那个窗口的直接证据。
 *
 * 而且渲染进程的 `console.warn` **不进主进程日志文件**（项目虽然装了
 * `electron-log`，但池子这条链路此前从来没走过它），所以线上只能靠用户截图。
 * 这里统一走 `@shared/logger/renderer` → 主进程日志，字段结构化，用户下次报障
 * 直接看日志就有结论。
 *
 * ## 为什么用动态 `import()` 取 logger
 *
 * `src/renderer/core/shuffle-pool/**` 的单测在 **Node** 里跑（`tsx --test`，零
 * indexedDB、零 electron）。`electron-log` 的渲染层入口在 Node 下虽然能 import，
 * 但一旦真的写日志就会走 `window.__electronLog` 这条 IPC 通道 —— Node 里没有
 * `window`，会抛 `ReferenceError`。动态 import + `typeof window` 双重保险后，
 * 单测里这段永远走不到，生产里必然走得到。
 */

/** 池子库的打不开发生在哪个阶段（日志里用来区分「首次打开」与「重建后仍失败」） */
export type PoolDiagnosticsPhase = "open" | "read" | "write" | "rebuild";

/**
 * 一次池子库故障的**结构化取证**（字段全部可直接落日志 / 贴给用户看）。
 */
export interface IPoolDiagnostics {
    /** 库名（`melodock-shuffle-pool`） */
    dbName: string;
    /** 失败阶段 */
    phase: PoolDiagnosticsPhase;
    /**
     * 这次失败前**实际发起过几次** `indexedDB.open`（`null` = 非打开阶段/不适用）。
     *
     * 判据：`1` = 首次就失败（不像"进程还没退完"）；`2~3` = 重试救回来一部分
     * 但最终仍失败；`4`（首次 + 3 次重试）= 1.8s 内都没恢复，更像库真的坏了。
     */
    attempts: number | null;
    /** `error.name`（`UnknownError` / `QuotaExceededError` / `VersionError` …） */
    errorName: string;
    /** `error.message`（原样保留，不做裁剪 —— 取证时一字不差才认得出机制） */
    errorMessage: string;
    /**
     * `navigator.onLine`。
     *
     * 与 IndexedDB 无关，但**同一次报障里一定要有**：用户说「刷歌用不了」时，
     * 断网和库坏掉的表象完全一样（都是空批 + 一句报错）。
     */
    online: boolean | null;
    /**
     * `indexedDB.databases()` 里能看到的库名列表（已经排序）。
     *
     * - 列表里**没有**本库 → 说明「首次创建就失败」，重点查配额 / 磁盘 / 权限；
     * - 列表里**有**本库 → 说明「打开已有库失败」，重点查版本与损坏。
     *
     * API 不可用（老 Chromium）时为 `null`，**不是空数组** —— 两者结论完全不同。
     */
    databases: string[] | null;
    /** `navigator.storage.estimate().usage`（字节；不可用为 `null`） */
    usageBytes: number | null;
    /** `navigator.storage.estimate().quota`（字节；不可用为 `null`） */
    quotaBytes: number | null;
    /** ISO 时间戳（本地时区不可读时至少还有这个） */
    timestamp: string;
    /** 设备 UA（区分 Electron 版本 / 系统） */
    userAgent: string;
}

/**
 * 取证用的环境读取口（默认实现读浏览器全局，单测注入假实现）。
 *
 * 单独抽端口是因为这些 API 在 Node 里全都不存在，而**结论的正确性全靠它们**：
 * 不抽的话这段逻辑只能靠「在真机上猜」验证。
 */
export interface IPoolDiagnosticsEnv {
    /** 是否在线（不可用返回 `null`） */
    online(): boolean | null;
    /** 能看到哪些库（API 不可用返回 `null`） */
    listDatabases(): Promise<string[] | null>;
    /** 存储用量 / 配额（不可用返回两个 `null`） */
    estimate(): Promise<{ usage: number | null; quota: number | null }>;
    /** 当前时间戳 */
    now(): number;
    /** UA */
    userAgent(): string;
}

/**
 * 判断一个错误是不是「本机存储打不开」这一类。
 *
 * 判据是 Chromium 的几条原文特征（大小写不敏感）：
 * - `indexeddb`：所有 IndexedDB 报错都带；
 * - `backing store` / `internal error opening`：本次真机报障的原文；
 * - `databaseclosed` / `invalidstate`：Dexie 包装后的同类失败。
 *
 * 命中就**不再把原文抛给用户**（用户看不懂，也不该看到）。
 *
 * @param error 任意异常
 * @returns 是否属于存储类故障
 */
export function isPoolStorageError(error: unknown): boolean {
    const name = (error as { name?: unknown })?.name;
    const message = (error as { message?: unknown })?.message;
    const haystack = `${typeof name === "string" ? name : ""} ${
        typeof message === "string" ? message : ""
    }`.toLowerCase();
    if (haystack.trim().length === 0) {
        return false;
    }
    return (
        haystack.includes("indexeddb") ||
        haystack.includes("backing store") ||
        haystack.includes("internal error opening") ||
        haystack.includes("databaseclosed") ||
        haystack.includes("invalidstateerror") ||
        haystack.includes("quotaexceeded")
    );
}

/** 存储类故障对用户说的话（**不含** `UnknownError` 之类的英文原文） */
export const POOL_STORAGE_HUMAN_MESSAGE =
    "本地索引暂时打不开（可能有另一个 MeloDock 正在退出），已临时用内存模式运行；如持续出现请完全退出应用后重开";

/**
 * 把任意异常翻译成一句可以弹给用户的话。
 *
 * 存储类故障一律走统一文案（见 {@link POOL_STORAGE_HUMAN_MESSAGE}）；
 * 其它异常保留原文，但裁到 120 字 —— 平台 / 播放器的报错有时会把整段
 * HTML 或一串请求头塞进 `message`，原样弹出来会盖住半个屏幕。
 *
 * @param error 任意异常
 * @param action 动作名（`加载刷歌队列` / `补充刷歌队列`）
 * @returns 可直接 `toast.error` 的文案
 */
export function describeShuffleFailure(error: unknown, action = "加载刷歌队列"): string {
    if (isPoolStorageError(error)) {
        return POOL_STORAGE_HUMAN_MESSAGE;
    }
    const raw = (error as { message?: unknown })?.message;
    const message = typeof raw === "string" ? raw.trim() : "";
    if (message.length === 0) {
        return `${action}失败，请稍后重试`;
    }
    const clipped = message.length > 120 ? `${message.slice(0, 120)}…` : message;
    return `${action}失败：${clipped}`;
}

/**
 * 取错误的名字 / 原文（`error` 可能不是 `Error`，甚至可能是字符串）。
 *
 * @param error 任意异常
 * @returns 名字 + 原文
 */
export function readErrorDetail(error: unknown): { name: string; message: string } {
    if (typeof error === "string") {
        return { name: "Error", message: error };
    }
    const name = (error as { name?: unknown })?.name;
    const message = (error as { message?: unknown })?.message;
    if (typeof message === "string") {
        return {
            name: typeof name === "string" && name.length > 0 ? name : "Error",
            message,
        };
    }
    // 兜底：`Object.prototype.toString` 至少能区分 undefined / null / 普通对象
    return { name: "Error", message: Object.prototype.toString.call(error) };
}

/**
 * 浏览器里的默认取证环境。
 *
 * 每个方法都自己吞异常：取证过程**绝不能再抛错**，否则「查为什么打不开」
 * 这件事本身会变成一个新的崩溃点。
 */
export const browserPoolDiagnosticsEnv: IPoolDiagnosticsEnv = {
    online(): boolean | null {
        try {
            if (typeof navigator === "undefined") {
                return null;
            }
            return typeof navigator.onLine === "boolean" ? navigator.onLine : null;
        } catch {
            return null;
        }
    },

    async listDatabases(): Promise<string[] | null> {
        try {
            const factory =
                typeof indexedDB === "undefined" ? undefined : indexedDB;
            if (!factory || typeof factory.databases !== "function") {
                // 老 Chromium：API 不存在。返回 null 而不是 []，见字段注释
                return null;
            }
            const rows = await factory.databases();
            const names: string[] = [];
            for (const row of rows ?? []) {
                if (typeof row?.name === "string" && row.name.length > 0) {
                    names.push(row.name);
                }
            }
            // 归一化（过滤空名 + 排序）在 `collectPoolDiagnostics` 里统一做
            return names;
        } catch {
            return null;
        }
    },

    async estimate(): Promise<{ usage: number | null; quota: number | null }> {
        try {
            const storage =
                typeof navigator === "undefined" ? undefined : navigator.storage;
            if (!storage || typeof storage.estimate !== "function") {
                return { usage: null, quota: null };
            }
            const result = await storage.estimate();
            const toNumber = (value: unknown): number | null =>
                typeof value === "number" && Number.isFinite(value) && value >= 0
                    ? value
                    : null;
            return { usage: toNumber(result?.usage), quota: toNumber(result?.quota) };
        } catch {
            return { usage: null, quota: null };
        }
    },

    now(): number {
        return Date.now();
    },

    userAgent(): string {
        try {
            return typeof navigator === "undefined" ? "" : navigator.userAgent ?? "";
        } catch {
            return "";
        }
    },
};

/**
 * 规整 `indexedDB.databases()` 的结果。
 *
 * 放在 `collectPoolDiagnostics` 而不是环境实现里：不管环境是浏览器还是单测注入，
 * 出去的字段都要**同一口径**（过滤空名 + 排序），否则两次取证无法比对。
 *
 * @param names 原始名字列表（可能是 `null` = API 不可用）
 * @returns 规整后的列表；`null` 原样返回（语义不同，见字段注释）
 */
export function normalizeDatabaseNames(names: string[] | null): string[] | null {
    if (!Array.isArray(names)) {
        return null;
    }
    const out: string[] = [];
    for (const name of names) {
        if (typeof name === "string" && name.length > 0) {
            out.push(name);
        }
    }
    out.sort();
    return out;
}

/**
 * `collectPoolDiagnostics` 的附加选项（不来自环境，由调用方告知）。
 */
export interface IPoolDiagnosticsOptions {
    /** 打开阶段实际发起过几次 `indexedDB.open`（不适用传 `null` / 不传） */
    attempts?: number | null;
}

/**
 * 采一次取证。
 *
 * @param dbName 库名
 * @param error 触发故障的异常
 * @param phase 失败阶段
 * @param env 取证环境（单测注入）
 * @param options 附加字段（见 {@link IPoolDiagnosticsOptions}）
 * @returns 结构化取证
 */
export async function collectPoolDiagnostics(
    dbName: string,
    error: unknown,
    phase: PoolDiagnosticsPhase,
    env: IPoolDiagnosticsEnv = browserPoolDiagnosticsEnv,
    options: IPoolDiagnosticsOptions = {},
): Promise<IPoolDiagnostics> {
    const detail = readErrorDetail(error);
    let online: boolean | null = null;
    let databases: string[] | null = null;
    let usageBytes: number | null = null;
    let quotaBytes: number | null = null;
    let userAgent = "";

    const rawAttempts = options.attempts;
    const attempts =
        typeof rawAttempts === "number" && Number.isFinite(rawAttempts) && rawAttempts > 0
            ? Math.floor(rawAttempts)
            : null;

    // 每一项独立 try：某一项失败不该让整份取证变成「全 null」
    try {
        online = env.online();
    } catch {
        online = null;
    }
    try {
        databases = normalizeDatabaseNames(await env.listDatabases());
    } catch {
        databases = null;
    }
    try {
        const estimate = await env.estimate();
        usageBytes = estimate.usage;
        quotaBytes = estimate.quota;
    } catch {
        usageBytes = null;
        quotaBytes = null;
    }
    try {
        userAgent = env.userAgent();
    } catch {
        userAgent = "";
    }

    let timestamp = "";
    try {
        timestamp = new Date(env.now()).toISOString();
    } catch {
        timestamp = "";
    }

    return {
        dbName,
        phase,
        attempts,
        errorName: detail.name,
        errorMessage: detail.message,
        online,
        databases,
        usageBytes,
        quotaBytes,
        timestamp,
        userAgent,
    };
}

/**
 * 把一次池子库故障写进主进程日志（同时保留 `console.warn`）。
 *
 * 日志行格式固定成 `[shuffle-pool] …` + 一段 JSON，方便用户只截一行：
 *
 * ```
 * [shuffle-pool] 候选池数据库不可用 {"dbName":"melodock-shuffle-pool",
 *   "phase":"open","errorName":"UnknownError", …}
 * ```
 *
 * @param diagnostics 取证结果
 */
export async function reportPoolDiagnostics(
    diagnostics: IPoolDiagnostics,
): Promise<void> {
    const payload = { ...diagnostics };
    try {
        console.warn("[shuffle-pool] 候选池数据库不可用", payload);
    } catch {
        // console 都被禁用时（极端环境）继续尝试写主日志
    }
    if (typeof window === "undefined") {
        // Node 单测：没有主进程可写，也不该去碰 electron-log 的 IPC 传输
        return;
    }
    try {
        const module = await import("@shared/logger/renderer");
        const error = new Error(payload.errorMessage);
        error.name = payload.errorName;
        module.default.logError("[shuffle-pool] 候选池数据库不可用", error, payload);
    } catch {
        // 日志通道本身不可用（打包裁剪 / IPC 未注册）：不能因为「记日志」再抛一次
    }
}

/**
 * 采集并上报一次故障（诊断链路唯一入口）。
 *
 * @param dbName 库名
 * @param error 触发故障的异常
 * @param phase 失败阶段
 * @param env 取证环境（单测注入）
 * @param options 附加字段（`attempts` = 实际发起过几次 open）
 * @returns 取证结果（调用方一般不用，单测用）
 */
export async function reportPoolFailure(
    dbName: string,
    error: unknown,
    phase: PoolDiagnosticsPhase,
    env: IPoolDiagnosticsEnv = browserPoolDiagnosticsEnv,
    options: IPoolDiagnosticsOptions = {},
): Promise<IPoolDiagnostics> {
    const diagnostics = await collectPoolDiagnostics(dbName, error, phase, env, options);
    await reportPoolDiagnostics(diagnostics);
    return diagnostics;
}
