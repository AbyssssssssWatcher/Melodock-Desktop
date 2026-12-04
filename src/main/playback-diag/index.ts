/**
 * @file main/playback-diag/index.ts
 * @description
 * 播放诊断日志的**主进程单例装配**（electron 依赖都收敛在这里）。
 *
 * 与既有 `main.log`（electron-log）**完全独立**：这里按天写
 * `userData/logs/playback-YYYY-MM-DD.jsonl`，用于逐事件分析「有时能播、有时播不了」。
 * 本模块任何故障都不影响播放；也不删除 / 破坏 `main.log` 与 `resolve-attribution`。
 */
import { app } from "electron";
import fs from "fs/promises";
import path from "path";
import { randomUUID } from "node:crypto";
import logger from "@shared/logger/main";
import AppConfig from "@shared/app-config/main";
import type { IPlaybackDiagInput, IPlaybackDiagState } from "@shared/playback-diag/channels";
import { formatDateKey, PlaybackDiagWriter } from "./core";

/** 本次应用启动的诊断 sessionId（全生命周期唯一） */
const SESSION_ID = randomUUID();

/** 写盘器单例 */
let writer: PlaybackDiagWriter | null = null;

/** 是否已完成装配 */
let initialized = false;

/**
 * 日志目录：`userData/logs`（与 `main.log` 同目录，但不同文件名前缀）。
 *
 * @returns 绝对路径
 */
export function getPlaybackLogDir(): string {
    return path.resolve(app.getPath("userData"), "logs");
}

/**
 * 计算「当前是否应该写盘」。
 *
 * 配置值三态：
 * - `true` / `false`：用户显式设置，直接采用；
 * - `null` / 未设置：**开发版默认开、打包版默认关**。
 *
 * @returns 是否启用
 */
export function isPlaybackDiagEnabled(): boolean {
    let configured: boolean | null | undefined;
    try {
        configured = AppConfig.getConfig("playback.diagnosticLog");
    } catch {
        configured = undefined;
    }
    if (configured === true) {
        return true;
    }
    if (configured === false) {
        return false;
    }
    // 未显式设置：开发（未打包）默认开
    return !app.isPackaged;
}

/**
 * 装配播放诊断日志。
 *
 * 幂等；应在 `AppConfig.setup()` 之后调用一次。
 */
export function setupPlaybackDiag(): void {
    if (initialized) {
        return;
    }
    initialized = true;

    // 把「未设置」物化成显式布尔值，让设置页开关与实际行为一致：
    // 开发版首次启动写成 true，打包版首次启动写成 false。
    try {
        if (AppConfig.getConfig("playback.diagnosticLog") == null) {
            AppConfig.setConfig({ "playback.diagnosticLog": !app.isPackaged });
        }
    } catch (error) {
        logger.logError("playback-diag", error as Error, { action: "materialize-default" });
    }

    writer = new PlaybackDiagWriter({
        sessionId: SESSION_ID,
        getDir: getPlaybackLogDir,
        isEnabled: isPlaybackDiagEnabled,
        mkdir: async (dir) => {
            await fs.mkdir(dir, { recursive: true });
        },
        appendFile: async (filePath, data) => {
            await fs.appendFile(filePath, data, "utf-8");
        },
        readDir: async (dir) => fs.readdir(dir),
        unlink: async (filePath) => fs.unlink(filePath),
        warn: (message, error) => {
            logger.logError("playback-diag", (error as Error) ?? new Error(message), { message });
        },
        now: () => Date.now(),
    });

    // 启动时清理过期日志（异步、失败静默）
    void writer.prune();

    // 应用退出前尽力把队列写出去
    app.on("will-quit", () => {
        void writer?.dispose();
    });
}

/**
 * 写一条诊断事件（主进程内部直接调用；渲染进程走 IPC）。
 *
 * @param input 事件
 */
export function recordPlaybackDiag(input: IPlaybackDiagInput): void {
    writer?.record(input);
}

/**
 * 取生效状态（设置页 / 渲染层缓存用）。
 *
 * @returns 状态快照
 */
export function getPlaybackDiagState(): IPlaybackDiagState {
    return {
        enabled: isPlaybackDiagEnabled(),
        dir: getPlaybackLogDir(),
        sessionId: SESSION_ID,
        todayFile: path.join(getPlaybackLogDir(), `playback-${formatDateKey(Date.now())}.jsonl`),
    };
}

/**
 * 仅用于单测：重置单例（生产代码不要调用）。
 */
export function __resetPlaybackDiagForTest(): void {
    writer = null;
    initialized = false;
}
