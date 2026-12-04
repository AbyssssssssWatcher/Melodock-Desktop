import type { ForgeConfig } from "@electron-forge/shared-types";
import { MakerZIP } from "@electron-forge/maker-zip";
import { MakerDeb } from "@electron-forge/maker-deb";
import { MakerDMG } from "@electron-forge/maker-dmg";
import { WebpackPlugin } from "@electron-forge/plugin-webpack";

import { mainConfig } from "./config/webpack.main.config";
import { rendererConfig } from "./config/webpack.renderer.config";
import path from "path";

const config: ForgeConfig = {
  packagerConfig: {
    appBundleId: "com.melodock.desktop",
    icon: path.resolve(__dirname, "res/logo"),
    executableName: "MeloDock",
    /**
     * 打包时整体拷到 `process.resourcesPath/` 的资源目录。
     *
     * - `res`：皮肤、i18n、Folia 构建产物（`getResourcePath()` 读它）
     * - `resources/qq-api`：内置 QQ 音乐 API 子进程（入口 `index.cjs` + 自带
     *   `node_modules`，12.8MB）。它**不能**进 webpack bundle —— 上游是
     *   「require 即 listen」的 Koa 服务，必须作为独立进程跑（Node 18 还需要
     *   crypto 垫片），所以整目录原样拷出去，由 `src/main/qq-api/manager.ts` 在
     *   `process.resourcesPath/qq-api` 下找。
     */
    extraResource: [path.resolve(__dirname, "res"), path.resolve(__dirname, "resources/qq-api")],
    /**
     * Windows 文件属性里的公司名。
     *
     * Squirrel 建开始菜单快捷方式时，**父文件夹名取的是 exe 里的 CompanyName**
     * （没设就退回 NuGet 的 authors）。不设的话用户会在开始菜单里翻到
     * 「猫头猫」这样一个文件夹，而不是「MeloDock」—— 找不到就等于没装。
     */
    win32metadata: {
      CompanyName: "MeloDock",
      ProductName: "MeloDock",
      FileDescription: "MeloDock 音乐播放器",
      InternalName: "MeloDock",
      OriginalFilename: "MeloDock.exe",
    },
    protocols: [
      {
        name: "MeloDock",
        schemes: ["musicfree"],
      },
    ],
  },
  // better-sqlite3 是 MusicFree 旧版 sqlite 方案的遗留依赖：
  // 仅被 src/shared/database/*（已确认死代码）和 src/webworkers/db-worker.ts
  // （forge 打包入口，但 src/ 内无任何引用）使用，运行时不参与本地库读写。
  // 本机未安装 Visual Studio 构建链，node-gyp 无法编译，故跳过 rebuild。
  // 若将来确实要恢复 sqlite 方案，请装上 VS Build Tools 并移除此项。
  rebuildConfig: {
    ignoreModules: ["better-sqlite3"],
  },
  makers: [
    /**
     * ⚠️ Windows 的安装包**不再**由 `@electron-forge/maker-squirrel` 生成。
     *
     * Squirrel 的 bootstrapper 是固定模板：没有界面、不能选安装目录
     * （永远装到 `%LOCALAPPDATA%\MeloDock\app-<ver>`）、按钮是系统原生样式，
     * 满足不了「有界面的安装向导 + 自选目录 + 和播放器同一套视觉」的要求。
     *
     * 现在的 Windows 安装器是一条独立流水线：`npm run installer`
     * → `scripts/build-installer.mjs` → `out/make/MeloDock-<version>-Setup.exe`。
     * 它复用 `electron-forge package` 的产物（`out/MeloDock-win32-x64`），用
     * `installer/` 里那个极简 Electron 应用做安装界面，装完自己建快捷方式、
     * 写注册表卸载项，卸载走安装目录里的 `uninstall.cmd`。
     *
     * 保留 `MakerZIP` 的 win32 目标：`npm run make` 在 Windows 上仍然能出一个
     * 免安装压缩包（portable 形态），不至于跑完什么都没产出。
     */
    new MakerZIP({}, ["darwin", "win32"]),
    new MakerDMG(
      {
        // background
        format: "ULFO",
      },
      ["darwin"]
    ),
    // new MakerRpm({}),
    new MakerDeb({
      options: {
        name: "MeloDock",
        bin: "MusicFree",
        mimeType: ["x-scheme-handler/musicfree"],
      },
    }),
  ],
  plugins: [
    new WebpackPlugin({
      /**
       * ⚠️ 自定义协议必须**逐个显式列出**：CSP 里的 `*` 只匹配网络协议
       * （`http` / `https` / `ws` / `wss`），不会匹配 `melodock-cache:`。
       *
       * `melodock-cache:` 是播放缓存的取址协议（`.mdc` = 16 字节魔数 + 音频）。
       * 漏掉它的后果不是「降级播放」而是**整首放不出来**：媒体元素加载前会走
       * `IsSafeToLoadURL`（= CSP `media-src`，没写就回落到 `default-src`），
       * 被拦时 `<audio>` 报 `code=4 / MEDIA_ELEMENT_ERROR: Media load rejected
       * by URL safety check`、`currentSrc` 恒为空，界面只剩一句「音频读取失败
       * （缓存可能损坏）」——看起来像文件坏了，其实是 CSP 拦在协议层之前。
       * 同理 `connect-src` 漏掉会让 `fetch(melodock-cache://…)` 直接 Failed to fetch。
       *
       * `media-src` 单独写一条而不是只靠 `default-src` 回落：以后改 `default-src`
       * 不会再顺手把本地播放弄挂。
       */
      devContentSecurityPolicy: `default-src * self blob: data: gap: file: melodock-file: melodock-cache:; style-src * self 'unsafe-inline' blob: data: gap: file: melodock-file:; script-src * 'self' 'unsafe-eval' 'unsafe-inline' blob: data: gap: file: melodock-file:; object-src * 'self' blob: data: gap: melodock-file:; img-src * self 'unsafe-inline' blob: data: gap: file: melodock-file:; connect-src self * 'unsafe-inline' blob: data: gap: melodock-file: melodock-cache:; frame-src * self blob: data: gap: melodock-file:; media-src * self blob: data: gap: file: melodock-file: melodock-cache:;`,
      mainConfig,
      renderer: {
        config: rendererConfig,
        entryPoints: [
          {
            html: "./src/renderer/document/index.html",
            js: "./src/renderer/document/index.tsx",
            name: "main_window",
            preload: {
              js: "./src/preload/index.ts",
            },
          },
          {
            html: "./src/renderer-lrc/document/index.html",
            js: "./src/renderer-lrc/document/index.tsx",
            name: "lrc_window",
            preload: {
              js: "./src/preload/extension.ts",
            },
          },
          {
            html: "./src/renderer-minimode/document/index.html",
            js: "./src/renderer-minimode/document/index.tsx",
            name: "minimode_window",
            preload: {
              js: "./src/preload/extension.ts",
            },
          },
          {
            /* 皮肤设置：独立小窗口，参数实时写配置，主窗口订阅后立即生效 */
            html: "./src/renderer-skin/document/index.html",
            js: "./src/renderer-skin/document/index.tsx",
            name: "skin_window",
            preload: {
              js: "./src/preload/extension.ts",
            },
          },
          {
            /**
             * Folia 歌词可视化独立窗口：专用 renderer + preload。
             * 单独开 entry 而不是复用主窗口 bundle + hash 路由 ——
             * 后者会把整个 trackPlayer / 音乐库 / 路由在第二个进程里再初始化一遍，
             * 两个播放器实例抢状态、还可能和主窗口「同时推快照」。
             * 这里只挂一块纯显示画布，数据全部来自主进程 Now Playing WS。
             */
            html: "./src/renderer-folia/document/index.html",
            js: "./src/renderer-folia/document/index.tsx",
            name: "folia_window",
            preload: {
              js: "./src/preload/folia-window.ts",
            },
          },
          /** webworkers */
          {
            js: "./src/webworkers/downloader.ts",
            name: "worker_downloader",
            nodeIntegration: true,
          },
          {
            js: "./src/webworkers/local-file-watcher.ts",
            name: "local_file_watcher",
            nodeIntegration: true,
          },
          {
            js: "./src/webworkers/db-worker.ts",
            name: "db",
            nodeIntegration: true,
          }
        ],
      },
    }),
    {
      name: "@timfish/forge-externals-plugin",
      config: {
        /**
         * 与 `config/webpack.main.config.ts` 的 `externals` **必须同一份清单**
         * （否则 webpack 认为 external、forge 却没复制进产物 → 安装版启动报
         * `Cannot find module 'kugoumusicapi'`）。
         *
         * ⚠️ 本插件内部用 `require.resolve(pkg + '/package.json')` 定位每个包，
         * 而 `qishui-music-api` / `bodian-music-api` 的 `package.json` 的 `exports`
         * 不暴露 `./package.json` → 抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`，会让
         * `npm start` / `package` / `make` 在**配置解析阶段**就崩（不是打包时才崩）。
         * 这两个包在源码里都是静态字符串 require，可被 webpack 打包；`qrcode` 是
         * `bodian-music-api` 的直接依赖、随它一起打包 —— 故全部移出 external。
         *
         * `kugoumusicapi` 不能移出（也不能漏）：它的 `main.js` 用 `fs.readdirSync`
         * 动态加载 `module/` 下的 150+ 个文件，整包（含 `module/` `util/`）必须原样
         * 落到 `resources/app/node_modules/` 才能工作。
         */
        externals: ["sharp", "kugoumusicapi"],
        includeDeps: true,
      },
    },
  ],
};

export default config;
