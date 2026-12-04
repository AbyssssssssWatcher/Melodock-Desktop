/**
 * 落雪（lx）脚本运行时类型（ARCHITECTURE §3，供 T06/T07 使用）
 *
 * 说明：本文件只描述**运行时需要注入/调用的契约**，不描述用户脚本的业务实现。
 * 脚本作者侧声明的 `lx.on("request", ...)` 等由沙箱注入。
 */

declare namespace ILx {
    /** lx 版本（脚本里常见 `lx.version === "2.0.0"` 判断） */
    declare type LxVersion = "2.0.0";

    /** 原生音质档位（顺序即降档顺序，ARCHITECTURE §3.7） */
    declare type NativeQuality =
        | "128k"
        | "192k"
        | "320k"
        | "flac"
        | "flac24bit"
        | "hires"
        | "atmos"
        | "master"
        | "jymaster";

    /** 脚本可处理的 action */
    declare type LxAction = "musicUrl" | "lyric" | "pic";

    /** `lx.request` 的请求选项（脚本侧传入） */
    interface ILxRequestOptions {
        method?: "get" | "post" | "GET" | "POST";
        headers?: Record<string, string>;
        /** form / json body（脚本里可能传对象或字符串） */
        body?: unknown;
        /** 需要原始二进制（返回 Buffer） */
        binary?: boolean;
        /** 允许非 2xx 状态码透传（默认 false 时 ≥400 直接报错） */
        allowErr?: boolean;
        /** 超时（毫秒），未传时由桥默认值兜底 */
        timeout?: number;
    }

    /** `lx.request` 的回调响应 */
    interface ILxResponse {
        statusCode: number;
        statusMessage?: string;
        headers?: Record<string, string | string[]>;
        body: unknown;
        /** 原始字节（binary 时） */
        bytes?: number;
    }

    /** `lx.request` 回调签名 */
    declare type LxRequestCallback = (err: Error | null, resp?: ILxResponse) => void;

    /** 注入沙箱的 `lx` 对象 */
    interface ILxApi {
        version: LxVersion;
        env: {
            /** 操作系统标识，如 "win32" */
            os: string;
            /** 语言标识，如 "zh-CN" */
            lang: string;
        };
        /** 可注册的事件名 */
        EVENT_NAMES: {
            request: "request";
            inited: "inited";
            updateAlert: "updateAlert";
        };
        /** 注册事件处理 */
        on(event: "request", handler: (request: ILxRequestPayload) => Promise<ILxRequestResult | null> | ILxRequestResult | null): void;
        on(event: "inited" | "updateAlert", handler: (payload?: unknown) => void): void;
        /** 向宿主发事件（脚本里 `lx.send('inited', {...})`） */
        send(event: "inited" | "updateAlert", payload?: unknown): void;
        /** 发起网络请求（回调式，必须异步且只回调一次） */
        request(url: string, options: ILxRequestOptions, callback: LxRequestCallback): void;
        /** 工具集（随落雪版本演进，保持宽松） */
        utils: {
            buffer: {
                from(...args: unknown[]): unknown;
                bufToString(buf: unknown, format?: string): string;
            };
            [key: string]: unknown;
        };
    }

    /** `on('request')` 收到的载荷 */
    interface ILxRequestPayload {
        /** 请求来源（"musicUrl" 时带 quality） */
        source?: string;
        action: LxAction;
        /** 需要取址的歌曲信息（字段集由脚本自行读取，见 T01 结论：要喂超集） */
        musicInfo?: Partial<IMusic.IMusicItem> & Record<string, unknown>;
        /** 音质档位（action=musicUrl 时有效） */
        quality?: NativeQuality | string;
        /** 其它脚本自定义字段 */
        [key: string]: unknown;
    }

    /** `on('request')` 的返回 */
    interface ILxRequestResult {
        /** 播放地址 */
        url?: string;
        /** 播放需要的请求头 */
        headers?: Record<string, string>;
        /** 音质档位（脚本自己报的） */
        quality?: NativeQuality | string;
        /** 歌词相关 */
        rawLrc?: string;
        lyric?: string;
        /** 封面相关 */
        img?: string;
        [key: string]: unknown;
    }

    /** 脚本声明的元信息（`module.exports = { platform, version, ... }`） */
    interface ILxScriptDefinition {
        /** 音源名（作为 `PlatformKey`，如 "tx" / "kg"） */
        platform?: string;
        /** 脚本版本 */
        version?: string;
        /** 作者 */
        author?: string;
        /** 主页 */
        homepage?: string;
        /** 音质列表（脚本支持的原生档位） */
        qualities?: Array<NativeQuality | string>;
        /** 支持的源 key 列表（一脚本多源） */
        srcUrl?: string;
        /** 其它自定义字段 */
        [key: string]: unknown;
    }
}
