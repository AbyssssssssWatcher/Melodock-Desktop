/**
 * @file renderer/utils/rotate-window.ts
 * @description
 * **环形窗口**：按轮次轮转起点，从数据池里切出固定条数的一段。
 *
 * ## 为什么需要它
 *
 * Folia 的「换一批」在 MD 这一侧等于**整页重读**（MD 从不返回分页游标），所以每次都是
 * 同一个入参再问一遍。而平台侧取数大多是**确定性**的（内存缓存 / 固定第一页 / 固定前 N 条），
 * 同一入参只会拿到同一份数据 —— 用户看到的就是「点了没反应」。
 *
 * 解决方式统一成一条：**取一个比展示量更大的池子，再按「第几次读」轮转窗口起点**。
 * 这样第 N 次读拿到的是池子里的另一段，既不依赖上游支持分页，也不改变每栏的条数。
 *
 * ## 两条硬约定
 *
 * 1. `round === 0` 必须与「不轮转」**逐字节一致**（`slice(0, count)`）：第一次读与改造前
 *    完全一样，不做任何金丝雀之外的变化。
 * 2. 列表长度不足 `count` 时**不轮转**（改回 `slice`）：转一圈还是那几个元素，只会把
 *    本来有顺序的推荐打乱，没有任何收益。
 *
 * 纯函数，无副作用，不改入参 —— 可以直接单测（见 `__tests__/rotate-window.test.ts`）。
 */

/**
 * 环形窗口：按 `round` 轮转起点取 `count` 条。
 *
 * 例：`list = [a..j]`（10 条）、`count = 4` →
 * - `round 0` → `a b c d`
 * - `round 1` → `e f g h`
 * - `round 2` → `i j a b`（绕回开头）
 *
 * @param list 数据池（只读，不会被修改）
 * @param round 轮次（0 = 第一次读；负数 / NaN 按 0 处理，保证起点不越界）
 * @param count 窗口大小（<=0 / NaN 时回空数组）
 * @returns 轮转后的一段（长度 = `min(count, list.length)`）
 */
export const rotateWindow = <T>(list: readonly T[], round: number, count: number): T[] => {
    if (!Array.isArray(list)) {
        return [];
    }
    /**
     * `count` 非法时先回空：`start` 会算成 `NaN`，`list[NaN]` 全是 `undefined` ——
     * 那种「有长度的空洞数组」比空数组更难查。
     */
    if (!Number.isFinite(count) || count <= 0) {
        return [];
    }
    if (list.length <= count) {
        // 池子不够长：不轮转（等价于原来的 slice）
        return list.slice(0, count);
    }
    const step = Number.isFinite(round) && round > 0 ? Math.floor(round) : 0;
    const start = (step * count) % list.length;
    return Array.from({ length: count }, (_, index) => list[(start + index) % list.length]);
};
