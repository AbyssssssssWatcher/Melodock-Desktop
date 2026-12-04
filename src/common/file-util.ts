import { ICommonTagsResult, IFormat, IPicture, parseFile } from "music-metadata";
import path from "path";
import { localPluginName, supportLocalMediaType } from "./constant";
import CryptoJS from "crypto-js";
import fs from "fs/promises";
import url from "url";
import type { BigIntStats, PathLike, StatOptions, Stats } from "original-fs";

function getB64Picture(picture: IPicture) {
    return `data:${picture.format};base64,${picture.data.toString("base64")}`;
}

const specialEncoding = ["GB2312"];

/** 下载器写在音频文件旁的元数据 sidecar：`${filePath}.melodock.json`。 */
interface ILocalMetaSidecar {
    title?: string;
    artist?: string;
    album?: string;
    artwork?: string;
    duration?: number;
    rawLrc?: string;
    platform?: string;
    id?: string;
}

/**
 * 读取音频文件旁的元数据 sidecar。
 *
 * 文件不存在、读取失败或内容不是合法 JSON 时一律返回 null，绝不向上抛错，
 * 避免一个坏掉的 sidecar 让整首歌扫描失败。sidecar 是 .json，扫描器按
 * supportLocalMediaType 后缀过滤，不会把它当成歌曲。
 */
async function readLocalMetaSidecar(
    filePath: string,
): Promise<ILocalMetaSidecar | null> {
    try {
        const raw = await fs.readFile(`${filePath}.melodock.json`, "utf8");
        const parsed: unknown = JSON.parse(String(raw));
        return parsed && typeof parsed === "object"
            ? (parsed as ILocalMetaSidecar)
            : null;
    } catch {
        return null;
    }
}

export async function parseLocalMusicItem(
    filePath: string,
): Promise<IMusic.IMusicItem> {
    const hash = CryptoJS.MD5(filePath).toString();
    try {
        const {
            common = {} as ICommonTagsResult,
            format = {} as IFormat,
        } = await parseFile(filePath);

        const jschardet = await import("jschardet");

        // 检测编码
        let encoding: string | null = null;
        let conf = 0;
        const testItems = [common.title, common.artist, common.album];

        for (const testItem of testItems) {
            if (!testItem) {
                continue;
            }
            const testResult = jschardet.detect(testItem, {
                minimumThreshold: 0.4,
            });
            if (testResult.confidence > conf) {
                conf = testResult.confidence;
                encoding = testResult.encoding;
            }

            if (conf > 0.9) {
                break;
            }
        }

        if (specialEncoding.includes(encoding)) {
            const iconv = await import("iconv-lite");

            if (common.title) {
                common.title = iconv.decode(
                    common.title as unknown as Buffer,
                    encoding,
                );
            }
            if (common.artist) {
                common.artist = iconv.decode(
                    common.artist as unknown as Buffer,
                    encoding,
                );
            }
            if (common.artist) {
                common.album = iconv.decode(
                    common.album as unknown as Buffer,
                    encoding,
                );
            }
            if (common.lyrics) {
                common.lyrics = common.lyrics.map((it) =>
                    it ? iconv.decode(it as unknown as Buffer, encoding) : "",
                );
            }
        }

        const sidecar = await readLocalMetaSidecar(filePath);
        const fileName = path.parse(filePath).name;
        const title = common.title ?? fileName;
        const artist = common.artist ?? "未知作者";
        const album = common.album ?? "未知专辑";
        const artwork = common.picture?.[0]
            ? getB64Picture(common.picture[0])
            : undefined;
        // 下载器写的是纯音频流、没有 ID3 标签，但 music-metadata 仍能从音频帧算出时长。
        const duration = format.duration ?? 0;
        const rawLrc = common.lyrics?.join("");

        return {
            // 文件自带 ID3 标签优先；sidecar 只补「缺失 / 占位」字段。
            title: title === fileName ? (sidecar?.title ?? title) : title,
            artist: artist === "未知作者" ? (sidecar?.artist ?? artist) : artist,
            album: album === "未知专辑" ? (sidecar?.album ?? album) : album,
            artwork: artwork || sidecar?.artwork,
            url: addFileScheme(filePath),
            localPath: filePath,
            platform: localPluginName,
            id: hash,
            duration: duration || sidecar?.duration || 0,
            rawLrc: rawLrc || sidecar?.rawLrc,
        };
    } catch (e) {
        const sidecar = await readLocalMetaSidecar(filePath);
        return {
            title: sidecar?.title || path.parse(filePath).name || filePath,
            id: hash,
            platform: localPluginName,
            localPath: filePath,
            url: addFileScheme(filePath),
            artist: sidecar?.artist || "未知作者",
            album: sidecar?.album || "未知专辑",
            artwork: sidecar?.artwork,
            duration: sidecar?.duration ?? 0,
            rawLrc: sidecar?.rawLrc,
        };
    }
}

export async function parseLocalMusicItemFolder(
    folderPath: string,
): Promise<IMusic.IMusicItem[]> {
    /**
   * 1. 筛选出符合条件的
   */

    try {
        const folderStat = await fs.stat(folderPath);
        if (folderStat.isDirectory()) {
            const files = await fs.readdir(folderPath);
            const validFiles = files.filter((fp) =>
                supportLocalMediaType.some((postfix) => fp.endsWith(postfix)),
            );
            // TODO: 分片
            return Promise.all(
                validFiles.map((fp) =>
                    parseLocalMusicItem(path.resolve(folderPath, fp)),
                ),
            );
        }
        throw new Error("Folder Not Found");
    } catch {
        return [];
    }
}

/**
 * 把本地路径转换成播放地址。
 *
 * 已经带自定义协议头的地址必须**原样返回**：`pathToFileURL` 会把
 * `melodock-cache://local/x` 拼成 `file:///D:/.../melodock-cache:/local/x`，
 * 播放缓存因此彻底失效（且不报错，只是静默播不出来）。
 *
 * @param filePath 本地路径或已是地址的字符串
 * @returns 可直接给 `<audio>` 的地址
 */
export function addFileScheme(filePath: string) {
    if (
        filePath.startsWith("file:") ||
        filePath.startsWith("melodock-cache:") ||
        filePath.startsWith("melodock-file:")
    ) {
        return filePath;
    }
    return url.pathToFileURL(filePath).toString();
}

export function addTailSlash(filePath: string) {
    return filePath.endsWith("/") || filePath.endsWith("\\")
        ? filePath
        : filePath + "/";
}

export async function safeStat(
    path: PathLike,
    opts?: StatOptions,
): Promise<Stats | BigIntStats | null> {
    try {
        return await fs.stat(path, opts);
    } catch {
        return null;
    }
}
