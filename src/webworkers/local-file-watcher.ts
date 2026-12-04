import * as Comlink from "comlink";
import * as chokidar from "chokidar";
import path from "path";
import CryptoJS from "crypto-js";
import { localPluginName, supportLocalMediaType } from "@/common/constant";
import {
    LEGACY_CACHE_EXT,
    isCacheContainerFileName,
} from "@shared/media-cache/format";
import { parseCacheKeyFromFileName } from "@/renderer/core/local-music/cache-key";
import debounce from "lodash.debounce";
import { parseLocalMusicItem } from "@/common/file-util";
import { setInternalData } from "@/common/media-util";

let watcher: chokidar.FSWatcher;

const addedMusicItems: IMusic.IMusicItem[] = [];
const removedFilePaths: string[] = [];

let _onAdd: (musicItems: IMusic.IMusicItem[]) => void;
let _onRemove: (filePaths: string[]) => void;

/**
 * 缓存文件识别口径（2026-12-02 起）
 *
 * 旧版能靠 `.mdc` 一眼认出缓存；现在缓存是通用容器（`.mp3` / `.flac`…），
 * 和普通音乐长得一样，所以必须叠加三条判据：
 * 1. 扩展名在通用音频容器白名单里；
 * 2. 文件位于「当前缓存目录 / 旧默认缓存目录」之内（目录由渲染进程传入）；
 * 3. 文件名去掉扩展名后能被反解成缓存键（`platform_songId_quality`）。
 *
 * 第 3 条是关键：用户完全可能把 `cache.dir` 指向自己的音乐目录，
 * 只按目录判断会把整个音乐库误标成缓存。旧 `.mdc` 仍然全局直接认（历史兼容）。
 */

/** 当前缓存目录列表（渲染进程在 setupWatcher / changeWatchPath 时注入） */
let cacheDirs: string[] = [];

/**
 * 文件是否位于任一缓存目录内（大小写不敏感，兼容 Windows 反斜杠）。
 *
 * @param fp 文件绝对路径
 * @returns 在缓存目录内返回 true
 */
function isInsideCacheDir(fp: string): boolean {
    const normalized = String(fp ?? "").replace(/\\/g, "/").toLowerCase();
    if (!normalized) {
        return false;
    }
    return cacheDirs.some((dir) => {
        const root = String(dir ?? "").replace(/\\/g, "/").toLowerCase();
        if (!root) {
            return false;
        }
        const prefix = root.endsWith("/") ? root : `${root}/`;
        return normalized.startsWith(prefix);
    });
}

/**
 * 是否是播放缓存文件。
 *
 * @param fp 文件路径
 * @returns 是否缓存文件
 */
function isCacheFile(fp: string): boolean {
    const lower = fp.toLowerCase();
    // 旧 `.mdc` 带私有魔数，不可能与普通音乐撞扩展名，全局直接认
    if (lower.endsWith(LEGACY_CACHE_EXT)) {
        return true;
    }
    if (!isInsideCacheDir(fp) || !isCacheContainerFileName(fp)) {
        return false;
    }
    return parseCacheKeyFromFileName(path.basename(fp)) !== null;
}

/**
 * 把缓存文件构造成一条最小的本地音乐条目。
 *
 * 只填能确定的东西：标题先用文件名（`key` 转义后的样子，不好看但至少能选中），
 * 歌手/专辑给占位。真正的歌名、封面、时长由渲染进程补（它才有 IPC 与歌曲库）。
 *
 * ⚠️ **绝不能写 `downloadData`**：`track-player` 有一条「已下载文件优先」的快速路径，
 * 见到 `downloadData.path` 就直接按 `file://` 播。缓存文件只能走 `melodock-cache://`
 * （主进程会处理旧版魔数偏移、支持 Range），被 file:// 抢走会静默失败。
 *
 * @param fp 文件绝对路径
 * @returns 音乐条目
 */
