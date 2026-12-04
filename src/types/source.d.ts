/**
 * 音源（脚本 / 脚本内源 / MF 插件源）类型 —— T06 落地版
 *
 * 概念区分（ARCHITECTURE §2.3 / §3.6）：
 * - **脚本（script）**：用户导入的一个 .js 文件；1 个脚本可以声明多个源；
 * - **源（source）**：脚本内声明的 `platform` key，是 `musicItem.platform` 的取值；
 * - `musicItem.platform` = 逻辑平台 key（`PlatformKey`），**不是** `OnlinePlatform`；
 * - **MF 插件**（`kind: "mf"`）：渲染进程里的旧插件也当音源收录，但**统一排在所有 lx 源之后兜底**（D-28）。
 */

declare namespace ISource {
    /** 音源类型：落雪脚本 / MF 原生插件 */
    declare type ScriptKind = "lx" | "mf";

    /** 脚本运行状态 */
    declare type ScriptState = "ok" | "error" | "disabled";

    /** 脚本来源（记录用户怎么导入的，便于 UI 展示与「重新导入」） */
    declare type ScriptOrigin = "file" | "url" | "raw";

    /** 一个源（脚本内声明，或一个 MF 插件） */
    interface IScriptSource {
        /**
         * 源稳定唯一 id
         * - lx：`${scriptId}::${sourceKey}`（跨脚本同名源不会混）
         * - mf：`mf::${pluginHash}`
         */
        sourceId: string;
        /** 所属脚本 id（MF 源用插件 hash） */
        scriptId: string;
        /** 源 key（= `musicItem.platform`，开放字符串） */
        sourceKey: PlatformKey;
        /** 展示名 */
        displayName: string;
        /** 音源类型 */
        kind: ScriptKind;
        /** 支持的 action；缺 `musicUrl` 的源不能用于取址 */
        actions: string[];
        /** 宣称支持的原生音质档位 */
        qualities: string[];
        /** 用户是否启用（MF 源恒为 true，由插件自身开关控制） */
        enabled: boolean;
        /** 排序：只在**同 kind** 内比较；MF 源固定 `MF_SOURCE_ORDER` */
        order: number;
        /** 最近一次失败原因（运行时回填，不持久化） */
        lastError?: string;
    }

    /** 一个脚本（lx 脚本或 MF 插件） */
    interface IScript {
        scriptId: string;
        name: string;
        kind: ScriptKind;
        author?: string;
        /** 作者写的介绍 */
        description?: string;
        /** 脚本内声明的更新检查地址 */
        updateUrl?: string;
        /** 脚本自报版本 */
        version?: string;
        state: ScriptState;
        /** `state === "error"` 时的面向用户文案 */
        errorMessage?: string;
        /** 源码 sha256（判重依据） */
        hash: string;
        /** 脚本文件路径 */
        path?: string;
        /** 导入来源 */
        origin?: ScriptOrigin;
        /** 从 URL 导入时的原始地址 */
        originUrl?: string;
        /** 首次导入时间 */
        installedAt?: number;
        /** 最近一次覆盖导入时间 */
        updatedAt?: number;
        /** 该脚本声明的源 */
        sources: IScriptSource[];
        /** 脚本访问过但运行时未实现的 `lx.utils.*`（T07 回填） */
        unknownApiAccess?: string[];
    }

    /** `private.scriptMeta` 的单条（key = scriptId） */
    interface IScriptMetaEntry {
        /** 源码 sha256（**判重依据，不要用 name/scriptId 判重**） */
        hash: string;
        /** 脚本级排序（决定 lx 脚本之间的先后） */
        order?: number;
        /** 源级覆盖（key = sourceKey） */
        sources?: Record<string, { enabled?: boolean; order?: number }>;
        /** 导入来源 */
        origin?: ScriptOrigin;
        /** 原始 URL（origin=url 时有效） */
        originUrl?: string;
        /** 首次导入时间 */
        installedAt?: number;
        /** 最近更新时间 */
        updatedAt?: number;
        // ---- 从脚本头部 JSDoc 解析出来的信息 ----
        /** 作者 */
        author?: string;
        /** 版本（原样，可能带 v 前缀） */
        version?: string;
        /** 作者写的介绍 */
        description?: string;
        /** 脚本内声明的更新检查地址 */
        updateUrl?: string;
    }

    /** `private.scriptMeta`：scriptId → 元数据 */
    interface IScriptMeta {
        [scriptId: string]: IScriptMetaEntry;
    }

    /** `private.sourceMeta`：sourceId → 用户偏好（启用 / 排序） */
    interface ISourceMeta {
        [sourceId: string]: { enabled?: boolean; order?: number };
    }

    // ==========================================================================
    // P3+P4：平台路由 / 平台内源排序（`private.sourceRouting`）
    // ==========================================================================

    /** 排序模式（与 `shared/source-routing/rank.ts` 的 `RoutingMode` 同口径） */
    declare type SourceRoutingMode = "auto_success" | "auto_latency" | "manual";

    /** 平台顺序设置 */
    interface IPlatformRouteSetting {
        /** 排序模式；默认 `auto_success`（无样本时回退基线顺序） */
        mode: SourceRoutingMode;
        /** 手动模式下的平台顺序；缺项按基线追加末尾 */
        manualOrder: string[];
        /** 平台开关（缺省 true；`false` = 完全不参与取址） */
        enabled: Record<string, boolean>;
    }

    /** 单个平台内的源排序设置 */
    interface IPlatformSourceSetting {
        /** 排序模式；默认 `auto_success`（无样本时回退基线顺序） */
        mode: SourceRoutingMode;
        /** 手动模式下的 sourceId 顺序；缺项按基线追加末尾 */
        manualOrder: string[];
    }

    /**
     * `private.sourceRouting` 的完整结构。
     *
     * 与旧字段的关系：`scriptMeta.order` / `sourceMeta.order` / `sourceMeta.enabled`
     * **全部保留**，本结构只叠加「平台顺序」与「平台内源顺序」，不做破坏性迁移。
     */
    interface ISourceRoutingConfig {
        /** 结构版本（当前恒为 1） */
        version: 1;
        platformRoute: IPlatformRouteSetting;
        /** key = 平台 key；缺省平台 = { mode: "auto_success", manualOrder: [] } */
        platformSource: Record<string, IPlatformSourceSetting>;
    }

    /** 原生音质档位 → 展示名的映射项 */
    interface INativeQualityTier {
        key: ILx.NativeQuality;
        label: string;
        mfQuality: IMusic.IQualityKey;
    }
}
