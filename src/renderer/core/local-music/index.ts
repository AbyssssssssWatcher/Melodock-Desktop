import localMusicListStore from "./store";
import {
    getUserPreferenceIDB,
    setUserPreferenceIDB,
} from "@/renderer/utils/user-perference";
import AppConfig from "@shared/app-config/renderer";
import { getDownloadedMusicList } from "../downloader/downloaded-sheet";
import { getInternalData } from "@/common/media-util";
import * as Comlink from "comlink";
import musicSheetDB from "../db/music-sheet-db";
import { getGlobalContext } from "@/shared/global-context/renderer";
import { fsUtil } from "@shared/utils/renderer";
import { DownloadEvts, ee } from "@renderer/core/downloader/ee";
import {
    buildMediaCacheUrl,
    isMediaCacheUrl,
    listMediaCacheEntries,
    readMediaCacheAudioMeta,
} from "@shared/media-cache/renderer";
import {
    dropCacheDuplicates,
    parseCacheKeyFromFileName,
    splitCacheKey,
} from "./cache-key";

/**
 * 缓存键解析 / 去重的纯函数统一从 `./cache-key` 取，这里再导出一次，
 * 免得调用方为了一个纯函数去 import 带 Dexie/window 的 `index.ts`。
 */
export { dropCacheDuplicates, parseCacheKeyFromFileName, splitCacheKey };

type ProxyMarkedFunction<T extends (...args: any) => void> = T &
    Comlink.ProxyMarked;

type IMusicItemWithLocalPath = IMusic.IMusicItem & { $$localPath: string };

interface ILocalFileWatcherWorker {
    setupWatcher: (initPaths?: string[], cacheDirs?: string[]) => Promise<void>;
    changeWatchPath: (
        addPaths?: string[],
        rmPaths?: string[],
        cacheDirs?: string[],
    ) => Promise<void>;
    onAdd: (
        cb: ProxyMarkedFunction<
            (musicItems: Array<IMusicItemWithLocalPath>) => Promise<void>
        >
    ) => void;
    onRemove: (
        cb: ProxyMarkedFunction<(filePaths: string[]) => Promise<void>>
    ) => void;
}

let localFileWatcherWorker: ILocalFileWatcherWorker;
/** Downloaded 事件监听只注册一次，避免 setupLocalMusic 被重复调用时叠加刷新。 */
let downloadedEvtBound = false;
/** `cache.dir` 配置监听只注册一次。 */
let cacheDirEvtBound = false;
/** 当前已纳入监听 / 视为「缓存目录」的路径（配置变更时用来算增删）。 */
let watchedCacheDir = "";

function isSubDir(parent: string, target: string) {
    const relative = window.path.relative(parent, target);
    return (
        relative && !relative.startsWith("..") && !window.path.isAbsolute(relative)
    );
}

/**
 * 当前缓存目录。
 *
 * 用户可在设置里改 `cache.dir`，此时**必须跟随配置**：老实现把它硬编码成
 * `userData/media-cache`，用户把缓存挪到 `F:\Music\cache` 后就再也扫不到。
 *
 * @param configured 配置值（不传则实时读配置）
 * @returns 绝对路径
 */
function resolveCacheDir(configured?: string): string {
    const raw = String(
        configured ?? AppConfig.getConfig("cache.dir") ?? "",
    ).trim();
    if (raw) {
        return window.path.normalize(raw);
    }
    return window.path.normalize(
        window.path.join(getGlobalContext().appPath.userData, "media-cache"),
    );
}

/**
 * 需要交给扫描 worker 的「缓存目录」列表。
 *
 * 缓存文件已从私有 `.mdc` 改成通用容器（`.mp3` / `.flac` …），扫描器不能再靠
 * 扩展名区分，必须知道哪些目录是缓存目录。除当前 `cache.dir` 外还带上旧默认目录：
 * 用户切换过缓存目录时，旧目录里的历史缓存也要能正确识别成缓存条目。
 *
 * @param configured 可选的配置值（不传则实时读配置）
 * @returns 去重后的绝对路径列表
 */
function resolveCacheDirs(configured?: string): string[] {
    const current = resolveCacheDir(configured);
    let legacy = "";
    try {
        legacy = window.path.normalize(
            window.path.join(getGlobalContext().appPath.userData, "media-cache"),
        );
    } catch {
        legacy = "";
    }
    return [...new Set([current, legacy].filter(Boolean))];
}

