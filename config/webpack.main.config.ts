import type { Configuration } from "webpack";
import path from "path";

import { rules } from "./webpack.rules";

export const mainConfig: Configuration = {
  /**
   * This is the main entry point for your application, it's the first file
   * that runs in the main process.
   */
  entry: {
    index: "./src/main/index.ts",
  },
  // Put your normal webpack config below here
  module: {
    rules,
  },
  resolve: {
    extensions: [".js", ".ts", ".jsx", ".tsx", ".css", ".json", '.node'],
    alias: {
      "@": path.join(__dirname, "../src"),
      "@main": path.join(__dirname, "../src/main"),
      "@native": path.join(__dirname, "../src/main/native_modules"),
      "@shared": path.join(__dirname, "../src/shared")
    },
  },
  output: {
    filename: "[name].js",
  },
  /**
   * 主进程 external 清单。
   *
   * ⚠️ 与 `forge.config.ts` 中 `@timfish/forge-externals-plugin` 的 `externals`
   * **必须同一份清单**（改一处必须同步改另一处）。
   *
   * - `sharp`：原生模块，必须 external。
   * - `kugoumusicapi`：**只能 external** —— 它的 `main.js` 用
   *   `fs.readdirSync(path.join(__dirname, 'module'))` 动态 `require` 150+ 个文件。
   *   一旦被 webpack 静态分析，构建产物里既没有 `module/` 目录、动态 require 也会
   *   被替换成空 stub，启动即崩（`Cannot find module`）。必须整包 external。
   *
   * 【为什么把 qishui-music-api / bodian-music-api / qrcode 移出 external】
   * `@timfish/forge-externals-plugin` 内部用 `require.resolve(pkg + '/package.json')`
   * 去定位每个 external 包；而 `qishui-music-api` / `bodian-music-api` 的
   * `package.json` 的 `exports` 没有暴露 `./package.json`，于是抛
   * `ERR_PACKAGE_PATH_NOT_EXPORTED` —— 这会让 `npm start` / `package` / `make`
   * 在**配置解析阶段**就崩（不是打包时才崩）。
   * 这两个包在源码里都是**静态字符串 require**（`require("qishui-music-api")` /
   * `require("bodian-music-api")`，见 `remote-api/{qishui,bodian}-bridge.ts`、
   * `device-store.ts`），可被 webpack 正常打包；`qrcode` 是 `bodian-music-api`
   * 的直接依赖，随它一起被打包。故三者都不必也不应留在 external。
   */
  externals: ['sharp', 'kugoumusicapi']
};
