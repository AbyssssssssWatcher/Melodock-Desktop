/**
 * @file MusicList/columns/file-info.tsx
 * @description
 * 「文件信息」三列：**本地路径** / **大小 · 格式** / **音质**。
 *
 * 供「已下载」页与「本地音乐」页通过 `MusicList` 的 `extraColumns` 追加，
 * 组件本身不认识这两个页面，换任何列表都能用。
 *
 * ## 取值来源（宁可空着也不猜）
 * | 列 | 来源 | 拿不到时 |
 * | --- | --- | --- |
 * | 本地路径 | `$$.downloadData.path`（已下载）→ `$$localPath` → `localPath` | `-` |
 * | 格式 | 路径扩展名，大写（`flac` → `FLAC`） | `-` |
 * | 大小 | `fsUtil.getFileSize`（preload 里 `fs.stat`，不走新 IPC） | `-` |
 * | 音质 | 下载记录里的 `downloadData.quality` → 缓存键尾部的原生档位 | `-` |
 *
 * ## 为什么音质不直接读条目上的 `downloadData.quality`
 * 本地扫描器（`webworkers/local-file-watcher.ts`）给**每个**扫到的音频文件都写了
 * `downloadData: { path, quality: "standard" }` 作为占位（它没有别的音质信息可写）。
 * 直接读条目字段的结果是：用户自己导入的本地歌曲会被全部标成「高品质」——
 * 那不是「读到音质」，那是把占位值当结论。
 *
 * 所以音质只认**真正来自下载记录**的那一份：按落盘路径与
 * `getDownloadedMusicList()` 对齐（字段同源，只是从记录侧读），
 * 对不上就去看缓存键，再对不上就是 `-`。
 */

import { ColumnDef } from "@tanstack/react-table";
import { useEffect, useState } from "react";

import { MF_QUALITY_ANCHOR, qualityKeys, qualityNativeLabel } from "@/common/constant";
import { getInternalData } from "@/common/media-util";
import { normalizeFileSize } from "@/common/normalize-util";
import {
    getQualityTier,
    QUALITY_TIERS,
    rankOfNativeQuality,
    type IQualityTier,
} from "@/common/quality-meta";
import { fsUtil } from "@shared/utils/renderer";
import QualityBadge from "@/renderer/components/QualityBadge";
import { getDownloadedMusicList } from "@/renderer/core/downloader/downloaded-sheet";
import { CACHE_FILE_POSTFIX } from "@/renderer/core/local-music/cache-key";

import "./file-info.scss";

/** 取不到值时的统一占位 */
const EMPTY_TEXT = "-";

/**
 * 三列的列 id。
 *
 * 统一 `file-` 前缀：`MusicList/index.scss` 里用
 * `th[data-id^="file-"]` 一次性去掉这些列的表头排序箭头。
 */
export const FILE_INFO_COLUMN_IDS = {
    /** 本地路径 */
    localPath: "file-local-path",
    /** 大小 · 格式 */
    sizeFormat: "file-size-format",
    /** 音质 */
    quality: "file-quality",
} as const;

/**
 * 三列宽度（px）。
 *
 * 最小窗口是 1050（侧栏 200 + 内容页左右各 24 的 padding ≈ 802 可用），
 * 原有 5 列已经吃掉 772，三列**不可能**全塞进去，所以这里取偏窄值并把
 * 横向滚动交给容器（见 `MusicList/index.scss` 的
 * `.music-list-container--with-extra-columns`），而不是把路径列压到看不见字。
 */
export const FILE_INFO_COLUMN_WIDTH = {
    localPath: 200,
    sizeFormat: 116,
    quality: 88,
} as const;

