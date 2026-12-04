/**
 * 系统字体列表的 IPC 通道。
 */

import { ipcMain } from "electron";
import { listSystemFonts } from "./main";

/** 通道名 */
export const SYSTEM_FONT_CHANNELS = {
    list: "@shared/system-font/list",
} as const;

/**
 * 注册字体列表 handler。
 */
export function setupSystemFontIpc(): void {
    ipcMain.removeHandler(SYSTEM_FONT_CHANNELS.list);
    ipcMain.handle(SYSTEM_FONT_CHANNELS.list, () => listSystemFonts());
}
