#!/usr/bin/env node
/**
 * @file tools/probe-set-bounds.mjs
 * @description 直接改 `%APPDATA%\MeloDock\config.json` 里的 `private.mainWindowBounds`。
 *
 * ⚠️ **必须用本脚本改，不要用 PowerShell 的 `Set-Content -Encoding UTF8`**：
 * PowerShell 5.1 会写入 BOM，而主进程用 `JSON.parse` 读配置，BOM 会让它抛
 * "Unexpected token" → 配置被当成损坏文件整份重置（用户设置丢失）。
 *
 * 用法：
 *   node tools/probe-set-bounds.mjs --x 600 --y 300 --w 1400 --h 900 [--maximized]
 *   node tools/probe-set-bounds.mjs --clear     # 删掉记录，测「没有记录 → 默认居中」
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import process from "node:process";

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};

const configPath = path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "MeloDock", "config.json");
const raw = fs.readFileSync(configPath, "utf8");
const config = JSON.parse(raw);

if (args.includes("--clear")) {
    delete config["private.mainWindowBounds"];
} else {
    config["private.mainWindowBounds"] = {
        x: Number(argOf("--x", 600)),
        y: Number(argOf("--y", 300)),
        width: Number(argOf("--w", 1400)),
        height: Number(argOf("--h", 900)),
        maximized: args.includes("--maximized"),
    };
}

fs.writeFileSync(configPath, JSON.stringify(config, null, 4), "utf8");
console.log(JSON.stringify(config["private.mainWindowBounds"] ?? null));
console.log(configPath);