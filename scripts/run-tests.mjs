/**
 * 串行跑全仓单测（**分块**）。
 *
 * 为什么不用 `tsx --test` 的默认并发：多个测试文件并发时，
 * `platform-adapter/__tests__/tx.test.ts` 会偶发超时/失败（单跑必绿），
 * 属于跨文件并发抢资源造成的 flake。串行跑 700+ 条约 30 秒，换来确定性。
 *
 * 为什么要分块：Windows 的 `cmd.exe` 命令行上限是 **8191 字符**。测试文件涨到 120+
 * 之后，`npx tsx --test <全部文件>` 拼出来的命令会超限，报「命令语法不正确」——
 * 测试一条都没跑，看起来却像「全挂了」。这里按 {@link CHUNK_SIZE} 个文件一块串行执行，
 * 每块一个独立进程（仍然是 `--test-concurrency=1`，块间也串行，确定性不变）。
 *
 * 用法：`npm test`
 */
import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * 单测进程的**内存 logger 预加载**。
 *
 * `src/main/folia/provider-api.ts` / `provider-bridge.ts` 的 `getLogger()` 会
 * `require("@shared/logger/main")`；在测试进程里那条 require 会落到真实文件 logger，
 * 把假数据写进真机 `%APPDATA%/MeloDock/logs/main.log`（前几轮就是被它误导的）。
 * 通过 NODE_OPTIONS 给每个 `tsx --test` 进程挂上预加载，日志只进内存数组。
 */
const here = dirname(fileURLToPath(import.meta.url));
const memoryLoggerPreload = join(here, "in-memory-test-logger.cjs").replace(/\\/g, "/");

/**
 * 每块的文件数。
 *
 * 25 个文件约 1.6k 字符命令，离 8191 上限有 5 倍余量；块数也不会多到让启动开销显眼。
 */
const CHUNK_SIZE = 25;

/**
 * 递归收集测试文件。
 *
 * @param {string} dir 起始目录
 * @param {string[]} out 收集结果
 * @returns {string[]} 排好序的测试文件路径
 */
function walk(dir, out = []) {
    for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name.startsWith(".")) {
            continue;
        }
        const full = join(dir, name);
        if (statSync(full).isDirectory()) {
            walk(full, out);
        } else if (name.endsWith(".test.ts")) {
            out.push(full);
        }
    }
    return out;
}

const files = walk("src").sort();
if (files.length === 0) {
    console.error("没有找到任何 *.test.ts");
    process.exit(1);
}

const isWindows = process.platform === "win32";
let failed = 0;

for (let start = 0; start < files.length; start += CHUNK_SIZE) {
    const chunk = files.slice(start, start + CHUNK_SIZE);
    if (files.length > CHUNK_SIZE) {
        console.log(`\n[run-tests] 第 ${start + 1}-${start + chunk.length} 个测试文件（共 ${files.length} 个）`);
    }
    /**
     * NODE_OPTIONS 而不是给 tsx 直接塞 `--require`：它一定在 node 启动阶段生效，
     * 覆盖这一块里的每一个 `*.test.ts` 进程，也覆盖间接 require 到 logger 的模块。
     */
    const nodeOptions = [process.env.NODE_OPTIONS, `--require ${memoryLoggerPreload}`]
        .filter(Boolean)
        .join(" ");
    const result = spawnSync(
        isWindows ? "npx.cmd" : "npx",
        ["tsx", "--test", "--test-concurrency=1", ...chunk],
        {
            stdio: "inherit",
            shell: isWindows,
            env: { ...process.env, NODE_OPTIONS: nodeOptions },
        },
    );
    if (result.error) {
        console.error(result.error);
        process.exit(1);
    }
    if (result.status !== 0) {
        failed += 1;
    }
}

process.exit(failed > 0 ? 1 : 0);