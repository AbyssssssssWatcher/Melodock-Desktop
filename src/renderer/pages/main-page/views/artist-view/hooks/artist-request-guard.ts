/**
 * @file artist-view/hooks/artist-request-guard.ts
 * @description
 * 请求竞态 / 卸载守卫（纯对象，可在 Node 里直接断言）。
 *
 * ## 为什么从 effect 里抽出来
 *
 * 改造前这里是两个散在 effect 里的 ref：
 * - `seqRef`：换歌手 / 重试时自增，晚到的旧响应直接丢弃；
 * - `aliveRef`：卸载后不再 `setState`。
 *
 * 加上「平台页签 × 三个分区」之后，**同时在途的请求不止一个**了：
 * 进页面时三家平台的详情是并行预取的，切分区时「全部歌曲」和「专辑」也可能同时在拉。
 * 如果还用一个全局自增的 seq，第二家平台的响应回来就会把第一家的作废 ——
 * 结果是某个页签永远停在「加载中」。
 *
 * 所以改成**按 key 发令牌**：key 是 `${platform}:${section}`，
 * 同一个 key 上只认最后一次请求的结果，不同 key 之间互不干扰。
 * 卸载（`dispose`）依旧是一票否决：之后任何结果都不许落地。
 */

/** 守卫实例 */
export interface IArtistRequestGuard {
    /**
     * 为某个 key 占一个令牌。
     *
     * 同一个 key 上先占的令牌会立刻失效（后发先至的旧响应必须被丢掉）。
     *
     * @param key 请求维度（`${platform}:${section}`）
     * @returns 本轮令牌
     */
    claim(key: string): number;
    /**
     * 这个令牌对应的结果还能不能落地。
     *
     * @param key 请求维度
     * @param token `claim` 返回的令牌
     * @returns 能落地返回 `true`
     */
    accept(key: string, token: number): boolean;
    /**
     * 作废**所有**在途请求，但继续接受后续的新请求。
     *
     * 用途是「换歌手」：路由参数变了但组件不重挂，上一个歌手的请求可能还在路上，
     * 它落进新歌手的切片就是串数据。与 `dispose` 的区别是守卫依然可用。
     */
    invalidate(): void;
    /** 组件卸载：之后所有结果一律丢弃 */
    dispose(): void;
    /**
     * 重新开始接受结果。
     *
     * React 18 的 StrictMode（以及热重载）会「挂载 → 卸载 → 再挂载」跑一遍 effect，
     * 中间那次 `dispose` 不能把守卫永久钉死，否则二次挂载后所有请求都白跑。
     *
     * ⚠️ 令牌号**不回卷**（`dispose` 也不清空计数）：如果回卷，二次挂载后新请求
     * 会和第一次挂载时残留的在途请求拿到同一个号，那就分不清新旧了。
     */
    revive(): void;
    /** 是否已卸载 */
    readonly disposed: boolean;
}

/**
 * 造一个守卫。
 *
 * @returns 守卫实例
 */
export function createArtistRequestGuard(): IArtistRequestGuard {
    /** key → 该维度上最新一发的令牌号 */
    const tokens = new Map<string, number>();
    /** 全局令牌计数器（只增不减，永不复用号码） */
    let counter = 0;
    /** 小于这个号的令牌一律作废（每次 `dispose` 抬高一次水位） */
    let minValidToken = 0;
    let disposed = false;

    return {
        get disposed(): boolean {
            return disposed;
        },
        claim(key: string): number {
            counter += 1;
            tokens.set(key, counter);
            return counter;
        },
        accept(key: string, token: number): boolean {
            if (disposed) {
                return false;
            }
            if (token < minValidToken) {
                // 卸载前发出的请求：即使组件又挂载回来，这批数据也已经属于旧视图
                return false;
            }
            return tokens.get(key) === token;
        },
        revive(): void {
            disposed = false;
        },
        invalidate(): void {
            // 抬高水位 = 之前发出的令牌全部作废；守卫本身继续可用
            minValidToken = counter + 1;
        },
        dispose(): void {
            disposed = true;
            /**
             * 把水位抬到「已发出的最大令牌 + 1」，而不是清空 `tokens`：
             * - 清空会让号码回卷，二次挂载后的新令牌和卸载前的在途请求撞号；
             * - 不抬高水位则相反 —— 二次挂载后同一个 key 的旧令牌仍然有效，
             *   第一次挂载的在途响应会覆盖第二次挂载的数据。
             */
            minValidToken = counter + 1;
        },
    };
}
