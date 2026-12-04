/**
 * @file scripts/spike-db-migration.ts（T04 迁移 / 备份验证）
 * @description
 * 一条命令验证 T04 数据层改造：
 *
 *   `npx tsx scripts/spike-db-migration.ts`
 *
 * 覆盖范围（可在 Node 里自动化的部分）：
 * 1. v1.1 老数据 → v3 升级：`type` / `updateAt` 补齐规则，`favorite` 特判；
 * 2. **幂等**：同一份数据连续升级 3 次，结果完全一致（deep equal）；
 * 3. 歌曲关联没丢：`musicList` 引用数、`$$ref` 计数、去重后的歌曲数不变；
 * 4. schema 自检：14 张表、`sheets` 有 `type` 索引、`musicStore` **没有** `normKey` 索引；
 * 5. 备份白名单：新字段进 JSON、凭证字段一个都不能出现；
 * 6. 老备份文件（只有 `musicSheets`）兼容：其余段为空 → 恢复时被 skip。
 *
 * **不覆盖**（需要真实 IndexedDB，属 Electron 内手测）：
 * - Dexie 实际建表 / 打开老库 / 升级事务（验收 1、3 的真机部分）；
 * - `restoreExtraTables` 的 bulkPut 行为。
 * 原因：不新增 npm 依赖（`fake-indexeddb` 未获批），故迁移逻辑被抽成纯函数以便离线验证。
 */

import path from "node:path";

import {
    DEFAULT_FAVORITE_SHEET_ID,
    SHEET_DB_V1_STORES,
    SHEET_DB_V3_STORES,
    SHEET_DB_V3_TABLE_NAMES,
    migrateSheetToV3,
    type IMigratableSheet,
} from "../src/renderer/core/db/migrations/v3";
import {
    BACKUP_SCHEMA_VERSION,
    BACKUP_SENSITIVE_FIELDS,
    buildBackupPayload,
    findSensitiveHits,
    pickAccountFields,
    sanitizeAiConfigForBackup,
} from "../src/renderer/core/db/backup-schema";
import _defaultAppConfig from "../src/shared/app-config/default-app-config";

/** 检查项结果 */
interface ICheckResult {
    id: string;
    name: string;
    passed: boolean;
    detail: string;
}

const results: ICheckResult[] = [];

function record(id: string, name: string, passed: boolean, detail: string): void {
    results.push({ id, name, passed, detail });
    console.log(`  ${passed ? "\u2713" : "\u2717"} [${id}] ${name} — ${detail}`);
}

function section(title: string): void {
    console.log(`\n${"=".repeat(72)}\n${title}\n${"=".repeat(72)}`);
}

/** 期望的 v3 表清单（**硬编码**，与 ARCHITECTURE §6.2 对照，防止 schema 被悄悄改掉） */
const EXPECTED_V3_TABLES = [
    "sheets",
    "musicStore",
    "localMusicStore",
    "playEvents",
    "playPositions",
    "playFirstSeen",
    "playMonthlySummary",
    "platformAccounts",
    "platformCredentials",
    "recommendSnapshots",
    "recommendQueue",
    "dislikeItems",
    "aiConfig",
    "aiInsightCache",
];

/** 造一份「v1.1 老库」数据：3 个歌单 + 200 首歌，其中 1 首被 2 个歌单引用 */
function buildLegacyV1Data() {
    const now = 1_700_000_000_000;
    /** 200 首歌的引用（只有 platform + id，与真实 v1 `musicList` 一致） */
    const refs = Array.from({ length: 200 }, (_, index) => ({
        platform: "本地",
        id: `music-${index}`,
    }));

    /** musicStore：前 199 首各被引用 1 次；第 200 首被引用 2 次（模拟跨歌单引用） */
    const musicStore = refs.map((ref, index) => ({
        platform: ref.platform,
        id: ref.id,
        title: `歌曲 ${index}`,
        artist: `歌手 ${index % 17}`,
        duration: 180 + index,
        $$ref: index === 0 ? 2 : 1,
    }));

    const sheets: IMigratableSheet[] = [
        {
            id: DEFAULT_FAVORITE_SHEET_ID,
            title: "我喜欢",
            platform: "本地",
            createAt: now - 3000,
            $$sortIndex: -1,
            // 我喜欢里有 100 首（含被重复引用的第 0 首）
            musicList: refs.slice(0, 100),
        },
        {
            id: "sheet-local-a",
            title: "本地歌单 A",
            platform: "本地",
            createAt: now - 2000,
            $$sortIndex: 0,
            // A 里有 101 首（含第 0 首，所以它 $$ref=2）
            musicList: refs.slice(0, 101),
        },
        {
            id: "sheet-local-b",
            title: "本地歌单 B",
            platform: "本地",
            createAt: now - 1000,
            $$sortIndex: 1,
            musicList: refs.slice(100, 200),
        },
    ];

    return { sheets, musicStore, refs, now };
}

