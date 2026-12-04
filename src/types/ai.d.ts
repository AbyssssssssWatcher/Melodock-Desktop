/**
 * AI 解读类型（P2-9）
 *
 * 安全约束：API Key 不落库、不进备份，只存 `secretRef`（走 SecretStore）。
 */

declare namespace IAi {
    /** AI 配置（单行，`id` 恒为 `default`） */
    interface IAiConfig {
        id: "default";
        /** OpenAI 兼容地址，如 `https://api.openai.com/v1` */
        baseUrl: string;
        /** 模型名，如 `gpt-4o-mini` */
        model: string;
        /** API Key 的 SecretStore 句柄（**不是 Key 本身**） */
        secretRef: string;
        /** 是否启用 AI 解读 */
        enabled: boolean;
        /** 最近一次连通性测试时间 */
        lastTestAt?: number;
        /** 最近一次测试结果 */
        lastTestResult?: "ok" | "failed";
        /** 最近一次测试失败原因 */
        lastTestError?: string;
    }

    /** 月度解读缓存（快照哈希变化才重新生成） */
    interface IAiInsightCache {
        /** "yyyy-MM" */
        month: string;
        /** 报表快照的哈希，用于判断是否需要重新生成 */
        snapshotHash: string;
        /** 生成的解读文本 */
        content: string;
        createdAt: number;
    }
}
