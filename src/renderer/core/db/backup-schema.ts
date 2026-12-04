/**
 * 备份格式定义（**纯函数，不依赖 Dexie / IndexedDB**，T04）
 *
 * 拆出本文件的理由：备份格式与「脱敏规则」是**必须被离线单测覆盖**的部分
 * （验收要求：备份 JSON 里不得出现任何凭证值），而 Dexie 采集逻辑无法在 Node 里跑。
 * 因此把「格式 + 白名单 + 脱敏 + 组装」放这里做纯函数，`backup-whitelist.ts` 只负责读写库。
 *
 * ================== 为什么是「白名单」而不是「黑名单」 ==================
 * 风险 R-8：漏掉新表 → 数据丢失；**误把凭证打进备份 → 安全事件**。
 * 黑名单式（「除了 credentials 都导出」）在新增表时默认会把敏感表带出去，
 * 所以反过来：**只有显式列出的表/字段才会进备份**。
 *
 * 明确排除：
 * - `platformCredentials`：只存 `secretRef`，跨机无用且是安全隐患（PRD P0-18 验收 7）
 * - `userData/secrets/*.bin`：密文绑定机器+用户，绝不打包
 * - `aiConfig.secretRef`：API Key 句柄，同上
 * - `playMonthlySummary`：可重算的派生数据，进备份只增大体积
 */

/** 备份格式版本（结构变化时自增，恢复时做兼容） */
export const BACKUP_SCHEMA_VERSION = 1;

/** 备份文件里出现的数据段（全部为可选，恢复时容忍缺失） */
export interface IBackupPayload {
    /** 备份格式版本 */
    schemaVersion?: number;
    /** 导出时间 */
    exportedAt?: number;
    /** 应用版本（仅记录，不参与恢复） */
    appVersion?: string;
    /** 歌单（含歌曲详情；沿用老备份的 `musicSheets` 字段名以兼容旧文件） */
    musicSheets?: IMusic.IMusicSheetItem[];
    /** 本地音乐（带 `$$localPath`） */
    localMusicStore?: Array<IMusic.IMusicItem & { $$localPath?: string }>;
    /** 播放事件明细 */
    playEvents?: IEcho.IPlayEvent[];
    /** 播放位置 */
    playPositions?: IEcho.IPlayPosition[];
    /** 首次播放记录 */
    playFirstSeen?: IEcho.IPlayFirstSeen[];
    /** 推荐快照 */
    recommendSnapshots?: IRecommend.IRecommendSnapshot[];
    /** 刷歌队列 */
    recommendQueue?: IRecommend.IRecommendQueue[];
    /** 不喜欢黑名单 */
    dislikeItems?: IRecommend.IDislikeItem[];
    /** 平台账号（仅展示信息；恢复时 status 强制 guest） */
    platformAccounts?: IAccount.IPlatformAccount[];
    /** AI 配置（**不含 `secretRef`**） */
    aiConfig?: Omit<IAi.IAiConfig, "secretRef"> | null;
}

/** 采集阶段的原始输入（从各表读出来的裸数据） */
export interface IBackupSource {
    sheets: IMusic.IDBMusicSheetItem[];
    /** 每张歌单的歌曲详情（与 `sheets` 同序，`musicList` 已 join 完成） */
    sheetMusicDetails: IMusic.IMusicItem[][];
    localMusicStore?: Array<IMusic.IMusicItem & { $$localPath?: string }>;
    playEvents?: IEcho.IPlayEvent[];
    playPositions?: IEcho.IPlayPosition[];
    playFirstSeen?: IEcho.IPlayFirstSeen[];
    recommendSnapshots?: IRecommend.IRecommendSnapshot[];
    recommendQueue?: IRecommend.IRecommendQueue[];
    dislikeItems?: IRecommend.IDislikeItem[];
    platformAccounts?: IAccount.IPlatformAccount[];
    aiConfig?: IAi.IAiConfig | null;
    /** 导出时间（注入以便测试） */
    exportedAt?: number;
    appVersion?: string;
}

