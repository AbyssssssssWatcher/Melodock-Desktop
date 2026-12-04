/**
 * @file main/folia/provider-timeout.ts
 * @description `/melo/provider/*` 的**应答预算策略**（纯函数，可离线单测）。
 *
 * ## 为什么超时不能是一个数字
 *
 * 旧实现给所有 action 一律 10 秒（`provider-bridge.ts` 的 `RESPONSE_TIMEOUT_MS`）。
 * 但这两类 action 的耗时量级差了一个数量级：
 *
 * | 类别 | action | 真实耗时 |
 * | --- | --- | --- |
 * | 纯本地读 | `local` / `playlists` / `playlistTracks` / `albums` / `favoriteState` | 毫秒级（IndexedDB / store 快照） |
 * | 打平台 | `daily` / `personalFm` / `recommendedPlaylists` / `explore` / `search` / `artist` / `playlistTracks(账号歌单)` | 数秒，慢网能到十几秒（真机日志里单首歌取址跨 20~40 秒） |
 *
 * 一个统一的 10 秒会把「慢」直接判成「空」：真机日志里 8 秒的虚拟歌单超时就是同一个病。
 * 分类之后，慢的那一类有足够预算把答案带回来，快的那一类仍然很快失败（用户不用干等）。
 *
 * ## 另一个被这个预算掩盖的问题：并发重复请求
 *
 * Folia 的页面会重试（`MelodockRequestError` 之后界面给「刷新」入口），而每个重试都是
 * 一次全新的平台取数。所以 bridge 还会按 `action + params` 合并**同时进行**的相同请求
 * （见 {@link providerRequestKey}）—— 重试不会把平台请求数翻倍。
 */

/**
 * 轻量 action 的应答预算（毫秒）。
 *
 * 这类 action 全是内存 / IndexedDB 读，正常在几十毫秒内完成；8 秒还没答说明主窗口
 * 卡死或未就绪，继续等也不会变好 —— 早失败让界面早点给「重试」。
 */
export const PROVIDER_TIMEOUT_LIGHT_MS = 8_000;

/**
 * 需要打平台的 action 的应答预算（毫秒）。
 *
 * 45 秒：日推 / 探索 / 搜索都是「多平台串行 + 每家多页」，慢网下单家一次就要十几秒；
 * 上界必须大于「用户点刷新之前愿意等」的心理预期，同时给 Folia 的 fetch 一个明确的
 * 结束点（它自己没有超时）。
 */
export const PROVIDER_TIMEOUT_HEAVY_MS = 45_000;

/**
 * 需要打平台、慢是常态的 action。
 *
 * 注意 `playlistTracks` 不在里面：它既是「本地歌单」（毫秒级）也是「账号歌单 / 榜单」
 * （要打平台），无法静态区分 —— 折中给 {@link PROVIDER_TIMEOUT_MEDIUM_MS}。
 */
const HEAVY_ACTIONS: ReadonlySet<string> = new Set([
    "daily",
    "personalFm",
    "recommendedPlaylists",
    "explore",
    "search",
    "artist",
    "accountFeed",
    "accountAlbums",
]);

/**
 * 混合 action 的应答预算（毫秒）：可能是本地读，也可能要打平台。
 *
 * 20 秒 = 足够覆盖「账号歌单 / 榜单取曲目」的一次平台往返，又不至于让本地歌单
 * 因为一次桥故障挂 45 秒。
 */
export const PROVIDER_TIMEOUT_MEDIUM_MS = 20_000;

/**
 * 默认预算（未知 action）。
 *
 * ⚠️ 口径变化（把事实写清，避免下一个人以为没变）：改造前**所有** action 都是
 * 统一的 10 秒；现在未知 action 落到 8 秒（{@link PROVIDER_TIMEOUT_LIGHT_MS}），
 * 因为「未知」几乎都是本地读类接口（其余 action 都在下面的三张表里显式列出）。
 * `provider-bridge.ts` 里的 `RESPONSE_TIMEOUT_MS` 只是**永不触发**的兜底
 * （`resolveProviderTimeoutMs` 永远返回正数），不要把它当真实预算。
 */
