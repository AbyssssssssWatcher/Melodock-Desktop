/**
 * @file main/folia/volume-command.ts
 * @description
 * `/melo/command {name:"volume",value}` 的纯解析。
 *
 * 抽成独立纯文件有两个原因：
 * 1. `now-playing.ts` 顶层 import electron，单测进程加载不了它；
 * 2. 音量值的合法性（0..1、有限数字）必须在**唯一一处**裁决，主进程分发与
 *    渲染层应用看到的是同一个口径，不会出现「主进程放行、播放器拒绝」。
 *
 * 量纲与 `HTMLAudioElement.volume`、Folia 的 `clampMediaVolume` 一致：0..1。
 */

/** 宿主音量命令名（F 侧 `melo/bridge.ts` 的联合类型里已有同名项）。 */
export const HOST_VOLUME_COMMAND = "volume" as const;

/**
 * 把一个音量值夹到 0..1。
 *
 * ## 坏值必须忽略，不能当成 0
 *
 * `Number(null)` / `Number(false)` / `Number('')` / `Number('   ')` / `Number([])`
 * 全都是 **0**：若直接 `Number(value)`，一条坏数据会被下发成「静音」命令，
 * 比忽略它更糟。这里只认 `number` 与**非空数字字符串**，口径与 Folia 侧
 * `clampHostVolume`（`src/melo/hostVolume.ts`）逐字对齐 —— 两侧任一处放松
 * 都会让「主进程放行、F 侧拒绝」或反过来。
 *
 * @param value 原始值（HTTP JSON 里可能是数字或数字字符串）
 * @returns 夹好的值；不是合法数字时 null（这次命令要被忽略）
 */
export const resolveHostVolume = (value: unknown): number | null => {
    if (typeof value !== "number" && typeof value !== "string") {
        return null;
    }
    if (typeof value === "string" && value.trim() === "") {
        return null;
    }
    const numeric = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(numeric)) {
        return null;
    }
    return Math.min(1, Math.max(0, numeric));
};

/**
 * 解析一次 `/melo/command` 的载荷，判断它是不是一条合法的音量命令。
 *
 * @param payload HTTP body（`{ name, value }`）
 * @returns 要广播给宿主窗口的指令；不是音量命令或值非法时 null
 */
export const resolveVolumeCommand = (
    payload: { name?: unknown; value?: unknown },
): { type: "volume"; value: number } | null => {
    if (String(payload?.name ?? "") !== HOST_VOLUME_COMMAND) {
        return null;
    }
    const value = resolveHostVolume(payload?.value);
    return value === null ? null : { type: "volume", value };
};
