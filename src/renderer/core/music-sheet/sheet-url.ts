/**
 * @file sheet-url.ts
 * @description
 * 按「平台 + 远端歌单 id」拼出**可被重新解析回同一平台**的标准歌单链接。
 *
 * ## 为什么要单独一个模块
 * 这个拼接原本只藏在 `importer.ts` 里（`BARE_ID` 态与汽水短链归一用它）。
 * 但「订阅」把同一件事变成了**每次同步都会被复核**的承诺：同步器会拿存进库的
 * `sourceUrl` 重新 `parseSheet`，拼错平台就等于每分钟去拉另一张歌单，
 * 还会连标题一起覆盖（`subscribed-sync.ts` 常规分支）。
 *
 * 历史故障（本模块存在的直接原因）：网络歌单页曾自己写了一句
 * 「`platform === "wy"` 就是网易云，否则一律按 QQ 音乐拼」——
 * kg / kw / qishui 因此全被拼成 `y.qq.com/n/ryqq/playlist/<id>`，
 * 而 kw / qishui 的歌单 id 也是纯数字，于是每次同步都拉到**另一平台的另一张歌单**并整份盖掉。
 *
 * 所以「拼」这件事只能有**一份实现**，且必须与 `url-parser.ts` 的解析规则成对维护。
 * 本模块是纯函数（零依赖、零 IO），单测里直接跑，还带往返断言（拼 → 解 → 同平台）。
 *
 * ⚠️ 不要从 `save-as.ts` 引这里，也不要让这里引 `save-as.ts`：
 * `save-as` 依赖 frontend（进而依赖 Dexie / window），会把本模块拖成不可离线测试。
 *
 * ## 第二种地址：直取平台的伪协议
 *
 * 波点（`bodian`）**没有可公开解析的歌单链接格式**（`bodian.ts` 的 `parseSheet` 恒 `WJ-2004`），
 * 但它的适配器能按「平台 + 歌单 id」直接取数（`getSheetDetail`）。
 * 因此这类平台的订阅源用伪协议表示：
 *
 * ```text
 * melodock://sheet/<platform>/<encodeURIComponent(id)>
 * 例：melodock://sheet/bodian/8002
 * ```
 *
 * 同步器识别到这个前缀后会走 `fetchSheetDetail`（= 适配器 `getSheetDetail`），
 * **不会**拿去 `parseSheet`。见 {@link buildDirectSheetSourceUrl}。
 *
 * ⚠️ 这段伪协议**不能**塞进 `buildSheetUrl`：那个函数的契约是「能被 `url-parser`
 * 解回同一平台同一 id 的标准公开链接」，而 `url-parser` 不认识 `melodock://`。
 * 两个函数各管各的，`resolveSheetSubscribeSource` 负责按平台选对的那个。
 */

/**
 * 能拼出标准歌单链接的平台。
 *
 * 与 `url-parser.ts` 的 `SheetPlatform` 一致（wy / tx / kg / kw / qishui 五家）。
 * `mg` / `hw` / `am` 只做识别（`IMPORT_ONLY`），没有解析实现，故不在此列。
 */
export const SHEET_URL_PLATFORMS = ["wy", "tx", "kg", "kw", "qishui"] as const;

/** 能拼链接的平台 key */
export type SheetUrlPlatform = (typeof SHEET_URL_PLATFORMS)[number];

/**
 * 按平台 + 远端 id 拼出标准歌单链接。
 *
 * 两处用：
 * 1. `BARE_ID` 态（用户只给了 id + 选了平台）；
 * 2. **汽水短链归一**：短链解析成功后把落库的 `sourceUrl` 换成 canonical 长链，
 *    订阅同步将来靠它复活（短链会失效，长链带 `playlist_id` 更稳）；
 * 3. 网络歌单页 / 榜单页的「订阅」：给 `upsertSubscribedSheet` 一个能被同步器
 *    重新解析回**同一平台同一歌单**的源地址。
 *
 * @param platform 平台 key
 * @param id 歌单 id（上游保证非空；空 id 会返回 null，避免拼出 `?id=` 这种残链）
 * @returns 标准链接；未知平台或空 id 返回 null
 */
