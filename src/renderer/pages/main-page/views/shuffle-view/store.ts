/**
 * @file pages/main-page/views/shuffle-view/store.ts
 * @description
 * 刷歌页的两个全局状态：**是否处于刷歌模式** + **当前刷歌档位**。
 *
 * 为什么不新增路由：刷歌模式要**同时**隐藏侧边栏、隐藏播放条、把整窗交给
 * `ShuffleView`。路由只能换内容区（`.body-container` 里的东西），
 * 换不掉同级的外壳；用一个布尔值在 `MainPage` 顶部判一次，三条一起生效，
 * 也天然没有「历史记录里多一条 /main/shuffle」这种副作用。
 */

import Store from "@/common/store";

/**
 * `true` = 正处在刷歌页（竖屏 + 全屏单页）。
 *
 * ⚠️ 别和下面的 `shuffleModeStore` 混了，这是两个不同的东西：
 * - 本变量答的是「**在不在**刷歌页」——`MainPage` 顶部判一次就隐藏侧栏与播放条；
 * - `shuffleModeStore` 答的是「刷歌挑歌有多大胆」——熟悉 / 均衡 / 探索。
 *
 * 两者曾经同名（档位是后加的），改档位会顺手把整页收起，且 TS 直接报重复声明。
 * 所以这里叫 `shuffleActive`，档位那个才叫 `shuffleMode`。
 */
export const shuffleActiveStore = new Store<boolean>(false);

/**
 * 刷歌页首屏是否已就绪（首帧已画出 + 首批歌曲已消费 / 确认无需加载）。
 *
 * 给「整页模糊过渡」当「新页面加载完」的信号，语义对齐
 * `core/folia/mode.ts` 的 `foliaStageReadyStore`：进刷歌时先糊住整个 UI，
 * 等这里为 `true` 才渐变清晰。
 *
 * ⚠️ 不能拿 `ShuffleView` 的 `batchPending` 代替：首屏有三条分支
 * （预生成队列 / 已有刷歌会话 / 现拉一批），前两条根本不经过 `batchPending`，
 * 而「应用启动时已预生成队列」恰恰是最常见的一条。
 * 由 `ShuffleView` 在三条分支各自走完后置 `true`，卸载时置回 `false`。
 */
export const shuffleStageReadyStore = new Store<boolean>(false);

/* ----------------------------------------------------------- 刷歌档位 */

/**
 * 三档刷歌模式。
 *
 * 档位只决定一件事：**一段歌里「熟悉歌曲」占多少**。用户第二版的原话是
 *
 * > 熟悉模式下，每 30 首歌中有 20 首是熟悉的歌；
 * > 均衡模式下，每 30 首歌中有 15 首是熟悉的歌；
 * > 探索模式下，每 30 首歌中有 10 首是熟悉的歌。
 *
 * 所以分子分母直接写成「30 首里 N 首」，**不要约分成 2/3、1/2、1/3**：
 * 用户是按 30 首这个窗口想的，将来他改口说「每 40 首 22 首」时，
 * 代码里能一眼对上，也省得有人再回头做一次除法。
 *
 * 「熟悉」的定义也是用户给的：**在「我喜欢」里，或在收藏歌单里，或在订阅歌单里**。
 * 具体怎么取池子见 `controller.ts` 的 `loadFamiliarPool()`。
 */
export type ShuffleModeId = "familiar" | "balanced" | "explore";

/** 一档模式的完整描述（菜单渲染 + 配比计算共用） */
export interface IShuffleModeMeta {
    id: ShuffleModeId;
    /** 菜单上显示的名字 */
    label: string;
    /** 菜单上的一行说明（直接写配比，用户才知道「熟悉」到底有多熟悉） */
    hint: string;
    /**
     * 熟悉歌曲配比：**每 `den` 首里掺 `num` 首**。
     *
     * 存分子分母而不是 0.333 这样的小数：`1/3` 在浮点里是 0.3333…，
     * 用它去算「第几首该是熟悉的」会攒出误差（30 首本应 10 首，算出来可能是 9 或 11）。
     */
    familiar: { num: number; den: number };
}

/**
 * 一档模式的 `hint` 由配比算出来，不手写。
 *
 * 手写过一次「每 5 首 2 首」和 `familiar: { num: 2, den: 5 }` 对不上，
 * 菜单上是 2/5、实际掺的是 1/3 —— 这种错没人会去数。算出来就不可能不同步。
 */
function hintOf(familiar: { num: number; den: number }): string {
    return `每 ${familiar.den} 首里 ${familiar.num} 首是你以前收藏过的`;
}

/**
 * 三档的配比。
 *
 * ⚠️ 分母统一是 30，不是「化成最简分数」：这三个数是用户按「30 首里几首」
 * 直接给的，约分之后（20/30 → 2/3）再想改回别的 30 首口径就要重新反推，
 * 而且菜单文案会变成「每 3 首里 2 首」—— 和用户的说法对不上。
 */
const FAMILIAR_RATIO = { num: 20, den: 30 } as const;
const BALANCED_RATIO = { num: 15, den: 30 } as const;
const EXPLORE_RATIO = { num: 10, den: 30 } as const;