/**
 * 自动把「下载目录」和「媒体缓存目录」纳入本地音乐监听范围。
 *
 * 播种标记用 `autoWatchDirsSeededV2`：老用户上一版只会播种 `userData/media-cache`，
 * 换了 `cache.dir` 之后必须重新播一次，所以换 key 而不是复用旧标记
 * （复用旧标记等于对老用户永久失效）。
 *
 * 一次播种同时加入**当前 `cache.dir`** 与**旧默认目录**：用户切换过缓存目录时，
 * 旧目录里的历史缓存不该凭空从列表里消失。
 */
async function seedAutoWatchDirs() {
    if (await getUserPreferenceIDB("autoWatchDirsSeededV2")) {
        return;
    }
    try {
        const ctx = getGlobalContext();
        const downloadDir =
            AppConfig.getConfig("download.path") || ctx.appPath.downloads;
        const cacheDir = resolveCacheDir();
        const legacyCacheDir = window.path.normalize(
            window.path.join(ctx.appPath.userData, "media-cache"),
        );
        const autoDirs = [
            ...new Set([downloadDir, cacheDir, legacyCacheDir].filter(Boolean)),
        ];

        const allDirs = await getUserPreferenceIDB("localWatchDir");
        const checked = await getUserPreferenceIDB("localWatchDirChecked");
        await setUserPreferenceIDB("localWatchDir", [
            ...new Set([...(allDirs ?? []), ...autoDirs]),
        ]);
        await setUserPreferenceIDB("localWatchDirChecked", [
            ...new Set([...(checked ?? []), ...autoDirs]),
        ]);
        await setUserPreferenceIDB("autoWatchDirsSeededV2", true);
        // 兼容旧标记：其它地方若读到它，不该以为「还没播种过」再播一次
        await setUserPreferenceIDB("autoWatchDirsSeeded", true);
    } catch {
        // 目录识别失败不影响本地音乐主流程
    }
}

/**
 * 下载列表里「有落盘文件」的歌曲主键集合（`${platform}:${songId}`）。
 *
 * 只收带 `downloadData.path` 的：列表里可能存在下载记录残留（文件已被用户删掉），
 * 那种情况不该把缓存歌曲也一起藏起来。
 *
 * 放在 `index.ts` 而不是 `cache-key.ts`：它要读下载列表（Store + 内部数据），
 * 只有渲染进程里可用，纯函数模块不能沾这些。
 *
 * @returns 主键集合（读取失败时为空集合，等价于「不做任何去重」）
 */
function getDownloadedPlatformKeys(): Set<string> {
    const keys = new Set<string>();
    let downloaded: IMusic.IMusicItem[] = [];
    try {
        downloaded = (getDownloadedMusicList() ?? []).filter(Boolean);
    } catch {
        return keys;
    }
    for (const item of downloaded) {
        if (!item?.platform || !item?.id) {
            continue;
        }
        const data = getInternalData<IMusic.IMusicItemInternalData>(
            item,
            "downloadData",
        );
        if (data?.path) {
            keys.add(`${item.platform}:${item.id}`);
        }
    }
    return keys;
}

/**
 * 本地音乐列表的完整补全流水线（顺序不可调）。
 *
 * 1. `enrichCacheMusicItems`：只对 `.mdc` 生效，补标签/封面并改写播放地址；
 * 2. `enrichWithDownloadedMeta`：只对下载文件生效，按精确路径补元数据；
 * 3. `dropCacheDuplicates`：**必须最后跑** —— 它依赖前两步写入的 `$$cacheKey`。
 *
 * @param items 扫描出来的条目
 * @returns 可直接进 store 的条目
 */
async function enrichLocalMusicItems(
    items: IMusicItemWithLocalPath[],
): Promise<IMusicItemWithLocalPath[]> {
    const enriched = enrichWithDownloadedMeta(await enrichCacheMusicItems(items));
    return dropCacheDuplicates(enriched, getDownloadedPlatformKeys());
}