/** 统计引用关系（迁移前后必须完全一致） */
function summarizeReferences(
    sheets: IMigratableSheet[],
    musicStore: Array<{ platform: string; id: string; $$ref: number }>,
) {
    const totalRefs = sheets.reduce((sum, sheet) => {
        const list = (sheet.musicList as unknown[] | undefined) ?? [];
        return sum + list.length;
    }, 0);
    const uniqueSongs = new Set(
        sheets.flatMap((sheet) =>
            ((sheet.musicList as Array<{ platform: string; id: string }> | undefined) ?? []).map(
                (item) => `${item.platform}:${item.id}`,
            ),
        ),
    );
    const refSum = musicStore.reduce((sum, item) => sum + item.$$ref, 0);
    return { totalRefs, uniqueSongCount: uniqueSongs.size, refSum, storeCount: musicStore.length };
}

/** 1~3：迁移正确性 + 幂等 + 引用完整性 */
function checkMigration(): void {
    section("1-3：v1.1 → v3 迁移（type/updateAt 补齐、幂等、引用不丢）");
    const { sheets, musicStore, now } = buildLegacyV1Data();
    const before = summarizeReferences(sheets, musicStore);
    const snapshotBefore = JSON.stringify({ sheets, musicStore });

    // 第一次升级
    const changedFirst = sheets.map((sheet) => migrateSheetToV3(sheet, now));
    const snapshotFirst = JSON.stringify({ sheets, musicStore });
    const changedAfterFirst = changedFirst.filter(Boolean).length;

    // 第 2、3 次升级（幂等验证）
    let changedLater = 0;
    for (let round = 0; round < 2; round++) {
        changedLater += sheets.filter((sheet) => migrateSheetToV3(sheet, now + round + 1)).length;
    }
    const snapshotAfter = JSON.stringify({ sheets, musicStore });

    // 断言 1：type 补齐
    const favorite = sheets.find((sheet) => sheet.id === DEFAULT_FAVORITE_SHEET_ID);
    const others = sheets.filter((sheet) => sheet.id !== DEFAULT_FAVORITE_SHEET_ID);
    const favoriteOk = favorite?.type === "favorite";
    const othersOk = others.every((sheet) => sheet.type === "local");
    record(
        "1a",
        "favorite 歌单 type=favorite",
        favoriteOk,
        `实际 = ${String(favorite?.type)}`,
    );
    record(
        "1b",
        "其余老歌单 type=local",
        othersOk,
        others.map((sheet) => `${sheet.id}:${String(sheet.type)}`).join(", "),
    );

    // 断言 2：updateAt 补齐
    const updateAtOk = sheets.every(
        (sheet) => typeof sheet.updateAt === "number" && (sheet.updateAt as number) > 0,
    );
    const updateAtFromCreateAt = sheets.every((sheet, index) => sheet.updateAt === [now - 3000, now - 2000, now - 1000][index]);
    record(
        "1c",
        "updateAt 已补齐且取自 createAt",
        updateAtOk && updateAtFromCreateAt,
        `样本 = ${String(sheets[0].updateAt)}（createAt=${now - 3000}）`,
    );

    // 断言 3：幂等
    const idempotent = snapshotFirst === snapshotAfter && changedLater === 0;
    record(
        "2",
        "连续升级 3 次结果一致（幂等）",
        idempotent,
        `首次改动 ${changedAfterFirst} 个歌单，后续改动 ${changedLater} 个（应为 0）`,
    );

    // 断言 4：引用关系没丢
    const after = summarizeReferences(sheets, musicStore);
    const refsIntact =
        before.totalRefs === after.totalRefs &&
        before.uniqueSongCount === after.uniqueSongCount &&
        before.refSum === after.refSum &&
        before.storeCount === after.storeCount;
    record(
        "3",
        "歌曲关联未丢（musicList / $$ref 计数）",
        refsIntact,
        `引用 ${before.totalRefs}→${after.totalRefs}，去重歌曲 ${before.uniqueSongCount}→${after.uniqueSongCount}，$$ref 合计 ${before.refSum}→${after.refSum}`,
    );

    // 断言 5：除 type/updateAt 外没动其它字段
    const untouchedKeys = ["id", "title", "platform", "createAt", "$$sortIndex"];
    const payloadBefore = JSON.parse(snapshotBefore) as { sheets: Array<Record<string, unknown>> };
    const untouched = sheets.every((sheet, index) =>
        untouchedKeys.every(
            (key) => JSON.stringify(sheet[key]) === JSON.stringify(payloadBefore.sheets[index][key]),
        ),
    );
    record("3b", "其它字段未被改动", untouched, `校验键：${untouchedKeys.join(", ")}`);

    // 断言 6：非法 type 会被归一（防御性）
    const dirty: IMigratableSheet = { id: "x", type: "weird", createAt: 0 };
    migrateSheetToV3(dirty, now);
    record(
        "3c",
        "非法 type 被归一为 local",
        dirty.type === "local",
        `"weird" → ${String(dirty.type)}`,
    );
}