/** 菜单顺序 = 熟悉 → 均衡 → 探索（由内向外的探索半径） */
export const SHUFFLE_MODES: readonly IShuffleModeMeta[] = [
    { id: "familiar", label: "熟悉", hint: hintOf(FAMILIAR_RATIO), familiar: FAMILIAR_RATIO },
    { id: "balanced", label: "均衡", hint: hintOf(BALANCED_RATIO), familiar: BALANCED_RATIO },
    { id: "explore", label: "探索", hint: hintOf(EXPLORE_RATIO), familiar: EXPLORE_RATIO },
];

/** 默认档位：均衡。第一次进刷歌页不做任何假设，一半熟一半生 */
export const DEFAULT_SHUFFLE_MODE: ShuffleModeId = "balanced";

/** localStorage 键。加 `melodock.` 前缀，避免和插件 / 平台注入的键撞名 */
const SHUFFLE_MODE_STORAGE_KEY = "melodock.shuffle.mode";

/** 窄化：`localStorage` 里的值可能是任何东西（用户改过、旧版本写进去的） */
function isShuffleModeId(value: unknown): value is ShuffleModeId {
    return (
        value === "familiar" || value === "balanced" || value === "explore"
    );
}

/**
 * 读初始档位。
 *
 * 读不到 / 读到脏值一律回落 `balanced` —— 档位是个纯偏好，
 * 为它抛错或弹提示都是过度反应。
 */
function readInitialShuffleMode(): ShuffleModeId {
    try {
        const raw = window.localStorage.getItem(SHUFFLE_MODE_STORAGE_KEY);
        return isShuffleModeId(raw) ? raw : DEFAULT_SHUFFLE_MODE;
    } catch {
        // 隐私模式 / 存储被禁用时 `getItem` 会抛
        return DEFAULT_SHUFFLE_MODE;
    }
}

/**
 * 当前档位（持久化到 localStorage，重启后仍是上次选的）。
 *
 * 命名与上面那个布尔值（`shuffleActiveStore`）刻意区分开：
 * 两者都叫 `shuffleMode` 时代码读起来分不清「在不在刷歌页」和「挑歌有多大胆」。
 */
export const shuffleModeStore = new Store<ShuffleModeId>(readInitialShuffleMode());

// 任何写入口（菜单点击 / 测试）都会走到这里，所以持久化挂在 store 上而不是 UI 上
shuffleModeStore.onValueChange((value) => {
    try {
        window.localStorage.setItem(SHUFFLE_MODE_STORAGE_KEY, value);
    } catch {
        // 写不进去就算了：档位在本次会话内仍然有效
    }
});

/**
 * 切换档位（UI 唯一入口）。
 *
 * @param id 目标档位
 */
export function setShuffleMode(id: ShuffleModeId): void {
    shuffleModeStore.setValue(id);
}

/**
 * 取当前档位（或指定档位）的完整描述。
 *
 * @param id 档位；缺省读 store 的当前值
 * @returns 档位描述（`SHUFFLE_MODES` 里的同一个对象，可直接比较引用）
 */
export function getShuffleModeMeta(
    id: ShuffleModeId = shuffleModeStore.getValue(),
): IShuffleModeMeta {
    return SHUFFLE_MODES.find((item) => item.id === id) ?? SHUFFLE_MODES[1];
}

/* --------------------------------------------------------- 滚轮切歌开关 */

/**
 * 滚轮切歌是否启用（默认开）。
 *
 * 为什么需要一个开关而不是永远开着：这个页面上「滚一下」有两个完全不同的
 * 语义 —— 切歌、以及（鼠标停在音量键上时）调音量。后者是局部的，前者是全局的，
 * 一旦用户只是想滚动看看、或者滚轮本身有回弹，就会莫名其妙跳歌。
 *
 * 开关状态持久化：这是个使用习惯，不该每次进刷歌页重新设一遍。
 */
const SHUFFLE_WHEEL_STORAGE_KEY = "melodock.shuffle.wheel";

/** 读初始值：只有明确写入 `"off"` 才算关，其余（含没写过、脏值）一律开 */
function readInitialWheelSwitch(): boolean {
    try {
        return window.localStorage.getItem(SHUFFLE_WHEEL_STORAGE_KEY) !== "off";
    } catch {
        // 隐私模式 / 存储被禁用：给默认值，不让开关把页面搞挂
        return true;
    }
}

/** 滚轮切歌开关（持久化到 localStorage） */
export const wheelSwitchStore = new Store<boolean>(readInitialWheelSwitch());

wheelSwitchStore.onValueChange((enabled) => {
    try {
        window.localStorage.setItem(
            SHUFFLE_WHEEL_STORAGE_KEY,
            enabled ? "on" : "off",
        );
    } catch {
        // 写不进去就算了：本次会话内仍然有效
    }
});

/**
 * 设置滚轮切歌开关。
 *
 * @param enabled 是否允许滚轮切歌
 */
export function setWheelSwitch(enabled: boolean): void {
    wheelSwitchStore.setValue(enabled);
}
