/**
 * @file components/MusicList/columns.ts
 * @description `MusicList` 表格**列宽分配**的纯逻辑（无 React / 无 scss / 无 DOM，可 node 单测）。
 *
 * ## 要守住的唯一不变量
 *
 * **所有可见列的宽度之和 = 表格宽度的 100%**（`table-layout: fixed` + `table { width: 100% }`）。
 *
 * 表格的右边缘应该和上方工具行里的搜索框、和页面容器的右内边距**对齐**。
 * 这件事靠下面两层一起保证：
 *
 * 1. 本文件：**始终有一列写成相对宽度**（`calc(100% - 其余列的 px 之和)`），
 *    它的宽度由「剩下的全部空间」决定，所以列宽之和恰好 100%；
 * 2. `MusicList/index.tsx`：表格上显式 `width: 100%` + `min-width: 100%`，
 *    保证表格**永远不窄于容器**（哪怕所有列都写了 px，也只会溢出、不会被容器裁成一条）。
 *
 * ## 为什么从「留一列不写宽度」改成显式 `calc()`
 *
 * 早先的做法是让弹性列**不写** `width`，指望 `table-layout: fixed` 把剩余宽度摊给它。
 * 这在 Chromium 里确实成立（实测 1280 / 1395 / 1920 三档都等价），但它有两个代价：
 *
 * - **不可见**：`undefined` 在代码里和「忘了写宽度」长得一模一样，
 *   改列定义时很容易把那一列也补上 px —— 一旦如此，列宽之和 < 100%，
 *   最右侧立刻空出一条（这就是「表头只到 890px、行底却到 1190px」的成因）；
 * - **不可测**：单测只能断言「恰好一个 undefined」，断言不到「加起来等于 100%」。
 *
 * 现在弹性列的宽度是显式的 `calc(100% - Npx)`，**N 是其余列的 px 之和**，
 * 于是「加起来等于 100%」变成一条可以逐位断言的等式（见 `__tests__/columns.test.ts`）。
 *
 * ## 三种模式
 *
 * | 模式 | 何时 | 做法 |
 * | --- | --- | --- |
 * | `default` | 不加外部列（歌单 / 专辑 / 榜单 / 搜索 / 播放队列） | 专辑列弹性（历史锚点），其余 px |
 * | `extra-light` | 加了一列轻量的外部列（「我喜欢」的平台列 56px） | **歌名列**弹性，其余 px |
 * | `extra-heavy` | 加了多列重列（本地音乐 / 已下载的文件信息三列） | 全部 px，容器横向滚动 |
 *
 * 弹性列的首选按模式区分（见 {@link computeMusicListColWidths} 里的注释）：
 * `default` 用专辑列（历史观感）、`extra-light` 用歌名列（用户要求「标题列弹性」）；
 * 首选列被隐藏时退化到另一列、再退化到末列，保证**永远有且只有一个**弹性列。
 *
 * ## ⚠️ 线上真正生效的是文件后半段（可拖拽列宽）
 *
 * 上面的「三种模式」+ {@link resolveMusicListWidthMode} / {@link computeMusicListColWidths}
 * 是**历史实现**：`MusicList/index.tsx` 已改为调用 {@link resolveResizableMusicListColWidths}
 * （默认 px + 用户拖拽覆盖 + 吸收列 + 溢出裁决）。两套函数**保留不删**是因为
 * `__tests__/columns.test.ts` 仍然逐位锁定「列宽之和 = 100%」这条等式，属于回归护栏；
 * 但它们**不是**运行时入口 —— 新增列宽行为请改后半段，别再往三模式里加分支。
 */

/** 一列的最小描述（从 tanstack header 里取） */
export interface IMusicListColumnWidthInput {
    /** 列 id（`index` / `title` / `ops` / `album` / `duration` / 追加列 id） */
    id?: string;
    /** 列定义的 `size`（px） */
    size?: number;
}

/** 列宽分配模式 */
export type MusicListWidthMode = "default" | "extra-light" | "extra-heavy";