/**
 * 归一化路径，用于「本地文件 ↔ 下载记录」对齐。
 *
 * Windows 盘符大小写不敏感、`\` 与 `/` 等价，`window.path.normalize` 只处理后者，
 * 所以再统一转小写。非 Windows 平台理论上可能误合并大小写不同的两个文件，
 * 最坏结果是音质标签取错，不影响播放与文件本身。
 *
 * @param filePath 原始路径
 * @returns 归一化后的比较键（空串表示没有路径）
 */
function normalizePathKey(filePath?: string): string {
    const raw = typeof filePath === "string" ? filePath.trim() : "";
    if (!raw) {
        return "";
    }
    try {
        const normalized = window.path?.normalize?.(raw);
        if (normalized) {
            return normalized.replace(/\\/g, "/").toLowerCase();
        }
    } catch {
        // window.path 不可用（测试环境 / preload 未就绪）时退回手写归一
    }
    return raw.replace(/\\/g, "/").toLowerCase();
}

/**
 * 取一条歌曲对应的本地文件路径。
 *
 * 顺序即语义：已下载文件用下载记录里的落盘路径；本地音乐（含 `.mdc` 播放缓存）
 * 用扫描器写的 `$$localPath`；老数据只有 `localPath`。
 *
 * @param item 歌曲
 * @returns 绝对路径；没有则空串
 */
export function resolveLocalPath(item?: IMusic.IMusicItem): string {
    if (!item) {
        return "";
    }
    const downloadPath = getInternalData<IMusic.IMusicItemInternalData>(
        item,
        "downloadData",
    )?.path;
    if (typeof downloadPath === "string" && downloadPath) {
        return downloadPath;
    }
    const internalPath = item["$$localPath"];
    if (typeof internalPath === "string" && internalPath) {
        return internalPath;
    }
    if (typeof item.localPath === "string" && item.localPath) {
        return item.localPath;
    }
    return "";
}

/**
 * 是否是播放缓存文件（`.mdc`）。
 *
 * 三条依据任一成立即算（前两条是 `$$cacheFile` 标记与缓存协议地址，
 * 第三条兜住「标记被序列化丢掉、但扩展名还是 `.mdc`」的情况 ——
 * `.mdc` 不在 `supportLocalMediaType` 白名单里，正常音频不可能长这样）。
 *
 * @param item 歌曲
 * @returns 是否缓存文件
 */
export function isCacheFileItem(item?: IMusic.IMusicItem): boolean {
    if (!item) {
        return false;
    }
    if (item["$$cacheFile"] === true) {
        return true;
    }
    if (typeof item.url === "string" && item.url.startsWith("melodock-cache:")) {
        return true;
    }
    const filePath = resolveLocalPath(item);
    return Boolean(filePath) && filePath.toLowerCase().endsWith(CACHE_FILE_POSTFIX);
}

/**
 * 从路径取格式（大写扩展名）。
 *
 * 缓存文件的扩展名就是 `.mdc`：它内部是「16 字节魔数 + 原始音频字节」，
 * 真实编码只能读文件头才知道，这里不猜，如实显示 `MDC` 并在单元格里标注「（缓存）」。
 *
 * @param filePath 文件路径
 * @returns 形如 `FLAC` / `MP3` / `MDC`；取不到返回空串
 */
function resolveFormat(filePath: string): string {
    if (!filePath) {
        return "";
    }
    try {
        const ext = window.path?.extname?.(filePath);
        if (ext) {
            return ext.replace(/^\./, "").toUpperCase();
        }
    } catch {
        // 忽略：下面的手写解析等价
    }
    const baseName = filePath.replace(/^.*[\\/]/, "");
    const dotAt = baseName.lastIndexOf(".");
    return dotAt > 0 ? baseName.slice(dotAt + 1).toUpperCase() : "";
}

/**
 * 路径 → 文件字节数。
 *
 * `null` 表示「读不到」（文件被删 / 无权限 / 桥未注册），与「还没读完」区分开：
 * 前者不会再重试，后者由 `fileSizePending` 合并同一次 IO。
 *
 * 缓存是**必须**的：虚拟滚动来回滚、切页、列表刷新都会重新渲染单元格，
 * 没有缓存就是对同一个文件反复 `stat`。
 */
