/**
 * 封面取色的 IPC 通道。
 */

import { ipcMain } from "electron";
import { extractCoverColor, type ICoverColor } from "./main";

/** 通道名 */
export const IMAGE_COLOR_CHANNELS = {
    extract: "@shared/image-color/extract",
} as const;

/**
 * 注册取色 handler。
 */
export function setupImageColorIpc(): void {
    ipcMain.removeHandler(IMAGE_COLOR_CHANNELS.extract);
    ipcMain.handle(
        IMAGE_COLOR_CHANNELS.extract,
        async (_event, url: string): Promise<ICoverColor> => extractCoverColor(url),
    );
}