export function buildSheetUrl(platform: string, id: string): string | null {
    const sheetId = typeof id === "string" ? id.trim() : "";
    if (!sheetId) {
        return null;
    }
    const encoded = encodeURIComponent(sheetId);
    switch (platform) {
        case "wy":
            return `https://music.163.com/playlist?id=${encoded}`;
        case "tx":
            return `https://y.qq.com/n/ryqq/playlist/${encoded}`;
        case "kg":
            return `https://www.kugou.com/yy/special/single/${encoded}.html`;
        case "kw":
            return `https://www.kuwo.cn/playlist_detail/${encoded}`;
        case "qishui":
            // 汽水长链形态：SSR 直出页（`/qishui/share/playlist?playlist_id=`），
            // 适配器会把它转成 luna 的 playlist_id 查询。**路径不能省 `/share/`**：
            // url-parser 的这一分支与适配器的长链识别都按这个形态写的。
            return `https://music.douyin.com/qishui/share/playlist?playlist_id=${encoded}`;
        default:
            return null;
    }
}

/**
 * 这个平台能不能拼出**可同步的**源地址。
 *
 * 不能拼就不要渲染「订阅」按钮 —— 渲染一个点了必然失败的按钮，
 * 或者写一条永远同步不了的订阅（红点常驻），都比「没有这个按钮」更糟。
 *
 * 判定口径与 {@link buildSheetUrl} 严格一致（直接用同一个函数探一次，
 * 不另外维护一张平台白名单，避免两处漂移）。
 *
 * @param platform 平台 key（可空，路由参数可能缺失）
 * @returns 能拼出链接时为 true
 */
export function canBuildSheetUrl(platform?: string): boolean {
    return buildSheetUrl(platform ?? "", "0") !== null;
}

/**************************** 直取平台（没有公开链接格式）的订阅源 ****************************/

/**
 * 直取平台订阅源的伪协议前缀。
 *
 * 格式：`melodock://sheet/<platform>/<encodeURIComponent(id)>`
 * （id 必须 URI 编码：波点「为你推荐」的虚拟 id 是 `discover-<index>`，
 * 编码后仍是单段，解析侧按 `/` 切两段才不会多切）。
 */
export const DIRECT_SHEET_SOURCE_PREFIX = "melodock://sheet/";

/**
 * **没有可解析公开链接、但适配器能按 id 直取**的平台。
 *
 * 当前只有波点：
 * - `adapters/bodian.ts` 的 `parseSheet` 恒 `WJ-2004`（分享链接没有官方文档，不猜）；
 * - 但 `getSheetDetail` 支持真实歌单 id 与 `discover-<index>` 虚拟 id。
 *
 * 新增成员时必须同时确认它实现了 `getSheetDetail`，否则订阅会「有按钮但同步永远失败」。
 */
export const DIRECT_SHEET_SOURCE_PLATFORMS = ["bodian"] as const;

/** 上述集合的元素类型 */
export type DirectSheetSourcePlatform = (typeof DIRECT_SHEET_SOURCE_PLATFORMS)[number];

/**
 * 把任意平台 key 收敛成直取平台（大小写 / 空白容忍）。
 *
 * @param platform 平台 key
 * @returns 白名单内的平台；不在白名单返回 null
 */
function normalizeDirectPlatform(platform?: string): DirectSheetSourcePlatform | null {
    const value = typeof platform === "string" ? platform.trim().toLowerCase() : "";
    return (DIRECT_SHEET_SOURCE_PLATFORMS as readonly string[]).includes(value)
        ? (value as DirectSheetSourcePlatform)
        : null;
}