const fileSizeCache = new Map<string, number | null>();
/** 同一路径的并发读取合并成一个 Promise，避免一屏 20 行打出 20 次 stat */
const fileSizePending = new Map<string, Promise<number | null>>();

/**
 * 读取文件大小（带缓存）。
 *
 * @param filePath 绝对路径
 * @returns 字节数；读不到为 `null`
 */
function readFileSize(filePath: string): Promise<number | null> {
    const cached = fileSizeCache.get(filePath);
    if (cached !== undefined) {
        return Promise.resolve(cached);
    }
    const pending = fileSizePending.get(filePath);
    if (pending) {
        return pending;
    }

    const task = (async (): Promise<number | null> => {
        let size: number | null = null;
        try {
            /**
             * `getFileSize` 是 preload 里的 `fs.stat` 包装（与既有的
             * `isFile` / `isFolder` 同一处、同一套路，没有新增 IPC 通道）。
             * 版本升级后老 preload 可能没有这个方法，这里按「读不到」处理而不是崩。
             */
            if (typeof fsUtil?.getFileSize === "function") {
                const result = await fsUtil.getFileSize(filePath);
                if (
                    typeof result === "number" &&
                    Number.isFinite(result) &&
                    result >= 0
                ) {
                    size = result;
                }
            }
        } catch {
            size = null;
        } finally {
            fileSizeCache.set(filePath, size);
            fileSizePending.delete(filePath);
        }
        return size;
    })();

    fileSizePending.set(filePath, task);
    return task;
}

/**
 * 订阅某个文件的大小。
 *
 * 首次渲染先给缓存值（有的话）避免闪一下 `-`，没有则异步补齐。
 *
 * @param filePath 绝对路径（空串表示没有文件）
 * @returns 字节数；读不到 / 还没读到为 `null`
 */
function useFileSize(filePath: string): number | null {
    const [size, setSize] = useState<number | null>(() => {
        if (!filePath) {
            return null;
        }
        const cached = fileSizeCache.get(filePath);
        return cached === undefined ? null : cached;
    });

    useEffect(() => {
        if (!filePath) {
            setSize(null);
            return undefined;
        }
        const cached = fileSizeCache.get(filePath);
        if (cached !== undefined) {
            setSize(cached);
            return undefined;
        }
        let alive = true;
        setSize(null);
        void readFileSize(filePath).then((next) => {
            if (alive) {
                setSize(next);
            }
        });
        return () => {
            alive = false;
        };
    }, [filePath]);

    return size;
}

/**
 * 原生档位 → 显示档位（拿颜色用）。
 *
 * 复用 `quality-meta` 的 rank 刻度反查档位：`rankOfNativeQuality` 已经把
 * 「原生档位 → 档位 key」映射好了，而 6 个档位的 rank 互不相同，
 * 所以反查是唯一的。这样不必再复制一份 `原生档位 → 档位` 的映射表。
 *
 * @param nativeQuality 原生档位（`128k` / `flac` / `master` …）
 * @returns 显示档位；认不出给「未知」
 */
function tierOfNativeQuality(nativeQuality?: string): IQualityTier {
    const rank = rankOfNativeQuality(nativeQuality);
    return QUALITY_TIERS.find((tier) => tier.rank === rank) ?? getQualityTier("unknown");
}

/**
 * 「落盘路径 → 下载时的音质」索引。
 *
 * 数组身份只在内容变化时被替换（`Store.setValue` 语义），所以拿身份做失效判断，
 * 既不用定时器，也不会读到过期数据。
 */
let downloadedPathSource: IMusic.IMusicItem[] | null = null;
const downloadedQualityByPath = new Map<string, IMusic.IQualityKey>();

