# 第三方组件声明（NOTICE）

## 上游组件

MeloDock 在下列上游项目与协议的基础上二次开发，相关版权、许可与出处在此保留。

| 组件 | 来源 | 版本 | 许可证 | 在本项目中的形态与修改说明 |
| --- | --- | --- | --- | --- |
| **MusicFreeDesktop** | <https://github.com/maotoumao/MusicFreeDesktop> | 以本仓库代码基线为准（上游版本见其仓库） | AGPL-3.0 | 播放器底座。本仓库在其基础上二次开发，主要修改包括：平台账号统一托管、跨平台匹配与取址编排、Folia 沉浸式界面集成、落雪 LX 自定义音源协议兼容层、自研图形安装 / 卸载流程、品牌与界面重构等。 |
| **Folia** | `chthollyphile/folia-major`（<https://github.com/chthollyphile/folia-major>） | 以项目内记录为准（当前为 Folia v0.7.29 系列） | AGPL-3.0 | 沉浸式前端。其构建产物位于 `res/folia/` 并随安装包分发；本项目**仅使用构建产物并做宿主集成**，未修改上游的版权与许可声明。 |
| **落雪 LX 自定义音源协议** | 落雪（LX Music）自定义音源协议（协议规范；LX Music 桌面版为 Apache-2.0 + 补充协议） | 协议规范，随上游演进而兼容 | 协议规范 | `src/shared/lx-runtime/` 为本项目**自行实现的协议兼容层**，**未使用 LX Music 源码**；「落雪」「LX」等名称仅作指称性使用，表示协议兼容关系。 |

## npm 第三方客户端库

MeloDock 通过下面三个独立的第三方客户端库访问**用户本人主动授权**的账号数据。
这些库以 npm 依赖的形式引入（见 `package.json` 的 `dependencies`），源码与许可证随包分发。

| 库 | 版本 | 许可证 | 作者 | 用途 |
| --- | --- | --- | --- | --- |
| [`qishui-music-api`](https://github.com/GSQZ/qishui-music-api) | 0.2.2 | MIT | sayqz | 汽水音乐（抖音账号）扫码授权、搜索、歌单、喜欢的读取 |
| [`bodian-music-api`](https://github.com/Mintcolour/bodian-music-api) | 0.1.2 | AGPL-3.0 | Mintcolour | 波点音乐扫码授权、搜索、歌单、红心的读取与写入 |
| [`kugoumusicapi`](https://github.com/MakcRe/KuGouMusicApi) | 1.6.0 | MIT | MakcRe | 酷狗音乐设备注册、歌单、收藏夹读取 |

> `bodian-music-api` 以 **AGPL-3.0** 分发，其许可证全文见
> `node_modules/bodian-music-api/LICENSE`，版权与协议调查来源见同目录 `NOTICE`。

## 我们如何使用这些库

1. **只使用用户主动授权的会话**。所有账号数据都来自用户在自己的设备上扫码授权后
   由平台下发的凭证，凭证经 Electron `safeStorage`（Windows DPAPI / macOS Keychain）
   加密后落在本机 `userData/secrets/`，不会上传到任何服务器。
2. **不加载官方客户端的原生模块**，不读取其它应用的凭据文件、不劫持官方客户端的
   登录态、不修改平台协议签名算法以外的任何客户端逻辑。
3. **不解密受保护的音频**。播放只选择接口返回的、未加密的音频资源；
   只有加密资源时返回"不可播放"，而不是尝试解密或提取音频密钥。
4. **不代理任意请求**。渲染进程无法指定 URL、请求头或凭证；主进程侧的请求桥
   (`src/main/remote-api/`) 只放行固定白名单里的操作（见 `allowlist.ts`），
   白名单外的调用在**发出任何网络请求之前**就被拒绝。
5. **凭证不落日志**。日志只记录 `operation` / `status` / `error_code` 这类
   不含凭证的字段，绝不记录 cookie、token、csrf、dfid、deviceId 或带查询参数的 URL。

## 商标

"汽水音乐"、"波点音乐"、"酷狗音乐"、"网易云音乐"、"QQ 音乐"、"酷我音乐" 等
名称与图标为其各自权利人的商标。本项目仅用于**指代**用户所要访问的服务，
与上述公司无隶属或背书关系。界面上的平台图标来自各平台公开发布的品牌资源，
本项目不对其主张任何权利；若权利人要求撤下，请提 issue，我们会立刻移除。
