/**
 * @file main/window-manager/main-window-bounds.ts
 * @description 主窗口「启动尺寸 + 位置」的纯函数（不 import electron，可离线单测）。
 *
 * ## 为什么需要这个模块
 *
 * 旧实现只把**尺寸**写进 `private.mainWindowSize`，而且**从不记录位置**：
 * - 位置缺省 → 交给系统默认摆放，Windows 上表现为「贴着屏幕左上角」；
 * - 尺寸一旦被写成最小值（1050×700），下次启动就是一个"最小窗口"；
 * - 没有下限校验，旧配置比 `minWidth` 还小时窗口会被系统顶回来，用户看到的尺寸
 *   和配置里存的永远对不上。
 *
 * 现在的口径（与产品要求一一对应）：
 * 1. **有记录就还原**完整的 `bounds`（x / y / width / height），位置和尺寸一起还原；
 * 2. **没记录** → 默认 1280×800，并**居中**在工作区里；
 * 3. **记录非法 / 跑到屏幕外 / 比最小尺寸还小** → 逐项修正（夹回工作区、
 *    抬起最小尺寸），修正结果再落盘，避免"每次启动都算一遍"；
 * 4. 最大化状态单独记一位（`maximized`），还原时先按普通 bounds 建窗再 maximize
 *    —— 直接存最大化尺寸的话，取消最大化后窗口会卡在屏幕大小。
 *
 * 尺寸单位一律是 Electron 的 **DIP**（`getBounds()` 的返回值），不要混入物理像素。
 */

/** 桌面端没记录时的默认尺寸（1280×800：1366×768 笔记本上也不会顶到屏幕边） */
export const MAIN_WINDOW_DEFAULT_SIZE: ICommon.ISize = {
    width: 1280,
    height: 800,
};

/**
 * 主窗口最小尺寸。
 *
 * 宽度 1120 是**量出来的**，不是拍的：播放条是三段定宽布局
 * （信息 258 + 控制 256 + 右侧工具 326，侧栏 220），`node tools/probe-musicbar-min-width.mjs`
 * 在 1024 / 1050 时 `.music-controller`（定宽 256）会溢出中间那段（播放键被挤）
 * 且进度条只剩 72~98px；1100 起不再溢出，1120 给进度条再留约 20px 余量。
 *
 * 高度保持 700（与 `docs/handoff-t19.md` 的口径一致：1366×768 的老笔记本上
 * 窗口不能比屏幕高）。
 */
export const MAIN_WINDOW_MIN_SIZE: ICommon.ISize = {
    width: 1120,
    height: 700,
};

/**
 * 窗口至少要露出这么多 DIP 才算「位置还有效」。
 *
 * 太小（1~8px）等于用户只能看到一条缝、几乎无法拖动；完全按工作区夹取又会把
 * 「故意停在屏幕边缘」的窗口弹回中间。64 是"还认得出是一个窗口"的下限。
 */
const MIN_VISIBLE_EDGE = 64;

/**
 * 最小化 / 隐藏状态下 Windows 给出的几何哨兵值。
 *
 * 最小化窗口的 `getBounds()` 会返回 `x = y = -25600/32000` 这一类「窗口被挪到
 * 屏幕外」的值（`getContentBounds()` 更可能是 `{x:-25600,y:-25600,width:0,height:0}`）。
 * 这些值一旦落盘，下次启动窗口就凭空出现在屏幕外 —— 必须整条拒绝。
 *
 * 取 -20000 而不是 -25600：不同 DPI / 多屏组合下哨兵值并不唯一（-32000 也见过）。
 */
const MINIMIZED_SENTINEL_THRESHOLD = -20000;

/** 落盘用的记录：bounds + 最大化标记 */
export interface IMainWindowBoundsRecord extends ICommon.IPoint, ICommon.ISize {
    /** 记录时窗口是否处于最大化 */
    maximized?: boolean;
}

/**
 * 「落盘前」的几何清洗结果。
 *
 * 用 `null` 表示**不要写**（而不是「写成某个修正值」）：窗口几何一旦是错的，
 * 最安全的做法是保留上一次的好值 —— 写一个猜出来的数字只会把错误固化成不动点。
 */
export interface IMainWindowBoundsSanitizeResult {
    /** 可以落盘的记录；`null` = 拒绝写入 */
    record: IMainWindowBoundsRecord | null;
    /** 拒绝 / 修正的原因（写日志用） */
    reason?: string;
}

export interface ISanitizeMainWindowBoundsInput {
    /** 窗口此刻报出来的几何（`getBounds()` 或 `getNormalBounds()`） */
    bounds: Partial<IMainWindowBoundsRecord> | null | undefined;
    /** 窗口此刻是否最大化 */
    maximized: boolean;
    /** 目标显示器工作区（DIP） */
    workArea: ICommon.IPoint & ICommon.ISize;
    minSize?: ICommon.ISize;
}

