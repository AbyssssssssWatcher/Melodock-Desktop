/**
 * @file platform-adapter/main/url-parser.ts（T02 spike）
 * @description
 * 从「用户粘贴的任意文本」里识别平台 + 歌单 id。
 *
 * 输入可能是：
 * 1. 裸链接 `https://music.163.com/playlist?id=65330810&userid=xxx`
 * 2. QQ 音乐路径式链接 `https://y.qq.com/n/ryqq/playlist/8768409528`
 * 3. 分享文本 `分享自网易云音乐：xxx的电台 https://music.163.com/playlist?id=...`
 * 4. 汽水链接 `https://music.douyin.com/qishui/share/playlist?playlist_id=...`
 *    → 现在能**真解析**（`playlist_id` / `track_id` 直接取）；但 `qishui.douyin.com/s/xxx`
 *    是短链，只有 302 的 `Location` 里才有 id，所以标 `needsResolve` 由适配器跟一跳
 * 5. 短链（`163cn.tv/xxx` / `c6.y.qq.com/base/fcgi-bin/u?__=`）→ 识别平台但需要展开
 *
 * 设计取舍：
 * - **不在这里发网络请求**：短链展开由 `short-link.ts`（wy/tx）与各适配器
 *   （kg / qishui）自己实现，本文件只做 `needsResolve` 标记，
 *   保证 url-parser 是纯函数（可在离线单测里跑）。
 * - 同时解析 query 与 hash query：网易云网页版大量链接是 `.../#/playlist?id=xxx`。
 *
 * T11 会把本文件产品化（补短链 HEAD 展开、`sheet/song/unknown` 三态、更多链接形态）。
 */

/**
 * 链接**识别**出的平台（含 `unknown`，以及在 `SheetPlatform` 里不存在的 hw/am/mg）。
 *
 * ## ⚠️ 不要拿它跟另外两个「平台集合」对比后当成遗漏
 * 全项目有**三个语义不同**的平台集合，各自回答不同问题：
 *
 * | 集合 | 回答的问题 | 成员 |
 * | --- | --- | --- |
 * | `ParsedPlatform`（本类型） | 「这条链接**属于哪个平台**」（能不能认出来） | wy/tx/kg/kw/qishui + mg/hw/am + unknown |
 * | `SheetPlatform`（`./types`） | 「适配器**能处理**哪些平台」（搜索 / 解析） | wy/tx/kg/kw/qishui/bodian + mg（只搜索） |
 * | `OnlinePlatform`（`src/types/sheet.d.ts`） | 「哪些平台有**账号 / 推荐**」 | wy/tx/qishui/kg/kw |
 *
 * 所以：`mg` 现在**在** `SheetPlatform` 里（W4 起有搜索适配器），但仍**不做链接解析**
 * （`importSource: false` + `parseSheet` 抛 `WJ-2004`）；`hw` / `am` 则只做
 * 「识别 + `IMPORT_ONLY` 提示 + 零请求」（见 `NO_AUDIO_SOURCES`），没有适配器实现。
 * `qishui` 曾经也只到 `IMPORT_ONLY`，实测推翻旧结论后已改成**真实解析**
 * （见 `adapters/qishui.ts` 文件头），因此它同时出现在三个集合里。
 */
export type ParsedPlatform =
    | "wy"
    | "tx"
    | "kg"
    | "kw"
    | "mg"
    | "hw"
    | "am"
    | "qishui"
    | "unknown";

/** 链接指向的资源类型 */
export type SheetLinkKind = "sheet" | "song" | "unknown";

/**
 * 链接识别的**五态**（T36，唯一真源）。
 *
 * | 态 | 含义 | 调用方该做什么 |
 * | --- | --- | --- |
 * | `OK` | 已拿到 `(platform, sheetId)` | 直接解析 |
 * | `SHORT_LINK` | 认出平台，但需要先展开短链 | 交给 `resolveUrlLike`/`expandShortLink`（wy/tx）或适配器自己跟一跳（qishui） |
 * | `BARE_ID` | 用户只给了 id（+ 指定平台） | 直接按该平台解析 |
 * | `UNKNOWN` | 没认出来 / 缺上下文 | 提示用户粘贴完整链接 |
 * | `IMPORT_ONLY` | 认出来了，但只能导入不能在线解析（咪咕 / 华为 / Apple） | **绝不发请求**，给引导文案 |
 *
 * 注意：这是一个**新增的可选字段**，`kind` / `platform` 的形状一个字节都没改 ——
 * 那两样被 `parseSheetLike` 与 18 条用例依赖着。
 */