/** 单列的最终 `col` 宽度：px 数字 / 相对长度（`calc(100% - Npx)`）/ `undefined`（退化时不留宽度） */
export type MusicListColumnWidth = number | string | undefined;

/**
 * 追加列合计宽度超过这个值就算**重列**（本地音乐页的三列 = 404px）。
 *
 * 与 `index.tsx` 的 `EXTRA_COLUMNS_HEAVY_WIDTH` 必须一致（那里 import 这个常量）。
 */
export const EXTRA_COLUMNS_HEAVY_WIDTH = 160;

/**
 * 判断追加列属于轻量还是重量（纯函数）。
 *
 * @param extraTotalWidth 追加列合计宽度（px；调用方已按缺省 160 估算）
 * @returns `"extra-light"` / `"extra-heavy"`
 */
export function resolveMusicListWidthMode(
    hasExtraColumns: boolean,
    extraTotalWidth: number,
): MusicListWidthMode {
    if (!hasExtraColumns) {
        return "default";
    }
    return extraTotalWidth > EXTRA_COLUMNS_HEAVY_WIDTH ? "extra-heavy" : "extra-light";
}

/**
 * 读一列的 px 宽度。
 *
 * @param column 列描述
 * @returns px 数字；列定义没写 `size` 时返回 `undefined`
 */
function pxOf(column: IMusicListColumnWidthInput): number | undefined {
    return typeof column.size === "number" && Number.isFinite(column.size)
        ? column.size
        : undefined;
}

/**
 * 生成「吃掉剩余宽度」的相对长度。
 *
 * @param fixedTotal 其余列的 px 之和
 * @returns `calc(100% - Npx)`（`fixedTotal` 为 0 时直接给 `100%`）
 */
export function buildFlexibleColumnWidth(fixedTotal: number): string {
    const total = Number.isFinite(fixedTotal) && fixedTotal > 0 ? fixedTotal : 0;
    return total === 0 ? "100%" : `calc(100% - ${total}px)`;
}

/**
 * 计算每一列的 `<col>` 宽度。
 *
 * 输出数组与 `headers` 一一对应：
 * - 弹性列 = `calc(100% - 其余 px 之和)`（**保证列宽之和恒等于 100%**）；
 * - 其余列 = 自己的 px；
 * - `extra-heavy` = 全部 px（此时由容器横向滚动兜住，不能留弹性列，否则会被压成 0 宽）。
 *
 * @param headers 当前**可见**的列（按渲染顺序，已含 columnVisibility 过滤）
 * @param mode 列宽分配模式（见 {@link resolveMusicListWidthMode}）
 * @returns 每列的宽度
 */
export function computeMusicListColWidths(
    headers: readonly IMusicListColumnWidthInput[],
    mode: MusicListWidthMode,
): MusicListColumnWidth[] {
    const list = Array.isArray(headers) ? headers : [];
    if (list.length === 0) {
        return [];
    }

    if (mode === "extra-heavy") {
        // 重列：全部写 px，超出容器由横向滚动兜住；不留弹性列（否则会被压成 0 宽）
        return list.map(pxOf);
    }

    /**
     * 在可见列里挑一个「弹性列」。
     *
     * ⚠️ 两种模式的**首选不同**，这是为了不改变历史观感：
     * - `default`（歌单 / 搜索 / 队列）：**专辑列**弹性（历史行为，专辑名本来就长，
     *   让它吸收富余宽度，歌名保持 342 的固定阅读宽度）；
     * - `extra-light`（「我喜欢」）：**歌名列**弹性（用户要求「标题列弹性」，
     *   平台 / 操作 / 专辑 / 时长都保持各自的固定区间）。
     *
     * 首选列被用户隐藏时：退化到另一列，再退化到末列 —— 保证**永远有且只有一个**弹性列。
     */
    const pickFlexibleIndex = (): number => {
        const preferred = mode === "extra-light" ? ["title", "album"] : ["album", "title"];
        for (const id of preferred) {
            const index = list.findIndex((header) => header.id === id);
            if (index !== -1) {
                return index;
            }
        }
        return list.length - 1;
    };

    const flexibleIndex = pickFlexibleIndex();

    /**
     * 退化分支：只要有一列**没写 px**，就没法算出 `calc(100% - Npx)` 里那个 N
     * （它的宽度是未知的）。这种情况下回到历史行为：弹性列不写宽度、其余写 px，
     * 让浏览器去摊剩余空间 —— 宁可「不精确但能显示」，也不要算出一个错的总和。
     */
    const hasUnknownFixed = list.some(
        (header, index) => index !== flexibleIndex && pxOf(header) === undefined,
    );
    if (hasUnknownFixed) {
        return list.map((header, index) =>
            index === flexibleIndex ? undefined : pxOf(header),
        );
    }

    const fixedTotal = list.reduce(
        (sum, header, index) => (index === flexibleIndex ? sum : sum + (pxOf(header) ?? 0)),
        0,
    );
    return list.map((header, index) =>
        index === flexibleIndex ? buildFlexibleColumnWidth(fixedTotal) : pxOf(header),
    );
}