/**
 * 播放记录里的歌曲元数据快照（最近一条）。
 *
 * 歌曲库（`musicStore`）里可能没有这首歌（例如只播过、没进过任何歌单），
 * 缓存文件又是纯音频流、没有 ID3 标签 —— 这时唯一能拿到真实歌名/歌手的
 * 就是埋点表：写入事件时存了 `title`/`artist`/`album`/`artwork` 快照。
 *
 * 早先这里只返回 `artwork`，导致「只缓存没进歌单」的歌在本地音乐里
 * 显示成文件名 + 「未知作者」。现在把整条快照带回去做元数据兜底。
 *
 * 选「最近一条**带完整信息**的事件」：优先取有 title 的，其次 artwork；
 * 这样历史事件字段残缺时也不会把空快照当成有效值。
 *
 * @param platform 平台
 * @param songId 歌曲 id
 * @returns 元数据快照；没有任何可用事件时 undefined
 */
interface IPlayMetaSnapshot {
    title?: string;
    artist?: string;
    album?: string;
    artwork?: string;
}

async function getPlayMetaFromPlayEvents(
    platform: string,
    songId: string,
): Promise<IPlayMetaSnapshot | undefined> {
    try {
        // 索引 `[platform+musicId]`（见 migrations/v3），精确命中这一首的全部事件
        const events = await musicSheetDB.playEvents
            .where("[platform+musicId]")
            .equals([platform, songId])
            .toArray();
        let latest: IEcho.IPlayEvent | undefined;
        for (const event of events) {
            if (!event) {
                continue;
            }
            // 至少要有一个能用的展示字段，纯空壳事件不算
            if (!event.title && !event.artist && !event.artwork) {
                continue;
            }
            if (!latest || event.startedAt > latest.startedAt) {
                latest = event;
            }
        }
        if (!latest) {
            return undefined;
        }
        return {
            title: latest.title?.trim() || undefined,
            artist: latest.artist?.trim() || undefined,
            album: latest.album?.trim() || undefined,
            artwork: latest.artwork || undefined,
        };
    } catch {
        return undefined;
    }
}

/**
 * 限制并发地映射一个数组。
 *
 * 首次扫描可能一次性冒出上百个缓存文件，每个都要开文件流解析标签。
 * 无节制地 `Promise.all` 会瞬间拉起上百个并发 IPC + 文件句柄，
 * 在机械硬盘上足以让主界面卡住几百毫秒。这里给个很小的并发窗口即可。
 *
 * @param items 待处理数组
 * @param limit 并发上限
 * @param worker 单项处理函数
 * @returns 与入参同序的结果数组
 */
async function mapWithConcurrency<T, R>(
    items: T[],
    limit: number,
    worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    const results: R[] = new Array(items.length);
    const size = Math.max(1, Math.min(limit, items.length));
    let cursor = 0;
    const run = async (): Promise<void> => {
        while (cursor < items.length) {
            const index = cursor;
            cursor += 1;
            results[index] = await worker(items[index], index);
        }
    };
    await Promise.all(Array.from({ length: size }, () => run()));
    return results;
}

/**
 * 给播放缓存文件（`.mdc`）补全元数据，并改写成可播放的自定义协议地址。
 *
 * 缓存文件本身不带歌名/歌手（`index.json` 里只有 `file/size/at`，实测内嵌封面 0/24），
 * 所以信息分三层取：
 * 1. 跳过 16 字节魔数解析音频标签（歌名/歌手/时长，实测 24/24 能解出）；
 * 2. `index.json` 的 `format.duration` 兜时长；
 * 3. 用缓存键里的 `platform` + `songId` 反查歌曲库/播放记录补封面与专辑。
 *
 * 已经改写过（带 `$$cacheKey` 且 `url` 是缓存协议地址）的条目直接跳过：
 * 每加一首歌都会重跑整表，逐条走 IPC 会把启动拖成秒级。
 *
 * **沿用旧条目原样返回**：既不是缓存文件、也不是孤儿解析失败时，不做任何改动。
 *
 * @param items 本地扫描条目
 * @returns 补全后的条目（顺序、数量与入参一致）
 */
