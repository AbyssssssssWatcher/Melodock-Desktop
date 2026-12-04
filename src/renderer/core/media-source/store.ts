/**
 * @file renderer/core/media-source/store.ts
 * @description
 * **实际来源平台**的可订阅 store（T08 Block E，ARCHITECTURE §3.13.5）。
 *
 * ## 为什么需要它
 * 跨平台兜底成功时，用户要能看出「这首歌其实是从网易云播的」。但渲染侧**推不出来**：
 * - `sourceId` 是 `${scriptId}:${sourceKey}`，脚本 id 是随机串，不含平台；
 * - 跨平台源常走中转代理（念心源 `mcp.nianxinxz.com`），域名与平台无关。
 *
 * 所以必须由主进程在 `IResolveSuccess.actualPlatform` 里直接给。
 *
 * ## 三条纪律
 * 1. **`crossPlatform` 由本层比较得出**，不要主进程判断 —— "算不算跨平台"是 UI 语义；
 * 2. **本地音乐不写 meta**（`setValue(null)`）：播放条显示「来自本地」是废话；
 * 3. **切档位重取址必须覆盖**：否则角标一直显示旧档位。
 */
import Store from "@/common/store";

/** 当前曲的取址元信息 */
export interface IResolveMeta {
    /** 歌曲自身平台（用于比较） */
    songPlatform: string;
    /**
     * 歌曲**自身**的 id（用于比较）。
     *
     * 为什么必须存原曲 id：切歌瞬间 store 里还是**上一首**的 meta，
     * 只比平台根本区分不开「同一平台的两首不同歌」（同平台取址时
     * `actualPlatform` 与原平台相同，光比平台永远成立）。
     * 消费方（评论 / 收藏数）用 `songPlatform + songId` 双条件校验归属，
     * 对不上就退回歌曲自身，避免拉到上一首的评论。
     */
    songId: string;
    /** 实际取到地址的平台（跨平台兜底时不同） */
    actualPlatform: string;
    /** 实际取到地址的曲子在**该平台**上的 id（同平台时等于歌曲自身 id） */
    actualId: string;
    /** 命中的源（`${scriptId}::${sourceKey}`） */
    sourceId: string;
    /** **实测**的原生档位（由容器头反推；推不出时缺省，UI 显示“未知”） */
    nativeQuality?: string;
    /**
     * 从容器头实测出的编码参数。
     *
     * `nativeQuality` 只说明「请求了哪一档、脚本给了个 URL」，
     * 服务端真给了什么由这里决定。UI 的音质标签优先用它。
     */
    measured?: {
        codec: string;
        lossless: boolean;
        sampleRate?: number;
        bitDepth?: number;
        channels?: number;
        bitrate?: number;
        duration?: number;
    };
    /** 实测文件总字节数 */
    measuredBytes?: number;
    /** 流探测通过时间戳 */
    verifiedAt?: number;
    /** true = 跨平台兜底成功（UI 显示「来自 XX」的唯一依据） */
    crossPlatform: boolean;
}

/** 当前曲的取址元信息（`null` = 未取址 / 失败 / 本地音乐） */
export const currentResolveMetaStore = new Store<IResolveMeta | null>(null);

/**
 * 取址成功后写入元信息。
 *
 * @param item 歌曲
 * @param result 主进程返回的成功结果
 */
export function setResolveMeta(
    item: { platform?: string; id?: string },
    result: {
        actualPlatform: string;
        actualId?: string;
        sourceId: string;
        /** 实测原生档位；缺失表示“推不出来”，不要回填请求档位 */
        nativeQuality?: string;
        verifiedAt?: number;
        measured?: IResolveMeta["measured"];
        measuredBytes?: number;
    },
): void {
    const songPlatform = String(item?.platform ?? "");
    const actualPlatform = String(result.actualPlatform ?? "");
    currentResolveMetaStore.setValue({
        songPlatform,
        // 原曲 id 必须一起存：消费方靠「平台 + id」判断这份 meta 是不是当前这首
        songId: String(item?.id ?? ""),
        actualPlatform,
        actualId: String(result.actualId || item?.id || ""),
        sourceId: result.sourceId,
        nativeQuality: result.nativeQuality,
        measured: result.measured,
        measuredBytes: result.measuredBytes,
        verifiedAt: result.verifiedAt,
        // 比较放渲染侧，一处定义（主进程不知道 UI 语义上要不要算跨平台）
        crossPlatform: Boolean(songPlatform) && actualPlatform !== songPlatform,
    });
}

/**
 * 清空元信息（取址失败 / 本地音乐 / 切歌时调用）。
 *
 * 不清的后果：播放条会继续显示**上一首**的「来自网易云」。
 */
export function clearResolveMeta(): void {
    currentResolveMetaStore.setValue(null);
}
