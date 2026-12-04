/**
 * @file platform-adapter/main/registry.ts
 * @description
 * 适配器注册表（T11 验收 3）：**按平台取适配器 / 列可用适配器 / 从链接自动分发**。
 *
 * `tier` 语义（ARCHITECTURE §7.1）：
 * - `1` = P0 交付、已实测可用（wy / tx）
 * - `0` = 仅接口位，不暴露给 UI（qishui）
 *
 * R4 要加 kg / kw 时，只需在 `BUILTIN_ADAPTERS` 里挂上实现（或调 `registerAdapter`），
 * 上层（T14/T15/T16）不用改一行。
 */

import { makeWjError } from "@shared/utils/error";
import { parseSheetLink } from "./url-parser";
import { resolveUrlLike } from "./short-link";
import { wyAdapter } from "./adapters/wy";
import { txAdapter } from "./adapters/tx";
import { kgAdapter } from "./adapters/kg";
import { kwAdapter } from "./adapters/kw";
import { qishuiAdapter } from "./adapters/qishui";
import { bodianAdapter } from "./adapters/bodian";
import { miguAdapter } from "./adapters/migu";
import type {
    IPlatformAdapter,
    IPlatformSearchResult,
    IParseSheetResult,
    SheetPlatform,
} from "./types";

/**
 * 内置适配器（key 用 `string`：R4 加 kg/kw 时不必先改联合类型）
 *
 * 为什么 kg 放在这里而不是 `registerAdapter()` 的 `EXTRA_ADAPTERS`：
 * `EXTRA_ADAPTERS` 的语义是「运行时追加」，单测用的 `resetExtraAdapters()` 会把它清空 ——
 * kg 是内置平台，放进去会在测试里静默消失（排查起来很痛）。`registerAdapter` 留给
 * 真正的外部扩展（第三方源、测试替身）。
 */
const BUILTIN_ADAPTERS: Record<string, IPlatformAdapter> = {
    wy: wyAdapter,
    tx: txAdapter,
    kg: kgAdapter,
    kw: kwAdapter,
    qishui: qishuiAdapter,
    bodian: bodianAdapter,
    // 咪咕：**只做搜索**（importSource:false，不进导入页下拉），链接解析抛 WJ-2004
    mg: miguAdapter,
};

/** 运行时追加的适配器（R4 的 kg/kw 可以从这里挂进来，不必改本文件） */
const EXTRA_ADAPTERS: Record<string, IPlatformAdapter> = {};

/**
 * 取某平台的适配器（含 `tier = 0` 的空实现）。
 *
 * @param platform 平台标识
 * @returns 适配器；未注册返回 null
 */
export function getAdapter(platform: string): IPlatformAdapter | null {
    return EXTRA_ADAPTERS[platform] ?? BUILTIN_ADAPTERS[platform] ?? null;
}

/**
 * 列出**可用**适配器（`tier >= 1` 且 `verified` 为 true）。
 *
 * 验收口径（T11 验收 3）：**只返回 wy / tx** —— qishui 是 `tier 0`，不会出现。
 *
 * @returns 适配器列表（顺序固定：先内置后追加，`tier` 降序）
 */
export function listAdapters(): IPlatformAdapter[] {
    const all = [...Object.values(BUILTIN_ADAPTERS), ...Object.values(EXTRA_ADAPTERS)];
    return all
        .filter((adapter) => adapter.tier >= 1 && adapter.verified)
        .sort((left, right) => right.tier - left.tier);
}

/**
 * 列出**可作为导入源**的适配器（`tier >= 1 && (verified || importSource === true) && importSource !== false`）。
 *
 * ## 为什么单独一份，而不是把 `verified` 翻成 `true`
 *
 * `verified` 同时决定「能不能进聚合搜索 / 搜索结果筛选」和「能不能进导入页下拉」。
 * 波点（`bodian`）需要后者、不需要前者（产品裁决：不进任何搜索结果筛选），
 * 所以用它自己的 `importSource` 能力位单独放行 —— `listAdapters()` 逐字符不变：
 *
 * - {@link listAdapters} → `searchAllPlatforms` / 搜索结果 UI（**不含波点**）
 * - {@link listImportAdapters} → 导入歌单页的平台下拉（**含波点**）
 *
 * ## `importSource === false` 是**显式排除**
 *
 * 咪咕（`mg`）搜索可用（`verified: true` → 进 `listAdapters()`），但**没有链接解析**
 * （`parseSheet` 抛 `WJ-2004`）。若只按 `verified` 过滤，导入页下拉会出现咪咕，
 * 用户粘贴链接必然失败。所以 `importSource: false` 是硬排除；未设置（`undefined`）
 * 仍按旧语义视为允许。
 *
 * @returns 适配器列表（顺序规则与 {@link listAdapters} 一致：`tier` 降序、同级稳定）
 */