/**
 * 取「已下载记录」按路径索引的音质表。
 *
 * @returns 归一化路径 → 下载音质
 */
function getDownloadedQualityMap(): Map<string, IMusic.IQualityKey> {
    let list: IMusic.IMusicItem[] = [];
    try {
        list = getDownloadedMusicList() ?? [];
    } catch {
        // 下载模块还没初始化（极早期渲染）：按空表处理，下次渲染会重试
        list = [];
    }
    if (list === downloadedPathSource) {
        return downloadedQualityByPath;
    }
    downloadedPathSource = list;
    downloadedQualityByPath.clear();
    list.forEach((item) => {
        if (!item) {
            return;
        }
        const data = getInternalData<IMusic.IMusicItemInternalData>(item, "downloadData");
        if (!data?.path || !data.quality) {
            return;
        }
        const key = normalizePathKey(data.path);
        if (key) {
            downloadedQualityByPath.set(key, data.quality);
        }
    });
    return downloadedQualityByPath;
}

/**
 * 从播放缓存的键尾部取落盘时的档位。
 *
 * 缓存键格式 `${platform}:${songId}:${quality}`，`songId` 理论上可以含冒号，
 * 所以只能取**最后一段**（不能 `split(":")` 按下标）。
 * 段值可能是原生档位（`flac` / `master`）也可能是 MF 四档（`high` / `super`），
 * 两种都归一到一个原生档位再显示。
 *
 * @param cacheKey 缓存键（`$$cacheKey`）
 * @returns 原生档位；解不出返回空串
 */
function nativeQualityFromCacheKey(cacheKey?: string): string {
    if (typeof cacheKey !== "string") {
        return "";
    }
    const lastColon = cacheKey.lastIndexOf(":");
    if (lastColon <= 0 || lastColon >= cacheKey.length - 1) {
        return "";
    }
    const segment = cacheKey.slice(lastColon + 1);
    if (segment in qualityNativeLabel) {
        return segment;
    }
    if ((qualityKeys as string[]).includes(segment)) {
        return MF_QUALITY_ANCHOR[segment as IMusic.IQualityKey];
    }
    return "";
}

/** 解析出来的音质展示信息 */
interface IResolvedQuality {
    /** 胶囊文案 */
    label: string;
    /** 档位色 */
    color: string;
    /** 悬浮说明（写清来源，避免用户以为这是「实测」） */
    title: string;
}

/**
 * 解析一条歌曲的音质。
 *
 * 优先级：下载记录 → 播放缓存键 → 无（显示 `-`）。
 *
 * @param item 歌曲
 * @returns 音质展示信息；拿不到为 `null`
 */
function resolveQuality(item: IMusic.IMusicItem): IResolvedQuality | null {
    const pathKey = normalizePathKey(resolveLocalPath(item));
    const fromDownload = pathKey ? getDownloadedQualityMap().get(pathKey) : undefined;

    if (fromDownload) {
        const native = MF_QUALITY_ANCHOR[fromDownload];
        const label = native ? qualityNativeLabel[native] : "";
        if (label) {
            return {
                label,
                color: tierOfNativeQuality(native).color,
                title: `下载音质：${label}（原生档位 ${native}）`,
            };
        }
    }

    const fromCacheKey = isCacheFileItem(item)
        ? nativeQualityFromCacheKey(item["$$cacheKey"])
        : "";
    if (fromCacheKey) {
        const label = qualityNativeLabel[fromCacheKey as ILx.NativeQuality] ?? fromCacheKey;
        return {
            label,
            color: tierOfNativeQuality(fromCacheKey).color,
            title: `缓存音质：${label}（原生档位 ${fromCacheKey}）`,
        };
    }

    return null;
}

/**
 * 「本地路径」单元格。
 *
 * 完整路径挂在 `title` 上，正文中间不截断而是尾部省略（CSS），
 * 鼠标悬停能看到全路径。
 */