/* ======================================================================== */
/* 用户可拖拽的列宽（默认宽度 / clamp / 持久化 / 恢复默认）                    */
/* ======================================================================== */

/**
 * 配置持久化键（写在 `config.json` 里，复用仓库既有 AppConfig，不新建存储）。
 *
 * 结构：`{ [列 id]: px 宽度 }`，只保存**用户拖过**的列；没保存 = 用该列的默认宽度。
 */
export const MUSIC_LIST_COLUMN_WIDTHS_CONFIG_KEY = "normal.musicListColumnWidths";

/**
 * 单列允许的最小宽度（px）。
 *
 * 48 是「能放下 13px 字号下 2~3 个字符 + 单元格左右 padding 24px」的下限；
 * 再窄的表头文字会挤成一列竖排，失去可读性，也更容易被误拖成 0 宽。
 */
export const MUSIC_LIST_MIN_COLUMN_WIDTH = 48;

/**
 * 单列允许的最大宽度（相对**容器宽度**的比例）。
 *
 * 只约束**用户拖拽**。填充列（吸收剩余宽度的那一列）不受这个上限约束 ——
 * 否则超宽屏上吸收到 60% 之后会剩余一段空白，违反「表格必须贴右边缘」。
 */
export const MUSIC_LIST_MAX_COLUMN_WIDTH_RATIO = 0.6;

/**
 * 默认列宽（px）。改这里 = 改所有列表的初始观感。
 *
 * 与 `index.tsx` 里 `columnDef` 的 `size` **必须一致**：
 * - `title` 342 → **340**（「我喜欢」页实测 679，减半口径约 340）；
 * - `album` 120 → **240**（加宽一倍）。
 *
 * 其余四列沿用历史值（序号 88 / 操作 168 / 时长 62；追加列用自己的 size）。
 */
export const DEFAULT_MUSIC_LIST_COLUMN_WIDTHS: Readonly<Record<string, number>> = Object.freeze({
    index: 88,
    title: 340,
    ops: 168,
    album: 240,
    duration: 62,
});

