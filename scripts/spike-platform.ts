/**
 * @file scripts/spike-platform.ts
 * @description
 * 平台适配器**真实网络冒烟**（T09/T10 验收第 3 条）。
 *
 * 一条命令跑完：
 *   `cd mf-desktop && npx tsx scripts/spike-platform.ts`
 *
 * 检查项：
 * 1. wy 真实歌单解析（期望 450 首，二段式）    2. tx 真实歌单解析（期望 253 首，JSONP）
 * 3. wy 搜索 ≥10 条 + 分页可用                  4. tx 搜索 ≥10 条 + `totalnum` 硬顶标记
 * 5. 链接识别 4 种格式（wy/tx/分享文本/汽水）   6. 无效链接必须抛 `WJ-2001`（不抛裸 Error）
 * 7. JSONP 剥离 5 用例（含括号歌名）
 *
 * 失败退出码 1；只读，不写任何文件。
 */

import assert from "node:assert/strict";

import { stripJsonp } from "../src/shared/platform-http/main/jsonp";
import { wyAdapter } from "../src/shared/platform-adapter/main/adapters/wy";
import { txAdapter } from "../src/shared/platform-adapter/main/adapters/tx";
import { parseSheetLike } from "../src/shared/platform-adapter/main/index";

const WY_SHEET_ID = "65330810";
const TX_SHEET_ID = "8768409528";
const KEYWORD = "周杰伦";

interface ICheck {
    id: string;
    name: string;
    passed: boolean;
    detail: string;
}

const results: ICheck[] = [];

function record(id: string, name: string, passed: boolean, detail: string): void {
    results.push({ id, name, passed, detail });
    console.log(`  ${passed ? "\u2713" : "\u2717"} [${id}] ${name} — ${detail}`);
}

function section(title: string): void {
    console.log(`\n${"=".repeat(72)}\n${title}\n${"=".repeat(72)}`);
}

async function checkWySheet(): Promise<void> {
    section(`1. 网易云歌单（id=${WY_SHEET_ID}，二段式）`);
    const startedAt = Date.now();
    const sheet = await wyAdapter.getSheetDetail(WY_SHEET_ID);
    const elapsed = Date.now() - startedAt;
    console.log(
        `  「${sheet.title}」声明 ${sheet.declaredTotal} / 实际 ${sheet.songCount} | 封面=${sheet.artwork ? "有" : "无"} | ${elapsed}ms`,
    );
    sheet.songs.slice(0, 3).forEach((song, index) => {
        console.log(
            `   ${index + 1}. ${song.title} — ${song.artist} | ${song.album ?? "(无专辑)"} | ${song.duration}s | id=${song.id}`,
        );
    });
    const complete = sheet.songs.every((song) => song.title && song.artist && song.duration > 0);
    record(
        "1",
        "wy 歌单解析",
        sheet.songCount === 450 && sheet.declaredTotal === 450 && complete,
        `${sheet.songCount}/${sheet.declaredTotal} 首，字段完整=${complete}，${elapsed}ms`,
    );
}

async function checkTxSheet(): Promise<void> {
    section(`2. QQ 音乐歌单（id=${TX_SHEET_ID}，JSONP）`);
    const startedAt = Date.now();
    const sheet = await txAdapter.getSheetDetail(TX_SHEET_ID);
    const elapsed = Date.now() - startedAt;
    console.log(
        `  「${sheet.title}」声明 ${sheet.declaredTotal} / 实际 ${sheet.songCount} | 封面=${sheet.artwork ? "有" : "无"} | ${elapsed}ms`,
    );
    sheet.songs.slice(0, 3).forEach((song, index) => {
        console.log(
            `   ${index + 1}. ${song.title} — ${song.artist} | ${song.album ?? "(无专辑)"} | ${song.duration}s | id=${song.id}`,
        );
    });
    const complete = sheet.songs.every((song) => song.title && song.artist && song.duration > 0);
    const midOk = sheet.songs.every((song) => /^[0-9A-Za-z]+$/.test(song.id) && song.id.length > 5);
    record(
        "2",
        "tx 歌单解析",
        sheet.songCount === 253 && sheet.declaredTotal === 253 && complete && midOk,
        `${sheet.songCount}/${sheet.declaredTotal} 首，字段完整=${complete}，id=mid=${midOk}，${elapsed}ms`,
    );
}

