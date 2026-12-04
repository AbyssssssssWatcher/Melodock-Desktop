/**
 * @file source-registry/main/ipc.ts
 * @description
 * `SourceRegistry` 的进程装配层（T06）：electron 依赖 + AppConfig 元数据适配 + IPC 注册。
 *
 * **为什么和 `index.ts` 分开**：`index.ts` 是纯逻辑（可 `npx tsx --test` 直接跑），
 * 一旦 import electron 就只能跑在 Electron 里。与 T07 的 `lx-runtime/main/ipc.ts` 同一套做法。
 *
 * IPC 通道命名沿用项目既有约定：`@shared/<module>/<action>`。
 */

import path from "node:path";
import { app, ipcMain } from "electron";
import AppConfig from "@shared/app-config/main";
import logger from "@shared/logger/main";
import { getLxRuntime, type ILxRuntimeOptions } from "@shared/lx-runtime/main/index";
import {
    SourceRegistry,
    createSourceRegistry,
    type IBatchImportSummary,
    type IInstallResult,
    type ISetupResult,
    type ISourceView,
    type IGitHubUpdateOutcome,
} from "./index";
import { SOURCE_DIR_NAME, SourceStorage } from "./storage";
import type { IRegistryMetaStore, IScriptRuntimeLike } from "./installer";
import { getSourceStatsStore } from "../../source-stats/main/io";
import type { IStatSummary } from "../../source-routing/rank";

/** 通道名（preload 侧必须逐字一致） */
export const SOURCE_REGISTRY_CHANNELS = {
    setupResult: "@shared/source-registry/setup-result",
    getScripts: "@shared/source-registry/get-scripts",
    getSources: "@shared/source-registry/get-sources",
    getSourceView: "@shared/source-registry/get-source-view",
    resolveByPlatform: "@shared/source-registry/resolve-by-platform",
    installFromLocalFile: "@shared/source-registry/install-from-file",
    installFromFiles: "@shared/source-registry/install-from-files",
    installFromZip: "@shared/source-registry/install-from-zip",
    installFromFolder: "@shared/source-registry/install-from-folder",
    installFromUrl: "@shared/source-registry/install-from-url",
    installFromRawCode: "@shared/source-registry/install-from-code",
    updateFromGitHub: "@shared/source-registry/update-from-github",
    uninstallScript: "@shared/source-registry/uninstall-script",
    setSourceEnabled: "@shared/source-registry/set-source-enabled",
    setSourceOrder: "@shared/source-registry/set-source-order",
    setScriptOrder: "@shared/source-registry/set-script-order",
    getRouting: "@shared/source-registry/get-routing",
    setRouting: "@shared/source-registry/set-routing",
    /** P2：读取源 / 平台运行统计聚合摘要 */
    getSourceStats: "@shared/source-registry/get-source-stats",
    /** P2：清空统计（UI 二次确认） */
    clearSourceStats: "@shared/source-registry/clear-source-stats",
} as const;

/**
 * 元数据存储：把 `AppConfig` 的两个私有段包装成注册表要的接口。
 *
 * 只读写 `private.scriptMeta` / `private.sourceMeta`（T04 已在 `app-config.d.ts` 里声明）；
 * 不碰任何其它配置项，避免 `setConfig` 覆盖面过大导致竞态。
 */
const appConfigMetaStore: IRegistryMetaStore = {
    getScriptMeta: () => AppConfig.getConfig("private.scriptMeta") ?? {},
    setScriptMeta: (meta) => AppConfig.setConfig({ "private.scriptMeta": meta }),
    getSourceMeta: () => AppConfig.getConfig("private.sourceMeta") ?? {},
    setSourceMeta: (meta) => AppConfig.setConfig({ "private.sourceMeta": meta }),
};

/**
 * P3：路由配置读写（与上面两个私有段同构）。
 *
 * 读：`private.sourceRouting`（缺省由默认配置补齐）；
 * 写：`setRouting` 里先归一化，再落盘并**立即**推给 LxRuntime（不重启）。
 */
const appConfigRoutingStore = {
    getRouting: () => AppConfig.getConfig("private.sourceRouting") ?? null,
    setRouting: (routing: ISource.ISourceRoutingConfig) =>
        AppConfig.setConfig({ "private.sourceRouting": routing }),
};

let registry: SourceRegistry | null = null;

/**
 * 取（或懒创建）注册表单例。
 *
 * @param options 运行时选项（代理/日志），只在首次创建时生效
 */
export function getSourceRegistry(options?: ILxRuntimeOptions): SourceRegistry {
    if (!registry) {
        const dir = path.join(app.getPath("userData"), SOURCE_DIR_NAME);
        registry = createSourceRegistry({
            storage: new SourceStorage(dir),
            // 复用 T07 的同一个 LxRuntime 单例：IPC 与注册表必须操作同一批实例
            runtime: getLxRuntime(options) as unknown as IScriptRuntimeLike,
            meta: appConfigMetaStore,
            ...appConfigRoutingStore,
            logger: {
                info: (message, extra) => logger.logInfo(`source-registry: ${message}`, extra),
                warn: (message, extra) => logger.logInfo(`source-registry(warn): ${message}`, extra),
                error: (message, extra) => logger.logError(`source-registry: ${message}`, new Error(message), extra),
            },
        });
    }
    return registry;
}