/**
 * 为「直取平台」拼出订阅源伪协议地址。
 *
 * ⚠️ 这不是可分享的公开链接，**只能**喂给订阅同步器（`syncSubscribedSheet` 的直取分支）。
 * 不要拿去 `PlatformAdapter.parseSheet` —— 波点那边会抛 `WJ-2004`。
 *
 * @param platform 平台 key（当前只有 `bodian`）
 * @param id 平台侧歌单 id（真实数字 id 或 `discover-<index>`）
 * @returns `melodock://sheet/<platform>/<encoded id>`；非直取平台 / 空 id 返回 null
 *
 * @example
 * buildDirectSheetSourceUrl("bodian", "8002"); // "melodock://sheet/bodian/8002"
 * buildDirectSheetSourceUrl("wy", "1");        // null（网易云走公开链接）
 */
export function buildDirectSheetSourceUrl(platform: string, id: string): string | null {
    const key = normalizeDirectPlatform(platform);
    const sheetId = typeof id === "string" ? id.trim() : "";
    if (!key || !sheetId) {
        return null;
    }
    return `${DIRECT_SHEET_SOURCE_PREFIX}${key}/${encodeURIComponent(sheetId)}`;
}

/**
 * 解析直取平台订阅源地址（{@link buildDirectSheetSourceUrl} 的反操作）。
 *
 * 前缀之后**必须正好两段**（platform / id）；平台不在白名单、id 解码失败或为空
 * 都返回 null（调用方据此落 `parseFailed`，不要抛错 —— 一条脏 URL 不该让整轮同步崩掉）。
 *
 * @param url 订阅源地址
 * @returns `{ platform, id }`；不是合法直取地址时 null
 *
 * @example
 * parseDirectSheetSourceUrl("melodock://sheet/bodian/8002");
 * // { platform: "bodian", id: "8002" }
 */
export function parseDirectSheetSourceUrl(
    url: string,
): { platform: DirectSheetSourcePlatform; id: string } | null {
    if (typeof url !== "string") {
        return null;
    }
    const trimmed = url.trim();
    if (!trimmed.toLowerCase().startsWith(DIRECT_SHEET_SOURCE_PREFIX)) {
        return null;
    }
    const segments = trimmed.slice(DIRECT_SHEET_SOURCE_PREFIX.length).split("/");
    if (segments.length !== 2) {
        return null;
    }
    const platform = normalizeDirectPlatform(segments[0]);
    if (!platform) {
        return null;
    }
    let id: string;
    try {
        id = decodeURIComponent(segments[1]).trim();
    } catch {
        // `%` 后面不是合法转义（手改地址栏 / 历史脏数据）
        return null;
    }
    if (!id) {
        return null;
    }
    return { platform, id };
}

/**
 * 这个地址是不是直取平台的订阅源伪协议。
 *
 * 与 `melodock://feed` / `melodock://toplist` 不同：**这两类是历史停用源，本类是在用的**。
 * 同步决策层（`sync-gate`）只跳过前两类，所以这里故意不复用 `isLegacyPseudoSourceUrl`。
 *
 * @param url 订阅源地址
 * @returns 是直取伪协议时为 true
 */
export function isDirectSheetSourceUrl(url?: string | null): boolean {
    return (
        typeof url === "string" && url.trim().toLowerCase().startsWith(DIRECT_SHEET_SOURCE_PREFIX)
    );
}

/** {@link resolveSheetSubscribeSource} 的入参 */
export interface ISheetSubscribeSourceInput {
    /** 平台 key（路由参数，可能缺失） */
    platform?: string;
    /** 平台侧歌单 id（路由参数，可能缺失） */
    listId?: string;
    /** 歌单卡片自带的源地址（可选；`IMusic.IMusicSheetItem.sourceUrl`） */
    sourceUrl?: string | null;
}