/** 4：schema 自检 */
function checkSchema(): void {
    section("4：Dexie v3 schema 自检");

    const names = [...SHEET_DB_V3_TABLE_NAMES].sort();
    const expected = [...EXPECTED_V3_TABLES].sort();
    const sameSet = JSON.stringify(names) === JSON.stringify(expected);
    record(
        "4a",
        "v3 共 14 张表且与架构一致",
        sameSet && names.length === 14,
        `实际 ${names.length} 张：${names.join(", ")}`,
    );

    const sheetsSchema = SHEET_DB_V3_STORES.sheets;
    record(
        "4b",
        "sheets 有 type 索引",
        /\btype\b/.test(sheetsSchema),
        `sheets: "${sheetsSchema}"`,
    );

    const musicStoreSchema = SHEET_DB_V3_STORES.musicStore;
    const noNormKey = !/normKey/i.test(musicStoreSchema);
    record(
        "4c",
        "musicStore 没有 normKey 索引（硬约束）",
        noNormKey,
        `musicStore: "${musicStoreSchema}"`,
    );

    const v1Keys = Object.keys(SHEET_DB_V1_STORES).sort();
    record(
        "4d",
        "v1.1 历史声明仍保留（否则 Dexie 会删库重建）",
        JSON.stringify(v1Keys) === JSON.stringify(["localMusicStore", "musicStore", "sheets"]),
        `v1.1: ${v1Keys.join(", ")}`,
    );

    // Dexie 里 schema 字符串的第一段就是主键：`&id`（唯一主键）或 `[platform+id]`（复合主键）
    const allHavePrimaryKey = Object.entries(SHEET_DB_V3_STORES).every(([, schema]) => {
        const first = (schema.split(",")[0] ?? "").trim();
        return /^&?[A-Za-z0-9_$]+$/.test(first) || /^\[[^\]]+\]$/.test(first);
    });
    record(
        "4e",
        "每张表都声明了主键（&id 或 [复合]）",
        allHavePrimaryKey,
        `全部 ${Object.keys(SHEET_DB_V3_STORES).length} 张表；复合主键：musicStore / localMusicStore`,
    );
}