/** 重置单例（仅测试/热重载用） */
export function resetSourceRegistry(): void {
    registry = null;
}

/**
 * 注册全部 IPC handler（幂等：先 `removeHandler`，避免 forge 热重载报重复注册）。
 *
 * @param options 运行时选项
 * @returns 注册表实例
 */
export function setupSourceRegistryIpc(options?: ILxRuntimeOptions): SourceRegistry {
    const instance = getSourceRegistry(options);

    const handle = <TArgs extends unknown[], TResult>(
        channel: string,
        listener: (...args: TArgs) => TResult | Promise<TResult>,
    ): void => {
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, (_event, ...args: unknown[]) => listener(...(args as TArgs)));
    };

    handle<[], ISetupResult | null>(SOURCE_REGISTRY_CHANNELS.setupResult, () => instance.getSetupResult());
    handle<[], ISource.IScript[]>(SOURCE_REGISTRY_CHANNELS.getScripts, () => instance.getAllScripts());
    handle<[], ISource.IScriptSource[]>(SOURCE_REGISTRY_CHANNELS.getSources, () => instance.getAllSources());
    handle<[ISource.IScriptSource[] | undefined], ISource.IScriptSource[]>(
        SOURCE_REGISTRY_CHANNELS.getSourceView,
        // 视图合并统一在主进程做一次，保证 T10 与 T16 拿到的顺序完全一致
        (mfSources) => instance.getSourceView(mfSources ?? []),
    );
    handle<[PlatformKey, string | undefined], ISource.IScriptSource[]>(
        SOURCE_REGISTRY_CHANNELS.resolveByPlatform,
        (platform, action) => instance.resolveByPlatform(platform, action ?? "musicUrl"),
    );
    handle<[string], IInstallResult>(SOURCE_REGISTRY_CHANNELS.installFromLocalFile, (filePath) =>
        instance.installFromLocalFile(filePath),
    );
    handle<[string[]], IBatchImportSummary>(SOURCE_REGISTRY_CHANNELS.installFromFiles, (filePaths) =>
        instance.installFromLocalFiles(Array.isArray(filePaths) ? filePaths : []),
    );
    handle<[string], IBatchImportSummary>(SOURCE_REGISTRY_CHANNELS.installFromZip, (zipPath) =>
        instance.installFromZipFile(zipPath),
    );
    handle<[string], IBatchImportSummary>(SOURCE_REGISTRY_CHANNELS.installFromFolder, (folderPath) =>
        instance.installFromFolder(folderPath),
    );
    handle<[string], IInstallResult>(SOURCE_REGISTRY_CHANNELS.installFromUrl, (url) =>
        instance.installFromUrl(url),
    );
    handle<[string, ISource.ScriptOrigin?, string?], IInstallResult>(
        SOURCE_REGISTRY_CHANNELS.installFromRawCode,
        (code, origin, originPath) => instance.installFromRawCode(code, origin ?? "raw", originPath),
    );
    handle<[string], IGitHubUpdateOutcome>(SOURCE_REGISTRY_CHANNELS.updateFromGitHub, (scriptId) =>
        instance.updateScriptFromGitHub(scriptId),
    );
    handle<[string], void>(SOURCE_REGISTRY_CHANNELS.uninstallScript, (scriptId) =>
        instance.uninstallScript(scriptId),
    );
    handle<[string, boolean], void>(SOURCE_REGISTRY_CHANNELS.setSourceEnabled, (sourceId, enabled) =>
        instance.setSourceEnabled(sourceId, enabled),
    );
    handle<[string[]], void>(SOURCE_REGISTRY_CHANNELS.setSourceOrder, (ids) => instance.setSourceOrder(ids));
    handle<[string[]], void>(SOURCE_REGISTRY_CHANNELS.setScriptOrder, (ids) =>
        instance.setScriptOrder(ids),
    );
    // P3：平台/平台内源路由（读归一化配置；写后立即推给 LxRuntime，不重启）
    handle<[], ISource.ISourceRoutingConfig>(SOURCE_REGISTRY_CHANNELS.getRouting, () =>
        instance.getRouting(),
    );
    handle<[ISource.ISourceRoutingConfig], ISource.ISourceRoutingConfig>(
        SOURCE_REGISTRY_CHANNELS.setRouting,
        (routing) => instance.setRouting(routing),
    );
    // P2：统计读取 / 清空（只读聚合摘要；清空后立即落盘）
    handle<[], Record<string, IStatSummary>>(SOURCE_REGISTRY_CHANNELS.getSourceStats, () =>
        getSourceStatsStore().getSummaries(),
    );
    handle<[], void>(SOURCE_REGISTRY_CHANNELS.clearSourceStats, () => {
        getSourceStatsStore().clear();
    });

    return instance;
}

/**
 * 启动流程入口：注册 IPC + 扫盘加载全部脚本。
 *
 * **必须 `await`**：T10 的音源管理页一打开就要有数据，晚一步会出现「空列表闪一下」。
 *
 * @param options 运行时选项
 * @returns setup 结果（含加载耗时，供启动日志）
 */
export async function bootSourceRegistry(options?: ILxRuntimeOptions): Promise<ISetupResult> {
    const instance = setupSourceRegistryIpc(options);
    return instance.setup();
}

export type { ISourceView };