function buildCacheFileItem(fp: string): IMusic.IMusicItem {
    return {
        // 与 `parseLocalMusicItem` 同口径：以文件路径的 MD5 作 id
        id: CryptoJS.MD5(fp).toString(),
        platform: localPluginName,
        // 通用容器后扩展名不再固定 `.mdc`，去掉任意扩展名再当占位标题
        title: path.basename(fp, path.extname(fp)),
        artist: "未知作者",
        album: "未知专辑",
        duration: 0,
        localPath: fp,
        // 扫描器契约：这两个字段是本地音乐列表定位文件的依据
        $$localPath: fp,
        // 播放地址先留文件路径，渲染进程拿到缓存键后会改写成自定义协议地址
        url: fp,
        $$cacheFile: true,
    };
}

async function setupWatcher(initPaths?: string[], dirsOfCache?: string[]) {
    cacheDirs = Array.isArray(dirsOfCache) ? dirsOfCache.filter(Boolean) : [];
    watcher = chokidar.watch(initPaths ?? [], {
        depth: 10,
        persistent: true,
        ignorePermissionErrors: true,
    });

    watcher.on("add", async (fp, stats) => {
        // stats 有可能缺失（chokidar 未开 alwaysStat 时的平台差异），缺失就按文件处理
        if (stats && !stats.isFile()) {
            return;
        }
        // `.mdc` 独立分支：解析方式、id 口径、播放协议都和普通音频不同
        if (isCacheFile(fp)) {
            addedMusicItems.push(buildCacheFileItem(fp));
            syncAddedMusic();
            return;
        }
        if (supportLocalMediaType.some((postfix) => fp.endsWith(postfix))) {
            const musicItem = await parseLocalMusicItem(fp);
            musicItem.$$localPath = fp;
            setInternalData<IMusic.IMusicItemInternalData>(
                musicItem,
                "downloadData",
                {
                    path: fp,
                    quality: "standard",
                },
            );
            addedMusicItems.push(musicItem);
            syncAddedMusic();
        }
    });

    watcher.on("unlink", (fp) => {
        // 缓存文件也要认，否则在设置里清空缓存后列表还挂着播不了的条目
        if (
            isCacheFile(fp) ||
            supportLocalMediaType.some((postfix) => fp.endsWith(postfix))
        ) {
            removedFilePaths.push(fp);
            syncRemovedFilePaths();
        }
    });
}

const syncAddedMusic = debounce(
    () => {
        const copyOfAddedMusicItems = [...addedMusicItems];
        addedMusicItems.length = 0;
        _onAdd?.(copyOfAddedMusicItems);
    },
    500,
    {
        leading: false,
        trailing: true,
    },
);

const syncRemovedFilePaths = debounce(
    () => {
        const copyOfRemovedFilePaths = [...removedFilePaths];
        removedFilePaths.length = 0;
        _onRemove?.(copyOfRemovedFilePaths);
    },
    500,
    {
        leading: false,
        trailing: true,
    },
);

async function changeWatchPath(addPaths?: string[], rmPaths?: string[], dirsOfCache?: string[]) {
    if (Array.isArray(dirsOfCache)) {
        cacheDirs = dirsOfCache.filter(Boolean);
    }
    console.log(addPaths, rmPaths);
    try {
        if (addPaths?.length) {
            watcher.add(addPaths);
        }
        if (rmPaths?.length) {
            watcher.unwatch(rmPaths);
            /**
       * chokidar的bug: https://github.com/paulmillr/chokidar/issues/1027
       * unwatch之后重新watch不会触发文件更新
       */
            rmPaths.forEach((it) => {
                // @ts-ignore
                const watchedDirEntry = watcher._watched.get(it);
                if (watchedDirEntry) {
                    // 移除所有子节点的监听
                    watchedDirEntry._removeWatcher(
                        path.dirname(it),
                        path.basename(it),
                        true,
                    );
                }
                // watcher._watched.delete(it);
            });
        }
    // console.log("WATCH PATH CHANGED", addPaths, rmPaths, watcher);
    } catch (e) {
        console.log(e);
    }
}

async function onAdd(fn: (musicItems: IMusic.IMusicItem[]) => void) {
    _onAdd = fn;
}

async function onRemove(fn: (filePaths: string[]) => void) {
    _onRemove = fn;
}

Comlink.expose({
    setupWatcher,
    changeWatchPath,
    onAdd,
    onRemove,
});