/**
 * 剩余宽度的**吸收列**（按顺序取第一个「用户没拖过」的可见列）。
 *
 * ## 默认由**专辑列**吸收（关键取舍，别轻易改回标题）
 *
 * 1440 档实测容器宽 1173：`88 + 340 + 168 + 240 + 62 + 56 = 954`，还差 219 才贴满。
 * 这 219 只能交给某一列，而两种选择不可能同时满足「标题 340」和「专辑 240」：
 *
 * | 吸收列 | 标题渲染 | 专辑渲染 |
 * | --- | --- | --- |
 * | 专辑（当前） | **340**（正好是需求要的「减半」） | 240 + 219 = 459 |
 * | 标题 | 340 + 219 = 559 | **240** |
 *
 * 用户的主诉是「标题列 679 太宽」，所以吸收职责给专辑 —— 标题**默认渲染宽度就是 340**；
 * 专辑的**默认宽度常量仍是 240**（见 {@link DEFAULT_MUSIC_LIST_COLUMN_WIDTHS}），
 * 多出来的是「为了贴住右边缘而吸收的剩余宽度」。
 *
 * ## 为什么用户拖过专辑后要换成标题
 *
 * 需求要求「用户把总宽拖小于容器时，剩余宽度交给标题列吸收」。专辑被拖过之后，
 * 它的宽度就由用户精确控制、不再充当吸收列，此时改由标题吸收剩余宽度。
 * 切换点**没有跳变**：拖拽起点取「实际渲染宽度」，切换瞬间新吸收列的渲染宽度
 * 恰好等于它自己的默认宽度（见 `resolveResizableMusicListColWidths` 的推导）。
 *
 * 两列都被用户拖过时，退到「最后一个没被拖过的可见列」；全都拖过则退到末列 ——
 * 保证**永远有且只有一个**吸收列，右侧空白恒为 0。
 */
export const MUSIC_LIST_FILL_COLUMN_IDS: readonly string[] = Object.freeze(["album", "title"]);

/** 列 id 缺省时按这个宽度估（目前所有内置 / 追加列都有 size，仅作兜底） */
const FALLBACK_COLUMN_WIDTH = 160;

/** 用户在配置文件里持久化的列宽（列 id → px） */
export type MusicListColumnWidthOverrides = Record<string, number>;

/** 可拖拽列宽的解析结果 */
export interface IMusicListResolvedColumnWidths {
    /** 写进 `<col style="width">` 的值（px / `calc(100% - Npx)`） */
    widths: MusicListColumnWidth[];
    /**
     * 每一列**实际渲染**宽度（px，整数）。
     *
     * 拖拽起点用它而不是 `columnDef.size`：填充列的真实宽度是「容器 - 其它列」，
     * 拿 `size` 当起点会让第一次拖动跳一下。
     */
    renderedPx: number[];
    /** 列宽之和 > 容器宽度（需要横向滚动） */
    overflow: boolean;
    /** 有列在吸收剩余宽度（表格恰好铺满容器，右侧空白 0） */
    filled: boolean;
    /** 各列有效宽度之和（px；填充列按自己的默认/用户宽度计，不含吸收量） */
    totalPx: number;
}

/**
 * 把一个宽度夹到合法区间。
 *
 * - 非有限值 / NaN → 最小值；
 * - 结果四舍五入成整数（避免 `calc(100% - 458.333px)` 这类小数在子像素下抖动）；
 * - `containerWidth` 未知（≤ 0 / 非有限）时**只做下限约束**，不做 60% 上限 ——
 *   首帧还没量到容器宽度，此时把用户宽度砍到 48 更糟。
 *
 * @param width 期望宽度（px）
 * @param containerWidth 表格容器宽度（px）
 * @returns 合法宽度（px 整数）
 */
export function clampMusicListColumnWidth(width: number, containerWidth: number): number {
    const rounded = Number.isFinite(width)
        ? Math.round(width)
        : MUSIC_LIST_MIN_COLUMN_WIDTH;
    const hasContainer = Number.isFinite(containerWidth) && containerWidth > 0;
    if (!hasContainer) {
        return Math.max(MUSIC_LIST_MIN_COLUMN_WIDTH, rounded);
    }
    const max = Math.max(
        MUSIC_LIST_MIN_COLUMN_WIDTH,
        Math.floor(containerWidth * MUSIC_LIST_MAX_COLUMN_WIDTH_RATIO),
    );
    return Math.min(Math.max(rounded, MUSIC_LIST_MIN_COLUMN_WIDTH), max);
}

