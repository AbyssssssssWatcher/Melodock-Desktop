/**
 * T01 落雪脚本冒烟自检 CLI。
 *
 * 本文件是**薄壳**：所有断言逻辑都在
 * `src/shared/lx-runtime/main/smoke.ts`（可被 T07 的 IPC / 设置页复用），
 * 这里只负责读文件、解析参数、打印与退出码。
 *
 * 用法：
 * ```bash
 * npx tsx scripts/spike-lx.ts                       # 全量
 * npx tsx scripts/spike-lx.ts --script="C:/x.js"    # 换脚本
 * npx tsx scripts/spike-lx.ts --offline             # 只跑不依赖网络的 4 项
 * npx tsx scripts/spike-lx.ts --no-sample           # 跳过 #10 成功率抽样（省 ~10s）
 * npx tsx scripts/spike-lx.ts --verbose             # 打开脚本日志
 * npx tsx scripts/spike-lx.ts --json                # 输出 JSON 报告（供 CI 消费）
 * ```
 *
 * 退出码：0 = 全部通过；1 = 顶部异常；2 = 有断言失败。
 */
import fs from "node:fs";
import path from "node:path";
import { createConsoleLogger } from "../src/shared/lx-runtime/main/sandbox";
import { runLxSmoke, type ILxSmokeCheckResult, type ILxSourceInfo } from "../src/shared/lx-runtime/main/smoke";

/** 默认音源脚本（用户提供的真实文件） */
const DEFAULT_SCRIPT_PATH =
    "C:/Users/mayiw/xwechat_files/mayiwen321_033a/msg/file/2026-10/星海音乐源 v2.3.11(1).js";

/** CLI 参数 */
interface ICliOptions {
    scriptPath: string;
    verbose: boolean;
    offline: boolean;
    sample: boolean;
    json: boolean;
}

/**
 * 解析命令行参数。
 *
 * @returns 参数
 */
function parseArgv(): ICliOptions {
    const options: ICliOptions = {
        scriptPath: DEFAULT_SCRIPT_PATH,
        verbose: false,
        offline: false,
        sample: true,
        json: false,
    };
    for (const arg of process.argv.slice(2)) {
        if (arg.startsWith("--script=")) {
            options.scriptPath = arg.slice("--script=".length).replace(/^"|"$/g, "");
        } else if (arg === "--verbose" || arg === "-v") {
            options.verbose = true;
        } else if (arg === "--offline") {
            options.offline = true;
        } else if (arg === "--no-sample") {
            options.sample = false;
        } else if (arg === "--json") {
            options.json = true;
        }
    }
    return options;
}

/**
 * 打印一条检查结果。
 *
 * @param result 结果
 */
function printResult(result: ILxSmokeCheckResult): void {
    const flag = result.informational ? "INFO" : result.pass ? "PASS" : "FAIL";
    const cost = typeof result.costMs === "number" ? ` (${result.costMs}ms)` : "";
    console.log(`[${flag}] ${result.id} ${result.title}${cost}`);
    for (const line of result.detail.split("\n")) {
        console.log(`      ${line}`);
    }
}

/**
 * 打印音源明细。
 *
 * @param sources 音源列表
 */
function printSources(sources: Record<string, ILxSourceInfo>): void {
    for (const [key, source] of Object.entries(sources)) {
        console.log(
            `      - key=${key} name=${source.name} type=${source.type} ` +
                `actions=[${source.actions.join(",")}] qualitys=[${source.qualitys.join(",")}]`,
        );
    }
}

/**
 * 入口。
 */
async function main(): Promise<void> {
    const options = parseArgv();

    if (!fs.existsSync(options.scriptPath)) {
        console.error(`脚本不存在: ${options.scriptPath}`);
        process.exitCode = 1;
        return;
    }

    const scriptCode = fs.readFileSync(options.scriptPath, "utf-8");
    const scriptId = path.basename(options.scriptPath, path.extname(options.scriptPath)).replace(/[^\w.-]/g, "_");

    if (!options.json) {
        console.log("=".repeat(78));
        console.log("T01 落雪脚本冒烟自检");
        console.log("=".repeat(78));
        console.log(`脚本路径: ${options.scriptPath}`);
        console.log(`脚本大小: ${scriptCode.length} 字符, scriptId=${scriptId}`);
        console.log(`模式: ${options.offline ? "仅离线" : "全量"}${options.sample ? "" : "（跳过成功率抽样）"}`);
        console.log("");
    }

    const report = await runLxSmoke({
        scriptCode,
        scriptId,
        filename: path.basename(options.scriptPath),
        logger: options.verbose ? createConsoleLogger(scriptId) : undefined,
        includeNetwork: !options.offline,
        includeSample: options.sample,
        onResult: options.json ? undefined : printResult,
    });

    if (options.json) {
        console.log(JSON.stringify(report, null, 2));
        process.exitCode = report.failCount > 0 ? 2 : 0;
        return;
    }

    if (Object.keys(report.sources).length > 0) {
        console.log("");
        console.log("---- 声明的音源 ----");
        printSources(report.sources);
    }

    console.log("");
    console.log("=".repeat(78));
    console.log("验收汇总");
    console.log("=".repeat(78));
    for (const item of report.results) {
        const flag = item.informational ? "INFO" : item.pass ? "PASS" : "FAIL";
        console.log(`${flag}  ${item.id}  ${item.title}`);
    }
    console.log("");
    console.log(
        `通过 ${report.passCount} / ${report.graded.length}，失败 ${report.failCount}` +
            `（另有观测项 ${report.informational.length} 条，不计入通过率）`,
    );
    console.log(`真实脚本初始化: ${report.scriptInited ? "成功" : "失败"}`);
    console.log(`总耗时: ${report.elapsedMs}ms`);

    if (report.failCount > 0) {
        process.exitCode = 2;
    }
}

main().catch((error: unknown) => {
    console.error("冒烟自检顶层异常（已捕获，进程不崩）:", error);
    process.exitCode = 1;
});
