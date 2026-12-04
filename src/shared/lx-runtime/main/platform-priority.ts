/**
 * @file lx-runtime/main/platform-priority.ts
 * @description
 * 两级平台优先级（ARCHITECTURE §3.12，D-24；R3 / T5a 扩展通用池）。
 *
 * ## 唯一真源
 * 取址候选平台顺序**只允许**在这个函数里定义。别处再写一份顺序表 = 迟早写反。
 *
 * ## 最容易写反的一条
 * **「歌曲自身平台最前」，不是「wy 永远第一」。**
 *
 * | 歌曲 platform | 返回 |
 * | --- | --- |
 * | `wy` | `["wy", "tx", "kg", "kw", "qishui", "bodian", "mg"]` |
 * | `tx` | `["tx", "wy", "kg", "kw", "qishui", "bodian", "mg"]` ← 先 tx！ |
 * | `kw` | `["kw", "wy", "tx", "kg", "qishui", "bodian", "mg"]` |
 * | 外部平台（汽水 / 波点 / 咪咕等） | `[自身, ...通用池]`（不再只追加 kg） |
 * | 空 / 非法 | `通用池` + warning（不抛错） |
 * | `crossPlatformResolve === false` | `[platform]`（只试自身平台） |
 *
 * 原因：同平台同 id 可以直接取址（便宜、不会放错歌）；跨平台必须**重新搜索匹配**
 * （贵，且可能匹配到同名不同版本）。所以自身平台永远优先，其它平台只是兜底。
 *
 * ## R3 为什么把「通用池」扩到五家（含酷我）
 *
 * 旧的兜底是「wy/tx + 外部平台再补一个 kg」。真机取证证明：wy 常被限流、
 * tx 也常全挂，一旦两家都失败，来自酷我 / 汽水 / 波点的歌就**一点点机会都没有**。
 * 而酷我 `kw` 与酷狗 `kg` 都有稳定、可按关键词搜索的适配器，把它们纳入通用池后，
 * 自身平台失败后能继续往下试，显著提升可播率。
 *
 * 池内平台都只是「候选」：真正取址时 `resolve-orchestrator` 会按平台查源，
 * 没有音源脚本的平台自然落到 `noSource` 跳过（不改变搜索 / 榜单 / 漫游的平台清单）。
 *
 * ## T5a 为什么再补咪咕 `mg`（池从六家扩到七家）
 *
 * `mg`（咪咕）要能「播自己平台的歌」就必须进池 —— 否则咪咕的歌连自身平台都拿不到候选。
 *
 * W4 起 `mg` **搜索适配器已接入**（`adapters/migu.ts`），因此它同时也进了
 * `cross-match.ts` 的 `CROSS_MATCH_TARGETS`：其它平台的歌可以跨平台匹配到咪咕，
 * 咪咕也能作为兜底候选。顺序维持 `mg` 在末尾（历史基线不动），只改注释不改变量。
 *
 * 真实 mg 音源脚本的 id 口径（`copyrightId` / `contentId` / `songId`）留 W7 真机联调。
 *
 * 本函数**纯函数、无 IO**，不读配置 —— 配置由调用方转成 `options` 传入，便于单测。
 */

/**
 * 通用兜底池（R3 + T5a）：自身平台之后依次尝试的候选平台。
 *
 * 顺序即优先级。`wy` 在 `tx` 之前是历史实测结论（wy 走官方 CDN 直链更稳）；
 * 其后补上 `kg` / `kw` / `qishui` / `bodian`，让「外部平台不再只追加 kg」；
 * T5a 末尾追加 `mg`（咪咕；W4 起它也是跨平台匹配目标，见文件头说明）。
 *
 * 各平台在 `cross-match` 的严格程度不同（kg/qishui/bodian/mg 要求双方时长都已知），
 * 但这只影响「是否判成同一首」，不影响候选顺序。
 */
export const UNIVERSAL_POOL: readonly string[] = ["wy", "tx", "kg", "kw", "qishui", "bodian", "mg"];

/** 平台优先级选项 */
export interface IPlatformPriorityOptions {
    /**
     * 是否允许跨平台兜底，对应 `playMusic.crossPlatformResolve`。
     * `false` 时只返回歌曲自身平台。默认 `true`。
     */
    crossPlatformResolve?: boolean;
    /**
     * 已启用的平台白名单（P3：`private.sourceRouting.platformRoute.enabled`）。
     *
     * - 不传（`undefined`）= 全部 {@link UNIVERSAL_POOL} 平台参与（历史行为）；
     * - 传入时（**包括空数组**），白名单外的**通用池平台**一律不参与（关闭的平台零请求）；
     *   `[]` 表示「全部平台都被关闭」→ 返回空候选（零请求），**绝不偷偷回退到全部启用**
     *   （对齐 `docs/SOURCE-ROUTING-DESIGN.md` §7.4）；
     * - 自身平台：若它属于通用池，同样要在白名单里才保留（关闭自身平台 → 跳过自身阶段）；
     *   若它是通用池之外的自定义平台，则不受此白名单约束（兼容旧自定义源）。
     */
    enabledPlatforms?: readonly string[];
    /**
     * 平台顺序（P3：由 `rankPlatforms` 按 `platformRoute` 算出）。
     *
     * 只认 {@link UNIVERSAL_POOL} 里的平台；未列出的平台按基线追加到末尾。
     * 不传 = 沿用 {@link UNIVERSAL_POOL} 基线顺序（零行为变化）。
     */
    platformOrder?: readonly string[];
    /** 告警回调（platform 为空等），不传则静默 */
    onWarn?: (message: string, extra?: unknown) => void;
}

