/**
 * 音源兼容性审计 CLI。
 *
 * 批量加载一个目录下的所有落雪自定义源脚本，逐个尝试初始化，
 * 报告：能否初始化、声明了哪些源、耗时、失败原因。
 *
 * 用途：换源 / 升级音源前先跑一遍，避免把一个跑不起来的脚本塞进库里。
 * 也用于回归验证沙箱改动是否破坏了某些脚本的兼容性。
 *
 * 用法：
 * ```bash
 * npx tsx scripts/audit-sources.ts                    # 审计默认目录
 * npx tsx scripts/audit-sources.ts --dir="D:/sources" # 指定目录
 * npx tsx scripts/audit-sources.ts --json             # 输出 JSON
 * npx tsx scripts/audit-sources.ts --verbose          # 打印脚本日志
 * ```
 *
 * 退出码：0 = 全部成功；2 = 有失败；1 = 顶层异常。
 */
import fs from "node:fs";
import path from "node:path";
import { LxScriptRuntime } from "../src/shared/lx-runtime/main/spike-runner";
import { createConsoleLogger } from "../src/shared/lx-runtime/main/sandbox";

const DEFAULT_DIR =
    "C:/Users/mayiw/xwechat_files/mayiwen321_033a/msg/file/2026-10";

/** 只审计这几个文件（该目录里还有别的 js，不是音源） */
const TARGET_FILES = [
    "星海音乐源 v2.3.11(1).js",
    "墨澜音乐源v2.3.4.js",
    "念心音源-V1.0.1(2).js",
    "lx-玉宁熙 (2)(1).js",
    "HelloWorld音源(中秋快乐).js",
    "lx-music-source-v6 (修复).js",
    "lx-music-source-v7.js",
];

interface IAuditResult {
    file: string;
    sizeKb: number;
    ok: boolean;
    elapsedMs: number;
    sources: Array<{
        key: string;
        name: string;
        actions: string[];
        qualitys: string[];
    }>;
    error?: {
        stage?: string;
        code?: string;
        message: string;
        stack?: string;
        detail?: string;
    };
}

function parseArgs(): { dir: string; json: boolean; verbose: boolean } {
    const args = process.argv.slice(2);
    const get = (flag: string) => {
        const i = args.indexOf(flag);
        return i >= 0 ? args[i + 1] : undefined;
    };
    return {
        dir: get("--dir") || DEFAULT_DIR,
        json: args.includes("--json"),
        verbose: args.includes("--verbose"),
    };
}

async function auditOne(
    dir: string,
    file: string,
    verbose: boolean,
): Promise<IAuditResult> {
    const full = path.join(dir, file);
    const stat = fs.statSync(full);
    const code = fs.readFileSync(full, "utf8");

    const silentLogger = {
        log: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
    };

    const rt = new LxScriptRuntime({
        scriptId: file.replace(/[^a-zA-Z0-9]/g, "_").slice(0, 24),
        code,
        filename: file,
        logger: verbose ? createConsoleLogger(file) : (silentLogger as never),
        initedTimeoutMs: 15000,
        syncTimeoutMs: 8000,
    });

    const started = Date.now();
    try {
        const init = await rt.init();
        const sources = Object.entries(init.sources).map(([key, info]) => ({
            key,
            name: (info as { name?: string }).name || key,
            actions: ((info as { actions?: string[] }).actions || []).slice(),
            qualitys: ((info as { qualitys?: string[] }).qualitys || []).slice(),
        }));
        return {
            file,
            sizeKb: Math.round(stat.size / 1024),
            ok: true,
            elapsedMs: Date.now() - started,
            sources,
        };
    } catch (e: unknown) {
        const err = e as {
            stage?: string;
            code?: string;
            message?: string;
            stack?: string;
            detail?: string;
        };
        return {
            file,
            sizeKb: Math.round(stat.size / 1024),
            ok: false,
            elapsedMs: Date.now() - started,
            sources: [],
            error: {
                stage: err?.stage,
                code: err?.code,
                message: err?.message || String(e),
                stack: err?.stack,
                detail: err?.detail,
            },
        };
    } finally {
        try {
            rt.dispose();
        } catch {
            // 忽略销毁异常
        }
    }
}

async function main() {
    const { dir, json, verbose } = parseArgs();
    const results: IAuditResult[] = [];

    for (const file of TARGET_FILES) {
        const full = path.join(dir, file);
        if (!fs.existsSync(full)) {
            results.push({
                file,
                sizeKb: 0,
                ok: false,
                elapsedMs: 0,
                sources: [],
                error: { message: "文件不存在" },
            });
            continue;
        }
        if (!json) process.stdout.write(`审计 ${file} ... `);
        const r = await auditOne(dir, file, verbose);
        results.push(r);
        if (!json) {
            console.log(
                r.ok
                    ? `OK  ${r.elapsedMs}ms  ${r.sources.length} 源`
                    : `FAIL ${r.elapsedMs}ms  ${r.error?.message}`,
            );
        }
    }

    if (json) {
        console.log(JSON.stringify(results, null, 2));
    } else {
        console.log("\n================ 汇总 ================");
        for (const r of results) {
            if (r.ok) {
                const keys = r.sources.map((s) => s.key).join("/");
                console.log(
                    `✅ ${r.file}  [${r.sizeKb}KB]  ${r.elapsedMs}ms  源: ${keys}`,
                );
                for (const s of r.sources) {
                    console.log(
                        `     ${s.key.padEnd(6)} ${s.name.padEnd(12)} actions=${s.actions.join(",")}`,
                    );
                }
            } else {
                console.log(
                    `❌ ${r.file}  [${r.sizeKb}KB]  ${r.elapsedMs}ms`,
                );
                console.log(
                    `     stage=${r.error?.stage || "?"} code=${r.error?.code || "?"}`,
                );
                console.log(`     ${r.error?.message}`);
            }
        }
        const okCount = results.filter((r) => r.ok).length;
        console.log(
            `\n合计：${okCount}/${results.length} 可初始化`,
        );
    }

    const failed = results.filter((r) => !r.ok).length;
    process.exit(failed > 0 ? 2 : 0);
}

main().catch((e) => {
    console.error("审计脚本异常：", e);
    process.exit(1);
});
