/**
 * 临时排查脚本：打印混淆音源脚本初始化失败时的完整堆栈与访问路径。
 * 用完可删。
 */
import fs from "node:fs";
import { LxScriptRuntime } from "../src/shared/lx-runtime/main/spike-runner";

const target = process.argv[2];
if (!target) {
    console.error("用法: npx tsx scripts/probe-script.ts <脚本路径>");
    process.exit(1);
}

async function main() {
    const code = fs.readFileSync(target, "utf8");
    const rt = new LxScriptRuntime({
        scriptId: "probe",
        code,
        initedTimeoutMs: 15000,
        syncTimeoutMs: 8000,
    });

    try {
        const init = await rt.init();
        console.log("初始化成功");
        console.log("音源:", Object.keys(init.sources).join(", "));
        console.log("耗时:", init.elapsedMs, "ms");
    } catch (e: unknown) {
        const err = e as {
            message?: string;
            stage?: string;
            code?: string;
            detail?: string;
            stack?: string;
            stackStack?: string;
        };
        console.log("=== 失败 ===");
        console.log("message:", err?.message);
        console.log("stage:", err?.stage, "code:", err?.code);
        if (err?.detail) console.log("detail:", err.detail);
        const stack = err?.stackStack || err?.stack || "";
        console.log("stack:");
        console.log(
            stack
                .split("\n")
                .slice(0, 15)
                .map((l) => l.slice(0, 200))
                .join("\n"),
        );
    } finally {
        try {
            rt.dispose();
        } catch {
            // ignore
        }
    }
}

main().catch((e) => {
    console.error("脚本异常:", e);
    process.exit(1);
});
