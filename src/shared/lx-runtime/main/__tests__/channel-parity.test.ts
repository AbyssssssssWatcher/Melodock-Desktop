/**
 * @file `lx-runtime` 主进程 / preload 通道名一致性（静态断言）
 * @description
 * 运行：`npx tsx --test src/shared/lx-runtime/main/__tests__/channel-parity.test.ts`
 *
 * ## 为什么需要它
 * preload 不能 import `main/ipc.ts`（会把 axios / vm 打进 preload bundle），
 * 所以通道名在两个文件里**各写一份字符串字面量**。这类错误的表现极隐蔽：
 * 拼错一个字母不会 tsc 报错、不会启动报错，只会在用户点播放时
 * `ipcRenderer.invoke` 落到一个没人监听的通道上 → Promise reject →
 * 上层 fail-open → 症状是「说不清为什么提示不对」。
 *
 * `preload.ts` 的通道表现在带 `satisfies Record<keyof typeof LX_RUNTIME_CHANNELS, string>`
 * （R2），所以**键集合**已经由 tsc 兜住：少写一个键、多写一个键、改键名都会编译报错。
 *
 * 但 `satisfies` 只看**键**，不看**值** —— `getScriptList: "…/get-script-listt"` 这种
 * 拼错字符串依然能过编译，表现是 `ipcRenderer.invoke` 落到没人监听的通道上 → Promise reject
 * → 上层 fail-open → 症状是「说不清为什么提示不对」。所以字符串逐字比对必须靠这条测试。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/** 仓库根（`npm test` 从根目录跑） */
const ROOT = process.cwd();

/**
 * 从某个源码文件里抓出「通道常量表」。
 *
 * 只认形如 `key: "…"` 的行，注释行（`*` / `//`）天然不会命中。
 *
 * @param relativePath 相对仓库根的路径
 * @param declPattern 常量声明的正则（要带 `{`）
 * @returns 通道名映射
 */
function parseChannels(relativePath: string, declPattern: RegExp): Record<string, string> {
    const content = fs.readFileSync(path.join(ROOT, relativePath), "utf-8");
    const declIndex = content.search(declPattern);
    assert.notEqual(declIndex, -1, `${relativePath} 里找不到通道常量声明`);

    const bodyStart = content.indexOf("{", declIndex);
    const bodyEnd = content.indexOf("} as const", bodyStart);
    assert.ok(bodyStart !== -1 && bodyEnd > bodyStart, `${relativePath} 的通道常量块解析失败`);

    const body = content.slice(bodyStart + 1, bodyEnd);
    const channels: Record<string, string> = {};
    for (const line of body.split(/\r?\n/)) {
        const trimmed = line.trim();
        // 跳过注释（`/** … *\/`、`* …`、`// …`）
        if (trimmed.startsWith("*") || trimmed.startsWith("//")) {
            continue;
        }
        const match = /^([A-Za-z_$][\w$]*):\s*"([^"]+)",?$/.exec(trimmed);
        if (match) {
            channels[match[1]] = match[2];
        }
    }
    return channels;
}

/** 主进程侧的通道表 */
function mainChannels(): Record<string, string> {
    return parseChannels("src/shared/lx-runtime/main/ipc.ts", /LX_RUNTIME_CHANNELS\s*=\s*\{/);
}

/** preload 侧的通道表 */
function preloadChannels(): Record<string, string> {
    return parseChannels("src/shared/lx-runtime/preload.ts", /const CHANNELS\s*=\s*\{/);
}

test("[channel] 主进程与 preload 的通道名**逐字一致**（拼错只会在运行时变成 undefined）", () => {
    const main = mainChannels();
    const preload = preloadChannels();

    assert.ok(Object.keys(main).length >= 19, `主进程通道数异常（${Object.keys(main).length}）`);
    assert.deepEqual(
        Object.keys(preload).sort(),
        Object.keys(main).sort(),
        "两边的通道**键集合**必须完全相同（少一个 = preload 调到一个不存在的通道）",
    );

    for (const [key, value] of Object.entries(main)) {
        assert.equal(preload[key], value, `通道 ${key} 的字符串不一致：主进程 ${value} / preload ${preload[key]}`);
    }
});

test("[channel] 新增的 has-usable-music-source 在主进程注册、在 preload 暴露", () => {
    const channel = mainChannels().hasUsableMusicSource;
    assert.equal(
        channel,
        "@shared/lx-runtime/has-usable-music-source",
        "通道名是与渲染进程的唯一契约，改动必须同时改 preload + renderer 的类型声明",
    );
    assert.equal(preloadChannels().hasUsableMusicSource, channel);

    const mainSource = fs.readFileSync(path.join(ROOT, "src/shared/lx-runtime/main/ipc.ts"), "utf-8");
    assert.match(
        mainSource,
        /handle<\[\],\s*boolean>\(\s*LX_RUNTIME_CHANNELS\.hasUsableMusicSource/,
        "主进程必须真的注册这个 handler（只加常量不注册 = invoke 永远 reject）",
    );

    const preloadSource = fs.readFileSync(path.join(ROOT, "src/shared/lx-runtime/preload.ts"), "utf-8");
    assert.match(
        preloadSource,
        /hasUsableMusicSource:\s*\(\):\s*Promise<boolean>\s*=>\s*ipcRenderer\.invoke\(CHANNELS\.hasUsableMusicSource\)/,
        "preload 的桥对象上必须有这个方法（只加通道常量不暴露 = 渲染进程拿不到）",
    );

    // 渲染进程侧的类型声明（三层桥的最后一层）
    const rendererSource = fs.readFileSync(path.join(ROOT, "src/shared/lx-runtime/renderer.ts"), "utf-8");
    assert.match(
        rendererSource,
        /hasUsableMusicSource:\s*\(\)\s*=>\s*Promise<boolean>/,
        "renderer 的 ILxRuntimeBridge 必须声明该方法，否则 tsc 不会提示两侧漂移",
    );
    assert.match(
        rendererSource,
        /hasUsableMusicSource:\s*\(\):\s*Promise<boolean>\s*=>\s*bridge\.hasUsableMusicSource\(\)/,
        "renderer 必须转发到桥，不能就地返回常量",
    );
});
