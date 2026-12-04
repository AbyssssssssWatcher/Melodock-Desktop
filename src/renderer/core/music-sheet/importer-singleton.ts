/**
 * @file renderer/core/music-sheet/importer-singleton.ts
 * @description
 * 导入服务的**生产装配**（唯一 import 写库层的地方）。
 *
 * `importer.ts` 是纯实现（依赖注入，Node 可测）；本文件把它们接上真实实现。
 * 单测**只 import `importer.ts`**，不 import 本文件 —— 否则会把 Dexie 拉进 Node。
 *
 * ## ⚠️ 只许走 `frontend` 包装层，不许直接调 `backend`
 * `backend/*` 的函数只改它自己的内存数组（`backend.getAllSheets()`），
 * **不会**通知 `musicSheetsStore`。而左侧侧边栏（收藏 / 订阅分组）订阅的是
 * `frontend` 层的内存 store（`useAllSheets()` → `musicSheetsStore`）。
 *
 * 历史故障（用户实测）：「导入成功后左侧侧边栏看不到，重启后才有」——
 * 因为本文件原先直接 import `./backend`，库确实写进去了，但 store 没被 `setValue`，
 * 侧栏组件不重渲染，直到下次启动 `setupMusicSheets()` 重新灌一次才冒出来。
 *
 * `frontend` 的每个写入函数内部都是「`backend.xxx()` → `musicSheetsStore.setValue(...)`
 * → `refetchSheetDetail(...)`」三连（见 `frontend/index.old.ts`），
 * 所以改走它就能保证「写完立刻刷新侧栏」。
 *
 * ⚠️ 解析与短链展开都走 `@shared/platform-adapter/renderer`（IPC），
 * **不在渲染进程直接 import 主进程侧的 platform-adapter 模块**：请求必须过主进程的代理与 header 处理。
 */
import PlatformAdapter from "@shared/platform-adapter/renderer";
import {
    addSheet,
    querySheetsByType,
    replaceSheetMusicList,
    updateSheet,
    updateSyncState,
    upsertSubscribedSheet,
} from "./frontend";
import type { ISheetSyncStatePatch } from "./backend/write-service";
import { createImporter, type IImporter, type IImporterBackend } from "./importer";

/** 生产写库端口（全部经 `frontend` 包装层，写库即刷新 `musicSheetsStore`） */
export const backendImporterPort: IImporterBackend = {
    /**
     * 现有订阅歌单。
     *
     * 走 `frontend.querySheetsByType`（`frontend/index.old.ts:490`，直接透传 `backend` 的
     * 同步内存查询），仅用于「重复导入」判定，本身不写库、不涉及刷新。
     */
    listSubscribedSheets: () => querySheetsByType("subscribed"),

    /**
     * 创建/更新订阅歌单。
     *
     * `frontend.upsertSubscribedSheet`（`frontend/index.old.ts:424-431`）内部：
     * `backend.upsertSubscribedSheet` → `musicSheetsStore.setValue(backend.getAllSheets())`（:428）
     * → `refetchSheetDetail(result.sheetId)`（:429）。返回结构与端口约定一致。
     */
    upsertSubscribedSheet: async (input) => {
        const result = await upsertSubscribedSheet({
            sourceUrl: input.sourceUrl,
            sourcePlatform: input.sourcePlatform as OnlinePlatform,
            sourceListId: input.sourceListId,
            title: input.title,
            cover: input.cover,
            description: input.description,
            songCount: input.songCount,
            musicList: input.musicList,
            // 导入是用户显式动作：远端确实为空时才允许落空歌单
            allowEmpty: true,
        });
        return { sheetId: result.sheetId, created: result.created };
    },

    /**
     * 创建普通本地歌单（收藏 / 快照落点）。
     *
     * 没有「一步建好带封面带歌的歌单」的接口，只能三步组合，**顺序不能改**：
     * 1. `frontend.addSheet(title)`：`backend.addSheet` → `setValue`（`frontend/index.old.ts:42`）
     *    —— 只接收歌单名，所以必须先建、拿到 id；
     * 2. `frontend.updateSheet(id, {artwork, description})`：→ `setValue`（:59）；
     * 3. `frontend.replaceSheetMusicList(id, musicList, {allowEmpty:true})`：→ `setValue`（:410）。
     *
     * 三步各自都会刷新 store，所以最后一步落地时侧栏已经能看到这张歌单。
     */
    createLocalSheet: async (input) => {
        const sheet = await addSheet(input.title);
        if (!sheet?.id) {
            // `frontend.addSheet` 用 try/catch 吞了异常（返回 undefined），这里必须显式失败，
            // 否则会拿着 undefined.id 往下走，报一个看不懂的 TypeError。
            throw new Error("新建歌单失败");
        }
        if (input.cover !== undefined || input.description !== undefined) {
            await updateSheet(sheet.id, {
                artwork: input.cover,
                description: input.description,
            });
        }
        if (input.musicList.length > 0) {
            await replaceSheetMusicList(sheet.id, input.musicList, { allowEmpty: true });
        }
        return { sheetId: sheet.id };
    },

    /**
     * 只更新同步状态。
     *
     * `frontend.updateSyncState`（`frontend/index.old.ts:463-470`）→ `setValue`（:468），
     * 所以「导入失败」写的红点/失败原因也会立刻反映到侧栏。
     */
    updateSyncState: (sheetId, patch) =>
        updateSyncState(sheetId, patch as unknown as ISheetSyncStatePatch),
};

/** 生产单例 */
export const Importer: IImporter = createImporter({
    resolveUrlLike: (text) => PlatformAdapter.resolveUrlLike(text),
    parseSheetLike: (urlLike) => PlatformAdapter.parseSheet(urlLike),
    backend: backendImporterPort,
});

export default Importer;
export { createImporter } from "./importer";
export type { IImportResult, IImporter, IImporterBackend, IImportOptions } from "./importer";