/** 5：备份白名单 + 脱敏 */
function checkBackup(): void {
    section("5：备份白名单（新字段进备份、凭证绝不进）");

    const { sheets, now } = buildLegacyV1Data();
    sheets.forEach((sheet) => migrateSheetToV3(sheet, now));

    // 造一条带敏感值的 AI 配置 + 一条账号
    const aiConfig: IAi.IAiConfig = {
        id: "default",
        baseUrl: "https://api.example.com/v1",
        model: "example-model",
        secretRef: "ai-key-should-never-be-exported",
        enabled: true,
        lastTestAt: now,
        lastTestResult: "ok",
    };
    const account: IAccount.IPlatformAccount = {
        platform: "wy",
        nickname: "测试用户",
        avatarUrl: "https://example.com/a.jpg",
        userId: "12345",
        status: "loggedIn",
        lastLoginAt: now,
        lastCheckedAt: now,
        lastError: undefined,
    };

    const payload = buildBackupPayload({
        sheets: sheets as unknown as IMusic.IDBMusicSheetItem[],
        sheetMusicDetails: (sheets[0].musicList as IMusic.IMusicItem[] | undefined) ?? [],
        playEvents: [
            {
                id: "e1",
                platform: "wy",
                musicId: "3368796065",
                title: "Little Bit",
                artist: "明透",
                startedAt: now,
                endedAt: now + 166000,
                playedSec: 166,
                duration: 166,
                completed: true,
                skipped: false,
                context: "recommend",
            },
        ],
        playPositions: [{ key: "wy:3368796065", position: 42, updatedAt: now }],
        playFirstSeen: [{ key: "wy:3368796065", firstPlayedAt: now }],
        recommendSnapshots: [
            {
                id: "wy:2026-01-01:daily",
                platform: "wy",
                date: "2026-01-01",
                kind: "daily",
                fetchedAt: now,
                musicList: [],
            },
        ],
        recommendQueue: [
            { id: "default", date: "2026-01-01", items: [], cursor: 0, playedKeys: [], updatedAt: now },
        ],
        dislikeItems: [
            {
                id: "wy:1",
                platform: "wy",
                musicId: "1",
                normKey: "foo|bar",
                title: "某歌",
                artist: "某歌手",
                createdAt: now,
            },
        ],
        platformAccounts: [account],
        aiConfig,
        exportedAt: now,
    });

    const json = JSON.stringify(payload);

    // 5a：新字段进备份
    const sheetJson = JSON.stringify(payload.musicSheets?.[0] ?? {});
    const newFieldsPresent = ["type", "updateAt"].every((field) => sheetJson.includes(`"${field}"`));
    record(
        "5a",
        "歌单新字段（type/updateAt）出现在备份 JSON",
        newFieldsPresent,
        `schemaVersion=${payload.schemaVersion}，歌单数=${payload.musicSheets?.length}`,
    );

    // 5b：新表数据段齐全
    const segments = [
        "playEvents",
        "playPositions",
        "playFirstSeen",
        "recommendSnapshots",
        "recommendQueue",
        "dislikeItems",
        "platformAccounts",
    ];
    const missing = segments.filter((key) => !(key in payload));
    record("5b", "白名单数据段齐全", missing.length === 0, missing.length ? `缺 ${missing.join(",")}` : `${segments.length} 段全部存在`);

    // 5c：凭证字段一个都不能出现
    const hits = findSensitiveHits(json);
    record(
        "5c",
        "备份 JSON 不含凭证字段（secretRef/cookie/token/password/authorization）",
        hits.length === 0,
        hits.length ? `命中：${hits.join(",")}` : `已检查 ${BACKUP_SENSITIVE_FIELDS.length} 个敏感词，0 命中`,
    );

    // 5d：platformCredentials 整表不进备份
    record(
        "5d",
        "platformCredentials 不在备份结构中",
        !Object.prototype.hasOwnProperty.call(payload, "platformCredentials"),
        "白名单式：未声明即不导出",
    );

    // 5e：aiConfig 剥离 secretRef
    const aiWithoutSecret = sanitizeAiConfigForBackup(aiConfig);
    record(
        "5e",
        "aiConfig 剥离 secretRef",
        !("secretRef" in aiWithoutSecret) && payload.aiConfig?.baseUrl === aiConfig.baseUrl,
        "保留 baseUrl/model/enabled，丢弃 secretRef",
    );

    // 5f：账号字段白名单
    const picked = pickAccountFields(account);
    const allowedKeys = ["platform", "nickname", "avatarUrl", "userId", "status", "lastLoginAt", "lastCheckedAt"];
    const pickedKeys = Object.keys(picked).sort();
    record(
        "5f",
        "账号只带展示字段",
        pickedKeys.every((key) => allowedKeys.includes(key)),
        `字段：${pickedKeys.join(", ")}`,
    );

    // 5g：备份格式版本
    record(
        "5g",
        "备份带 schemaVersion",
        payload.schemaVersion === BACKUP_SCHEMA_VERSION,
        `schemaVersion=${payload.schemaVersion}`,
    );

    // 6：老备份兼容（只有 musicSheets）
    const legacyPayload = buildBackupPayload({
        sheets: sheets as unknown as IMusic.IDBMusicSheetItem[],
        sheetMusicDetails: [],
    });
    const legacyOk =
        Array.isArray(legacyPayload.playEvents) &&
        legacyPayload.playEvents.length === 0 &&
        legacyPayload.aiConfig === null;
    record(
        "6",
        "老备份结构兼容（缺失段→空数组，恢复时 skip）",
        legacyOk,
        `playEvents=${legacyPayload.playEvents?.length}，aiConfig=${String(legacyPayload.aiConfig)}`,
    );
}