/**
 * 清洗从配置里读到的列宽（用户可手改 `config.json`，也可能是历史脏数据）。
 *
 * 只保留「是列 id + 有限正数」的项，并夹到 `[48, 10000]`：
 * 上限 10000 是防呆（正常显示器不可能有 1 万 px 的列），真正的 60% 上限在拖拽时卡。
 *
 * @param raw 原始值（可能 undefined / 数组 / 字符串……）
 * @returns 干净的覆盖表
 */
export function sanitizeMusicListColumnWidths(raw: unknown): MusicListColumnWidthOverrides {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return {};
    }
    const result: MusicListColumnWidthOverrides = {};
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof id !== "string" || id.length === 0) {
            continue;
        }
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
            continue;
        }
        result[id] = Math.min(10000, Math.max(MUSIC_LIST_MIN_COLUMN_WIDTH, Math.round(value)));
    }
    return result;
}

/**
 * 编码（写入配置前清洗一遍）—— 与 {@link sanitizeMusicListColumnWidths} 对称，
 * 保证「存进去什么、读出来就是什么」（持久化往返）。
 *
 * @param overrides 当前覆盖表
 * @returns 可安全落盘的覆盖表
 */
export function encodeMusicListColumnWidths(
    overrides: MusicListColumnWidthOverrides,
): MusicListColumnWidthOverrides {
    return sanitizeMusicListColumnWidths(overrides);
}

/**
 * 解码（从配置读取）—— 与 {@link encodeMusicListColumnWidths} 对称。
 *
 * @param raw 配置里的原始值
 * @returns 可用的覆盖表
 */
export function decodeMusicListColumnWidths(
    raw: unknown,
): MusicListColumnWidthOverrides {
    return sanitizeMusicListColumnWidths(raw);
}

/**
 * 「恢复单列默认宽度」：从覆盖表里删掉这一列（不修改入参）。
 *
 * 删除后该列回落到自己的默认宽度（内置列 = {@link DEFAULT_MUSIC_LIST_COLUMN_WIDTHS}，
 * 追加列 = 列定义里的 `size`）。
 *
 * @param overrides 当前覆盖表
 * @param columnId 要恢复的列 id
 * @returns 新的覆盖表
 */
export function resetMusicListColumnWidth(
    overrides: MusicListColumnWidthOverrides,
    columnId: string,
): MusicListColumnWidthOverrides {
    const next: MusicListColumnWidthOverrides = { ...overrides };
    delete next[columnId];
    return next;
}

/**
 * 「恢复全部默认列宽」：返回空覆盖表。
 *
 * @returns `{}`（所有列回落到默认宽度）
 */
export function resetAllMusicListColumnWidths(): MusicListColumnWidthOverrides {
    return {};
}

/**
 * 算一列的**有效基础宽度**（还没有吸收剩余宽度之前）。
 *
 * 优先级：用户拖过的宽度 > 列定义 `size` > {@link DEFAULT_MUSIC_LIST_COLUMN_WIDTHS} > 160。
 *
 * @param header 列描述
 * @param overrides 用户覆盖表
 * @returns 宽度（px 整数）
 */
function resolveBaseColumnWidth(
    header: IMusicListColumnWidthInput,
    overrides: MusicListColumnWidthOverrides,
): number {
    const id = typeof header.id === "string" ? header.id : "";
    const override = id ? overrides[id] : undefined;
    if (typeof override === "number" && Number.isFinite(override) && override > 0) {
        return Math.max(MUSIC_LIST_MIN_COLUMN_WIDTH, Math.round(override));
    }
    const declared = pxOf(header);
    if (declared !== undefined && declared > 0) {
        return Math.round(declared);
    }
    const fallback = id ? DEFAULT_MUSIC_LIST_COLUMN_WIDTHS[id] : undefined;
    return typeof fallback === "number" ? fallback : FALLBACK_COLUMN_WIDTH;
}

