/**
 * @file src/main/remote-api/__tests__/helpers.ts
 * @description
 * 桥单测共用的**假实现**（不参与生产构建）。
 *
 * 三个假件的共同目标：让「**到底有没有真的发请求**」变成可断言的数字。
 * 白名单 / 登录态这两道闸门的价值全在「一个请求都不发」，只断言返回码
 * 是测不出这个性质的 —— 包完全可能先发一次「探测请求」再返回 `unsupported`。
 */

import { EventEmitter } from "node:events";

import type { IRemoteDeviceStore, IKugouDeviceIdentity } from "../device-store";
import type { BridgeFetch, IBridgeFetchInit, IBridgeFetchResponse } from "../http-fetch";
import type { IKugouAnswer, IKugouSession } from "../kugou-bridge";
import type { IRemoteApiLogger } from "../types";

/** 收集日志的假 logger（`text()` 用来做「日志里 grep 不到凭证」的断言） */
export interface IRecordingLogger extends IRemoteApiLogger {
    /** 按顺序记录的所有日志（message + extra 的 JSON） */
    readonly entries: string[];
    /** 合并成一个字符串，方便做 includes 断言 */
    text(): string;
}

/**
 * 造一个记录型 logger。
 *
 * @returns 记录型 logger
 */
export function createRecordingLogger(): IRecordingLogger {
    const entries: string[] = [];
    const push = (level: string, message: string, extra?: unknown) => {
        let serialized = "";
        if (extra !== undefined) {
            try {
                serialized = JSON.stringify(extra);
            } catch {
                serialized = String(extra);
            }
        }
        entries.push(`${level} ${message} ${serialized}`);
    };
    return {
        entries,
        text: () => entries.join("\n"),
        info: (message, extra) => push("info", message, extra),
        warn: (message, extra) => push("warn", message, extra),
        error: (message, extra) => push("error", message, extra),
    };
}

/** 计数型假 fetch */
export interface ICountingFetch extends BridgeFetch {
    /** 已经发生的请求数 */
    readonly calls: number;
    /** 请求过的地址（**只用于断言次数**，不要在这里断言 URL 内容） */
    readonly urls: string[];
}

/**
 * 造一个「一定会失败」的计数型 fetch。
 *
 * 失败而不是成功，是为了让「包内部还发了第二个请求」这种情况也停在第一发上
 * （否则断言 `calls === 1` 会变成 `calls >= 1`，失去意义）。
 *
 * @param options.respond 自定义响应（不传则抛网络错误）
 * @returns 计数型 fetch
 */
export function createCountingFetch(options: {
    respond?: (init: IBridgeFetchInit) => IBridgeFetchResponse;
} = {}): ICountingFetch {
    const urls: string[] = [];
    const fetchImpl = async (
        url: string,
        init: IBridgeFetchInit = {},
    ): Promise<IBridgeFetchResponse> => {
        urls.push(url);
        if (options.respond) {
            return options.respond(init);
        }
        // 固定文案：和 `http-fetch` 的实现保持同一口径（不带 URL）
        throw new Error("remote-api request failed");
    };
    // ⚠️ 必须用 defineProperty：`Object.assign` 会**立即求值** getter 并把结果写成
    // 普通属性，于是 `calls` 永远是 0（首版踩过，测试变成永远绿的假绿）。
    Object.defineProperty(fetchImpl, "calls", { get: () => urls.length });
    return Object.assign(fetchImpl, { urls }) as ICountingFetch;
}

/** 计数型假 requestFactory（波点用） */
export interface ICountingRequestFactory {
    (init: { url: string; method: string }, onResponse: (response: unknown) => void): unknown;
    /** 已经发生的请求数 */
    readonly calls: number;
}

/**
 * 造一个「连接即失败」的计数型 requestFactory。
 *
 * 波点包的 `requestJson` 会在 `request.end()` 之后等 `error` / `response`，
 * 所以假 request 必须是一个 EventEmitter，并在 `end()` 后异步 emit `error`。
 *
 * @returns 计数型 requestFactory
 */