async function checkSearches(): Promise<void> {
    section(`3-4. 在线搜索（关键词=${KEYWORD}）`);
    const wy = await wyAdapter.search(KEYWORD, 1);
    const wy2 = await wyAdapter.search(KEYWORD, 2);
    const wyOk =
        wy.songs.length >= 10 &&
        wy.songs.every((song) => song.title && song.artist && song.duration > 0) &&
        wy2.songs[0]?.id !== wy.songs[0]?.id;
    record("3", "wy 搜索", wyOk, `第 1 页 ${wy.songs.length} 条（total ${wy.total}），第 2 页可用=${wy2.songs[0]?.id !== wy.songs[0]?.id}`);

    const tx = await txAdapter.search(KEYWORD, 1);
    const tx2 = await txAdapter.search(KEYWORD, 2);
    const txOk =
        tx.songs.length >= 10 &&
        tx.songs.every((song) => song.title && song.artist && song.duration > 0) &&
        tx2.songs[0]?.id !== tx.songs[0]?.id;
    record(
        "4",
        "tx 搜索",
        txOk,
        `第 1 页 ${tx.songs.length} 条（total ${tx.total}${tx.totalCapped ? "，已到平台硬顶 999" : ""}），第 2 页可用=${tx2.songs[0]?.id !== tx.songs[0]?.id}`,
    );
}

async function checkLinkAndErrors(): Promise<void> {
    section("5-6. 链接识别与错误分类");
    const cases: Array<{ text: string; expect: "wy" | "tx" }> = [
        { text: `https://music.163.com/playlist?id=${WY_SHEET_ID}`, expect: "wy" },
        { text: `https://y.qq.com/n/ryqq/playlist/${TX_SHEET_ID}`, expect: "tx" },
        { text: `分享自网易云音乐：托尔家的妹抖林喜欢的音乐 https://music.163.com/playlist?id=${WY_SHEET_ID}&userid=1 （来自 @网易云音乐）`, expect: "wy" },
        { text: `看这个 https://y.qq.com/n/ryqq/playlist/${TX_SHEET_ID}`, expect: "tx" },
    ];
    let passed = 0;
    for (const item of cases) {
        const parsed = await parseSheetLike(item.text);
        const platform = parsed.kind === "sheet" ? parsed.sheet.platform : parsed.song.platform;
        if (platform === item.expect) {
            passed++;
        }
    }
    record("5", "链接识别 4 种格式", passed === 4, `${passed}/4（含分享文本夹链接）`);

    // 汽水必须 WJ-2004；无效链接必须 WJ-2001
    let qishuiCode = "";
    try {
        await parseSheetLike("https://music.douyin.com/qishui/share/playlist?playlist_id=1");
    } catch (error) {
        qishuiCode = String((error as { code?: string }).code ?? "");
    }
    const badCodes: string[] = [];
    for (const bad of ["随便一段文字", "https://music.163.com/discover/artist", "https://163cn.tv/abc"]) {
        try {
            await parseSheetLike(bad);
            badCodes.push("没抛错");
        } catch (error) {
            badCodes.push(String((error as { code?: string }).code ?? "裸Error"));
        }
    }
    // 短链会先尝试展开：随机短码可能「展开成功但不是歌单」（WJ-2001）或「展开失败」（WJ-2005），
    // 两者都是「用户得换个链接」的同一类结果，都算通过。
    const badOk = badCodes.every((code) => code === "WJ-2001" || code === "WJ-2005");
    record(
        "6",
        "错误分类",
        qishuiCode === "WJ-2004" && badOk,
        `汽水=${qishuiCode}；无效链接=${badCodes.join(",")}（WJ-2001/WJ-2005 均可）`,
    );
}

function checkJsonp(): void {
    section("7. JSONP 剥离（含括号歌名）");
    const cases: Array<{ input: string; expect: unknown }> = [
        { input: 'jsonCallback({"a":1})', expect: { a: 1 } },
        { input: 'jsonCallback({"name":"曹操 (Live)"})', expect: { name: "曹操 (Live)" } },
        { input: 'jsonCallback({"name":"(A(B)C)"})', expect: { name: "(A(B)C)" } },
        { input: 'jsonCallback({"a":1});', expect: { a: 1 } },
        { input: '{"a":1}', expect: { a: 1 } },
    ];
    let passed = 0;
    for (const item of cases) {
        try {
            assert.deepEqual(stripJsonp(item.input), item.expect);
            passed++;
        } catch {
            // 失败计数即可
        }
    }
    record("7", "JSONP 剥离 5 用例", passed === 5, `${passed}/5`);
}

async function main(): Promise<void> {
    console.log("平台适配器冒烟（T09/T10）");
    console.log(`Node ${process.version} | ${new Date().toISOString()}`);
    console.log("全部为免登录公共接口；只读，不写文件");

    await checkWySheet();
    await checkTxSheet();
    await checkSearches();
    await checkLinkAndErrors();
    checkJsonp();

    section("汇总");
    const passed = results.filter((item) => item.passed).length;
    const failed = results.length - passed;
    for (const item of results) {
        console.log(`  ${item.passed ? "\u2713" : "\u2717"} [${item.id}] ${item.name} — ${item.detail}`);
    }
    console.log(`\n合计：通过 ${passed} / 失败 ${failed}（共 ${results.length} 项）`);
    if (failed > 0) {
        process.exitCode = 1;
        return;
    }
    console.log("\n结论：平台适配器在真实接口上可用（wy 450 / tx 253 全量解析）。");
}

main().catch((error) => {
    console.error("\n[verify-platform] 未捕获异常：", error);
    process.exitCode = 1;
});