/**
 * 挑「吸收剩余宽度」的列。
 *
 * 规则：按 {@link MUSIC_LIST_FILL_COLUMN_IDS} 取第一个可见且**没被用户拖过**的列；
 * 两列都被拖过时退到「最后一个没被拖过的可见列」；全都拖过则退到末列。
 * 这样保证永远有且只有一个吸收列 → 总宽 < 容器时右侧空白 0。
 *
 * @param headers 可见列
 * @param overrides 用户覆盖表
 * @returns 吸收列下标
 */
export function pickMusicListFillColumnIndex(
    headers: readonly IMusicListColumnWidthInput[],
    overrides: MusicListColumnWidthOverrides,
): number {
    const hasOverride = (id?: string): boolean =>
        typeof id === "string" && Object.prototype.hasOwnProperty.call(overrides, id);

    for (const id of MUSIC_LIST_FILL_COLUMN_IDS) {
        const index = headers.findIndex((header) => header.id === id);
        if (index !== -1 && !hasOverride(id)) {
            return index;
        }
    }
    for (let index = headers.length - 1; index >= 0; index -= 1) {
        if (!hasOverride(headers[index]?.id)) {
            return index;
        }
    }
    return Math.max(0, headers.length - 1);
}

/**
 * 按「默认 + 用户拖拽」解析出每一列的 `<col>` 宽度（可拖拽列宽的唯一裁决点）。
 *
 * ## 三条硬口径
 *
 * 1. **未调整 / 总宽 < 容器**：吸收列写 `calc(100% - 其余列 px 之和)`，
 *    表格右边缘与容器右缘重合，**右侧空白 0**；
 * 2. **总宽 ≥ 容器**：所有列写 px，表格被撑到列宽之和，容器 `overflow-x: auto`
 *    横向滚动 —— 操作列不会被压窄（它在列宽里始终是 168）；
 * 3. **容器宽度未知**（首帧还没量到）：全部写 px，交给浏览器按 `width: 100%` 分布，
 *    此时既不空白也不溢出。
 *
 * @param headers 当前可见列（顺序与 `<col>` / `<th>` / `<td>` 一致）
 * @param overrides 用户拖拽宽度（{@link MusicListColumnWidthOverrides}）
 * @param containerWidth 容器宽度（px；0 / 非有限 = 未知）
 * @returns 逐列宽度 + 是否填充 / 溢出
 */
export function resolveResizableMusicListColWidths(
    headers: readonly IMusicListColumnWidthInput[],
    overrides: MusicListColumnWidthOverrides,
    containerWidth: number,
): IMusicListResolvedColumnWidths {
    const list = Array.isArray(headers) ? headers : [];
    if (list.length === 0) {
        return { widths: [], renderedPx: [], overflow: false, filled: false, totalPx: 0 };
    }

    const safeOverrides =
        overrides && typeof overrides === "object" ? overrides : {};
    const baseWidths = list.map((header) => resolveBaseColumnWidth(header, safeOverrides));
    const totalPx = baseWidths.reduce((sum, width) => sum + width, 0);

    const hasContainer = Number.isFinite(containerWidth) && containerWidth > 0;
    if (!hasContainer) {
        return {
            widths: baseWidths.slice(),
            renderedPx: baseWidths.slice(),
            overflow: false,
            filled: false,
            totalPx,
        };
    }

    const roundedContainer = Math.round(containerWidth);

    if (totalPx > roundedContainer) {
        return {
            widths: baseWidths.slice(),
            renderedPx: baseWidths.slice(),
            overflow: true,
            filled: false,
            totalPx,
        };
    }

    const fillIndex = pickMusicListFillColumnIndex(list, safeOverrides);
    const othersTotal = totalPx - (baseWidths[fillIndex] ?? 0);
    const renderedPx = baseWidths.slice();
    renderedPx[fillIndex] = Math.max(
        MUSIC_LIST_MIN_COLUMN_WIDTH,
        roundedContainer - othersTotal,
    );

    const widths: MusicListColumnWidth[] = baseWidths.slice();
    widths[fillIndex] = buildFlexibleColumnWidth(othersTotal);

    return { widths, renderedPx, overflow: false, filled: true, totalPx };
}