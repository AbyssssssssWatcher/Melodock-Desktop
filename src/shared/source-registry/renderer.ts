/**
 * @file source-registry/renderer.ts
 * @description
 * 渲染进程客户端 + 两个 hook（T06 交付给 T10 音源管理页用）。
 *
 * 渲染进程**不许**直接读脚本目录或 config.json（架构 CS 规则）——
 * 所有文件与元数据操作都在主进程，这里只发 IPC。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { IBatchImportSummary, IInstallResult, ISetupResult } from "./main/index";
import type { IGitHubUpdateOutcome } from "./main/github-update";
import type { IStatSummary } from "../source-routing/rank";

export type {
    IGitHubUpdateOutcome,
    IGitHubFallbackReason,
} from "./main/github-update";

/** preload 桥的结构（与 `preload.ts` 一一对应） */
interface ISourceRegistryBridge {
    getSetupResult(): Promise<ISetupResult | null>;
    getScripts(): Promise<ISource.IScript[]>;
    getSources(): Promise<ISource.IScriptSource[]>;
    getSourceView(mfSources?: ISource.IScriptSource[]): Promise<ISource.IScriptSource[]>;
    resolveByPlatform(platform: string, action?: string): Promise<ISource.IScriptSource[]>;
    installFromLocalFile(filePath: string): Promise<IInstallResult>;
    /** 一次多选多个文件批量导入 */
    installFromFiles(filePaths: string[]): Promise<IBatchImportSummary>;
    /** 从 zip 压缩包导入 */
    installFromZip(zipPath: string): Promise<IBatchImportSummary>;
    /** 从文件夹递归导入（只 .js / .json） */
    installFromFolder(folderPath: string): Promise<IBatchImportSummary>;
    installFromUrl(url: string): Promise<IInstallResult>;
    installFromRawCode(
        code: string,
        origin?: ISource.ScriptOrigin,
        originPath?: string,
    ): Promise<IInstallResult>;
    /** P7：按脚本的更新地址检查并尝试 GitHub 自动更新 */
    updateFromGitHub(scriptId: string): Promise<IGitHubUpdateOutcome>;
    uninstallScript(scriptId: string): Promise<void>;
    setSourceEnabled(sourceId: string, enabled: boolean): Promise<void>;
    setSourceOrder(orderedSourceIds: string[]): Promise<void>;
    setScriptOrder(orderedScriptIds: string[]): Promise<void>;
    /** P3：读平台/平台内源路由 */
    getRouting(): Promise<ISource.ISourceRoutingConfig>;
    /** P3：写路由（主进程立即生效，不需要重启） */
    setRouting(routing: ISource.ISourceRoutingConfig): Promise<ISource.ISourceRoutingConfig>;
    /** P2：读源 / 平台运行统计聚合摘要（key = `source:..@..` / `platform:..`） */
    getSourceStats(): Promise<Record<string, IStatSummary>>;
    /** P2：清空统计（调用前 UI 需二次确认） */
    clearSourceStats(): Promise<void>;
}

/** 桥不存在时的兜底（例如在 lrc/minimode 窗口里打开时） */
const bridge = (): ISourceRegistryBridge => {
    const mod = (window as unknown as Record<string, unknown>)["@shared/source-registry"];
    if (!mod) {
        throw new Error("source-registry 桥未注入（检查 preload 是否引入 @shared/source-registry/preload）");
    }
    return mod as ISourceRegistryBridge;
};

/** 供非 hook 场景（事件回调里）直接调用 */
export const SourceRegistryClient = {
    getSetupResult: () => bridge().getSetupResult(),
    getScripts: () => bridge().getScripts(),
    getSources: () => bridge().getSources(),
    getSourceView: (mfSources: ISource.IScriptSource[] = []) => bridge().getSourceView(mfSources),
    resolveByPlatform: (platform: string, action?: string) => bridge().resolveByPlatform(platform, action),
    installFromLocalFile: (filePath: string) => bridge().installFromLocalFile(filePath),
    installFromFiles: (filePaths: string[]) => bridge().installFromFiles(filePaths),
    installFromZip: (zipPath: string) => bridge().installFromZip(zipPath),
    installFromFolder: (folderPath: string) => bridge().installFromFolder(folderPath),
    installFromUrl: (url: string) => bridge().installFromUrl(url),
    installFromRawCode: (code: string, origin?: ISource.ScriptOrigin, originPath?: string) =>
        bridge().installFromRawCode(code, origin, originPath),
    updateFromGitHub: (scriptId: string) => bridge().updateFromGitHub(scriptId),
    uninstallScript: (scriptId: string) => bridge().uninstallScript(scriptId),
    setSourceEnabled: (sourceId: string, enabled: boolean) => bridge().setSourceEnabled(sourceId, enabled),
    setSourceOrder: (orderedSourceIds: string[]) => bridge().setSourceOrder(orderedSourceIds),
    setScriptOrder: (orderedScriptIds: string[]) => bridge().setScriptOrder(orderedScriptIds),
    getRouting: () => bridge().getRouting(),
    setRouting: (routing: ISource.ISourceRoutingConfig) => bridge().setRouting(routing),
    getSourceStats: () => bridge().getSourceStats(),
    clearSourceStats: () => bridge().clearSourceStats(),
};

/** hook 返回值：数据 + 手动刷新 */
export interface IUseScriptsResult {
    scripts: ISource.IScript[];
    pending: boolean;
    error: string | null;
    /** 重新拉取（导入/卸载/重试后调用） */
    refresh: () => Promise<void>;
}

/** hook 返回值：源列表 */
export interface IUseSourcesResult {
    sources: ISource.IScriptSource[];
    pending: boolean;
    error: string | null;
    refresh: () => Promise<void>;
}

/**
 * 订阅脚本列表。
 *
 * @param mfSources 可选的 MF 插件源（传了就返回「lx + MF」的合并视图）
 */
export function useScripts(mfSources: ISource.IScriptSource[] = []): IUseScriptsResult {
    const [scripts, setScripts] = useState<ISource.IScript[]>([]);
    const [pending, setPending] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const mfRef = useRef(mfSources);
    mfRef.current = mfSources;

    const refresh = useCallback(async () => {
        setPending(true);
        try {
            const list = await SourceRegistryClient.getScripts();
            setScripts(list);
            setError(null);
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setPending(false);
        }
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh]);

    return { scripts, pending, error, refresh };
}

/**
 * 订阅源列表（lx 在前、MF 插件源置底）。
 *
 * @param mfSources MF 插件源（由调用方从 plugin-manager 收集后传入）
 */
export function useAllSources(mfSources: ISource.IScriptSource[] = []): IUseSourcesResult {
    const [sources, setSources] = useState<ISource.IScriptSource[]>([]);
    const [pending, setPending] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const mfRef = useRef(mfSources);
    mfRef.current = mfSources;

    const refresh = useCallback(async () => {
        setPending(true);
        try {
            // 合并放在主进程：保证 T10 与 T16 拿到完全一致的顺序
            const list = await SourceRegistryClient.getSourceView(mfRef.current);
            setSources(list);
            setError(null);
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        } finally {
            setPending(false);
        }
    }, []);

    useEffect(() => {
        void refresh();
    }, [refresh, mfSources.length]);

    return { sources, pending, error, refresh };
}
