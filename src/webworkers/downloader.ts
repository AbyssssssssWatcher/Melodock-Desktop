import * as Comlink from "comlink";
import fs from "fs";
import fsPromises from "fs/promises";
import { Readable } from "stream";
import { encodeUrlHeaders } from "@/common/normalize-util";
import throttle from "lodash.throttle";
import { DownloadState as DownloadState } from "@/common/constant";
import { rimraf } from "rimraf";

async function cleanFile(filePath: string) {
    try {
        if ((await fsPromises.stat(filePath)).isFile()) {
            await rimraf(filePath);
        }
        return true;
    } catch {
        return false;
    }
}

const responseToReadable = (
    response: Response,
    options?: {
        onRead?: (size: number) => void;
        onDone?: () => void;
        onError?: (e: Error) => void;
        /**
         * 每次要读下一块之前问一次「还要不要继续」。
         *
         * 返回 true 时**优雅收尾**（`push(null)` 让 pipe 正常结束下游写入流），
         * 而不是 `destroy()` —— destroy 会让下游写流处于半关闭状态，
         * `close` 事件照常触发，很容易被误判成「下载完成」。
         */
        shouldStop?: () => boolean;
    },
) => {
    const reader = response.body.getReader();
    const rs = new Readable();
    let size = 0;
    const tOnRead = throttle(options?.onRead, 64, {
        leading: true,
        trailing: true,
    });
    rs._read = async () => {
        if (options?.shouldStop?.()) {
            rs.push(null);
            return;
        }
        const result = await reader.read();
        if (!result.done) {
            rs.push(Buffer.from(result.value));
            size += result.value.byteLength;
            tOnRead?.(size);
        } else {
            rs.push(null);
            options?.onDone?.();
            return;
        }
    };
    rs.on("error", options?.onError);
    return rs;
};

/**
 * 正在传输的任务表（`taskId` → 取消句柄）。
 *
 * 放在 worker 侧而不是主线程：真正阻塞的是这里的 `fetch` + 读循环，
 * 只有在这里 abort 才能立刻停止网络；主线程能做的最多是「不再处理回调」。
 */
const running = new Map<
    string,
    { canceled: boolean; abort?: AbortController; filePath: string }
>();

/**
 * 取消一个正在传输的任务。
 *
 * 做三件事：置取消标记（读循环下一块就收尾）、abort 掉 fetch、
 * 删掉已写入的半截文件（否则用户会在下载目录里看到打不开的残文件）。
 *
 * @param taskId 任务 id（主线程用 `getMediaPrimaryKey`）
 * @returns 是否命中一个在跑的任务
 */
async function cancelDownload(taskId: string) {
    const entry = running.get(taskId);
    if (!entry) {
        return false;
    }
    entry.canceled = true;
    try {
        entry.abort?.abort();
    } catch {
        // abort 本身失败不影响后续清理
    }
    await cleanFile(entry.filePath);
    running.delete(taskId);
    return true;
}

type IOnStateChangeFunc = (data: {
    state: DownloadState;
    downloaded?: number;
    total?: number;
    msg?: string;
}) => void;