export function listImportAdapters(): IPlatformAdapter[] {
    const all = [...Object.values(BUILTIN_ADAPTERS), ...Object.values(EXTRA_ADAPTERS)];
    return all
        .filter(
            (adapter) =>
                adapter.tier >= 1 &&
                (adapter.verified || adapter.importSource === true) &&
                adapter.importSource !== false,
        )
        .sort((left, right) => right.tier - left.tier);
}

/**
 * 注册一个适配器（R4 扩展用；同名覆盖）。
 *
 * @param adapter 适配器
 */
export function registerAdapter(adapter: IPlatformAdapter): void {
    EXTRA_ADAPTERS[String(adapter.platform)] = adapter;
}

/** 清空运行时追加的适配器（单测用） */
export function resetExtraAdapters(): void {
    for (const key of Object.keys(EXTRA_ADAPTERS)) {
        delete EXTRA_ADAPTERS[key];
    }
}

/**
 * **从任意分享文本解析歌单/单曲**（自动识别平台）。
 *
 * 这是导入歌单 UI 的唯一入口：用户粘贴什么都能处理，
 * 出错时抛的是**面向用户的中文 `IWjError`**（`WJ-2001` 链接无效 / `WJ-2004` 不支持 / `WJ-2002` 接口失败）。
 *
 * @param urlLike 链接或分享文本
 */
export async function parseSheetLike(urlLike: string): Promise<IParseSheetResult> {
    // 手机分享出来的基本都是短链（`163cn.tv` / `c6.y.qq.com/.../u`）：
    // 先展开成完整链接再识别（非短链会原样返回，不产生额外请求）。
    const resolved = await resolveUrlLike(urlLike);
    const parsed = parseSheetLink(resolved);

    if (parsed.platform === "unknown") {
        throw makeWjError(
            "WJ-2001",
            "没有识别出歌单链接，请粘贴网易云音乐、QQ 音乐或酷狗音乐的歌单链接",
            parsed.reason ?? urlLike,
        );
    }

    const adapter = getAdapter(parsed.platform);
    if (!adapter) {
        throw makeWjError("WJ-2004", `暂不支持该平台：${parsed.platform}`, parsed.rawUrl ?? urlLike);
    }
    // 汽水（tier 0）也走这里：`parseSheet` 内部抛 `WJ-2004`，错误码与文案保持单一来源
    return adapter.parseSheet(urlLike);
}

/**
 * 跨平台搜索（并发，单家失败 / 不支持都不影响其它家）。
 *
 * @param keyword 关键词
 * @param page 页码
 * @returns 成功且有结果的平台结果（全部失败时为空数组，**不抛错**）
 */
export async function searchAllPlatforms(
    keyword: string,
    page = 1,
): Promise<IPlatformSearchResult[]> {
    const trimmed = String(keyword ?? "").trim();
    if (!trimmed) {
        return [];
    }
    const adapters = listAdapters().filter((adapter) => typeof adapter.search === "function");
    const settled = await Promise.allSettled(
        adapters.map((adapter) => adapter.search(trimmed, page)),
    );
    return settled
        .filter(
            (item): item is PromiseFulfilledResult<IPlatformSearchResult | null> =>
                item.status === "fulfilled",
        )
        .map((item) => item.value)
        .filter((value): value is IPlatformSearchResult => Boolean(value));
}

/** 按平台取适配器的类型安全版本（调用方已知是 wy/tx 时用） */
export function requireAdapter(platform: SheetPlatform): IPlatformAdapter {
    const adapter = getAdapter(platform);
    if (!adapter) {
        throw makeWjError("WJ-2004", `暂不支持该平台：${platform}`, platform);
    }
    return adapter;
}