function LocalPathCell(props: { item: IMusic.IMusicItem }) {
    const { item } = props;
    const filePath = resolveLocalPath(item);
    if (!filePath) {
        return <>{EMPTY_TEXT}</>;
    }
    return (
        <span className="music-list-file-path" title={filePath}>
            {filePath}
        </span>
    );
}

/**
 * 「大小 · 格式」单元格。
 *
 * 形如 `8.2MB · FLAC`；缓存文件是 `8.2MB · MDC（缓存）`。
 * 大小读不到就只显示格式，两者都没有才显示 `-`。
 */
function FileSizeFormatCell(props: { item: IMusic.IMusicItem }) {
    const { item } = props;
    const filePath = resolveLocalPath(item);
    const size = useFileSize(filePath);
    const format = resolveFormat(filePath);

    const sizeText = size === null ? "" : normalizeFileSize(size);
    const formatText = format
        ? isCacheFileItem(item)
            ? `${format}（缓存）`
            : format
        : "";
    const text = [sizeText, formatText].filter(Boolean).join(" · ");

    return (
        <span className="music-list-file-info" title={text || undefined}>
            {text || EMPTY_TEXT}
        </span>
    );
}

/** 「音质」单元格：播放页同款胶囊；拿不到音质就显示 `-`，不猜 */
function QualityCell(props: { item: IMusic.IMusicItem }) {
    const quality = resolveQuality(props.item);
    if (!quality) {
        return <>{EMPTY_TEXT}</>;
    }
    return (
        <QualityBadge
            label={quality.label}
            color={quality.color}
            title={quality.title}
        />
    );
}

/**
 * 造「本地路径」列。
 *
 * 不用 `accessor`：这三列都是从 `row.original` 的多个内部字段拼出来的，
 * 没有单一可排序列值，所以是 display 列（`enableSorting: false`）。
 *
 * @returns 列定义
 */
export function createLocalPathColumn(): ColumnDef<IMusic.IMusicItem, any> {
    return {
        id: FILE_INFO_COLUMN_IDS.localPath,
        header: () => "本地路径",
        size: FILE_INFO_COLUMN_WIDTH.localPath,
        enableSorting: false,
        enableResizing: false,
        cell: (info) => <LocalPathCell item={info.row.original} />,
    } as ColumnDef<IMusic.IMusicItem, any>;
}

/**
 * 造「大小 · 格式」列。
 *
 * @returns 列定义
 */
export function createFileSizeFormatColumn(): ColumnDef<IMusic.IMusicItem, any> {
    return {
        id: FILE_INFO_COLUMN_IDS.sizeFormat,
        header: () => "大小 / 格式",
        size: FILE_INFO_COLUMN_WIDTH.sizeFormat,
        enableSorting: false,
        enableResizing: false,
        cell: (info) => <FileSizeFormatCell item={info.row.original} />,
    } as ColumnDef<IMusic.IMusicItem, any>;
}

/**
 * 造「音质」列（播放页同款音质徽标）。
 *
 * @returns 列定义
 */
export function createQualityColumn(): ColumnDef<IMusic.IMusicItem, any> {
    return {
        id: FILE_INFO_COLUMN_IDS.quality,
        header: () => "音质",
        size: FILE_INFO_COLUMN_WIDTH.quality,
        enableSorting: false,
        enableResizing: false,
        cell: (info) => <QualityCell item={info.row.original} />,
    } as ColumnDef<IMusic.IMusicItem, any>;
}

/**
 * 一次性拿到三列，供页面直接展开成 `extraColumns`。
 *
 * @returns 三列定义（顺序：路径 → 大小/格式 → 音质）
 */
export function createFileInfoColumns(): ColumnDef<IMusic.IMusicItem, any>[] {
    return [
        createLocalPathColumn(),
        createFileSizeFormatColumn(),
        createQualityColumn(),
    ];
}