/** 白名单元数据（供自检 / 报告 / 测试断言使用） */
export const BACKUP_TABLE_WHITELIST = {
    /** 整表进备份 */
    included: [
        "sheets",
        "localMusicStore",
        "playEvents",
        "playPositions",
        "playFirstSeen",
        "recommendSnapshots",
        "recommendQueue",
        "dislikeItems",
        "platformAccounts",
    ],
    /** 部分字段进备份（其余字段剥离） */
    partial: ["aiConfig"],
    /** 绝不进备份 */
    excluded: ["platformCredentials", "playMonthlySummary"],
} as const;

/** 备份/恢复时必须被剥离的敏感字段名（测试用它做 JSON 全文 grep 断言） */
export const BACKUP_SENSITIVE_FIELDS = [
    "secretRef",
    "cookie",
    "token",
    "password",
    "authorization",
] as const;

/**
 * 剥离 AI 配置里的 `secretRef`（API Key 句柄绝不进备份）。
 *
 * @param config 原始 AI 配置
 */
export function sanitizeAiConfigForBackup(config: IAi.IAiConfig): Omit<IAi.IAiConfig, "secretRef"> {
    return {
        id: config.id,
        baseUrl: config.baseUrl,
        model: config.model,
        enabled: config.enabled,
        lastTestAt: config.lastTestAt,
        lastTestResult: config.lastTestResult,
        lastTestError: config.lastTestError,
    };
}

/**
 * 账号字段白名单：只保留展示所需字段。
 * `status` 一并保留（用于「恢复后提示需重新扫码」），但恢复时会被强制改为 `guest`。
 */
export function pickAccountFields(account: IAccount.IPlatformAccount): IAccount.IPlatformAccount {
    return {
        platform: account.platform,
        nickname: account.nickname,
        avatarUrl: account.avatarUrl,
        userId: account.userId,
        status: account.status,
        lastLoginAt: account.lastLoginAt,
        lastCheckedAt: account.lastCheckedAt,
    };
}

/**
 * 组装备份对象（**纯函数**）。
 *
 * @param source 从各表读出的裸数据
 * @returns 可直接 `JSON.stringify` 的备份对象
 */
export function buildBackupPayload(source: IBackupSource): IBackupPayload {
    const musicSheets: IMusic.IMusicSheetItem[] = source.sheets.map((sheet, index) => ({
        ...sheet,
        musicList: source.sheetMusicDetails[index] ?? [],
    }));

    return {
        schemaVersion: BACKUP_SCHEMA_VERSION,
        exportedAt: source.exportedAt ?? Date.now(),
        appVersion: source.appVersion,
        musicSheets,
        localMusicStore: source.localMusicStore ?? [],
        playEvents: source.playEvents ?? [],
        playPositions: source.playPositions ?? [],
        playFirstSeen: source.playFirstSeen ?? [],
        recommendSnapshots: source.recommendSnapshots ?? [],
        recommendQueue: source.recommendQueue ?? [],
        dislikeItems: source.dislikeItems ?? [],
        platformAccounts: (source.platformAccounts ?? []).map(pickAccountFields),
        aiConfig: source.aiConfig ? sanitizeAiConfigForBackup(source.aiConfig) : null,
    };
}

/**
 * 检查备份文本里是否混入了敏感字段值（测试/开发期自检用）。
 *
 * ⚠️ 只做「字段名 + 典型值形态」的粗筛，真正的保证来自
 * 「白名单采集 + `sanitizeAiConfigForBackup` + 不导出 `platformCredentials`」。
 *
 * @param backupJson 备份 JSON 文本
 * @returns 命中的敏感词列表（空数组 = 通过）
 */
export function findSensitiveHits(backupJson: string): string[] {
    const lower = backupJson.toLowerCase();
    return BACKUP_SENSITIVE_FIELDS.filter((field) => lower.includes(field.toLowerCase()));
}