/**
 * 落盘前清洗一次窗口几何。
 *
 * ## 为什么必须有这一层
 *
 * 「进出播放页后主窗口缩成最小尺寸并贴到屏幕左上角」的直接原因就是**写入了一条脏记录**：
 * 全屏退出时 Windows 把窗口还原成「客户区尺寸 + 客户区原点」，那一刻
 * `getBounds()` 恰好等于 `getContentBounds()`（都是 1069×649 @ 0,0），
 * 于是「窗口与内容区一致」的守卫根本拦不住，脏值就这么进了配置。
 *
 * 所以判据不能只看「两个矩形是否一致」，还要看**这个几何本身是否合法**：
 *
 * 1. 宽高非有限数 / ≤ 0 → 拒绝（最小化态的 `{width:0,height:0}` 走这条）；
 * 2. 坐标是最小化哨兵（≤ -20000）→ 拒绝；
 * 3. 宽或高 **小于最小尺寸** → 拒绝（1069×649 正是这一条拦下的）；
 * 4. 尺寸超过工作区、位置越出工作区 → 分别夹取（这类是可恢复的偏差，不是错误）。
 *
 * @param input 待清洗的几何
 * @returns 可落盘记录或拒绝原因
 */
export function sanitizeMainWindowBoundsRecord(
    input: ISanitizeMainWindowBoundsInput,
): IMainWindowBoundsSanitizeResult {
    const minSize = input.minSize ?? MAIN_WINDOW_MIN_SIZE;
    const { workArea, bounds } = input;
    if (!bounds) {
        return { record: null, reason: "没有几何数据" };
    }
    /**
     * ⚠️ 必须对**原值**判类型，不能先 `Number()` 再判 —— `Number(null) === 0`、
     * `Number("") === 0`、`Number([]) === 0`，于是 `{x: null, y: null}` 会被当成
     * 合法坐标 (0,0) 写进配置，正好是缺陷 B 那个「跑到屏幕左上角」的形状。
     * 合法输入只可能是数字（`getBounds()` 的返回值）。
     */
    const { x, y, width, height } = bounds;
    if (!isFiniteNumber(width) || !isFiniteNumber(height) || width <= 0 || height <= 0) {
        return { record: null, reason: "宽高非法（≤0 / 非有限数 / 不是数字）" };
    }
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) {
        return { record: null, reason: "坐标非法（非有限数 / 不是数字）" };
    }
    if (x <= MINIMIZED_SENTINEL_THRESHOLD || y <= MINIMIZED_SENTINEL_THRESHOLD) {
        return { record: null, reason: "窗口处于最小化 / 隐藏态（几何是屏幕外哨兵值）" };
    }
    if (width < minSize.width || height < minSize.height) {
        return {
            record: null,
            reason: `尺寸小于最小尺寸 ${minSize.width}×${minSize.height}（全屏退出残留的典型形态）`,
        };
    }

    const sizeResult = clampWindowSize({ width, height }, minSize, workArea);
    const position = clampWindowPosition(
        { x, y, width: sizeResult.size.width, height: sizeResult.size.height },
        workArea,
    );
    return {
        record: {
            ...position,
            ...sizeResult.size,
            maximized: input.maximized === true,
        },
        reason: sizeResult.clamped ? "尺寸超出工作区，已夹取" : undefined,
    };
}

export type MainWindowBoundsSource =
    /** 记录完整有效，原样还原 */
    | "restored"
    /** 记录存在但非法 / 越界 / 小于最小尺寸，已修正 */
    | "repaired"
    /** 没有记录（首次启动 / 旧配置也没有尺寸），用默认值居中 */
    | "default";

export interface IMainWindowBoundsResolution {
    bounds: ICommon.IPoint & ICommon.ISize;
    maximized: boolean;
    source: MainWindowBoundsSource;
    /** 修正原因（写日志用，正常还原时为空） */
    reason?: string;
}