/**
 * **「订阅」按钮的显示判据 = 这里返回非 null**，也是落库时写进 `sourceUrl` 的那串。
 *
 * 选择顺序（三类地址的唯一决定处）：
 * 1. **直取平台**（波点）：`melodock://sheet/bodian/<id>` ——
 *    它的分享链接 `parseSheet` 解不了，所以即使卡片带了 `sourceUrl` 也不能用；
 * 2. 卡片自带 `sourceUrl`：沿用旧行为（`??` 语义 —— 空串仍然原样返回，
 *    因此空串时按钮**不显示**，不会被悄悄换成拼出来的链接）；
 * 3. 标准公开链接 `buildSheetUrl`（wy / tx / kg / kw / qishui）。
 *
 * 返回值 `null` 表示这个平台既拼不出可同步地址、也没有直取通道
 * （mg / hw / am / 未知平台）→ 页面**不渲染**订阅按钮。
 *
 * @param input 平台 / 平台侧 id / 卡片自带源地址
 * @returns 订阅源地址；不可订阅时 null
 *
 * @example
 * resolveSheetSubscribeSource({ platform: "bodian", listId: "8002" });
 * // "melodock://sheet/bodian/8002"
 * resolveSheetSubscribeSource({ platform: "wy", listId: "65330810" });
 * // "https://music.163.com/playlist?id=65330810"
 */
export function resolveSheetSubscribeSource(
    input: ISheetSubscribeSourceInput,
): string | null {
    const platform = input?.platform ?? "";
    const listId = input?.listId ?? "";

    const direct = buildDirectSheetSourceUrl(platform, listId);
    if (direct) {
        return direct;
    }

    // 与旧实现 `(sheetItem as ...)?.sourceUrl ?? buildSheetUrl(...)` 逐字一致：
    // `null` / `undefined` 才回落，空串保持原样（按钮不显示）。
    if (input?.sourceUrl !== undefined && input?.sourceUrl !== null) {
        return input.sourceUrl;
    }

    return buildSheetUrl(platform, listId);
}

/** 「已订阅」判据用到的最小歌单字段（结构化类型，不绑死 `IDBMusicSheetItem`） */
export interface ISubscribedSheetLookupLike {
    /** 歌单类型；只有 `subscribed` 参与 */
    type?: string;
    /** 订阅源平台 */
    sourcePlatform?: string;
    /** 订阅源远端 id */
    sourceListId?: string;
}

/**
 * 在本地歌单列表里找「这张远端歌单已经订阅过的那一行」——**订阅按钮的已订阅状态判据**。
 *
 * 分页 / 列表页与详情页必须共用这一份口径，否则按钮会说谎：
 * 历史坑是详情页曾读废弃的 `starredMusicSheets` 偏好表，而订阅落的是
 * `type: "subscribed"` 的真实行，于是点了订阅、按钮也不会变「已订阅」。
 *
 * 判定为**精确相等**（平台与 id 都不做 trim / 大小写归一）：
 * 这两个值就是 `upsertSubscribedSheet` 的去重键，归一会让「同一张歌单判成两张」
 * 或「两张不同歌单判成一张」，两种都是错。
 *
 * @param sheets 本地歌单列表（`useAllSheets()`）
 * @param platform 当前页平台（路由参数）
 * @param listId 当前页平台侧 id（路由参数）
 * @returns 命中的订阅行；未订阅 / 参数缺失时为 `undefined`
 *
 * @example
 * findSubscribedSheet(allSheets, "bodian", "8002")?.id; // 已订阅时返回该行 id
 */
export function findSubscribedSheet<T extends ISubscribedSheetLookupLike>(
    sheets: readonly T[] | null | undefined,
    platform?: string,
    listId?: string,
): T | undefined {
    if (!sheets?.length || !platform || !listId) {
        return undefined;
    }
    return sheets.find(
        (sheet) =>
            sheet?.type === "subscribed" &&
            sheet.sourcePlatform === platform &&
            sheet.sourceListId === listId,
    );
}