/** 7：app-config schema 版本与新增默认值 */
function checkAppConfig(): void {
    section("7：app-config 升级（$schema-version 3 + 新默认值）");
    const config = _defaultAppConfig;

    record(
        "7a",
        "$schema-version 升到 3",
        config["$schema-version"] === 3,
        `实际 = ${config["$schema-version"]}`,
    );

    const expectedDefaults: Array<[keyof IAppConfig, unknown]> = [
        ["playMusic.rememberPosition", true],
        ["playMusic.sheetAutoSync", true],
        ["playMusic.sheetSyncMinIntervalMin", 5],
        ["playMusic.strictDedup", false],
        ["recommend.enabled", true],
        ["recommend.wy.homeFeed", true],
        ["recommend.tx.brushFeed", true],
        ["recommend.queueLowWaterMark", 3],
        ["recommend.queueRefillSize", 30],
        ["normal.ambientColor", true],
        ["normal.audioVisualizer", false],
    ];
    const wrong = expectedDefaults.filter(([key, value]) => config[key] !== value);
    record(
        "7b",
        "新增配置项默认值正确",
        wrong.length === 0,
        wrong.length ? `不符：${wrong.map(([key]) => String(key)).join(",")}` : `${expectedDefaults.length} 项全部正确`,
    );

    record(
        "7c",
        "private.scriptMeta / private.sourceMeta 已初始化",
        typeof config["private.scriptMeta"] === "object" && typeof config["private.sourceMeta"] === "object",
        `scriptMeta=${JSON.stringify(config["private.scriptMeta"])}，sourceMeta=${JSON.stringify(config["private.sourceMeta"])}`,
    );
}

function main(): void {
    console.log("T04 数据模型 v3 — 迁移 / 备份验证");
    console.log(`Node ${process.version} | ${new Date().toISOString()}`);
    console.log(`工作目录：${path.resolve(".")}`);

    checkMigration();
    checkSchema();
    checkBackup();
    checkAppConfig();

    section("汇总");
    const passed = results.filter((item) => item.passed).length;
    const failed = results.length - passed;
    for (const item of results) {
        console.log(`  ${item.passed ? "\u2713" : "\u2717"} [${item.id}] ${item.name} — ${item.detail}`);
    }
    console.log(`\n合计：通过 ${passed} / 失败 ${failed}（共 ${results.length} 项）`);
    if (failed > 0) {
        console.log("\n结论：存在失败项，需排查");
        process.exitCode = 1;
        return;
    }
    console.log("\n结论：全部通过。真实 IndexedDB 建表/升级事务需在 Electron 内手测（见报告）。");
}

try {
    main();
} catch (error) {
    console.error("\n[spike-db-migration] 未捕获异常：", error);
    process.exitCode = 1;
}

// 保证断言失败时不被静默吞掉
process.on("uncaughtException", (error) => {
    console.error(error);
    process.exitCode = 1;
});
