import { musicRefSymbol } from "@/common/constant";
import Dexie, { Table } from "dexie";
import {
    SHEET_DB_V1_STORES,
    SHEET_DB_V3_STORES,
    upgradeSheetsToV3,
} from "./migrations/v3";
import { SHEET_DB_V4_STORES } from "./migrations/v4";
import { SHEET_DB_V5_STORES } from "./migrations/v5";

/**
 * 应用主数据库（Dexie）
 *
 * ⚠️ 本文件是**独占文件**：全项目只允许 T04 修改 schema，其他任务只许读写不改变结构。
 *
 * 版本历史：
 * - `1.1` 三张表：`sheets` / `musicStore` / `localMusicStore`
 * - `3`   （跳号，Dexie 允许）14 张表：在 1.1 基础上新增回响、平台账号、推荐、AI 四组表
 * - `4`   新增 `playFailures`（播放失败诊断，T08）
 * - `5`   给 `dislikeItems` 补 `artist` 索引（刷歌推荐引擎按歌手降权）
 *
 * 迁移细节见 `./migrations/v3.ts`（幂等、纯函数可测）。
 */
class MusicSheetDB extends Dexie {
    /** 歌单信息，其中 musicList 只存 `{ platform, id }` 引用 */
    sheets: Table<IMusic.IDBMusicSheetItem, string>;
    /** 歌曲详情（`$$ref` = 被多少个歌单引用） */
    musicStore: Table<
        IMusic.IMusicItem & {
            /** 某个歌曲在歌单中被引用几次，数字 */
            [musicRefSymbol]: number;
        }
    >;
    /** 本地音乐（带本地绝对路径） */
    localMusicStore: Table<
        IMusic.IMusicItem & {
            /** 本地地址 */
            $$localPath: string;
        }
    >;

    // —— 播放与回响（P0-8 / P0-9 / P1-4）——
    /** 播放事件明细（回响统计唯一数据源，与「最近播放」解耦） */
    playEvents: Table<IEcho.IPlayEvent, string>;
    /** 按曲记忆的播放位置 */
    playPositions: Table<IEcho.IPlayPosition, string>;
    /** 首次播放记录（新发现占比不扫全表） */
    playFirstSeen: Table<IEcho.IPlayFirstSeen, string>;
    /** 月度聚合缓存（预留，默认不启用） */
    playMonthlySummary: Table<IEcho.IPlayMonthlySummary, string>;

    // —— 平台账号（P0-17 / P0-18）——
    /** 平台账号展示信息与登录态 */
    platformAccounts: Table<IAccount.IPlatformAccount, string>;
    /** 凭证句柄（**只存 secretRef，绝不含明文**） */
    platformCredentials: Table<IAccount.IPlatformCredential, string>;

    // —— 推荐（P0-19 / P0-21 / P0-22）——
    /** 推荐快照（一平台一天一类一行） */
    recommendSnapshots: Table<IRecommend.IRecommendSnapshot, string>;
    /** 刷歌队列（单行） */
    recommendQueue: Table<IRecommend.IRecommendQueue, string>;
    /** 不喜欢黑名单（平台 id + normKey 双键） */
    dislikeItems: Table<IRecommend.IDislikeItem, string>;

    // —— AI（P2-9）——
    /** AI 配置（单行） */
    aiConfig: Table<IAi.IAiConfig, string>;
    /** AI 月度解读缓存 */
    aiInsightCache: Table<IAi.IAiInsightCache, string>;

    // —— 播放失败记录（T08，ARCH §3.15 / §6.7）——
    /** 全平台×档位×源都取不到可播地址时的诊断记录（不进备份） */
    playFailures: Table<IPlayFailure.IPlayFailure, string>;

    constructor() {
        super("musicSheetDB");

        // 1) 历史版本声明必须保留：Dexie 靠它识别老库，缺失会被当成「未知版本」而删库重建
        this.version(1.1).stores(SHEET_DB_V1_STORES);

        // 2) v1.1 直升 v3（**不许动**：删了老用户库会被当成未知版本而删库重建）
        this.version(3)
            .stores(SHEET_DB_V3_STORES)
            .upgrade((tx) => upgradeSheetsToV3(tx));

        // 3) v4：新增 playFailures（T08）
        // ⚠️ 必须新开 version(4)：改 version(3) 的 stores() 对已跑过 v3 的库完全不生效，
        //    新表永远建不出来，且**不报错到控制台**（只在首次写入时抛）。
        // ⚠️ 不写 upgrade()：新表本来就空，升级回调里做任何事都是多余风险。
        this.version(4).stores(SHEET_DB_V4_STORES);

        // 4) v5：给 dislikeItems 补 `artist` 索引（刷歌推荐引擎按歌手降权）。
        // ⚠️ 同样必须新开 version(5)：改 version(3) 里的 dislikeItems 索引字符串，
        //    对已跑过 v3 的库**完全不生效**（索引悄悄不存在，查询退化成全表扫）。
        // ⚠️ 不写 upgrade()：加索引由 Dexie 自动回填，空回调只会拉长事务。
        this.version(5).stores(SHEET_DB_V5_STORES);
    }
}

const musicSheetDB = new MusicSheetDB();
export default musicSheetDB;

/** 供自检/测试断言：当前 schema 应有的表名 */
export { SHEET_DB_V3_TABLE_NAMES } from "./migrations/v3";
