/**
 * @file platform-adapter/main/index.ts
 * @description
 * 平台适配层入口（T11/T12 正式版）。
 *
 * 本文件**只做聚合导出**，实现都在：
 * - `./registry.ts`   适配器注册表（`getAdapter` / `listAdapters` / `parseSheetLike` / `searchAllPlatforms`）
 * - `./adapters/wy.ts`、`./adapters/tx.ts`   两家账号平台的实现
 * - `./adapters/qishui.ts`                   汽水实现（luna 免签接口 + SSR 兜底；**不提供播放取址**）
 * - `./normalize.ts`  归一化（`getNormKey`，聚合去重与「不喜欢」黑名单共用口径）
 * - `./url-parser.ts` 链接识别
 * - `./errors.ts`     错误归一（区分「链接无效」与「接口挂了」）
 *
 * 上层（T14 导入歌单 / T15 订阅同步 / T16 聚合 / T33 文本补源）只 import 这里。
 */

export * from "./types";
export {
    getAdapter,
    listAdapters,
    listImportAdapters,
    registerAdapter,
    resetExtraAdapters,
    requireAdapter,
    parseSheetLike,
    searchAllPlatforms,
} from "./registry";
export { wyAdapter, createWyAdapter, WY_SEARCH_PAGE_SIZE } from "./adapters/wy";
export { txAdapter, createTxAdapter, TX_SEARCH_PAGE_SIZE, TX_SEARCH_TOTAL_CAP } from "./adapters/tx";
export {
    kgAdapter,
    createKgAdapter,
    splitFilename,
    isUnresolvableKgLink,
    KG_SONG_PAGE_SIZE,
    KG_MAX_PAGES,
    KG_COVER_SIZE,
    KG_SHORT_LINK_MESSAGE,
    KG_SONG_LINK_MESSAGE,
} from "./adapters/kg";
export type { IKgAdapterDeps } from "./adapters/kg";
export { kwAdapter, createKwAdapter, KW_PAGE_SIZE, KW_SONG_LINK_MESSAGE } from "./adapters/kw";
export {
    qishuiAdapter,
    createQishuiAdapter,
    buildQishuiCoverUrl,
    extractRouterData,
    extractQishuiTarget,
    isQishuiShortLink,
    secondsFromMilliseconds,
    QISHUI_LUNA_PLAYLIST_URL,
    QISHUI_PAGE_SIZE,
    QISHUI_MAX_PAGES,
    QISHUI_SHORT_LINK_MESSAGE,
} from "./adapters/qishui";
export type { IQishuiAdapterDeps, QishuiFetch } from "./adapters/qishui";
export {
    miguAdapter,
    createMiguAdapter,
    parseMiguLength,
    mapMiguSong,
    extractMiguSongIds,
    pickMiguCover,
    MIGU_SEARCH_URL,
    MIGU_ALBUM_SONG_URL,
    MIGU_SEARCH_PAGE_SIZE,
    MIGU_SEARCH_SWITCH,
    MIGU_REQUEST_TIMEOUT_MS,
    MIGU_ALBUM_CACHE_TTL_MS,
    MIGU_ALBUM_CACHE_MAX,
    MIGU_DURATION_FILL_LIMIT,
    MIGU_ALBUM_FETCH_CONCURRENCY,
    MIGU_DURATION_PAGE_SIZE,
    MIGU_SUCCESS_CODE,
} from "./adapters/migu";
export type {
    IMiguAdapterDeps,
    IMiguSong,
    IMiguSearchResponse,
    IMiguAlbumSong,
    IMiguAlbumSongResponse,
    IMiguSongIds,
} from "./adapters/migu";
export {
    getNormKey,
    isSameSongByNormKey,
    normalizeArtist,
    normalizeBase,
    normalizeTitle,
    splitArtists,
    stripBracketed,
    stripDiacritics,
} from "./normalize";
export {
    expandShortLink,
    resolveUrlLike,
    isShortLink,
    getShortLinkPlatform,
    SHORT_LINK_ERROR_MESSAGE,
    SHORT_LINK_MAX_HOPS,
} from "./short-link";
export type { IExpandShortLinkOptions, ShortLinkFetch } from "./short-link";
export { NOISE_WORDS } from "./normalize";
export { parseSheetLink, parseUrl, extractUrls, getPlatformDisplayName } from "./url-parser";
export type { IParsedSheetLink, SheetLinkKind, ParsedPlatform } from "./url-parser";
export { assertVerdictOk, toAdapterError, platformDisplayName } from "./errors";