async function enrichCacheMusicItems(
    items: IMusicItemWithLocalPath[],
): Promise<IMusicItemWithLocalPath[]> {
    const targets = (items ?? []).filter(
        (item) =>
            item?.["$$cacheFile"] === true &&
            item.$$localPath &&
            !(item["$$cacheKey"] && isMediaCacheUrl(item.url)),
    );
    if (targets.length === 0) {
        return items;
    }

    // 文件名 → 索引条目（索引里的 key 是权威值，文件名只是它的转义产物）
    const entryByFile = new Map<string, Awaited<ReturnType<typeof listMediaCacheEntries>>[number]>();
    try {
        for (const entry of await listMediaCacheEntries()) {
            if (entry?.file) {
                entryByFile.set(entry.file, entry);
            }
        }
    } catch {
        // 索引不可用（IPC 未注册 / 文件损坏）时全靠文件名兜底
    }

    const enrichedItems = await mapWithConcurrency(
        targets,
        4,
        async (item) => {
            const filePath = item.$$localPath;
            let fileName = "";
            try {
                fileName = window.path.basename(filePath);
            } catch {
                return item;
            }
            const entry = entryByFile.get(fileName);
            // 孤儿文件（index 里没有）才从文件名反解，解不出的保持原样（不播）
            const key = entry?.key ?? parseCacheKeyFromFileName(fileName);
            if (!key) {
                return item;
            }
            const ids = splitCacheKey(key);
            const [audioMeta, libraryItem, playMeta] = await Promise.all([
                readMediaCacheAudioMeta(filePath),
                ids.length === 2
                    ? musicSheetDB.musicStore.get([ids[0], ids[1]]).catch(() => undefined)
                    : Promise.resolve(undefined),
                ids.length === 2
                    ? getPlayMetaFromPlayEvents(ids[0], ids[1])
                    : Promise.resolve(undefined),
            ]);

            // 兜底链：内嵌/旁车标签 > 歌曲库 > 播放事件快照。新格式缓存会在落盘时写旁车，
            // 因此歌名/歌手/专辑/封面通常第一层就能拿到；旧 `.mdc` 与孤儿文件再走后面两层。
            const artwork = audioMeta?.artwork ?? libraryItem?.artwork ?? playMeta?.artwork;

            const next: IMusicItemWithLocalPath = {
                ...item,
                // 播放地址必须是自定义协议：主进程会跳过 16 字节魔数、支持 Range
                url: buildMediaCacheUrl(key),
                "$$cacheKey": key,
            };

            const title = audioMeta?.title ?? libraryItem?.title ?? playMeta?.title;
            if (title) {
                next.title = title;
            }
            const artist = audioMeta?.artist ?? libraryItem?.artist ?? playMeta?.artist;
            if (artist) {
                next.artist = artist;
            }
            const album = audioMeta?.album ?? libraryItem?.album ?? playMeta?.album;
            if (album) {
                next.album = album;
            }
            if (artwork) {
                next.artwork = artwork;
            }
            const duration = audioMeta?.duration
                || entry?.duration
                || libraryItem?.duration
                || 0;
            if (duration > 0) {
                next.duration = duration;
            }
            return next;
        },
    );

    // 按引用回填，保证调用方的数组顺序/对象身份不变
    const patched = new Map<string, IMusicItemWithLocalPath>();
    targets.forEach((item, index) => {
        patched.set(item.$$localPath, enrichedItems[index]);
    });
    return items.map((item) => patched.get(item?.$$localPath) ?? item);
}

/**
 * 用「已下载」记录补全本地扫描出来的元数据。
 *
 * 下载器保存的是纯音频流（没有 ID3 标签），扫描器只能从文件名拿到标题，
 * 作者/专辑/封面/时长全丢。已下载列表里保存的是下载当时的完整 musicItem，
 * 且 `downloadData.path` 就是落盘路径，按路径对齐即可把元数据补回来。
 * 只做精确路径匹配，不做任何文件名猜测；没有精确匹配时原样返回。
 * 文件自带标签时优先用标签（更准），只有"未知/缺失"的字段才回退到下载记录。
 */