export interface IResolveMainWindowBoundsInput {
    /** 上次落盘的记录；`null` / `undefined` 表示没有 */
    saved?: Partial<IMainWindowBoundsRecord> | null;
    /** 目标显示器的工作区（DIP，排除任务栏） */
    workArea: ICommon.IPoint & ICommon.ISize;
    minSize?: ICommon.ISize;
    defaultSize?: ICommon.ISize;
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

/** 尺寸是否可用（有限数且为正）。返回普通 boolean，避免把记录里的 x/y/maximized 窄化掉 */
function isUsableSize(value: Partial<ICommon.ISize> | null | undefined): boolean {
    return (
        !!value &&
        isFiniteNumber(value.width) &&
        isFiniteNumber(value.height) &&
        (value.width as number) > 0 &&
        (value.height as number) > 0
    );
}

/** 在工作区里居中摆放 */
export function centerInWorkArea(
    workArea: ICommon.IPoint & ICommon.ISize,
    size: ICommon.ISize,
): ICommon.IPoint & ICommon.ISize {
    return {
        x: Math.round(workArea.x + (workArea.width - size.width) / 2),
        y: Math.round(workArea.y + (workArea.height - size.height) / 2),
        width: Math.round(size.width),
        height: Math.round(size.height),
    };
}

/**
 * 把尺寸夹到 [最小尺寸, 工作区尺寸] 之间。
 *
 * 上界必须夹：1280×800 的默认值放在 1366×768 的屏幕上，高度会超出工作区；
 * 超出的窗口在 Windows 上会被系统挪来挪去，下次记录的坐标又变了。
 */
export function clampWindowSize(
    size: ICommon.ISize,
    minSize: ICommon.ISize,
    workAreaSize: ICommon.ISize,
): { size: ICommon.ISize; clamped: boolean } {
    const maxWidth = Math.max(minSize.width, Math.floor(workAreaSize.width));
    const maxHeight = Math.max(minSize.height, Math.floor(workAreaSize.height));
    const width = Math.min(Math.max(Math.round(size.width), minSize.width), maxWidth);
    const height = Math.min(Math.max(Math.round(size.height), minSize.height), maxHeight);
    return {
        size: { width, height },
        clamped: width !== Math.round(size.width) || height !== Math.round(size.height),
    };
}

/** 窗口矩形与工作区的可见面积是否够用（宽和高都要有 MIN_VISIBLE_EDGE） */
export function hasEnoughVisibleArea(
    rect: ICommon.IPoint & ICommon.ISize,
    workArea: ICommon.IPoint & ICommon.ISize,
): boolean {
    const visibleWidth =
        Math.min(rect.x + rect.width, workArea.x + workArea.width) - Math.max(rect.x, workArea.x);
    const visibleHeight =
        Math.min(rect.y + rect.height, workArea.y + workArea.height) - Math.max(rect.y, workArea.y);
    return visibleWidth >= MIN_VISIBLE_EDGE && visibleHeight >= MIN_VISIBLE_EDGE;
}

/** 把窗口位置夹进工作区（左上角不能越界，右下角不能越过工作区边界） */
export function clampWindowPosition(
    rect: ICommon.IPoint & ICommon.ISize,
    workArea: ICommon.IPoint & ICommon.ISize,
): ICommon.IPoint {
    const maxX = workArea.x + workArea.width - rect.width;
    const maxY = workArea.y + workArea.height - rect.height;
    return {
        x: Math.round(Math.min(Math.max(rect.x, workArea.x), Math.max(workArea.x, maxX))),
        y: Math.round(Math.min(Math.max(rect.y, workArea.y), Math.max(workArea.y, maxY))),
    };
}

/**
 * 两个矩形是否**完全相等**（含位置）。
 *
 * 用于「这条几何是不是整屏矩形」的兜底判断：全屏 / 某些壁纸模式下窗口会被撑成
 * 显示器整屏（`screen.getDisplayMatching(bounds).bounds`），这种几何绝不能当普通
 * 窗口尺寸落盘 —— 否则下次启动就是「看起来最大化，但 maximized=false」。
 *
 * @param rect 待判断的矩形
 * @param displayBounds 显示器整屏矩形
 * @returns 完全相等时为 true
 */
export function isFullScreenSizedRect(
    rect: Partial<ICommon.IPoint> & Partial<ICommon.ISize>,
    displayBounds: ICommon.IPoint & ICommon.ISize,
): boolean {
    return (
        Number(rect.x) === displayBounds.x
        && Number(rect.y) === displayBounds.y
        && Number(rect.width) === displayBounds.width
        && Number(rect.height) === displayBounds.height
    );
}

/**
 * 判断一条存档是不是「全屏退出残留」。
 *
 * 真机上那条脏记录长这样：`{x:0, y:0, width:1069, height:649}` ——
 * **尺寸小于最小尺寸**（1120×700）**且贴在屏幕工作区原点**。它是「全屏退出时
 * Windows 把窗口还原成客户区几何」的产物（1069×649 恰好是 1120×700 的客户区）。
 *
 * 为什么需要单独判一条：单纯「尺寸小于最小尺寸 → 抬到最小尺寸」会把这个窗口
 * 留在左上角（用户报的就是「回弹到最小尺寸并出现在屏幕左上角」）。反过来，
 * 只因为「贴左上角」就把所有窗口居中，又会把用户故意摆在左上角的窗口乱搬。
 * 两个特征同时成立才是那个 bug 的签名，这时整条记录都不可信 —— 回落默认居中。
 *
 * @param saved 存档记录
 * @param workArea 目标显示器工作区
 * @param minSize 主窗口最小尺寸
 * @returns 是「全屏退出残留」时 true
 */
export function looksLikeFullscreenExitRecord(
    saved: Partial<IMainWindowBoundsRecord> | null | undefined,
    workArea: ICommon.IPoint & ICommon.ISize,
    minSize: ICommon.ISize = MAIN_WINDOW_MIN_SIZE,
): boolean {
    if (!saved) {
        return false;
    }
    const width = Number(saved.width);
    const height = Number(saved.height);
    const x = Number(saved.x);
    const y = Number(saved.y);
    if (![width, height, x, y].every((value) => Number.isFinite(value))) {
        return false;
    }
    const tooSmall = width < minSize.width || height < minSize.height;
    if (!tooSmall) {
        return false;
    }
    /** 工作区原点（含负偏移的副屏）：`<=` 是为了兜住 -8 这类边框补偿 */
    return x <= workArea.x && y <= workArea.y;
}

/**
 * 解析主窗口启动时应该使用的 bounds。
 *
 * 优先级：完整记录 > 记录里的尺寸（无位置）> 默认值。
 */
export function resolveMainWindowBounds(
    input: IResolveMainWindowBoundsInput,
): IMainWindowBoundsResolution {
    const minSize = input.minSize ?? MAIN_WINDOW_MIN_SIZE;
    const defaultSize = input.defaultSize ?? MAIN_WINDOW_DEFAULT_SIZE;
    const { workArea } = input;
    const saved = input.saved ?? null;

    /** 默认尺寸也要夹一遍，否则老笔记本上高度会超出工作区 */
    const fallbackSize = clampWindowSize(defaultSize, minSize, workArea).size;

    if (!saved || !isUsableSize(saved)) {
        return {
            bounds: centerInWorkArea(workArea, fallbackSize),
            maximized: false,
            source: "default",
        };
    }

    const sizeResult = clampWindowSize(
        { width: saved.width as number, height: saved.height as number },
        minSize,
        workArea,
    );
    const reasons: string[] = [];
    if (sizeResult.clamped) {
        reasons.push("尺寸超出 [最小尺寸, 工作区] 区间");
    }

    const hasPosition = isFiniteNumber(saved.x) && isFiniteNumber(saved.y);
    if (!hasPosition) {
        // 旧配置只有尺寸：尺寸保留，位置居中（比让它掉到左上角更接近用户的预期）
        return {
            bounds: centerInWorkArea(workArea, sizeResult.size),
            maximized: saved.maximized === true,
            source: sizeResult.clamped ? "repaired" : "restored",
            reason: ["旧配置缺少位置，已居中", ...reasons].join("；"),
        };
    }

    const candidate: ICommon.IPoint & ICommon.ISize = {
        x: Math.round(saved.x as number),
        y: Math.round(saved.y as number),
        width: sizeResult.size.width,
        height: sizeResult.size.height,
    };

    /**
     * 全屏退出残留：尺寸比最小尺寸还小 **且** 贴在屏幕原点。
     *
     * 这是「进出播放页后窗口回弹到最小尺寸并出现在左上角」那条脏记录的签名
     * （见 {@link looksLikeFullscreenExitRecord}）。既不能保留它的位置（左上角），
     * 也不该用它的尺寸（最小尺寸）—— 回落默认尺寸并居中，用户至少能正常看到窗口。
     */
    if (looksLikeFullscreenExitRecord(saved, workArea, minSize)) {
        return {
            bounds: centerInWorkArea(workArea, fallbackSize),
            maximized: false,
            source: "repaired",
            reason: ["上次的窗口几何是全屏退出残留（尺寸过小且贴屏幕原点），已回落默认尺寸并居中", ...reasons].join("；"),
        };
    }

    if (!hasEnoughVisibleArea(candidate, workArea)) {
        return {
            bounds: centerInWorkArea(workArea, sizeResult.size),
            maximized: saved.maximized === true,
            source: "repaired",
            reason: ["上次的位置已不在任何显示器工作区内，已居中", ...reasons].join("；"),
        };
    }

    const position = clampWindowPosition(candidate, workArea);
    if (position.x !== candidate.x || position.y !== candidate.y) {
        reasons.push("位置越出工作区，已夹回");
    }

    return {
        bounds: { ...candidate, ...position },
        maximized: saved.maximized === true,
        source: reasons.length > 0 ? "repaired" : "restored",
        reason: reasons.length > 0 ? reasons.join("；") : undefined,
    };
}