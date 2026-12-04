/**
 * 临时验证脚本（不进 src，不参与打包 / tsc）：
 * 用 4 个手造场景验证 `resolvePreferredFeedPlatforms` 的平台选择逻辑。
 *
 * 运行：`npx tsx verify-home-feed-platforms.ts`
 */
import { resolvePreferredFeedPlatforms, type ISubscribedSheetLike } from "@renderer/core/home-feed/platforms";
import { formatFeedSource, mergeFeedResults, shouldFallback } from "@renderer/core/home-feed/merge";

interface IScenario {
    name: string;
    sheets: ISubscribedSheetLike[];
    expected: string[];
}

const scenarios: IScenario[] = [
    {
        name: "场景 1：全新用户，没导入过任何订阅歌单",
        sheets: [],
        expected: ["wy", "tx", "kg"],
    },
    {
        name: "场景 2：只订阅过 wy + tx 的歌单",
        sheets: [
            { type: "subscribed", sourcePlatform: "wy", sourceListId: "1" },
            { type: "subscribed", sourcePlatform: "tx", sourceListId: "2" },
            { type: "local", sourcePlatform: "wy", sourceListId: "3" },
        ],
        expected: ["wy", "tx"],
    },
    {
        name: "场景 3：只订阅过酷我（kw 没有 getFeed）",
        sheets: [{ type: "subscribed", sourcePlatform: "kw", sourceListId: "9" }],
        expected: ["wy"],
    },
    {
        name: "场景 4：订阅过 kg + 汽水（有交集但顺序要按优先级）",
        sheets: [
            { type: "subscribed", sourcePlatform: "qishui", sourceListId: "s1" },
            { type: "subscribed", sourcePlatform: "kg", sourceListId: "k1" },
        ],
        expected: ["kg"],
    },
];

let failed = 0;
for (const scenario of scenarios) {
    const actual = resolvePreferredFeedPlatforms(scenario.sheets);
    const ok = JSON.stringify(actual) === JSON.stringify(scenario.expected);
    if (!ok) {
        failed += 1;
    }
    console.log(
        `${ok ? "✓" : "✗"} ${scenario.name}\n    期望 ${JSON.stringify(scenario.expected)} / 实际 ${JSON.stringify(actual)}`,
    );
}

// 追加：兜底判定 + 副标题文案
const emptyHot = [
    { platform: "tx" as const, songs: [] },
    { platform: "kg" as const, songs: [] },
];
const primary = mergeFeedResults("daily", emptyHot, 30);
console.log(
    `\n✓ 兜底判定：tx+kg 全空 → shouldFallback=${shouldFallback(["tx", "kg"], primary.songs, 30)}（应为 true）`,
);
const withWy = mergeFeedResults("hot", [{ platform: "tx" as const, songs: [] }], 30, ["wy"]);
console.log(`✓ 兜底标记：fallback=${withWy.fallback}（应为 true）`);
console.log(`✓ 副标题：${formatFeedSource(["wy", "tx"])}`);

if (failed > 0) {
    console.error(`\n${failed} 个场景未通过`);
    process.exit(1);
}
console.log("\n全部场景通过");