function enrichWithDownloadedMeta(
    items: IMusicItemWithLocalPath[],
): IMusicItemWithLocalPath[] {
    let byPath: Map<string, IMusic.IMusicItem>;
    let downloaded: IMusic.IMusicItem[];
    try {
        byPath = new Map();
        downloaded = (getDownloadedMusicList() ?? []).filter(Boolean);
        for (const item of downloaded) {
            const data = getInternalData<IMusic.IMusicItemInternalData>(
                item,
                "downloadData",
            );
            if (data?.path) {
                byPath.set(window.path.normalize(data.path), item);
            }
        }
    } catch {
        return items;
    }
    if (downloaded.length === 0) {
        return items;
    }

    return items.map((item) => {
        // 扫描器拿不到 ID3 标签 / sidecar 时会把文件名当标题，而下载器命名是
        // `${title}-${artist}`。精确路径命中后，把这种「文件名占位」纠正回真实标题；
        // 只做全等比较，不做任何文件名反解或模糊匹配。
        const fileNameTitle = item.$$localPath
            ? window.path.parse(item.$$localPath).name
            : undefined;
        const meta = byPath.get(window.path.normalize(item.$$localPath));
        if (!meta) {
            return item;
        }
        return {
            ...item,
            title:
                !item.title ||
                item.title === "未知作者" ||
                (fileNameTitle !== undefined && item.title === fileNameTitle)
                    ? (meta.title ?? item.title)
                    : item.title,
            artist:
                !item.artist || item.artist === "未知作者"
                    ? meta.artist ?? item.artist
                    : item.artist,
            album:
                !item.album || item.album === "未知专辑"
                    ? meta.album ?? item.album
                    : item.album,
            artwork: item.artwork ?? meta.artwork,
            duration: item.duration || meta.duration || 0,
            rawLrc: item.rawLrc ?? meta.rawLrc,
        };
    });
}

/**
 * 启动时清掉「文件已经不在磁盘」的死行。
 *
 * ## 为什么需要
 * 本地音乐表只靠 chokidar 的 `onRemove` 增量维护；应用没开着的时候文件被删
 * （清理缓存、手动删下载、移动目录），数据库里就会留下永远播不了的死行
 * （实测 57 条里 48 条的 `.mdc` 已经不在了）。点它们只会走到
 * 「本地取址成功 → audio 加载失败」→ 按 `playError=skip` 连跳。
 *
 * ## 判据
 * - 普通文件 / 已下载文件：`fsUtil.isFile($$localPath)`；
 * - 播放缓存文件（`$$cacheFile`）：磁盘存在性同上，**再查一次缓存索引键**
 *   ——它们的播放地址是 `melodock-cache://<key>`，索引里没有这个键就播不了。
 *
 * ## 调用时机
 * **只在启动时跑一次**（`setupLocalMusic` 开头）。不在每次扫描时跑：
 * 扫描/下载与索引落盘有先后差，按索引判会误删刚下好的条目；启动时状态已稳定。
 *
 * @param items 数据库里的本地音乐
 * @returns 仍然有效的条目（顺序保持）
 */
async function pruneMissingLocalMusic(
    items: IMusicItemWithLocalPath[],
): Promise<IMusicItemWithLocalPath[]> {
    if (!Array.isArray(items) || items.length === 0) {
        return items ?? [];
    }

    /** 缓存索引键（`index.json` 只回答「登记过没有」，不 stat 文件） */
    const cacheKeys = new Set<string>();
    /** 文件名 → 索引键（索引里的 key 是权威值，文件名只是它的转义产物） */
    const keyByFile = new Map<string, string>();
    try {
        for (const entry of await listMediaCacheEntries()) {
            if (!entry) {
                continue;
            }
            if (entry.key) {
                cacheKeys.add(entry.key);
            }
            if (entry.file && entry.key) {
                keyByFile.set(entry.file, entry.key);
            }
        }
    } catch {
        // 索引不可用：只按磁盘存在性判（宁多留，不误删）
    }

    const alive = await mapWithConcurrency(items, 4, async (item) => {
        const filePath = String(item?.$$localPath ?? "").trim();
        if (!filePath) {
            return false;
        }
        try {
            if (!(await fsUtil.isFile(filePath))) {
                // 死行的直接判据：文件已不在磁盘
                return false;
            }
            if (item?.["$$cacheFile"] !== true) {
                return true;
            }
            let key =
                typeof item["$$cacheKey"] === "string" ? item["$$cacheKey"] : "";
            if (!key) {
                const fileName = window.path.basename(filePath);
                key =
                    keyByFile.get(fileName) ??
                    parseCacheKeyFromFileName(fileName) ??
                    "";
            }
            // 索引整张为空时不据此删行：可能是 IPC 还没就绪，留给下次启动
            return !key || cacheKeys.size === 0 || cacheKeys.has(key);
        } catch {
            // 校验本身出错时**保留**：宁可留下死行，也不能因一次 IPC 抖动清空曲库
            return true;
        }
    });

    const missing = items.filter((_, index) => !alive[index]);
    if (missing.length > 0) {
        try {
            await musicSheetDB.localMusicStore.bulkDelete(
                missing.map((item) => [item.platform, item.id] as [string, string]),
            );
        } catch {
            // 删除失败不影响本次展示：下次启动会再试一遍
        }
    }
    return items.filter((_, index) => alive[index]);
}

