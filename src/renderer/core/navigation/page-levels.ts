/**
 * @file renderer/core/navigation/page-levels.ts
 * @description
 * 「页面层级模型」的纯逻辑：把路由分成**一级页 / 二级页**，并据层级栈决定
 * 「返回按钮应该去哪」。
 *
 * ## 为什么不再用 `navigate(-1)`
 *
 * 浏览器历史只是一条**访问流水**，不等于页面层级。典型反例（用户实测）：
 *
 * 1. 酷狗（首页筛选到酷狗）→ 某个酷狗歌单 → 点返回
 *    - `navigate(-1)` 回到首页，但首页是**重新挂载**的，筛选 / 滚动全丢；
 * 2. 最近播放 → 首页 → QQ 某歌单 → 点两次返回
 *    - `navigate(-1)` 第二次会退到「最近播放」，即**从一个一级页返回另一个一级页**。
 *
 * 本模块把规则改写成：
 * - **二级页返回 → 回到它的一级页（层级根）**，并恢复该页的滚动 / 状态；
 * - **一级页返回 → 回默认首页**（已经在首页时禁用，什么都不做）；
 * - 一级页之间切换**重置整条层级栈**，不留可返回的旧一级页；
 * - 深链直接进二级页时，父页给一个合理默认（榜单详情→排行榜页，其余→首页）。
 *
 * ## 纯函数边界
 *
 * 这里不碰 `window` / `react-router` / DOM，全部入参显式传入，Node 里可直接单测。
 * 真正的 I/O（滚动位置、状态快照、导航调用）在
 * `@renderer/core/navigation/navigation-hierarchy` 里注入。
 *
 * @module
 */

/** 页面层级：一级页（导航平级） / 二级页（某个一级页的详情） */
export type PageLevel = "primary" | "secondary";

/** 一个页面的路由描述（只保留判定需要的字段） */
export interface IPageRef {
    /**
     * 规范化后的路由键 = `pathname` + `search`。
     *
     * 带 `search` 是因为搜索结果页（`/main/search/:query`）把关键词放在路径里、
     * 部分二级页把展示参数放在查询串里 —— 用完整键才能区分「同一路由的不同实例」。
     * 归一规则见 {@link normalizeRoutePath}。
     */
    path: string;
    level: PageLevel;
}

/**
 * 层级栈。
 *
 * - `root`：栈底，**永远是一级页**。二级页返回时回到这里；
 * - `stack`：root 之上的二级页（后进先出）。正常首页 → 歌单 时只有 1 层；
 *   歌单 → 歌手 → 专辑 这种「二级页里再进二级页」会叠 2~3 层，
 *   返回时逐层回退，**仍然不会跨到另一个一级页**。
 */
export interface INavigationHierarchy {
    root: IPageRef | null;
    stack: IPageRef[];
}

/** 首页路由（默认落点 / 一级页返回的兜底目标） */
export const HOME_PATH = "/main/home";

/** 排行榜列表页（榜单详情深链时的父页默认值） */
export const TOPLIST_PATH = "/main/toplist";

/** 音源管理一级页（音源详情 / 平台路由的父页） */
export const SOURCE_MANAGER_PATH = "/main/source-manager";

/** 平台路由二级页（平台详情三级页的父页） */
export const PLATFORM_ROUTING_PATH = "/main/platform-routing";

/**
 * 本地歌单在 URL 里的平台段。
 *
 * 侧栏「我喜欢」等本地歌单走 `/main/musicsheet/本地/<id>`（`encodeURIComponent` 后
 * 是 `%E6%9C%AC%E5%9C%B0`），它在导航语义上是**一级页**（侧栏直接入口）；
 * 而 `/main/musicsheet/<在线平台>/<id>` 才是二级页。
 *
 * 与 `@/common/constant` 的 `localPluginName` 同值。这里刻意不 import：
 * 该常量文件会连带引入大量运行时依赖，纯函数模块要保持可单测。
 * 若上游改名，两侧必须同步（已有单测锁住「本地 = 一级页」这条判定）。
 */
export const LOCAL_PLUGIN_SEGMENT = "本地";

/** 这些一级路由段之下都是二级页 */
const SECONDARY_HEADS: ReadonlySet<string> = new Set([
    "album",
    "artist",
    "toplist-detail",
    "radio-list",
    "feed",
    "platform-routing",
]);