export type ParsedLinkState = "OK" | "SHORT_LINK" | "BARE_ID" | "UNKNOWN" | "IMPORT_ONLY";

/** 解析结果 */
export interface IParsedSheetLink {
    /** 识别出的平台；`unknown` 表示没认出来 */
    platform: ParsedPlatform;
    /** 该平台是否支持解析（现在只有 mg / hw / am 为 false） */
    supported: boolean;
    /** 资源类型 */
    kind: SheetLinkKind;
    /** 歌单 id（`kind === "song"` 时是歌曲 id / songmid） */
    sheetId: string | null;
    /** 命中的原始 URL */
    rawUrl: string | null;
    /** 是否为短链，需要先 HEAD 展开才能拿到 id */
    needsResolve: boolean;
    /** 面向用户的中文说明（未识别 / 汽水不可用时用于直接展示） */
    reason?: string;
    /** 五态（T36 新增，可选；老调用方不读它也不受影响） */
    state?: ParsedLinkState;
}

/**
 * 平台域名规则（T36）：**「这个 host 属于哪个平台」的唯一真源**。
 *
 * 用途：
 * 1. `parseUrl` 的 kw / h5.kg.qq.com / 汽水分支按它判定；
 * 2. 测试按它生成「变形域名判 UNKNOWN」的对照（`www.kugou.cn` 不匹配任何规则 → UNKNOWN）。
 *
 * `suffix: true` 表示按「域名后缀」匹配（`m.kugou.com` 能命中 `kugou.com` 这条）。
 */
export const PLATFORM_HOST_RULES: ReadonlyArray<{
    platform: ParsedPlatform;
    host: string;
    suffix: boolean;
}> = [
    { platform: "wy", host: "music.163.com", suffix: true },
    { platform: "wy", host: "y.music.163.com", suffix: false },
    { platform: "tx", host: "y.qq.com", suffix: true },
    { platform: "tx", host: "i.y.qq.com", suffix: true },
    { platform: "tx", host: "c6.y.qq.com", suffix: false },
    { platform: "kg", host: "kugou.com", suffix: true },
    { platform: "kg", host: "h5.kg.qq.com", suffix: false },
    { platform: "kw", host: "kuwo.cn", suffix: true },
    { platform: "mg", host: "migu.cn", suffix: true },
    { platform: "hw", host: "music.cloud.huawei.com", suffix: false },
    { platform: "am", host: "music.apple.com", suffix: false },
    { platform: "qishui", host: "music.douyin.com", suffix: false },
    { platform: "qishui", host: "qishui.douyin.com", suffix: false },
];

/**
 * **没有解析实现**的平台（只能导入元数据 / 只做识别，永不发解析请求）。
 *
 * `hw`（华为）/ `am`（Apple）本身要订阅才能播、`mg`（咪咕）网页已改 CSR 且 App 接口需签名
 * —— 这三家识别出来就 `IMPORT_ONLY`。
 *
 * ⚠️ **汽水已从这里移除**：它曾经因为「CSR 空壳 + Argus 签名」被归进来，
 * 但那三条结论都被实测推翻（SSR 直出 + `beta-luna` 免签接口），现在有真实实现
 * （`adapters/qishui.ts`），`tier` = 1，会出现在可用平台列表里。
 *
 * ⚠️ 这张表只影响「识别后的分流」，**不是**音源脚本的可用平台列表。
 */
export const NO_AUDIO_SOURCES: readonly ParsedPlatform[] = ["mg", "hw", "am"];

/**
 * 按域名判定平台（不判断路径）。
 *
 * @param host 小写 hostname
 * @returns 平台 key；不匹配返回 `null`
 */
export function matchPlatformHost(host: string): ParsedPlatform | null {
    const target = String(host ?? "").toLowerCase();
    for (const rule of PLATFORM_HOST_RULES) {
        if (rule.suffix ? target === rule.host || target.endsWith(`.${rule.host}`) : target === rule.host) {
            return rule.platform;
        }
    }
    return null;
}