async function downloadFile(
    mediaSource: IMusic.IMusicSource,
    filePath: string,
    onStateChange: IOnStateChangeFunc,
    taskId?: string,
) {
    let state = DownloadState.DOWNLOADING;
    /** 本次是否被用户中止（中止后不许再发 DONE / ERROR） */
    let canceled = false;
    let controller: AbortController | undefined;

    const isCanceled = () => {
        if (taskId) {
            const entry = running.get(taskId);
            if (entry?.canceled) {
                canceled = true;
            }
        }
        return canceled;
    };

    const finish = () => {
        if (taskId) {
            running.delete(taskId);
        }
    };

    if (taskId) {
        controller = new AbortController();
        running.set(taskId, { canceled: false, abort: controller, filePath });
    }

    try {
        const stat = fs.statSync(filePath);
        // if (stat.isFile()) {
        //   state = DownloadState.ERROR;
        //   onStateChange?.({
        //     state,
        //     msg: "File Exist",
        //   });
        //   return;
        // }
        if (stat.isDirectory()) {
            state = DownloadState.ERROR;
            onStateChange?.({
                state,
                msg: "Filepath is a directory",
            });
            finish();
            return;
        }
    } catch (e) {}
    const _headers: Record<string, string> = {
        ...(mediaSource.headers ?? {}),
        "user-agent": mediaSource.userAgent,
    };

    try {
        const urlObj = new URL(mediaSource.url);
        let res: Response;
        if (urlObj.username && urlObj.password) {
            _headers["Authorization"] = `Basic ${btoa(
                `${decodeURIComponent(urlObj.username)}:${decodeURIComponent(
                    urlObj.password,
                )}`,
            )}`;
            urlObj.username = "";
            urlObj.password = "";
            res = await fetch(urlObj.toString(), {
                headers: _headers,
                signal: controller?.signal,
            });
        } else {
            res = await fetch(encodeUrlHeaders(mediaSource.url, _headers), {
                signal: controller?.signal,
            });
        }

        if (isCanceled()) {
            cleanFile(filePath);
            finish();
            return;
        }

        const totalSize = +res.headers.get("content-length");
        onStateChange({
            state,
            downloaded: 0,
            total: totalSize,
        });
        const stm = responseToReadable(res, {
            onRead(size) {
                if (state !== DownloadState.DOWNLOADING || isCanceled()) {
                    return;
                }
                state = DownloadState.DOWNLOADING;
                onStateChange({
                    state,
                    downloaded: size,
                    total: totalSize,
                });
            },
            onError: (e) => {
                if (isCanceled()) {
                    return;
                }
                state = DownloadState.ERROR;
                onStateChange({
                    state,
                    msg: e?.message,
                });
            },
            shouldStop: isCanceled,
        }).pipe(fs.createWriteStream(filePath));

        stm.on("close", () => {
            if (isCanceled()) {
                // 用户中止：清掉半截文件，**不要**发 DONE（发了就等于骗主线程去写 sidecar）
                cleanFile(filePath);
                finish();
                return;
            }
            state = DownloadState.DONE;
            onStateChange({
                state,
            });
            finish();
        });

        stm.on("error", () => {
            // 清理文件
            cleanFile(filePath);
            finish();
        });
    } catch (e) {
        if (isCanceled()) {
            cleanFile(filePath);
            finish();
            return;
        }
        state = DownloadState.ERROR;
        onStateChange({
            state,
            msg: e?.message,
        });
        cleanFile(filePath);
        finish();
    }
}


interface IOptions {
    onProgress?: (progress: ICommon.IDownloadFileSize) => Promise<void>;
    onEnded?: () => Promise<void>;
    onError?: (reason: Error) => Promise<void>;
}
async function downloadFileNew(
    mediaSource: IMusic.IMusicSource,
    filePath: string,
    options?: IOptions,
) {
    let hasError = false;
    const { onProgress: onProgressCallback, onEnded: onEndedCallback, onError: onErrorCallback } = options ?? {};
    try {
        const stat = fs.statSync(filePath);

        if (stat.isDirectory()) {
            hasError = true;
            onErrorCallback?.(new Error("Filepath is a directory"));
            return;
        }
    } catch (e) {
    // pass
    }

    const headers: Record<string, string> = {
        ...(mediaSource.headers ?? {}),
        "user-agent": mediaSource.userAgent,
    };

    try {
        const urlObj = new URL(mediaSource.url);
        let res: Response;
        if (urlObj.username && urlObj.password) {
            headers["Authorization"] = `Basic ${btoa(
                `${decodeURIComponent(urlObj.username)}:${decodeURIComponent(
                    urlObj.password,
                )}`,
            )}`;
            urlObj.username = "";
            urlObj.password = "";
            res = await fetch(urlObj.toString(), {
                headers: headers,
            });
        } else {
            res = await fetch(encodeUrlHeaders(mediaSource.url, headers));
        }

        const totalSize = +res.headers.get("content-length");
        onProgressCallback?.({
            currentSize: 0,
            totalSize: totalSize,
        });


        const stm = responseToReadable(res, {
            onRead(size) {
                if (hasError) {
                    // todo abort
                    return;
                }
                onProgressCallback?.({
                    currentSize: size,
                    totalSize: totalSize,
                });
            },
            onError: (e) => {
                if (!hasError) {
                    hasError = true;
                    onErrorCallback?.(e);
                }
            },
        }).pipe(fs.createWriteStream(filePath));

        stm.on("close", () => {
            onEndedCallback?.();
        });

        stm.on("error", (e) => {
            if (!hasError) {
                hasError = true;
                onErrorCallback?.(e);
            }
            // 清理文件
            cleanFile(filePath);
        });
    } catch (e) {
        if (!hasError) {
            hasError = true;
            onErrorCallback?.(e);
        }
        cleanFile(filePath);
    }
}



Comlink.expose({
    downloadFile,
    downloadFileNew,
    cancelDownload,
});