/**
 * 规范化路由键。
 *
 * - 去掉末尾多余的 `/`（`/main/home/` → `/main/home`）；
 * - `search` 统一成带 `?` 前缀（`platform=kg` → `?platform=kg`）；
 * - 空串 / 只有 `?` 时视为「没有查询串」。
 *
 * @param pathname 路由路径（不含查询串）
 * @param search 查询串（可带可不带 `?`）
 */
export function normalizeRoutePath(pathname: string, search = ""): string {
    const raw = (pathname || "/").trim() || "/";
    // 个别调用方会把 path+search 一起传进来（例如从 window.location 拼），这里兜一下
    const base = raw.includes("?") ? raw.slice(0, raw.indexOf("?")) : raw;
    const cleaned = base.length > 1 ? base.replace(/\/+$/, "") : base;
    const query =
        search && search !== "?"
            ? search.startsWith("?")
                ? search
                : `?${search}`
            : "";
    return `${cleaned}${query}`;
}

/**
 * 把一个路由键拆回 `pathname` / `search`。
 *
 * @param path {@link normalizeRoutePath} 产出的键
 */
export function splitRoutePath(path: string): { pathname: string; search: string } {
    const index = path.indexOf("?");
    if (index === -1) {
        return { pathname: path, search: "" };
    }
    return { pathname: path.slice(0, index), search: path.slice(index) };
}

/** decodeURIComponent 的安全版本（畸形转义不抛错，退回原串） */
function safeDecode(segment: string): string {
    try {
        return decodeURIComponent(segment);
    } catch {
        return segment;
    }
}

/**
 * 取 `path` 的「路由段」：跳过 `main` 前缀。
 *
 * 例：`/main/musicsheet/kg/1` → `["musicsheet", "kg", "1"]`。
 */
function routeSegments(path: string): string[] {
    const { pathname } = splitRoutePath(path);
    const segments = pathname.split("/").filter(Boolean);
    return segments[0] === "main" ? segments.slice(1) : segments;
}

/**
 * 判定一个路由属于一级页还是二级页。
 *
 * 规则（默认一级页 = 侧栏 / 顶栏能直接到达的页面）：
 * - `musicsheet/<在线平台>/<id>` → 二级；`musicsheet/本地/<id>` → 一级；
 * - `album` / `artist` / `toplist-detail` / `radio-list` / `feed` / `platform-routing` 之下 → 二级；
 * - `source-manager` 本身是一级页，`source-manager/<scriptId>` 才是二级页；
 * - 其余（home / toplist / recommend-sheets / search / echo / setting …）→ 一级。
 *
 * @param pathname 路由路径（可带查询串，内部会先拆掉）
 */
export function classifyRoutePath(pathname: string): PageLevel {
    const segments = routeSegments(pathname);
    const head = segments[0] ?? "";

    if (head === "musicsheet") {
        const platform = safeDecode(segments[1] ?? "");
        return platform === LOCAL_PLUGIN_SEGMENT ? "primary" : "secondary";
    }

    // 音源管理：列表页是一级，脚本详情是二级
    if (head === "source-manager") {
        return segments.length >= 2 ? "secondary" : "primary";
    }

    return SECONDARY_HEADS.has(head) ? "secondary" : "primary";
}

/**
 * 二级页在**没有层级记录**（深链 / 刷新）时的父页默认值。
 *
 * - 榜单详情 → 排行榜列表页（用户点进去的地方就是它）；
 * - 音源脚本详情 / 平台路由（含平台详情）→ 音源管理一级页
 *   （平台详情正常进入时会走层级栈回到平台路由页；只有深链直接进来才落到音源管理，
 *   这里刻意不返回 `/main/platform-routing` —— 那本身是二级页，做成 root 会让层级栈不变量失效）；
 * - 其余（歌单 / 专辑 / 歌手 / 电台列表 / feed）→ 首页（首页是唯一「全部都到得了」的一级页）。
 *
 * @param path 二级页路由键
 */
export function fallbackParentOf(path: string): string {
    const segments = routeSegments(path);
    if (segments[0] === "toplist-detail") {
        return TOPLIST_PATH;
    }
    if (segments[0] === "source-manager" || segments[0] === "platform-routing") {
        return SOURCE_MANAGER_PATH;
    }
    return HOME_PATH;
}

/** 是否首页（一级页返回的终点） */
export function isHomePath(path: string): boolean {
    return splitRoutePath(path).pathname === HOME_PATH;
}