/**
 * 由「已识别结果」推导默认五态。
 *
 * @param parsed 解析结果（未带 `state`）
 * @returns 五态
 */
function deriveLinkState(parsed: IParsedSheetLink): ParsedLinkState {
    if ((parsed.kind === "sheet" || parsed.kind === "song") && parsed.sheetId) {
        return "OK";
    }
    if (parsed.needsResolve) {
        return "SHORT_LINK";
    }
    return "UNKNOWN";
}

/** 可被 `forcedPlatform` 指定的平台集合（`BARE_ID` 只能落到这五家） */
const RESOLVABLE_PLATFORM_KEYS = new Set<string>(["wy", "tx", "kg", "kw", "qishui"]);

/** 纯数字 id（BARE_ID 用） */
const BARE_ID_PATTERN = /^\d{1,20}$/;
/** 形如 `specialid=123` 的裸参数（BARE_ID 用） */
const SPECIALID_PATTERN = /specialid=(\d{1,20})/i;

/** 未识别链接的统一结果构造 */
function unknownResult(reason: string, rawUrl: string | null = null): IParsedSheetLink {
    return {
        platform: "unknown",
        supported: false,
        kind: "unknown",
        sheetId: null,
        rawUrl,
        needsResolve: false,
        reason,
        state: "UNKNOWN",
    };
}

/**
 * 汽水链接的统一结果构造（**已支持真解析**）。
 *
 * 三种形态：
 * 1. `music.douyin.com/qishui/share/playlist?playlist_id=xxx` → `OK` + `kind: "sheet"`
 * 2. `music.douyin.com/qishui/share/track?track_id=xxx`       → `OK` + `kind: "song"`
 * 3. `qishui.douyin.com/s/xxx`（短链）→ `SHORT_LINK`：真 id 只在 302 的 `Location` 里，
 *    由 `adapters/qishui.ts` 跟一跳取（本文件仍是纯函数，**不发请求**）
 *
 * 什么情况下仍然给「没定位到 id」：host 认出来了但路径里既没有 `playlist_id` 也没有
 * `track_id`（如用户直接粘首页）—— 这种必须让用户重粘，不能猜。
 *
 * @param rawUrl 原始地址
 * @param options 命中的形态
 */
function qishuiResult(
    rawUrl: string,
    options: { kind?: SheetLinkKind; sheetId?: string; needsResolve?: boolean; reason?: string } = {},
): IParsedSheetLink {
    return {
        platform: "qishui",
        supported: true,
        kind: options.kind ?? "unknown",
        sheetId: options.sheetId ?? null,
        rawUrl,
        needsResolve: options.needsResolve ?? false,
        reason: options.reason,
    };
}

/**
 * 酷狗链接的统一结果构造。
 *
 * 酷狗永远是「认出平台但可能没拿到 id」——`supported` 一律为 true，
 * 让调用方路由到 kg 适配器，由它给出面向用户的具体文案（而不是笼统的「无法识别」）。
 */
function kgResult(
    reason: string,
    rawUrl: string,
    options: { kind?: SheetLinkKind; sheetId?: string; needsResolve?: boolean } = {},
): IParsedSheetLink {
    return {
        platform: "kg",
        supported: true,
        kind: options.kind ?? "unknown",
        sheetId: options.sheetId ?? null,
        rawUrl,
        needsResolve: options.needsResolve ?? false,
        reason,
    };
}

/**
 * 酷我链接的统一结果构造（T36：**只做识别**，解析由 kw 适配器负责）。
 *
 * @param reason 说明
 * @param rawUrl 原始地址
 * @param options 可选 kind / id
 * @returns 解析结果
 */
function kwResult(
    reason: string,
    rawUrl: string,
    options: { kind?: SheetLinkKind; sheetId?: string } = {},
): IParsedSheetLink {
    return {
        platform: "kw",
        supported: true,
        kind: options.kind ?? "unknown",
        sheetId: options.sheetId ?? null,
        rawUrl,
        needsResolve: false,
        reason,
    };
}

