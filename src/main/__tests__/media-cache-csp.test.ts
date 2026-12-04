/**
 * @file main/__tests__/media-cache-csp.test.ts
 * @description
 * 守住「开发态 CSP 必须放行 `melodock-cache:`」这条不变量。
 *
 * ## 为什么值得单独写一条
 * 本地缓存（`.mdc`）唯一能被播的方式是 `melodock-cache://` 协议，而媒体元素在
 * 建 load 之前会先过 CSP 的 `media-src`。CSP 漏写这个 scheme 的表现极具欺骗性：
 * `<audio>` 只报 `code=4 / Media load rejected by URL safety check`、`currentSrc`
 * 恒为空，界面文案是「音频读取失败（缓存可能损坏）」——**看起来像文件坏了**，
 * 于是排查方向会被引到磁盘与索引上（真机上就是这么绕了一圈）。
 *
 * ## 为什么测的是配置文件文本而不是运行时
 * CSP 由 forge 的 webpack 插件注入响应头，只有真机才有；单测跑在纯 Node 里
 * 拿不到 Electron 的响应头。所以这里退一步，**把「四个相关指令都必须列出
 * `melodock-cache:`」钉在配置源文本上** —— 删掉任意一处，这条就会红。
 *
 * 运行：`node node_modules/tsx/dist/cli.mjs --test src/main/__tests__/media-cache-csp.test.ts`
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

/** 从 `forge.config.ts` 里取出 `devContentSecurityPolicy` 的字符串值 */
function readDevCsp(): string {
    /**
     * `__dirname` 而不是 `import.meta.url`：tsconfig 的 module 是 commonjs，
     * `import.meta` 会直接报 TS1343。这里是 `src/main/__tests__/`，往上三层即仓库根。
     */
    const file = path.resolve(__dirname, "../../../forge.config.ts");
    const source = readFileSync(file, "utf8");
    const match = /devContentSecurityPolicy:\s*`([^`]+)`/.exec(source);
    assert.ok(match, "forge.config.ts 里找不到 devContentSecurityPolicy");
    return match[1];
}

/** 把 CSP 拆成「指令 → 取值列表」 */
function parseDirectives(csp: string): Map<string, string[]> {
    const result = new Map<string, string[]>();
    for (const part of csp.split(";")) {
        const tokens = part.trim().split(/\s+/).filter(Boolean);
        if (tokens.length === 0) {
            continue;
        }
        result.set(tokens[0], tokens.slice(1));
    }
    return result;
}

test("开发态 CSP：media-src 必须显式声明（不能只靠 default-src 回落）", () => {
    const directives = parseDirectives(readDevCsp());
    assert.ok(
        directives.has("media-src"),
        "缺少 media-src：一旦 default-src 被改，本地缓存播放会静默失效",
    );
});

test("开发态 CSP：default-src / connect-src / media-src 都必须放行 melodock-cache:", () => {
    const directives = parseDirectives(readDevCsp());
    // default-src 是媒体 / 连接的最后兜底；connect-src 决定 fetch() 能不能读；
    // media-src 决定 <audio> 能不能加载。少任何一条都会退化成「缓存播不了」。
    for (const name of ["default-src", "connect-src", "media-src"]) {
        const values = directives.get(name);
        assert.ok(values, `缺少指令 ${name}`);
        assert.ok(
            values.includes("melodock-cache:"),
            `${name} 没有 melodock-cache:（CSP 的 * 只匹配网络协议，自定义协议必须逐个列出）`,
        );
    }
});

test("开发态 CSP：melodock-file: 仍在（皮肤背景图走这条协议）", () => {
    const directives = parseDirectives(readDevCsp());
    assert.ok(
        directives.get("img-src")?.includes("melodock-file:"),
        "img-src 丢失 melodock-file: 会让皮肤背景图静默不出图",
    );
});