async function setupLocalMusic() {
    await seedAutoWatchDirs();
    // chokidar 的 add 事件在音频文件刚创建时就会触发，那时下载记录尚未写入；
    // 下载完成后 Downloaded 事件会再按精确路径刷新一次元数据。只注册一次。
    if (!downloadedEvtBound) {
        downloadedEvtBound = true;
        ee.on(DownloadEvts.Downloaded, () => {
            void refreshLocalMusicMeta();
        });
    }
    // 用户在设置里改 `cache.dir` 时要立刻跟着改监听目录，否则新缓存播不起来
    if (!cacheDirEvtBound) {
        cacheDirEvtBound = true;
        watchedCacheDir = resolveCacheDir();
        AppConfig.onConfigUpdate((patch) => {
            if (!patch || !("cache.dir" in patch)) {
                return;
            }
            void applyCacheDirChange(String(patch["cache.dir"] ?? ""));
        });
    }
    try {
        const localWatchDir =
            (await getUserPreferenceIDB("localWatchDirChecked")) ?? [];


        const localFileWatcherWorkerPath =
            getGlobalContext().workersPath.localFileWatcher;
        if (localFileWatcherWorkerPath) {
            const worker = new Worker(localFileWatcherWorkerPath);
            localFileWatcherWorker = Comlink.wrap(worker);
            await localFileWatcherWorker.setupWatcher(localWatchDir, resolveCacheDirs());
        }

        const allMusic = await musicSheetDB.localMusicStore.toArray();
        // 启动时先按磁盘实况清一次死行（之后的增量交给 watcher 的 onAdd / onRemove）
        const aliveMusic = await pruneMissingLocalMusic(allMusic);
        // 顺序固定：补缓存条目（.mdc 专属）→ 补下载记录 → 缓存/下载重复去重
        localMusicListStore.setValue(await enrichLocalMusicItems(aliveMusic));
        localFileWatcherWorker.onAdd(
            Comlink.proxy(async (musicItems: IMusicItemWithLocalPath[]) => {
                /**
                 * 补全放在事务**之前**：`enrichCacheMusicItems` 里要 `await` IPC，
                 * 而 Dexie 的读写事务一旦有外部异步等待就会「过早提交」。
                 */
                const enriched = await enrichLocalMusicItems(musicItems);
                await musicSheetDB.transaction(
                    "rw",
                    musicSheetDB.localMusicStore,
                    async () => {
                        await musicSheetDB.localMusicStore.bulkPut(enriched);
                    },
                );
                const allMusic = await musicSheetDB.localMusicStore.toArray();
                localMusicListStore.setValue(await enrichLocalMusicItems(allMusic));
            }),
        );

        localFileWatcherWorker.onRemove(
            Comlink.proxy(async (filePaths: string[]) => {
                await musicSheetDB.transaction(
                    "rw",
                    musicSheetDB.localMusicStore,
                    async () => {
                        const tobeDeletedFilePaths = new Set(filePaths);
                        const cachedLocalMusic = localMusicListStore.getValue();
                        const tobeDeletedPrimaryKeys: any[] = [];
                        const newCachedLocalMusic: IMusicItemWithLocalPath[] = [];
                        cachedLocalMusic.forEach((it) => {
                            if (tobeDeletedFilePaths.has(it.$$localPath)) {
                                tobeDeletedPrimaryKeys.push([it.platform, it.id]);
                            } else {
                                newCachedLocalMusic.push(it);
                            }
                        });
                        await musicSheetDB.localMusicStore.bulkDelete(
                            tobeDeletedPrimaryKeys,
                        );
                        localMusicListStore.setValue(newCachedLocalMusic);
                    },
                );
            }),
        );
    } catch {
    }
}