/**
 * 归一化平台池顺序。
 *
 * @param platformOrder 外部排序（可含脏值）
 * @returns 只含通用池平台的有序数组（缺项按基线追加）
 */
function resolvePoolOrder(platformOrder?: readonly string[]): string[] {
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const raw of platformOrder ?? []) {
        const key = String(raw ?? "").trim();
        if (!key || seen.has(key) || !UNIVERSAL_POOL.includes(key)) {
            continue;
        }
        seen.add(key);
        ordered.push(key);
    }
    for (const platform of UNIVERSAL_POOL) {
        if (!seen.has(platform)) {
            seen.add(platform);
            ordered.push(platform);
        }
    }
    return ordered;
}

/**
 * 取一首歌的取址候选平台顺序。
 *
 * @param musicItem 音乐条目（只读 `platform` 字段）
 * @param options 选项
 * @returns 去重后的平台 key 数组，**第一项恒为歌曲自身平台**（存在且未被关闭时）
 *
 * @example
 * getPlatformPriority({ platform: "tx" })   // ["tx", "wy", "kg", "kw", "qishui", "bodian", "mg"]
 * getPlatformPriority({ platform: "kw" })   // ["kw", "wy", "tx", "kg", "qishui", "bodian", "mg"]
 * getPlatformPriority({ platform: "mg" })   // ["mg", "wy", "tx", "kg", "kw", "qishui", "bodian"]
 * getPlatformPriority({ platform: "wy" }, { enabledPlatforms: ["tx"] }) // ["tx", ...]（wy 被关闭）
 */
export function getPlatformPriority(
    musicItem: { platform?: string } | null | undefined,
    options: IPlatformPriorityOptions = {},
): string[] {
    const allowCross = options.crossPlatformResolve !== false;
    const rawPlatform = typeof musicItem?.platform === "string" ? musicItem.platform.trim() : "";
    // 只要「传了数组」就视为启用过滤：空数组 = 全部关闭（零请求），与「undefined = 不过滤」区分开
    const hasEnabledFilter = Array.isArray(options.enabledPlatforms);
    const enabledSet = hasEnabledFilter ? new Set(options.enabledPlatforms) : null;
    const pool = resolvePoolOrder(options.platformOrder).filter(
        (platform) => !enabledSet || enabledSet.has(platform),
    );

    if (!rawPlatform) {
        options.onWarn?.("getPlatformPriority: musicItem.platform 为空，退回通用池兜底顺序", musicItem);
        return [...pool];
    }

    // 用户显式「精确档位」：只试自身平台（与历史行为一致）
    if (!allowCross) {
        return [rawPlatform];
    }

    /**
     * 自身平台是否保留：
     * - 无白名单 → 保留（历史行为）；
     * - 自身属于通用池 → 必须在白名单里（关闭的平台零请求）；
     * - 自身是通用池之外的自定义平台 → 不受路由开关约束（兼容旧自定义源）。
     */
    const selfInPool = UNIVERSAL_POOL.includes(rawPlatform);
    const selfAllowed = !enabledSet || !selfInPool || enabledSet.has(rawPlatform);

    // 自身平台最前，其后按通用池；`Set` 天然去重（防 ["wy","wy"]）
    const ordered: string[] = [];
    const seen = new Set<string>();
    const candidates = selfAllowed ? [rawPlatform, ...pool] : [...pool];
    for (const platform of candidates) {
        if (!platform || seen.has(platform)) {
            continue;
        }
        seen.add(platform);
        ordered.push(platform);
    }
    return ordered;
}

/**
 * 判断「这次取址是否需要跨平台搜索匹配」。
 *
 * 语义：只有平台切换时才需要 `matchMusicItem()`；同平台直接用原 id。
 *
 * @param fromPlatform 歌曲自身平台
 * @param targetPlatform 本轮候选平台
 * @returns 是否需要重新匹配
 */
export function needsCrossMatch(fromPlatform: string | undefined, targetPlatform: string): boolean {
    const from = String(fromPlatform ?? "").trim();
    if (!from) {
        return true;
    }
    return from !== targetPlatform;
}