export const PROVIDER_TIMEOUT_DEFAULT_MS = PROVIDER_TIMEOUT_LIGHT_MS;
/** 走「中等预算」的 action（既可能纯本地、也可能打平台） */
const MEDIUM_ACTIONS: ReadonlySet<string> = new Set([
    "playlistTracks",
    "albumTracks",
    "lyrics",
    "audioSource",
    "streamUrl",
    "song",
    "refresh",
]);

/**
 * 解析一个 action 的应答预算。
 *
 * @param action 接口名（`/melo/provider/<action>` 的那一段）
 * @returns 毫秒
 */
export function resolveProviderTimeoutMs(action: string): number {
    const name = String(action ?? "").trim();
    if (HEAVY_ACTIONS.has(name)) {
        return PROVIDER_TIMEOUT_HEAVY_MS;
    }
    if (MEDIUM_ACTIONS.has(name)) {
        return PROVIDER_TIMEOUT_MEDIUM_MS;
    }
    return PROVIDER_TIMEOUT_DEFAULT_MS;
}

/** 「无法序列化参数」时的退化序号：保证每次都是独立键，绝不错并 */
let unmergeableSequence = 0;

/**
 * 把一个参数值序列化成**带类型标记**的稳定字符串。
 *
 * ## 为什么不能直接 `JSON.stringify`
 *
 * `undefined` / `null` / `NaN` / `Infinity` / 函数经 `JSON.stringify` 之后都变成
 * `null`，于是 `{limit: undefined}` 与 `{limit: null}` 会得到同一个键而被**误并**成
 * 一次请求。可它们在渲染层的语义并不相同：
 *
 * - `limit: undefined` → `provider-source.ts` 走默认值（60）；
 * - `limit: null` → `Number(null) === 0` → 取 0 条。
 *
 * 两种请求被合并，其中一个调用方就会拿到「另一份语义」的结果。
 * 所以每个值都带 `typeof` 前缀，数字里非有限的再单独标出来。
 *
 * @param value 任意参数值
 * @returns 稳定字符串
 */
function encodeParamValue(value: unknown): string {
    if (value === null) {
        return "null";
    }
    switch (typeof value) {
        case "undefined":
            return "undefined";
        case "number":
            /** `NaN` / `±Infinity` / `-0` 都要与普通数字区分开 */
            if (Number.isNaN(value)) {
                return "number:NaN";
            }
            if (!Number.isFinite(value)) {
                return `number:${value > 0 ? "Infinity" : "-Infinity"}`;
            }
            return `number:${Object.is(value, -0) ? "-0" : String(value)}`;
        case "string":
            return `string:${JSON.stringify(value)}`;
        case "boolean":
            return `boolean:${value ? "true" : "false"}`;
        case "bigint":
            return `bigint:${value.toString()}`;
        case "symbol":
            return "symbol";
        case "function":
            return "function";
        default:
            break;
    }
    /**
     * 对象 / 数组：递归编码，**键名排序**保证 `{a,b}` 与 `{b,a}` 同键。
     * 循环引用交给调用方的 `try/catch` 兜底（走「每次独立键」）。
     */
    if (Array.isArray(value)) {
        return `array:[${value.map((item) => encodeParamValue(item)).join(",")}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `object:{${keys.map((key) => `${JSON.stringify(key)}:${encodeParamValue(record[key])}`).join(",")}}`;
}

/**
 * 一次请求的合并键：同一个 action + 同一份参数 = 同一次取数。
 *
 * 参数按键名排序后编码，`{a:1,b:2}` 与 `{b:2,a:1}` 得到同一个键
 * （Folia 侧不同调用点的参数顺序并不一致）；值带类型标记，见 {@link encodeParamValue}。
 *
 * @param action 接口名
 * @param params 参数
 * @returns 合并键
 */
export function providerRequestKey(action: string, params: Record<string, unknown> | null | undefined): string {
    const name = String(action ?? "");
    try {
        const entries = Object.entries(params ?? {});
        entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
        return `${name}|${entries.map(([key, value]) => `${key}=${encodeParamValue(value)}`).join("&")}`;
    } catch {
        /**
         * 参数里有循环引用 / 会抛错的 getter：**不能**退化成同一个空键（那会把两次
         * 不同的请求错并成一次）。给一个每次都不同的键，等价于「不合并」。
         */
        unmergeableSequence += 1;
        return `${name}|#unmergeable-${unmergeableSequence}`;
    }
}