/**
 * 「只导入、不解析」的统一结果（`mg` / `hw` / `am`）。
 *
 * ⚠️ 汽水**已经不在**这条路上：它现在有真实适配器（`adapters/qishui.ts`），
 * 识别结果直接是 `OK`（长链）或 `SHORT_LINK`（短链）。
 *
 * @param platform 平台
 * @param reason 面向用户的说明
 * @param rawUrl 原始地址
 * @param sheetId 能拿到的 id（仅用于展示，不用于请求）
 * @returns 解析结果（`state: "IMPORT_ONLY"`，调用方必须零请求）
 */
function importOnlyResult(
    platform: ParsedPlatform,
    reason: string,
    rawUrl: string,
    sheetId: string | null = null,
): IParsedSheetLink {
    return {
        platform,
        supported: false,
        kind: "unknown",
        sheetId,
        rawUrl,
        needsResolve: false,
        state: "IMPORT_ONLY",
        reason,
    };
}

/**
 * 解析「裸 id」（BARE_ID 态）。
 *
 * 两种输入：纯数字串，或带 `specialid=` 但没有 host 的裸参数。
 * - 有 `forcedPlatform`（且是四家之一）→ `BARE_ID`
 * - 没有 → `UNKNOWN`（并提示补平台，不能猜）
 *
 * @param text 用户输入
 * @param forcedPlatform 调用方指定的平台
 * @returns 结果；不是裸 id 输入时返回 null
 */
function parseBareId(text: string, forcedPlatform?: string): IParsedSheetLink | null {
    const content = String(text ?? "").trim();
    let id: string | null = null;
    if (BARE_ID_PATTERN.test(content)) {
        id = content;
    } else {
        const match = SPECIALID_PATTERN.exec(content);
        if (match) {
            id = match[1];
        }
    }
    if (!id) {
        return null;
    }
    const platform = String(forcedPlatform ?? "").trim().toLowerCase();
    if (!platform || !RESOLVABLE_PLATFORM_KEYS.has(platform)) {
        return {
            platform: "unknown",
            supported: false,
            kind: "unknown",
            sheetId: null,
            rawUrl: null,
            needsResolve: false,
            state: "UNKNOWN",
            reason: "只识别到一个歌单 id，请同时指定它属于哪个平台（网易云 / QQ 音乐 / 酷狗 / 酷我 / 汽水）",
        };
    }
    return {
        platform: platform as ParsedPlatform,
        supported: true,
        kind: "sheet",
        sheetId: id,
        rawUrl: null,
        needsResolve: false,
        state: "BARE_ID",
        reason: `已识别为歌单 id ${id}（按 ${platform} 解析）`,
    };
}