/**
 * 层级栈推进（纯函数）。
 *
 * - 进入**一级页**：重置整条栈。若目标就是当前 root（从二级页回到根、或重复点同一个
 *   一级页），保留 root 实例（滚动 / 状态由外部按 key 记录恢复），只清空二级栈；
 * - 进入**二级页**：root 保留（没有就按 {@link fallbackParentOf} 造一个），
 *   当前二级页压栈（同一路径重复渲染不重复压）。
 *
 * @param prev 旧层级
 * @param nextPath 新路由键
 */
export function reduceNavigationHierarchy(
    prev: INavigationHierarchy,
    nextPath: string,
): INavigationHierarchy {
    const level = classifyRoutePath(nextPath);
    const next: IPageRef = { path: nextPath, level };

    if (level === "primary") {
        if (prev.root && prev.root.path === nextPath && prev.root.level === "primary") {
            return { root: prev.root, stack: [] };
        }
        return { root: next, stack: [] };
    }

    const root =
        prev.root && prev.root.level === "primary"
            ? prev.root
            : { path: fallbackParentOf(nextPath), level: "primary" as const };

    const top = prev.stack[prev.stack.length - 1];
    if (top && top.path === nextPath) {
        return { root, stack: prev.stack };
    }

    return { root, stack: [...prev.stack, next] };
}

/** 返回目标类型：父页 / 首页 / 不做任何事 */
export type BackTargetKind = "parent" | "home" | "none";

/** 返回目标 */
export interface IBackTarget {
    kind: BackTargetKind;
    /** 目标路由键；`kind === "none"` 时为 `null` */
    path: string | null;
}

export interface IResolveBackInput {
    /** 当前路由键 */
    currentPath: string;
    /** 当前层级栈 */
    hierarchy: INavigationHierarchy;
}

/**
 * 解析「返回」应该去哪。
 *
 * - 当前是二级页 → 栈里上一项（没有上一项就用 root；连 root 都没有就按
 *   {@link fallbackParentOf} 造一个）——**永远不查询浏览器历史**；
 * - 当前是一级页且不是首页 → 回首页；
 * - 当前就是首页 → `none`（按钮禁用，不发生任何导航）。
 *
 * @param input 当前路由 + 层级栈
 */
export function resolveBackTarget(input: IResolveBackInput): IBackTarget {
    const { currentPath, hierarchy } = input;
    const level = classifyRoutePath(currentPath);

    if (level === "secondary") {
        const stack = hierarchy.stack;
        // 栈顶就是当前页；它的上一项才是父页
        const topIsCurrent = stack.length > 0 && stack[stack.length - 1].path === currentPath;
        const parentFromStack = topIsCurrent
            ? stack.length >= 2
                ? stack[stack.length - 2]
                : undefined
            : stack[stack.length - 1];
        const parent = parentFromStack ?? hierarchy.root;
        return { kind: "parent", path: parent?.path ?? fallbackParentOf(currentPath) };
    }

    if (isHomePath(currentPath)) {
        return { kind: "none", path: null };
    }

    return { kind: "home", path: HOME_PATH };
}

/** 返回按钮是否可用（一级页在首页时禁用） */
export function canNavigateBack(
    currentPath: string,
    hierarchy: INavigationHierarchy,
): boolean {
    return resolveBackTarget({ currentPath, hierarchy }).kind !== "none";
}

/**
 * 执行一次「层级返回」。
 *
 * 依赖注入让 Node 单测可以断言 **实际传给 navigate 的参数**：
 * 如果有人把它改回 `navigate(-1)`，用例里的 `navigate` 收到的会是数字 `-1`，
 * 断言 `path === "/main/home"` 立刻变红。
 *
 * @param deps 依赖
 * @returns 规划出的返回目标（`none` = 没有发生导航）
 */
export function performBackNavigation(deps: {
    currentPath: string;
    hierarchy: INavigationHierarchy;
    navigate: (to: string, options?: { replace?: boolean }) => void;
    /** 记录待恢复的滚动位置（可选，纯逻辑层不关心实现） */
    onBeforeNavigate?: (target: IBackTarget) => void;
}): IBackTarget {
    const target = resolveBackTarget({
        currentPath: deps.currentPath,
        hierarchy: deps.hierarchy,
    });

    if (target.kind === "none" || !target.path) {
        return target;
    }

    deps.onBeforeNavigate?.(target);
    /**
     * `replace: true` 是**硬要求**：返回不应该新增历史条，
     * 也不应该留下「前进」能弹回二级页的旧条目（用户明确要求「不新增 / 不反弹历史条」）。
     */
    deps.navigate(target.path, { replace: true });
    return target;
}