async function changeWatchPath(logs: Map<string, "add" | "delete">) {
    // 对所有的要删除的路径
    const tobeDeletedPaths: string[] = [];
    const tobeAddedPaths: string[] = [];
    logs.forEach((action, dirPath) => {
        if (action === "delete") {
            tobeDeletedPaths.push(dirPath);
        } else {
            tobeAddedPaths.push(dirPath);
        }
    });

    // 删除所有子路径的
    if (tobeDeletedPaths.length) {
        await musicSheetDB.transaction(
            "rw",
            musicSheetDB.localMusicStore,
            async () => {
                const localFiles = localMusicListStore.getValue();
                const tobeDeletedItems = localFiles
                    .filter((it) =>
                        tobeDeletedPaths.some((deletePath) =>
                            isSubDir(deletePath, it.$$localPath),
                        ),
                    )
                    .map((it) => [it.platform, it.id]);
                await musicSheetDB.localMusicStore.bulkDelete(tobeDeletedItems);
            },
        );

        localMusicListStore.setValue(await musicSheetDB.localMusicStore.toArray());
    }
    // 通知
    localFileWatcherWorker.changeWatchPath(tobeAddedPaths, tobeDeletedPaths);
}

// async function syncLocalMusic() {
//   ipcRendererSend("sync-local-music");
// }

/**
 * `cache.dir` 变更后把监听目录切到新缓存目录。
 *
 * 只动监听范围与用户偏好，**不动数据库**：旧目录里的文件还在磁盘上，
 * 用户切回去应该还能看到。要清理应该走设置里的「清空缓存」，那是显式操作。
 *
 * @param nextConfigured 新的 `cache.dir` 配置值（空串 = 回到默认目录）
 */
async function applyCacheDirChange(nextConfigured: string) {
    const nextDir = resolveCacheDir(nextConfigured);
    const prevDir = watchedCacheDir;
    if (nextDir === prevDir) {
        return;
    }
    watchedCacheDir = nextDir;
    try {
        const allDirs = (await getUserPreferenceIDB("localWatchDir")) ?? [];
        const checked = (await getUserPreferenceIDB("localWatchDirChecked")) ?? [];
        const dropPrev = (dirs: string[]) =>
            dirs.filter((dir) => dir !== prevDir);
        await setUserPreferenceIDB("localWatchDir", [
            ...new Set([...dropPrev(allDirs), nextDir]),
        ]);
        await setUserPreferenceIDB("localWatchDirChecked", [
            ...new Set([...dropPrev(checked), nextDir]),
        ]);
    } catch {
        // 偏好写入失败不影响本次监听切换
    }
    try {
        await localFileWatcherWorker?.changeWatchPath(
            [nextDir],
            prevDir ? [prevDir] : [],
            resolveCacheDirs(nextConfigured),
        );
    } catch {
        // worker 还没起来时下一轮 setupWatcher 会用最新偏好一次到位
    }
}

/**
 * 下载列表就绪后（或每次下载完成后）重新补全一次已缓存的本地音乐元数据。
 *
 * bootstrap 里 setupLocalMusic 先于 Downloader.setupDownloader 执行，
 * 启动时那一轮拿不到下载记录；这里补一次，运行期由 Downloaded 事件触发。
 */
export async function refreshLocalMusicMeta() {
    try {
        const allMusic = await musicSheetDB.localMusicStore.toArray();
        // 这里也要跑去重：下载刚完成时缓存那条必须立刻从列表里消失
        const enriched = await enrichLocalMusicItems(allMusic);
        await musicSheetDB.transaction(
            "rw",
            musicSheetDB.localMusicStore,
            async () => {
                await musicSheetDB.localMusicStore.bulkPut(enriched);
            },
        );
        localMusicListStore.setValue(enriched);
    } catch {
        // 补全失败不影响播放
    }
}

export default {
    setupLocalMusic,
    refreshLocalMusicMeta,
    // syncLocalMusic,
    changeWatchPath,
};