export function createCountingRequestFactory(): ICountingRequestFactory {
    let calls = 0;
    const factory = ((): unknown => {
        calls += 1;
        const request = new EventEmitter() as EventEmitter & {
            setHeader(name: string, value: string): void;
            end(body?: string): void;
            destroy(): void;
        };
        request.setHeader = () => undefined;
        request.destroy = () => undefined;
        request.end = () => {
            setImmediate(() => request.emit("error", new Error("remote-api request failed")));
        };
        return request;
    }) as unknown as ICountingRequestFactory;

    Object.defineProperty(factory, "calls", {
        get: () => calls,
    });
    return factory as ICountingRequestFactory;
}

/**
 * 造一个内存版设备存储（**不落盘**）。
 *
 * @param overrides 覆盖项
 * @returns 设备存储
 */
export function createMemoryDeviceStore(overrides: {
    dfid?: string;
    onDfidChange?: (dfid: string) => void;
} = {}): IRemoteDeviceStore {
    const qishui = "0123456789abcdef0123456789abcdef";
    const bodian = "abcdef0123456789abcdef0123456789";
    let identity: IKugouDeviceIdentity = {
        dfid: overrides.dfid ?? "kugou-dfid-0001",
        guid: "A".repeat(32),
        mid: "12345678901234567890",
        dev: "B".repeat(10),
        mac: "AA:BB:CC:DD:EE:FF",
        webgl: "98765432109876543210",
    };
    return {
        filePath: ":memory:",
        qishuiDeviceId: () => qishui,
        bodianDeviceId: () => bodian,
        kugouIdentity: () => ({ ...identity }),
        setKugouDfid(dfid: string): void {
            identity = { ...identity, dfid };
            overrides.onDfidChange?.(dfid);
        },
        snapshot: () => ({
            version: 1,
            qishui,
            bodian,
            kugou: { ...identity },
        }),
    };
}

/**
 * 造一个会话端口（酷狗用）。
 *
 * @param session 初始会话（null = 未登录）
 * @returns 会话端口
 */
export function createStaticSessionPort(session: IKugouSession | null): {
    get(): Promise<IKugouSession | null>;
    peek(): IKugouSession | null;
} {
    return {
        get: async () => session,
        peek: () => session,
    };
}

/**
 * 造一个记录调用的假酷狗模块表。
 *
 * @param answer 每次调用的返回
 * @returns 模块表 + 调用记录
 */
export function createFakeKugouModule(answer?: IKugouAnswer): {
    module: Record<string, (params: Record<string, unknown>) => Promise<IKugouAnswer>>;
    readonly calls: Array<{ name: string; params: Record<string, unknown> }>;
    readonly names: string[];
    setAnswer(next: IKugouAnswer): void;
    setThrow(error: unknown): void;
} {
    const calls: Array<{ name: string; params: Record<string, unknown> }> = [];
    let current: IKugouAnswer = answer ?? { status: 200, body: { status: 1, data: {} } };
    let thrown: unknown = null;

    const names = [
        "register_dev",
        "user_detail",
        "user_playlist",
        "playlist_detail",
        "playlist_track_all",
        "playlist_track_all_new",
        "playlist_tracks_add",
        "playlist_tracks_del",
        "search",
    ];

    const module: Record<string, (params: Record<string, unknown>) => Promise<IKugouAnswer>> = {};
    for (const name of names) {
        module[name] = async (params: Record<string, unknown>) => {
            calls.push({ name, params });
            if (thrown) {
                throw thrown;
            }
            // register_dev 默认回一个 dfid，让后续请求能过「已注册」判定
            if (name === "register_dev" && !current.body?.data) {
                return { status: 200, body: { status: 1, data: { dfid: "kugou-dfid-0002" } } };
            }
            return current;
        };
    }

    return {
        module,
        calls,
        names,
        setAnswer(next: IKugouAnswer): void {
            current = next;
            thrown = null;
        },
        setThrow(error: unknown): void {
            thrown = error;
        },
    };
}