/** 从文本里提取全部 http(s) URL（去掉尾随标点与中文标点） */
export function extractUrls(text: string): string[] {
    if (typeof text !== "string" || !text) return [];
    const matches = text.match(/https?:\/\/[^\s"'<>，。；、）】》]+/gi) ?? [];
    return matches
        .map((url) => url.replace(/[),.;:!?]+$/g, ""))
        .filter((url) => url.length > "https://".length);
}

/** 安全地解析 URL，失败返回 null（不抛错） */
function safeParseUrl(url: string): URL | null {
    try {
        return new URL(url);
    } catch {
        return null;
    }
}

/**
 * 取 query 参数，**同时兼顾 hash 路由**：
 * `https://music.163.com/#/playlist?id=123` 的 `id` 在 hash 里。
 */
function getQueryParam(url: URL, key: string): string | null {
    const direct = url.searchParams.get(key);
    if (direct) return direct;
    const hashIndex = url.hash.indexOf("?");
    if (hashIndex >= 0) {
        const hashQuery = new URLSearchParams(url.hash.slice(hashIndex + 1));
        const fromHash = hashQuery.get(key);
        if (fromHash) return fromHash;
    }
    return null;
}

/** 取 hash 里的路径部分（`#/playlist` → `/playlist`） */
function getHashPath(url: URL): string {
    const hash = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
    const queryIndex = hash.indexOf("?");
    return queryIndex >= 0 ? hash.slice(0, queryIndex) : hash;
}

/** 是否纯数字 id */
function isNumericId(value: string | null): value is string {
    return typeof value === "string" && /^\d+$/.test(value);
}

/** 解析单条 URL（内部实现，不补 `state`；对外请用 `parseUrl`） */
function parseUrlRaw(rawUrl: string): IParsedSheetLink {
    const url = safeParseUrl(rawUrl);
    if (!url) return unknownResult("链接格式不合法", rawUrl);

    const host = url.hostname.toLowerCase();
    const path = url.pathname.replace(/\/+$/, "");
    const hashPath = getHashPath(url);
    const fullPath = `${path}${hashPath}`;

    // ---------- 汽水音乐（先判，避免误落进 other 分支） ----------
    // 实测结论：SSR 直出 + beta-luna 免签接口 → 现在**能真解析**，不再是 IMPORT_ONLY。
    if (host === "qishui.douyin.com") {
        // 短链 `https://qishui.douyin.com/s/xxxxx/`：真 id 藏在 302 的 Location 里
        if (/^\/s\/[A-Za-z0-9_-]+$/.test(path)) {
            return qishuiResult(rawUrl, {
                needsResolve: true,
                reason: "汽水分享短链，需要先跟一跳取到歌单 / 单曲 id",
            });
        }
        // 少数场景会带完整参数（如 `qishui.douyin.com/share?playlist_id=`）
        const direct = /(?:playlist_id|track_id)=(\d{10,20})/.exec(rawUrl);
        if (direct) {
            return qishuiResult(rawUrl, {
                kind: direct[0].startsWith("track_id=") ? "song" : "sheet",
                sheetId: direct[1],
            });
        }
        return qishuiResult(rawUrl, {
            reason: "这是汽水短链/分享页，但链接里没有歌单 id，请重新复制分享链接",
        });
    }
    if (host.endsWith("douyin.com") || host.endsWith("iesdouyin.com")) {
        const qishuiPath = /qishui/i.test(fullPath) || /qishui/i.test(rawUrl);
        if (!qishuiPath) {
            return unknownResult("这是抖音链接，但不是汽水音乐的歌单或单曲链接", rawUrl);
        }
        // `music.douyin.com/qishui/share/playlist?playlist_id=xxx`（SSR 直出页）
        const playlistId = getQueryParam(url, "playlist_id");
        if (isNumericId(playlistId)) {
            return qishuiResult(rawUrl, { kind: "sheet", sheetId: playlistId });
        }
        // `music.douyin.com/qishui/share/track?track_id=xxx`（SSR 单曲页）
        const trackId = getQueryParam(url, "track_id");
        if (isNumericId(trackId)) {
            return qishuiResult(rawUrl, { kind: "song", sheetId: trackId });
        }
        // 兜底：id 可能只出现在 hash query 或路径里
        const fallback = /(?:playlist_id|track_id)=(\d{10,20})/.exec(rawUrl);
        if (fallback) {
            return qishuiResult(rawUrl, {
                kind: fallback[0].startsWith("track_id=") ? "song" : "sheet",
                sheetId: fallback[1],
            });
        }
        return qishuiResult(rawUrl, {
            reason: "这是汽水音乐链接，但没定位到歌单 / 单曲 id（请复制分享卡片里的完整链接）",
        });
    }

    // ---------- 网易云 ----------
    if (host === "163cn.tv" || host.endsWith(".163cn.tv")) {
        // 网易云官方短链：内容形如 `https://163cn.tv/xxxxx`，需 HEAD 展开
        return {
            platform: "wy",
            supported: true,
            kind: "unknown",
            sheetId: null,
            rawUrl,
            needsResolve: true,
            reason: "网易云短链，需先展开为完整链接",
        };
    }
    if (host.endsWith("music.163.com") || host === "music.163.com" || host === "y.music.163.com") {
        // /playlist?id=xxx 、 /#/playlist?id=xxx 、 /discover/toplist?id=xxx
        if (/\/playlist/.test(fullPath) || /\/discover\/(toplist|playlist)/.test(fullPath)) {
            const id = getQueryParam(url, "id");
            if (isNumericId(id)) {
                return {
                    platform: "wy",
                    supported: true,
                    kind: "sheet",
                    sheetId: id,
                    rawUrl,
                    needsResolve: false,
                };
            }
            return unknownResult("网易云歌单链接里没有有效 id", rawUrl);
        }
        // /song?id=xxx 、 /#/song?id=xxx
        if (/\/song/.test(fullPath)) {
            const id = getQueryParam(url, "id");
            if (isNumericId(id)) {
                return {
                    platform: "wy",
                    supported: true,
                    kind: "song",
                    sheetId: id,
                    rawUrl,
                    needsResolve: false,
                };
            }
            return unknownResult("网易云单曲链接里没有有效 id", rawUrl);
        }
        // 电台 / 专辑等其它形态：能认出平台，但不当作歌单导入
        return unknownResult("这是网易云链接，但不是歌单或单曲链接", rawUrl);
    }

    // ---------- QQ 音乐 ----------
    if (host === "c6.y.qq.com" && /\/base\/fcgi-bin\/u/.test(path)) {
        // QQ 音乐短链 `https://c6.y.qq.com/base/fcgi-bin/u?__=xxxx`
        return {
            platform: "tx",
            supported: true,
            kind: "unknown",
            sheetId: null,
            rawUrl,
            needsResolve: true,
            reason: "QQ 音乐短链，需先展开为完整链接",
        };
    }
    if (host.endsWith("y.qq.com")) {
        // https://y.qq.com/n/ryqq/playlist/8768409528
        const pathMatch = fullPath.match(/\/playlist\/(\d+)/);
        if (pathMatch) {
            return {
                platform: "tx",
                supported: true,
                kind: "sheet",
                sheetId: pathMatch[1],
                rawUrl,
                needsResolve: false,
            };
        }
        // 旧版：https://y.qq.com/portal/playlist/123456.html
        const legacyMatch = fullPath.match(/\/playlist\/(\d+)\.html/);
        if (legacyMatch) {
            return {
                platform: "tx",
                supported: true,
                kind: "sheet",
                sheetId: legacyMatch[1],
                rawUrl,
                needsResolve: false,
            };
        }
        // 分享页：https://i.y.qq.com/n2/m/share/details/taoge.html?id=8768409528
        const idParam = getQueryParam(url, "id") ?? getQueryParam(url, "disstid");
        if (/taoge|playlist|disstid/.test(fullPath) && isNumericId(idParam)) {
            return {
                platform: "tx",
                supported: true,
                kind: "sheet",
                sheetId: idParam,
                rawUrl,
                needsResolve: false,
            };
        }
        // 单曲：https://y.qq.com/n/ryqq/songDetail/0039MnYb0qxYhV
        const songMatch = fullPath.match(/\/songDetail\/([0-9A-Za-z]+)/);
        if (songMatch) {
            return {
                platform: "tx",
                supported: true,
                kind: "song",
                sheetId: songMatch[1],
                rawUrl,
                needsResolve: false,
            };
        }
        return unknownResult("这是 QQ 音乐链接，但不是歌单或单曲链接", rawUrl);
    }

    // ---------- 酷狗音乐 ----------
    // 先判「展开也没用」的两类，避免它们落到下面的通用分支被当成普通页面。
    if (/^t\d*\.kugou\.com$/.test(host)) {
        // 分享短链 `https://t1.kugou.com/5hhxx6eEuV2`
        // → 302 到 `activity.kugou.com/share/v-xxx/index.html?...specialid=-2147483648`
        //   真 id 藏在 `global_specialid=collection_3_<uid>_<n>_<n>` 里，是 App 端才认的形态。
        // 标 `needsResolve` 让适配器给出「请复制完整歌单链接」，**不做 HEAD 展开**（展开也没用）。
        return kgResult("酷狗分享短链，落点是空壳 H5 页，纯 HTTP 拿不到歌单 id", rawUrl, {
            needsResolve: true,
        });
    }
    if (host === "activity.kugou.com" && /\/share\//.test(fullPath)) {
        // 短链的落点页：13452 字节，无曲目数据，6 个 JS 里都不含 `global_specialid`
        return kgResult("酷狗分享页是空壳 H5，页面里没有歌单数据", rawUrl);
    }
    if (host === "kugou.com" || host.endsWith(".kugou.com")) {
        // 歌单：https://www.kugou.com/yy/special/single/709458.html
        const specialMatch = fullPath.match(/\/yy\/special\/single\/(\d+)/);
        if (specialMatch) {
            return kgResult("酷狗歌单链接", rawUrl, { kind: "sheet", sheetId: specialMatch[1] });
        }
        // 单曲：https://www.kugou.com/mixsong/76e919b3.html
        // ⚠️ 这是**单曲**不是歌单，绝不能当歌单去解析（否则会拿一个 hex 当 specialid 去请求）
        const mixMatch = fullPath.match(/\/mixsong\/([0-9A-Za-z]+)/);
        if (mixMatch) {
            return kgResult("酷狗单曲链接", rawUrl, { kind: "song", sheetId: mixMatch[1] });
        }
        return kgResult("这是酷狗链接，但不是歌单或单曲链接", rawUrl);
    }

    // ---------- 酷狗单曲分享页（h5.kg.qq.com） ----------
    if (host === "h5.kg.qq.com") {
        const singleId =
            getQueryParam(url, "hash") ??
            getQueryParam(url, "id") ??
            fullPath.match(/\/([0-9A-Za-z]{6,})\/?$/)?.[1] ??
            null;
        return singleId
            ? kgResult("酷狗单曲分享页", rawUrl, { kind: "song", sheetId: singleId })
            : kgResult("这是酷狗单曲分享页，但没定位到单曲 id", rawUrl);
    }

    // ---------- 酷我音乐（T36：只做识别，解析交给 T42 的 kw 适配器） ----------
    if (host === "kuwo.cn" || host.endsWith(".kuwo.cn")) {
        // 歌单：https://m.kuwo.cn/newh5app/playlist_detail/1234567
        //       https://www.kuwo.cn/playlist_detail/1234567
        const sheetMatch = fullPath.match(/\/playlist_detail\/(\d+)/);
        if (sheetMatch) {
            return kwResult("酷我歌单链接", rawUrl, { kind: "sheet", sheetId: sheetMatch[1] });
        }
        // 单曲：https://www.kuwo.cn/play_detail/123456
        const songMatch = fullPath.match(/\/play_detail\/(\d+)/);
        if (songMatch) {
            return kwResult("酷我单曲链接", rawUrl, { kind: "song", sheetId: songMatch[1] });
        }
        return kwResult("这是酷我链接，但没定位到歌单 id（请复制完整歌单链接）", rawUrl);
    }

    // ---------- 咪咕 / 华为 / Apple Music（只导入元数据，零请求） ----------
    if (host === "migu.cn" || host.endsWith(".migu.cn")) {
        const mgId = fullPath.match(/\/playlist\/(\d+)/)?.[1] ?? null;
        return importOnlyResult(
            "mg",
            "已识别为咪咕音乐歌单，暂不支持在线解析：咪咕网页已改为客户端渲染，App 接口需要签名。请在咪咕音乐 App 内查看",
            rawUrl,
            mgId,
        );
    }
    if (host === "music.cloud.huawei.com") {
        const hwId = getQueryParam(url, "listid") ?? getQueryParam(url, "id") ?? null;
        return importOnlyResult(
            "hw",
            "已识别为华为音乐歌单，暂不支持在线解析，请在华为音乐 App 内查看",
            rawUrl,
            hwId,
        );
    }
    if (host === "music.apple.com") {
        const amId =
            fullPath.match(/\/playlist\/(?:[^/?#]+\/)?(pl\.(?:u-)?[A-Za-z0-9]+)/)?.[1] ?? null;
        return importOnlyResult(
            "am",
            "已识别为 Apple Music 歌单，暂不支持在线解析，请在 Apple Music 内查看",
            rawUrl,
            amId,
        );
    }

    return unknownResult(
        "无法识别的链接，目前只支持网易云音乐、QQ 音乐、酷狗音乐、酷我音乐、咪咕音乐、汽水音乐、华为音乐与 Apple Music",
        rawUrl,
    );
}

/**
 * 五态的默认中文提示（保证**任何一态都有面向用户的话**，不许静默返回 undefined）。
 *
 * @param state 五态
 * @param parsed 解析结果
 * @returns 提示文案
 */
function defaultReasonFor(state: ParsedLinkState, parsed: IParsedSheetLink): string {
    const name = getPlatformDisplayName(parsed.platform);
    switch (state) {
        case "OK":
            return `已识别为${name}${parsed.kind === "song" ? "单曲" : "歌单"}（${parsed.sheetId ?? "-"}）`;
        case "SHORT_LINK":
            return `已识别为${name}短链，需要先展开为完整链接`;
        case "BARE_ID":
            return `已识别为歌单 id ${parsed.sheetId ?? "-"}`;
        case "IMPORT_ONLY":
            return "该平台只支持在 App 内导入，无法在线解析";
        default:
            return "没识别出可用的歌单链接，请粘贴完整的分享链接";
    }
}

/**
 * 解析单条 URL，并补上五态 + 中文提示（T36）。
 *
 * `parseUrlRaw` 保持原有返回形状（不塞 state），本函数只做「新增可选字段」的包装 ——
 * 这样 `kind` / `platform` 的所有既有语义一个字节都没动。
 *
 * @param rawUrl 原始链接
 * @returns 解析结果（带 `state` 与 `reason`）
 */
export function parseUrl(rawUrl: string): IParsedSheetLink {
    const parsed = parseUrlRaw(rawUrl);
    const state = parsed.state ?? deriveLinkState(parsed);
    return {
        ...parsed,
        state,
        reason: parsed.reason ?? defaultReasonFor(state, parsed),
    };
}

/** `parseSheetLink` 的可选参数 */
export interface IParseSheetLinkOptions {
    /**
     * 调用方已确定平台时传入（`BARE_ID` 态要用它决定「这个 id 按哪个平台解析」）。
     *
     * 不传时纯 id 输入会被判 `UNKNOWN`（并提示补平台）—— 猜平台比让用户点两下更糟。
     */
    forcedPlatform?: string;
}

/**
 * 从任意分享文本里识别平台与歌单 id。
 *
 * @example
 * parseSheetLink("分享自网易云音乐：xxx的电台 https://music.163.com/playlist?id=65330810")
 * // → { platform: "wy", kind: "sheet", sheetId: "65330810", ... }
 *
 * @example
 * parseSheetLink("65330810", { forcedPlatform: "wy" })
 * // → { platform: "wy", kind: "sheet", sheetId: "65330810", state: "BARE_ID", ... }
 *
 * @param text 分享文本或链接
 * @param options 可选（`forcedPlatform`）
 * @returns 解析结果（带五态 `state`）
 */
export function parseSheetLink(text: string, options: IParseSheetLinkOptions = {}): IParsedSheetLink {
    const content = typeof text === "string" ? text.trim() : "";
    if (!content) return unknownResult("请粘贴歌单链接或分享文本");

    const urls = extractUrls(content);
    if (!urls.length) {
        // 纯 id / `specialid=` 裸参数：能落成 BARE_ID（需 forcedPlatform），否则明确要求补平台
        const bare = parseBareId(content, options.forcedPlatform);
        if (bare) {
            return bare;
        }
        return unknownResult("没有在文本里找到链接，请粘贴网易云 / QQ 音乐 / 酷狗 / 酷我的歌单链接", null);
    }

    // 优先返回「已识别且拿到 id」的结果；否则返回第一个识别到的（如短链）
    let fallback: IParsedSheetLink | null = null;
    for (const url of urls) {
        const parsed = parseUrl(url);
        if (parsed.supported && parsed.sheetId) return parsed;
        if (parsed.platform !== "unknown" && !fallback) fallback = parsed;
    }
    return (
        fallback ??
        unknownResult(
            "无法识别的链接，目前只支持网易云音乐、QQ 音乐、酷狗音乐、酷我音乐、咪咕音乐、汽水音乐、华为音乐与 Apple Music",
            urls[0],
        )
    );
}

/** 平台中文名（UI 提示用） */
export function getPlatformDisplayName(platform: ParsedPlatform): string {
    switch (platform) {
        case "wy":
            return "网易云音乐";
        case "tx":
            return "QQ 音乐";
        case "kg":
            return "酷狗音乐";
        case "kw":
            return "酷我音乐";
        case "mg":
            return "咪咕音乐";
        case "hw":
            return "华为音乐";
        case "am":
            return "Apple Music";
        case "qishui":
            return "汽水音乐";
        default:
            return "未知平台";
    }
}
