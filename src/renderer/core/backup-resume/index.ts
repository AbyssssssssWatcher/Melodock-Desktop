import MusicSheet from "../music-sheet";
import { restoreExtraTables, type IBackupPayload } from "../db/backup-whitelist";

/**
 * 恢复备份（**向后兼容**：既能恢复 v3 的新备份，也能恢复老版只有 `musicSheets` 的文件）
 *
 * @param data 备份 JSON 字符串或对象
 * @param overwrite 是否覆写歌单（`backup.resumeBehavior`）
 */
async function resume(data: string | Record<string, any>, overwrite?: boolean) {
    const dataObj: IBackupPayload = typeof data === "string" ? JSON.parse(data) : data;

    const currentSheets = MusicSheet.frontend.getAllSheets();
    const allSheets: IMusic.IMusicSheetItem[] = dataObj.musicSheets ?? [];

    let importedDefaultSheet: IMusic.IMusicSheetItem | undefined;
    for (const sheet of allSheets) {
        if (overwrite && sheet.id === MusicSheet.defaultSheet.id) {
            importedDefaultSheet = sheet;
            continue;
        }
        const newSheet = await MusicSheet.frontend.addSheet(sheet.title);
        await MusicSheet.frontend.addMusicToSheet(sheet.musicList ?? [], newSheet.id);
    }
    if (overwrite) {
        for (const sheet of currentSheets) {
            if (sheet.id === MusicSheet.defaultSheet.id) {
                if (importedDefaultSheet) {
                    await MusicSheet.frontend.clearSheet(MusicSheet.defaultSheet.id);
                    await MusicSheet.frontend.addMusicToFavorite(
                        importedDefaultSheet.musicList ?? [],
                    );
                }
            }
            await MusicSheet.frontend.removeSheet(sheet.id);
        }
    }

    // v3 新增数据段（播放/推荐/账号/AI）。老备份没有这些字段，restoreExtraTables 会全部跳过。
    return restoreExtraTables(dataObj);
}

const BackupResume = {
    resume,
};
export default BackupResume;
