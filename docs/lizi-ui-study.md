# LiziAir UI 扒皮报告 —— 平台筛选器 & 顶栏玻璃 / 播放栏 dock

> 调研对象：`D:\Program Files\LIZI\resources\app`（**明文目录，不是 asar**；无 webpack chunk，`app.js` 791 KB / `app.css` 366 KB 全是可读源码，class 名带中文注释）。
> 结论可直接用于 **MeloDock（MD）** 移植。本文件**只读调研**，未改动 LiziAir 与 MD 任何源码。
> 采集时间：2026-11-18。

---

## 0. 结论速览

| 问题 | 一句话答案 |
| --- | --- |
| 平台筛选器技术实现 | **原生 DOM + CSS 定尺寸 + 一段 rAF 弹簧脚本**（`hall/dock.js`，172 行，移植自 ReactBits Dock；核心计算 20 行）：指针靠近时按 `cos²` 曲线把图标的**布局宽高**从 32px 改到 48px，相邻图标因此真被挤开（不是 `scale`），再上浮 `grow × 0.42`。 |
| 平台原生 icon | **8 个独立 SVG 文件**放在 `public/assets/platforms/`，用 `<img src="assets/platforms/xxx.svg">` 引入；外层方块底色 `--i-bg` **就等于该图标自己的底色**，图标缩到 68% 后「底色融进方块、只剩白/对比色字形」——这就是「一枚放大的 app 图标」的观感来源。 |
| 顶栏玻璃 | **不是普通磨砂**：`<header class="topbar lg-surface" data-liquid-glass='{"autoScale":true,"scaleRef":64,"border":0}'>`，靠 `assets/liquid-glass.js` 运行时按元素像素尺寸生成**位移贴图** → `feDisplacementMap` 三通道（R/G/B 各 -50/-47/-44，产生色散）→ 交给 `backdrop-filter: url(#id) blur(7px) saturate(1.4)`。玻璃卡片的底色/描边/圆角**全部被抹成 transparent / 0**，只剩「折射 + 模糊」这一件事。 |
| 播放栏 dock | 普通态是 `.player`（92px 贴底实面 + `blur(24px) saturate(1.1)`，1px 顶线，**不做玻璃卡片**）；播放页是 `.dock`（76px，左 76×76 方形封面 + 整条渐变进度色带，`clip-path` 推进，顶部一线光、播放头一根 2px 发光竖线）。**不是悬浮胶囊**。 |

---

# A. 平台筛选器

## A.1 LiziAir 怎么做的

### A.1.1 DOM（`public/app.js:9441-9449`）

长条 = 三列网格：**左 crumb（当前平台名/面包屑） / 中图标列 / 右搜索**。图标列只有平台按钮，**没有「全部」**。

```js
H.platBar.innerHTML = `
  ${nameHtml}
  <span class="pstrip__icons">${rows.map((r) => `
    <button class="pstrip__i${r.loggedIn ? '' : ' is-off'}${r.id === platMode ? ' is-on' : ''}"
      data-plat="${esc(r.id)}"${r.loggedIn ? '' : ' aria-disabled="true"'}
      title="${esc(r.name)}${r.loggedIn ? '' : ' · 未登录，点它去设置里登录'}"
      style="--i-bg:${esc(platBg(r.id).bg)}">
      <img src="${esc(PLAT_LOGO[r.id] || '')}" alt="${esc(r.name)}">
    </button>`).join('')}</span>`;
```

要点：
- **tooltip = 原生 `title`**（`app.js:9446`）。没有自绘 tooltip / 没有 Popper。未登录时 title 会追加「未登录，点它去设置里登录」。
- 未登录平台**仍然渲染**，只是加 `.is-off`（灰 + `aria-disabled`），点击跳设置页（`app.js:13109`）。
- `--i-bg` 内联注入，值来自 `PLAT_BG`（`app.js:8059-8071`），见 §C。
- 图标是 `<img>` 而不是内联 SVG → 浏览器可缓存、不撑大 JS。

### A.1.2 CSS（`public/app.css:6282-6299`）

```css
.pstrip__icons { display:flex; align-items:center; justify-self:center;
                 gap: calc(6px * var(--plat-scale,1)); min-width:0; }
.pstrip__i {
  width: calc(32px * var(--plat-scale,1)); height: calc(32px * var(--plat-scale,1)); flex:none;
  display:grid; place-items:center;
  border-radius: 28%;                       /* 相对尺寸，放大后不会变正圆 */
  background: var(--i-bg, #888);            /* = 图标自身底色 */
  box-shadow: inset 0 0 0 1px rgba(255,255,255,.16);
  transition: transform 160ms var(--ease-out), opacity 160ms var(--ease-out);
}
.pstrip__i img { width:68%; height:68%; object-fit:contain; display:block; }
.pstrip__i:hover { transform: translateY(-1px); }
.pstrip__i.is-off { opacity:.45; cursor:default; }
.pstrip__i.is-off:hover { transform:none; }
.pstrip__i.is-on { box-shadow: 0 0 0 2px currentColor, inset 0 0 0 1px rgba(255,255,255,.18); }
```

`--ease-out` = `cubic-bezier(0.22, 1, 0.36, 1)`（`public/tokens.css:81`）。

长条本身（`app.css:6093-6113`）：**透明、无底板、无投影**，图标直接浮在流色背景上：

```css
.hall-plat__bar {
  display:grid; grid-template-columns: minmax(0,1fr) auto minmax(0,1fr);
  gap: calc(12px*var(--plat-scale,1));
  height: calc(42px*var(--plat-scale,1));
  padding: 0 calc(14px*var(--plat-scale,1));
  border-radius: calc(14px*var(--plat-scale,1));
  background: transparent; box-shadow:none;
  overflow: visible;   /* Dock 放大要能溢出，不能被裁 */
}
```

`1fr auto 1fr` 让图标列**永远落在长条正中** —— 因为 `dock.js` 拿 `.pstrip__icons` 的 `getBoundingClientRect()` 中心当放大基准（`dock.js:69-71`），偏了就会「放大偏心」。

### A.1.3 动效：Dock 放大（`public/hall/dock.js`）

**核心是「改布局尺寸」而不是 `transform: scale()`** —— 文件头注释写得很直白：

> `只取了它的核心：指针附近的图标按距离放大（cos² 曲线 + 弹簧），并且放大是**改布局宽度**，不是单纯 scale —— 旁边的图标会真的被挤开，这才是 Dock 的手感。`（`dock.js:5-7`）

常量（`dock.js:16-22`）：

| 常量 | 值 | 含义 |
| --- | --- | --- |
| `BASE` | 32 | 静止边长（= CSS 里 `.pstrip__i` 的 32px） |
| `PEAK` | 48 | 峰值边长 → **放大 1.5×** |
| `GAP` | 6 | 图标间距（与 CSS `gap: calc(6px*scale)` 一致） |
| `DISTANCE` | 118 | 影响半径：离指针超过 118px 就不放大（≈ 3.7×BASE） |
| `STIFFNESS` | 150 | 弹簧刚度 |
| `DAMPING` | 12 | 阻尼 |
| `MASS` | 0.1 | 质量（`k = 150/0.1 = 1500`，`c = 12/0.1 = 120`） |

单帧计算（`dock.js:88-112`，删注释后 18 行）：

```js
const rect = row.getBoundingClientRect();
const center = rect.left + rect.width / 2;
const focus = state.pointer == null ? null : state.pointer - center;   // 相对中心
list.forEach((node, i) => {
  const rest   = -total/2 + i*step;                 // 该图标的静止中心（居中坐标系）
  const reach  = focus == null ? 1 : Math.abs(focus - rest) / distance;
  const target = base + (peak - base) * (reach < 1 ? Math.cos(reach*Math.PI/2)**2 : 0); // cos² 衰减
  for (let j = 0; j < substeps; j++) {              // 定步长子步进，防高刷屏炸
    s.velocity = (s.velocity + h*k*(target - s.size)) / (1 + h*c + h*h*k);
    s.size    += s.velocity * h;
  }
  const size = Math.max(1, s.size), grow = size - base;
  node.style.width = size.toFixed(2)+'px';          // ← 改布局尺寸：邻居真的让位
  node.style.height = size.toFixed(2)+'px';
  node.style.transform = `translateY(${(-grow*0.42).toFixed(2)}px)`;  // 放大 1px 上浮 0.42px
  node.style.zIndex = grow > 1 ? '2' : '';
  const img = node.querySelector('img');
  if (img) img.style.width = Math.max(60, Math.min(78, 68 + grow*0.18)).toFixed(1)+'%';
});
```

其他行为：
- 只在 `pointermove` / `pointerleave` / `focusin` / `focusout` 时启 rAF，**静止后自己停**（`dock.js:114-116`：`if (moving || pointer!=null) raf(tick)` else 归零）。
- `prefers-reduced-motion: reduce` → `target = base`，不缩放（`dock.js:92`）。
- 键盘 Tab 聚焦也会触发放大：把假指针算到该图标中心，用同一套弹簧（`dock.js:137-151`）。
- 面板整体改尺寸时 `--plat-scale` 变化 → 弹簧状态按比例迁移，不会从 32px 重弹（`dock.js:52-58`）。
- `LiziDock.reset()` 清内联样式，供 `innerHTML` 重画后复原（`dock.js:159-169`，调用点 `app.js:9461/9533`）。

### A.1.4 选中 / 未登录态

| 状态 | 视觉 | 出处 |
| --- | --- | --- |
| 默认（已登录未选中） | 平台色底 + 白字形，无环 | `app.css:6283-6294` |
| 选中 `.is-on` | `box-shadow: 0 0 0 2px currentColor`（外环，**颜色 = 当前平台 ink 色**，不是白色）+ 内 1px 白 | `app.css:6298` |
| 未登录 `.is-off` | `opacity:.45`、`cursor:default`、无 hover 上浮 | `app.css:6296-6297` |
| hover | 只 `translateY(-1px)`（首次 pointermove 之后会被 JS 写的内联 transform 覆盖） | `app.css:6295` |
| 键盘聚焦 | `outline:2px solid currentColor; outline-offset:2px` | `app.css:6299` |

`currentColor` 的来源：按钮继承 `.plat-face--song` 的 `color: var(--plat-ink)`（`app.css:6745`），而 QQ / 波点两家的底色偏亮、ink 接近黑，所以另外强制把它们的文字改白（`app.css:6533-6540`）。

### A.1.5 为什么没有「全部」

LiziAir 的平台是**互斥的一次只铺一个**（点另一个 = 整块面板 3D 翻面换平台，`app.css:6728` 的 `rotateX(calc(var(--fi)*90deg))`）。「全部」在这个信息架构里没有语义 —— 没有「合并四个平台的首页」这种页面。

单个平台的底色铺满整块面板：`.plat-face--song` 的背景是「径向暗角 + 径向高光 + 158° 线性渐变」三层叠 `--plat-bg`（`app.css:6750-6766`），底部还有兜底 `background-color: var(--plat-bg)`。**所以切平台 = 整块面板换色**，这才是「平台筛选」在 LiziAir 里的量级。

### A.1.6 尺寸自适应（`--plat-scale`）

`fitPlatScale()`（`app.js:9499-9538`）按面板可用高度反解跑马带卡宽，再把长条 / 图标 / 面包屑统一按「卡宽 / 156」等比放大：

```js
let cardW = Math.round(Math.max(156, Math.min(320, (panelH - 28) * 0.578)));
panel.style.setProperty('--plat-scale', String(Number((cardW / 156).toFixed(4))));
```

⇒ 图标在 1080p 全屏仍是 32px；4K / 高窗时按比例长到 `32 × scale`。**MD 首页没有这个"面板"，不需要移植 scale 体系**（用固定 46px 起步即可，见 A.3）。

---

## A.2 MD 现状

| 事实 | 文件:行 |
| --- | --- |
| 组件确实有「全部」这一块，且注释明确写「**永远保留**」 | `src/renderer/components/PlatformFilter/index.tsx:34-37`、`:62`（`const items = ["all", ...platforms]`）、`:54-55` |
| 「全部」是唯一非品牌色（深灰 `#3a3a3c`）+ 两个汉字 | `index.tsx:34-37`、`index.scss:101-105` |
| **图标是 Unicode 字形，不是平台 logo**：`♪ ♫ ♬ ♩ ♭ ◎ ▷ ▤` | `src/renderer/components/PlatformIcon/index.tsx:24-31` |
| 图标实现 = `<circle r=12 fill=color>` + `<text>字形</text>` | `PlatformIcon/index.tsx:68-87` |
| 品牌色与 LiziAir 不同（**要一起改**） | wy `#c20c0c`（LiziAir `#EA3E3C`）／tx `#31c27c`（`#F8C913`）／kg `#2ca2f9`（`#3D8BFA`）；`PlatformIcon/index.tsx:24-26` |
| 方块 46×46、圆角 13px、间距 10px | `PlatformFilter/index.scss:24-25`、`:16`、`:53` |
| hover = 纯 CSS `scale(1.15) translateY(-2px)`，160ms `cubic-bezier(.2,.8,.2,1)` | `index.scss:68-74`、`:59-61` |
| 选中 = 内 2px 白描边（.92）+ 3px 外发光（.16） | `index.scss:77-89` |
| 未选中 `opacity:.55` | `index.scss:32-39` |
| **不做指针追踪**（注释明说避免每帧 setState） | `index.scss:5-6` |
| 一个平台都没登录时整排不渲染 | `pages/main-page/views/home-view/components/AccountCards/index.tsx:191-193` |
| 只有 3 家可选（`ACCOUNT_CARD_PLATFORMS = ["wy","tx","kg"]`） | `src/renderer/core/home-feed/account-cards.ts:86-90` |
| 筛选值默认 `"all"`；退出登录后也回落 `"all"` | `account-cards.ts:455-460`（`normalizeAccountCardPlatform`）、`:1073-1075` |
| 两个调用方各存一个 localStorage key | `account-cards.ts:98-103`；`account-albums-view/index.tsx:259` |

**结论：MD 的三项「不符预期」全部对得上** —— ①多了「全部」；②只有「纯 CSS 放大 1.15」，相邻图标不让位、没有弹簧；③图标是字形不是平台官方 logo，且三家品牌色也不是官方色。

---

## A.3 移植建议

### A.3.1 组件结构对照

```tsx
// 新 PlatformFilter/index.tsx（结构照抄 LiziAir）
<div className="platform-filter" ref={rowRef} role="group" aria-label="按平台筛选">
  {platforms.map((p) => (
    <button key={p} type="button" className="platform-filter--item"
            data-platform={p} data-selected={p === value}
            aria-pressed={p === value} title={label}>
      <span className="platform-filter--tile" style={{ "--i-bg": BRAND[p].bg }}>
        <img src={LOGO[p]} alt="" draggable={false} />
      </span>
    </button>
  ))}
</div>
```

- 外层 `ref` 给 Dock hook（拿 `getBoundingClientRect()` 算中心），**不要**把 ref 挂到每个按钮上。
- `img` 用 `alt=""`（按钮已有 `title` / `aria-pressed`，图是装饰）。
- `data-selected` 保留（现有单测/样式靠它），只是值域不再含 `all`。

### A.3.2 移除「全部」—— 4 处必改点（**只列表，不在本任务实施**）

| # | 位置 | 改法 |
| --- | --- | --- |
| 1 | `PlatformFilter/index.tsx:62` | `const items = platforms;`（并把 `ALL_TILE_COLOR` / `ALL_TILE_TEXT` 删掉） |
| 2 | `account-cards.ts:455-460` `normalizeAccountCardPlatform` | 空值回落到**第一个已登录平台**而不是 `"all"`；注意它现在是纯函数、拿不到登录态 → 建议新增 `pickDefaultPlatform(platforms)`，`syncPlatforms`（`:1066-1077`）里设置 |
| 3 | `account-cards.ts:1073-1075` | 当前平台失效 → 落到 `list[0]`；`list` 为空（全登出）→ 四区本来就走登录引导，此时筛选器不渲染 |
| 4 | `account-cards.ts:1030-1033` 初始 state 与 `:551` 默认参数 | 初始值改成 `undefined`/`null` + 首次 `syncPlatforms` 后落位，避免「首帧闪一下全部」；`getAccountDaily` 等下游 `platform !== "all"` 分支（`:207/:225`）可以保留（防御性死代码，删要连带改断言） |

**别忘**：`account-albums-view` 用的是同一个组件 + 同一套 `normalize*`，两边行为必须一致，否则「专辑页少了全部、首页还在」会很怪。

### A.3.3 Dock 放大 —— 两档方案，建议直接上 B

**方案 A（纯 CSS，最省，但不让位）**：只把倍数从 1.15 提到 1.5、加 `z-index`、把 `transform-origin` 改 `center bottom`。

```css
.platform-filter--item:hover .platform-filter--tile { transform: scale(1.5) translateY(-6px); }
```
缺点：**邻居纹丝不动**，Dock 手感的核心（挤压让位）没有 → 用户大概率还会说「不像」。

**方案 B（照搬 dock.js，推荐）**：`useDockMagnify` hook（约 60 行），常量按 MD 的 46px 基准重算：

| 常量 | LiziAir（BASE 32） | MD（BASE 46） | 算式 |
| --- | --- | --- | --- |
| BASE | 32 | **46** | 现有方块尺寸 |
| PEAK | 48 | **69** | ×1.5 |
| GAP | 6 | **9** | ×0.1875 |
| DISTANCE | 118 | **170** | ×3.69 |
| 上浮 | `grow×0.42` | `grow×0.42` | 峰值上浮 ≈ 9.7px |
| img 内缩 | 68% | 68% | 同 |
| 弹簧 | k=1500 / c=120 | 同 | `STIFFNESS/MASS`、`DAMPING/MASS` |

```ts
// src/renderer/components/PlatformFilter/useDockMagnify.ts
const BASE = 46, PEAK = 69, GAP = 9, DISTANCE = 170;
const K = 1500, C = 120;                     // = STIFFNESS/MASS, DAMPING/MASS

export function useDockMagnify(rowRef: RefObject<HTMLElement>) {
  const st = useRef({ pointer: null as number | null, raf: 0, last: 0,
                      motion: new WeakMap<HTMLElement, { size: number; velocity: number }>() });

  useEffect(() => {
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const row = rowRef.current;
    if (!row) { return; }

    const tick = (now: number) => {
      const s = st.current; s.raf = 0;
      const list = Array.from(row.querySelectorAll<HTMLElement>(".platform-filter--item"));
      if (!list.length) { return; }
      const dt = s.last ? Math.min(1 / 30, Math.max(0.001, (now - s.last) / 1000)) : 1 / 60;
      s.last = now;
      const rect = row.getBoundingClientRect();
      const focus = s.pointer == null ? null : s.pointer - (rect.left + rect.width / 2);
      const step = BASE + GAP, total = (list.length - 1) * step;
      const sub = Math.max(1, Math.ceil(dt * 240)), h = dt / sub;
      let moving = false;

      list.forEach((node, i) => {
        let m = s.motion.get(node);
        if (!m) { m = { size: BASE, velocity: 0 }; s.motion.set(node, m); }
        const rest = -total / 2 + i * step;
        const reach = focus == null ? 1 : Math.abs(focus - rest) / DISTANCE;
        const target = reduce || reach >= 1 ? BASE : BASE + (PEAK - BASE) * Math.cos((reach * Math.PI) / 2) ** 2;
        for (let j = 0; j < sub; j++) {
          m.velocity = (m.velocity + h * K * (target - m.size)) / (1 + h * C + h * h * K);
          m.size += m.velocity * h;
        }
        if (Math.abs(m.velocity) < 0.02 && Math.abs(target - m.size) < 0.02) { m.size = target; m.velocity = 0; }
        else { moving = true; }
        const size = Math.max(1, m.size), grow = size - BASE;
        node.style.width = `${size.toFixed(2)}px`;
        node.style.height = `${size.toFixed(2)}px`;
        node.style.transform = `translateY(${(-grow * 0.42).toFixed(2)}px)`;
        node.style.zIndex = grow > 1 ? "2" : "";
      });

      if (moving || s.pointer != null) { s.raf = requestAnimationFrame(tick); } else { s.last = 0; }
    };
    const wake = () => { const s = st.current; if (!s.raf) { s.last = 0; s.raf = requestAnimationFrame(tick); } };

    const onMove = (e: PointerEvent) => { st.current.pointer = e.clientX; wake(); };
    const onLeave = () => { st.current.pointer = null; wake(); };
    row.addEventListener("pointermove", onMove, { passive: true });
    row.addEventListener("pointerleave", onLeave);
    return () => {
      row.removeEventListener("pointermove", onMove);
      row.removeEventListener("pointerleave", onLeave);
      cancelAnimationFrame(st.current.raf); st.current.raf = 0;
    };
  }, [rowRef]);
}
```

配套 CSS 关键点（**顺序很重要**）：

```css
.platform-filter { display:flex; align-items:center; gap:9px; padding: 6px 2px 10px;
                   overflow: visible; }               /* 放大不能被裁 */
.platform-filter--item { width:46px; height:46px; padding:0; background:transparent; border:0;
                         flex:none; }
.platform-filter--tile { width:100%; height:100%; border-radius:28%;   /* 不是 13px */
                         background: var(--i-bg, #888);
                         display:grid; place-items:center;
                         box-shadow: inset 0 0 0 1px rgba(255,255,255,.16); }
.platform-filter--tile img { width:68%; height:68%; object-fit:contain; display:block; }
.platform-filter--item[data-selected="true"] .platform-filter--tile {
  box-shadow: 0 0 0 2px var(--i-ink, #fff), inset 0 0 0 1px rgba(255,255,255,.18); }
```

- `border-radius: 28%`（**相对**）而不是 13px —— 放大后 13px 会显得越来越方/圆不一。
- 现有 `opacity:.55` 未选中 + `transform` hover 规则**要删掉**，否则会和 JS 写的内联 `transform` 打架（CSS 的 `:hover { transform }` 会被内联覆盖，但 `transition: transform` 会与每帧写入互相抖动）。
- JS 写 `width/height` 的图标**不能有 `transition: width/height`**（会二次缓动，手感变糊）。
- **别把 `will-change: width,height` 加上**：LiziAir 没加，靠 rAF 每帧写；加了会为每个图标建层，成排 8 个反而更慢。

### A.3.4 图标落地（关键：同色底 + 68% 内缩）

```tsx
// 品牌底色 = 图标自带底色，这是「像 app icon」的全部秘密
const BRAND: Record<string, { bg: string; ink: string }> = {
  wy: { bg: "#EA3E3C", ink: "#FFFFFF" },   // netease.svg 的圆角红底
  tx: { bg: "#F8C913", ink: "#1A1A1A" },   // qq.svg 的黄色圆
  kg: { bg: "#3D8BFA", ink: "#FFFFFF" },   // kugou-mark.svg（白环白 K）配蓝底
};
```

- **不要**给 `img` 加 `filter` / `opacity` 去"统一风格" —— 图标自己带底色，融进 `--i-bg` 才是设计的意图（`app.js:8055-8058` 的注释原话：「这些 logo 本身都是『底色 + 对比色图形』，铺同色之后图形仍然可见，整块看上去就是一枚被放大的应用图标」）。
- 酷狗有**两个**文件：`kugou.svg`（蓝方块+蓝 K，整块蓝）与 `kugou-mark.svg`（**只有白圆环 + 白 K**，专门给「铺同色底」用的）。铺色方块必须用 `kugou-mark.svg`，否则放宽高时方块会露出图标内部的白底。文件里 `apps/…/kugou-mark.svg:1-22` 的注释把原因写全了。
- `qq.svg` 没有圆角矩形底，只有一个黄圆 → 黄圆在黄方块上「隐形」，只剩绿色音符（这就是它看起来空白很大却很像官方图标的原因）。

### A.3.5 选中态

- LiziAir 用 **`0 0 0 2px currentColor`（外环、平台 ink 色）**，MD 现在用「内 2px 白 + 3px 外发光」。建议照抄 LiziAir 的外环，但**保留 MD 的 `.16` 外发光**做一层柔光（LiziAir 在亮底上外环是深色，MD 首页底色浅，纯 white 环会更像 macOS）。
- 环色随平台变（`var(--i-ink)`）：QQ 黄块上是近黑环、网易红块上是白环 —— 这比「一律白环」在浅色首页上更清楚。

---

## A.4 风险

| 风险 | 说明 | 缓解 |
| --- | --- | --- |
| **删「全部」会改数据语义** | `platform === "all"` 是「轮转合并全部已登录平台」的唯一入口（`account-cards.ts:194-230`）。删掉 UI 后三家的混排（4/3/3）**用户再也看不到** —— 而这条混排正是上一轮刚修好的「全是网易云的」的核心成果。 | 先跟用户确认：删的是**UI 上的那块砖**，还是要连「混排视图」一起删。若只是删砖，建议默认选中「上一次刷新过的平台」或第一家登录平台，并在 localStorage 里给个 `melodock.home.accountPlatform.v2` 迁移（旧值 `all` → 第一家有数据的）。 |
| **rAF + 布局写入的性能** | 每帧写 8 个节点的 `width/height` → 每帧一次 layout + paint。LiziAir 只有 6 个图标、且面板是独立的一块；MD 首页四区在同一滚动容器里，若同时有骨架屏/LazyImage 在布局抖动，可能掉帧。 | ① 只在 `pointermove` 期间跑（LiziAir 同款）；② 指针离开立刻停；③ 不要 `will-change`；④ 真机用 DevTools Layers 面板确认没有整页重排。 |
| **`title` 是原生 tooltip** | LiziAir 也没有自绘 tooltip，原生提示有 ~1s 延迟、样式不可控。 | 保持原生即可（MD 现有也是 `title`）；真嫌丑再上 `ContextMenu` 组件复用的浮层，别为这个引第三方。 |
| **图标引入方式** | MD 的 `webpack.renderer.config.ts:28-44` 把**所有** `.svg` 都交给 `@svgr/webpack`（返回 React 组件，不是 URL）。LiziAir 的 SVG 带 `<?xml …?>` + `<!DOCTYPE svg …>` 头，`svg-parser` 对 DOCTYPE 兼容不稳。 | 落地时**去掉 XML prolog 与 DOCTYPE 那一行**，然后 `import QqLogo from "@/assets/icons/platform/qq.svg"`，用 `<QqLogo width="68%" height="68%" />` 渲染（组件式，不必改 webpack，也不必动 `SvgAssetIconNames` 联合类型 —— 那条只约束 `SvgAsset` 组件本身）。 |
| **品牌色一次性对齐** | MD 的 `PLATFORM_STYLE` 被歌曲行、歌单卡、筛选器共用（`PlatformIcon/index.tsx:17-18` 明确「改色只改这里一处」）。改成官方色会同时改掉列表里的所有小圆点。 | 一次性改 + 截图对比；若列表里小圆点太"亮"，可以给 `PlatformIcon` 用低饱和变体、筛选器用正色（两套色值都放同一张表，加 `bgStrong` 字段）。 |
| **专辑页共用同一组件** | `account-albums-view/index.tsx:259` 也用它，且有自己的 localStorage key。 | 两边同步改，一起验收；`normalizeAccountCardPlatform` 是共用的，改一处即两边生效（这也是好事）。 |

---

# B. 顶栏玻璃拟态 + 播放栏 dock

## B.1 LiziAir 怎么做的

### B.1.1 顶栏 = 一条「折射条」，不是玻璃卡片

HTML（`public/index.html:85`）：

```html
<header class="topbar lg-surface" id="topbar"
        data-liquid-glass='{"autoScale":true,"scaleRef":64,"border":0}'>
  <span class="topbar__grip" aria-hidden="true"></span>
  <div class="topbar__inner"> … </div>
</header>
```

CSS 把「玻璃卡片」的外观**全部抹掉**，只留折射能力（`app.css:156-174`，注释原文）：

```css
/* 顶栏：一条「折射条」—— 不是玻璃卡片（无圆角、无底色、无描边），
   但带着液态玻璃的位移滤镜：内容往上滚经过它时会被折射。 */
.topbar {
  position: fixed; inset: 0 0 auto; z-index: 60;
  height: var(--topbar-h);            /* tokens.css:93 → 64px */
  --lg-radius: 0; --lg-tint: transparent; --lg-edge: transparent;
  border-radius: 0; border: 0; background: transparent; box-shadow: none;
  transition: box-shadow .35s cubic-bezier(0.32, 0.72, 0, 1);
}
```

### B.1.2 滚动态是「浮起来」的唯一来源（`app.css:176-179`、`261-270`）

```css
.topbar.is-stuck {
  border-bottom: 1px solid oklch(21% 0.022 270 / 0.05);
  box-shadow: 0 14px 30px -20px oklch(18% 0.012 270 / 0.6);
}
.topbar::after {                       /* 玻璃下沿的柔和暗部，28px 高 */
  content:""; position:absolute; left:0; right:0; top:100%; height:28px;
  pointer-events:none; opacity:0;
  transition: opacity .4s cubic-bezier(0.32, 0.72, 0, 1);
  background: linear-gradient(to bottom,
    oklch(18% 0.012 270 / 0.11) 0%, oklch(18% 0.012 270 / 0.055) 42%, transparent 100%);
}
.topbar.is-stuck::after { opacity: 1; }
```

滞回阈值（`app.js:14481-14495`）：**下滑 >24px 加 `.is-stuck`，回到 <6px 才摘掉**（防抖，不在 24px 附近闪）；滚动事件用 `rAF` 节流，8 个视图共用同一个 `onScroll`。

> 这才是「顶栏玻璃」真正的灵魂：**不是 blur 值，而是"滚动后浮起"的状态机 + 下沿 28px 渐变暗部**。没有它，任何 blur 都只是一条糊掉的横条。

### B.1.3 折射的真实实现（`assets/liquid-glass.js` + `liquid-glass.css`）

`liquid-glass.js` 在运行时按元素**像素尺寸**生成一张位移贴图（`buildMap`，`liquid-glass.js:88-119`）：

1. 黑底 → 红色横向渐变（圆角矩形内，`x1:100% → x2:0%`）→ 蓝色纵向渐变用 `mix-blend-mode: difference` 叠 → 再叠一张**内缩一圈**的模糊灰矩形（让内部中性、只有边缘发生折射）。
2. 贴图塞进 `<feImage>`，**三个 `feDisplacementMap`** 分别用 `scale=-50 / -47 / -44`（R/G/B 通道），差值造成**色散**；再 `feColorMatrix` 拆通道 + `feBlend(screen)` 合并 + `feGaussianBlur` 收边（`liquid-glass.js:124-147`）。
3. 整条 filter 交给 `backdrop-filter: url("#id") blur(7px) saturate(1.4)`（`liquid-glass.js:200-212`）。

默认参数（`liquid-glass.js:28-44`）：

| 参数 | 值 | 作用 |
| --- | --- | --- |
| `chromatic` | `[-50,-47,-44]` | 三通道位移量，差值 = 色散强度 |
| `border` | 0.07（顶栏传 0） | 边缘折射带宽度（相对 min(w,h)） |
| `lightness` / `alpha` | 50 / 0.93 | 贴图内部灰（50% = 中性，位移 0） |
| `mapBlur` | 11 | 内部矩形的模糊，控制边缘过渡柔和度 |
| `blend` | `difference` | 红/蓝渐变层的混合模式 |
| `smooth` | 0.7 | 最后一道 `feGaussianBlur stdDeviation` |
| `surfaceBlur` | 7 | **叠在折射之上的高斯模糊（玻璃"厚度"）** |
| `saturation` | 1.4 | 饱和度 |
| `radius` | `null` → `min(w,h)/2`（胶囊） | 圆角 |
| `rebuildDelay` | 140ms | `ResizeObserver` + `border-box` 防抖重建贴图 |

表面样式（`liquid-glass.css:40-64`）——**默认卡片**的那一套（顶栏把它抹成透明）：

```css
.lg-surface {
  isolation: isolate;
  border-radius: var(--lg-radius, 999px);
  background: var(--lg-tint, rgba(255,255,255,.42));
  border: 1px solid var(--lg-edge, rgba(21,20,15,.08));
  -webkit-backdrop-filter: blur(12px) saturate(1.4);          /* ① 兜底：只有模糊 */
  backdrop-filter: var(--lg-backdrop, blur(12px) saturate(1.4));
  -webkit-backdrop-filter: var(--lg-backdrop, blur(12px) saturate(1.4));  /* ② 整条链 */
  box-shadow: inset 0 0 2px 1px rgba(255,255,255,.55),
              inset 0 0 10px 4px rgba(255,255,255,.22),
              0 6px 24px rgba(17,17,26,.06), 0 12px 40px rgba(17,17,26,.05);
}
```

规格镜面高光（可选增强，`liquid-glass.css:69-88`）：`.lg-sheen::after` 用 140° 白色渐变 + `mask-composite: exclude` 做「只有 1px 边框发光」的环。

> ⚠️ **Chromium 的坑（务必读）**：同一仓库另一处 `hall/glass-surface.js:42-59` 的作者在 Chrome 上**主动关掉了** SVG 折射：
> `/* 2026-11-08：Chromium 的 backdrop-filter 不保证渲染 SVG url() 位移，48px 小条上位移本来也看不出来；直接走原版 frosted fallback 更接近参考。 */`
> 而 `liquid-glass.css:56-63` 的注释也点明：`var()` 替换后若语法非法，CSS 会判为「计算值无效」并把属性**变成 unset，而不是回退到上一条声明**。
> ⇒ **MD 移植时不要照抄 `url(#…)` 那半条**（详见 B.4）。

### B.1.4 播放栏 / dock

**普通态播放条 `.player`（`app.css:2018-2029`）—— 明说是"安静的实面"**：

```css
/* 播放条：安静的实面，不做玻璃。
   只留一条 1px 顶线和很轻的模糊 —— 按钮和进度都落在"平"的表面上，
   才像系统里的播放器，而不是一个浮起来的玻璃面板。 */
.player {
  position: fixed; inset: auto 0 0; z-index: 60;
  height: var(--player-h);                       /* 92px */
  background: color-mix(in oklab, var(--paper-2) 88%, transparent);
  -webkit-backdrop-filter: blur(24px) saturate(1.1);
  backdrop-filter: blur(24px) saturate(1.1);
  border-top: 1px solid var(--rule);
  box-shadow: none;                              /* 没有投影、没有圆角 */
}
```

⇒ **贴底、通栏、方角、无投影、只有 1px 顶线 + 24px 模糊 + 88% 纸色**。不是胶囊，也不悬浮。

**播放页 dock `.dock`（`app.css:3335-3407`）**：76px 高，左方形封面 76×76（`border-radius: 0 12px 0 0`），右整条渐变进度：

```css
.dock { position: fixed; left:0; right:0; bottom:0; height: var(--dock-h); z-index: 8; }
.dock__art { width:76px; height:76px; border-radius: 0 12px 0 0;
             box-shadow: 0 -8px 28px oklch(0% 0 0 / .35), inset 0 0 0 1px oklch(100% 0 0 / .14); }
.dock__bar { background: oklch(100% 0 0 / .08);
             box-shadow: inset 0 1px 2px oklch(0% 0 0 / .35),
                         inset 0 -1px 0 oklch(100% 0 0 / .10); }
.dock__paint { background: linear-gradient(90deg, …4 段，两端兑白);
               clip-path: inset(0 100% 0 0); will-change: clip-path; }   /* 进度 = clip-path */
.dock__head  { width:2px; background: oklch(100% 0 0 / .85);
               box-shadow: 0 0 0 1px oklch(100% 0 0 / .16),
                           0 0 8px 1px oklch(100% 0 0 / .45),
                           0 0 22px 6px oklch(100% 0 0 / .12); }
```

细节：`.dock__paint::after` 顶部 1px 白 45% 高光、`.dock__bar::before` 底部 3 段渐变光；播放头在 hover 时才 `opacity 1`（`app.css:3407`）。

### B.1.5 前提：窗口必须透明

`desktop/main.js:221-225`：

```js
frame: false,
transparent: true,
backgroundColor: '#00000000',
hasShadow: false,        // Windows 会给透明窗口画白边/阴影，圆角外就是它
roundedCorners: false,
```

页面自己画圆角白底（`app.css:35-53`）：`body { border-radius:22px; transform: translateZ(0) }` + `body::before { position:fixed; inset:0; background:#fff; border-radius:22px; z-index:-1 }`。
`transform: translateZ(0)` 的作用注释里写得很清楚：**让 `position:fixed` 的子层也进 body 的裁剪范围**（否则 fixed 条会画出圆角外）。

### B.1.6 `-webkit-app-region` 的坑（`win-controls.css:52-73`）

> `⚠️ 顶栏本身**不能**再挂 drag：它是 64px 高、整宽的，右上角会连带把窗口三键也圈成「标题栏」。实测主界面里：在最小化/最大化/关闭上按住鼠标是在拖窗口，页面收到的 click 数是 0。`

解法：整条 `.topbar` 设 `no-drag`，另起一个 `.topbar__grip` 绝对定位覆盖左段（`right: 138px` 给三键让位），`pointer-events:none` + `-webkit-app-region: drag` 单独承担拖拽。

---

## B.2 MD 现状

| 事实 | 文件:行 |
| --- | --- |
| 顶栏 `position:absolute; top:0; z-index:2000; height:var(--appHeaderHeight,54px)`，**已经在布局流外**（为了有东西可模糊） | `components/Header/index.scss:21-25`、`:4` |
| 玻璃 = **两层 `backdrop-filter` + 两层 `mask-image` 羽化**：`::before` 18px + 底部羽化，`::after` **90px**（18×5）+ 更陡的羽化 | `Header/index.scss:32-76` |
| 参数走皮肤：`--skinHeaderBlur` / `--skinHeaderFeather`（默认 18px / 28%） | `Header/index.scss:39/41`；`core/theme/index.ts:356` |
| 图标加白色描边光晕保证对比度 | `Header/index.scss:88-90` |
| 整条 `-webkit-app-region: drag`，右侧 `.right-part` 设 `none` | `Header/index.scss:11`、`:214` |
| 播放条 `position:absolute; bottom:0; z-index:4000; height:64px` + `padding-top:34px` 透明过渡带 | `MusicBar/index.scss:14-18`、`:3`、`:27` |
| 播放条同样两层遮罩玻璃：18px + 90px，`saturate(1.08) brightness(1.04)` | `MusicBar/index.scss:43-86` |
| 内容区给顶栏让位（`padding-top: header + 16`） | `pages/main-page/index.scss:31-36` |
| 主窗口 `transparent:true` + `frame:false` | `src/main/window-manager/index.ts:190-191`、`:209` |
| 首页容器顺序：SideBar / main-column(Header / body / MusicBar) | `pages/main-page/index.tsx:62-67`、`:141` |

**结论**：MD 的顶栏/播放条**已经有一套很像"磨砂 + 羽化"的实现**（甚至比 LiziAir 更"重"：两层、最大 90px blur）。用户觉得"不符预期"的原因大概率是：

1. MD 的两层都用 `mask-image` 做 alpha 渐变 —— 而 `mask` 的 alpha 是「模糊结果 vs 原图」的**混合比例**，`alpha=0` 处**完全不糊**，观感更像"渐隐的透明带"而不是"玻璃"（这条 `MusicBar/index.scss:39-41` 自己的注释就写了）；
2. **没有滚动态**：顶栏永远一样，没有 LiziAir 那种「滚起来才浮起 + 下沿 28px 暗部」；
3. 90px 的 blur 在滚动时是每帧重新采样整条内容 —— 这是 MD 里最贵的一处合成，也是"糊成一团"的来源（LiziAir 只有 7px + 1.4 饱和）。

---

## B.3 移植建议

### B.3.1 顶栏：换成「1 层折射 + 滚动态」的结构

**目标数值表（Chromium 安全版）**

| 属性 | 现值（MD） | 建议值 |
| --- | --- | --- |
| 基础模糊 | `blur(18px) saturate(1.08) brightness(1.04)` | **`blur(12px) saturate(1.4)`**（LiziAir 的兜底值；`saturate 1.4` 是玻璃"不发灰"的关键） |
| 加重层 | `blur(90px)`（18×5） | **删掉**（LiziAir 没有第二层；它是大面积重合成的元凶） |
| 羽化 | 两层 `mask-image`（28% / 56%） | **保留一层羽化即可**，`--skinHeaderFeather` 从 28% 降到 **18%**（羽化太深会显"透明带"） |
| 底色 | 无（透明） | 「滚动前：`transparent`」→「滚动后：+1px 下边线 + 投影」（见下） |
| 内高光 | 无 | 加 `.lg-surface` 那两圈 inset 白（`0 0 2px 1px rgba(255,255,255,.55)` + `0 0 10px 4px rgba(255,255,255,.22)`）——**这是"玻璃边缘"的存在感，MD 现在完全没有** |
| 滚动态 | 无 | `.is-stuck`：`border-bottom:1px solid rgba(21,20,15,.05)` + `box-shadow: 0 14px 30px -20px rgba(17,17,26,.6)` |
| 下沿暗部 | 无 | `::after` 28px 渐变 `rgba(17,17,26,.11) → .055 → 0` |

**代码骨架**（改 `Header/index.scss` + `Header/index.tsx`）：

```scss
.header-container {
  &::before {
    backdrop-filter: blur(12px) saturate(1.4);
    -webkit-mask-image: linear-gradient(to bottom,
      #000 0%, #000 calc(100% - 18%), rgba(0,0,0,0) 100%);
    box-shadow: inset 0 0 2px 1px rgba(255,255,255,.55),
                inset 0 0 10px 4px rgba(255,255,255,.22);
  }
  &.is-stuck {
    border-bottom: 1px solid rgba(21,20,15,.05);
    box-shadow: 0 14px 30px -20px rgba(17,17,26,.6);
  }
  &::after {           /* 下沿 28px 暗部 */
    content:""; position:absolute; left:0; right:0; top:100%; height:28px;
    pointer-events:none; opacity:0;
    transition: opacity .4s cubic-bezier(.32,.72,0,1);
    background: linear-gradient(to bottom, rgba(17,17,26,.11) 0%, rgba(17,17,26,.055) 42%, transparent 100%);
  }
  &.is-stuck::after { opacity: 1; }
}
```

```tsx
// Header/index.tsx —— 滚动状态机（照抄 app.js:14481-14495）
const [stuck, setStuck] = useState(false);
useEffect(() => {
  const el = document.querySelector(".page-container");  // 当前视图的滚动容器
  if (!el) { return; }
  let raf = 0;
  const onScroll = () => {
    if (raf) { return; }
    raf = requestAnimationFrame(() => {
      raf = 0;
      const y = el.scrollTop;
      setStuck((prev) => (prev ? y >= 6 : y > 24));      // 滞回：24 进 / 6 出
    });
  };
  el.addEventListener("scroll", onScroll, { passive: true });
  return () => { el.removeEventListener("scroll", onScroll); cancelAnimationFrame(raf); };
}, []);
```

> 注意：MD 有多条路由，滚动容器是 `.page-container`（`main-page/index.scss:8`）。建议像 LiziAir 那样**在 `main-page` 里统一绑定**（它的 `bindTopbarScroll` 绑了 8 个视图），而不是在 Header 里 `querySelector` 猜。

### B.3.2 播放条 / dock

| 目标 | 建议 |
| --- | --- |
| 顶部过渡带 | 保留 `padding-top: 34px`（这层透明带是"内容从下面穿过"的缓冲，LiziAir 没有等价物但效果一致） |
| 模糊 | **只留一层** `blur(20px) saturate(1.2)`，**删掉 90px 加重层**（`MusicBar/index.scss:66-86`） |
| 底色 | 再叠 `background: rgba(255,255,255,.34)` 之类的半透明纸色 —— 只靠 `mask` 羽化会显得"透明带"，加 alpha 底才像玻璃 |
| 顶线 | 加 `border-top: 1px solid rgba(21,20,15,.07)`（LiziAir `.player` 只有这一条线，非常"系统") |
| 圆角/投影 | **保持 0 / 0**（照 `.player`）。要"悬浮胶囊"就另做，别半吊子 —— LiziAir 的 `.player` 明确写了"不做玻璃" |
| dock 进度 | 若要照 `.dock`，改造点是「`clip-path: inset(0 X% 0 0)` 推进 + 顶部 1px 白 45% 高光 + 2px 发光播放头」。MD 现在是 `.active-bar` 宽度百分比 + `--primaryColor` 单色，观感差距主要来自**渐变带 + 厚度光影** |
| 层级 | `z-index` 别乱提：LiziAir 是 `topbar 60 / player 60 / dock 8`，靠 DOM 顺序和 `isolation` 分区。MD 现在 `header 2000 / bar 4000`，加上 `mask` 的 `z-index:1` 子层，容易出现"模糊层盖住下拉菜单" |

### B.3.3 层级 / 性能清单（照抄 LiziAir 的取舍）

1. **不要在大面积元素上挂 `backdrop-filter`**：`app.css:5321-5325` 的原话 —— `整块浮起面板的模糊在 Electron 透明窗口里每帧都要重合成（大厅那次卡死就是大面积模糊）`。MD 现在的 90px 二层必须删。
2. **拖动/滚动期临时撤模糊**：`app.css:6051-6076` 在拖跑马带和面板退场两段里 `backdrop-filter: none`，理由写得很具体（低成本兜底，观感几乎不变）。
3. **`isolation: isolate`**：LiziAir 所有玻璃容器都加（`.hall-plat` / `.lg-surface` / `.plat-face`），把内部 `z-index:-1` 的装饰层关在自己里。MD 的 `Header` / `MusicBar` 都**没有** `isolation`，建议补。
4. **`translateZ(0)` 只为"进裁剪范围"**：LiziAir 只在 `body` 上用它一次（`app.css:38`），不散落在各玻璃层。MD 没这个需求（主窗口没有圆角裁剪）。
5. **`will-change` 几乎不用**：LiziAir 只在动画中的元素上挂（`clip-path`、拖拽层、跑马 track），玻璃层**没有** `will-change: backdrop-filter`（那会常驻建层）。

---

## B.4 风险

| 风险 | 说明 | 缓解 |
| --- | --- | --- |
| **`backdrop-filter: url(#…)` 在 Chromium 上不可靠** | LiziAir 自己在 `hall/glass-surface.js:42-59` 里对 Chrome **主动关掉**了 SVG 折射；而 `liquid-glass.css:56-63` 写明"`var()` 替换后语法非法 → 声明被判无效并退回 unset，**不会**回退到上一条声明"。⇒ 照抄 `.lg-surface` 的 `--lg-backdrop` 那半条，在 Electron 上可能让顶栏**连基础模糊都没有**。 | MD 只移植**视觉结果**：`blur() + saturate() + inset 白高光 + sheen 描边 + 滚动态`。不要引 `feDisplacementMap`，也不要引 `liquid-glass.js`（它还要 `ResizeObserver` 重建贴图，是额外的运行时成本）。若确实想要"折射"，必须先用 CDP 在 Electron 里读一次 `getComputedStyle(topbar).backdropFilter` 确认能力，再决定。 |
| **羽化 mask 的语义陷阱** | `mask` 的 alpha 是"模糊 vs 原图"的混合比，不是"模糊强度"。深羽化（28%）会让顶栏下半段**完全不糊**，透出清晰的内容 —— 这就是用户感知到的"不像玻璃"。 | 羽化收到 18%，且**底下垫一层半透明纸色**（`rgba(255,255,255,.3~.4)`），让"透明区"也有玻璃质感。 |
| **滚动状态机与路由** | `is-stuck` 依赖"当前视图滚动容器"。MD 有 20+ 路由，有的视图自己滚（`page-container`），有的全屏（Folia / 刷歌直接 return）。 | 在 `main-page` 里按 `useLocation()` 重新绑定，或统一用一个 `useTopbarStuck(containerSelector)` hook；Folia/刷歌不渲染 Header，天然不受影响。 |
| **`-webkit-app-region: drag` 覆盖窗口按钮** | LiziAir 踩过：整条 topbar 设 drag，右上角三键变成标题栏，点击事件数为 0（`win-controls.css:54-58`）。MD 现在是整条 `.header-container` 设 drag（`Header/index.scss:11`），右侧单独 `none`。 | 若 MD 之后要把窗口三键画进顶栏右侧，必须先照 LiziAir 的做法：整条 `no-drag` + 一个 `pointer-events:none` 的 `left→right:138px` 拖拽层。 |
| **透明窗口 + 双 `backdrop-filter` 的合成成本** | MD 主窗口是 `transparent:true`（`window-manager/index.ts:190`）。透明窗口里每一层 backdrop-filter 都要重采样桌面/页面内容。 | 顶栏 1 层 + 播放条 1 层是上限；滚动期间（`is-scrolling`）可临时降级为纯色（照 LiziAir 拖拽期撤模糊的思路）。 |

---

# C. 平台图标资源清单（MD 直接照抄，不要自己画）

**源目录**：`D:\Program Files\LIZI\resources\app\public\assets\platforms\`（8 个文件，共 19,349 字节）

| 文件 | 字节 | MD 平台 key | 方块底色 `--i-bg` | ink 色 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `netease.svg` | 2,272 | `wy` | `#EA3E3C` | `#FFFFFF` | 1024 圆角矩形（rx=184 → 18%）红底 + 白色音符 |
| `qq.svg` | 1,338 | `tx` | `#F8C913` | `#1A1A1A` | 只有一个黄色圆（`#F8C913`）+ 绿色音符（`#02B053`），**没有方底** —— 正好让圆融进方块 |
| `kugou-mark.svg` | 1,450 | `kg`（**首选**） | `#3D8BFA` | `#FFFFFF` | 专为"铺同色底"做的 **mark 版**：只有白圆环（r=291.84 / stroke 30.72）+ 白色 K |
| `kugou.svg` | 1,222 | `kg`（备选） | `#3D8BFA` | `#FFFFFF` | 原始版：蓝方块 + 蓝圆 + 挖空的 K。**放大铺色时方块会露白，别用** |
| `kuwo.svg` | 3,720 | `kw` | `#F4D329` | `#1A1A1A` | 黄底 + 橙（`#FD6000`）+ 青（`#00C9FD`）图形 |
| `qishui.svg` | 7,051 | `qishui` | `#111111` | `#FFFFFF` | 黑底 + 多层绿色渐变（`#BDFD45`→`#24FEC5`），**文件最大，8 组渐变路径** |
| `bodian.svg` | 1,115 | `bodian` | `#04E3B4` | `#062A24` | 自带 `rx=235` 绿底 + 黑立体 b + 白字 |
| `spotify.svg` | 1,181 | `spotify` | `#1ED75F` | `#0D0D0D` | 绿圆 + 近黑（`#191515`）三条波纹 |

**MD 的 8 个平台 key 里有 3 个 LiziAir 没有**：`mg`（咪咕）、`bilibili`、`local`。
处理建议：
- `local` —— 用现有 `SvgAsset` 的 `headphone` / 自绘 `▤` 即可（不是商业平台，不必强求官方 logo）；
- `mg` / `bilibili` —— 要么补两个 SVG（自己去官方素材抽），要么继续用字形 + 品牌色；**别拿别的平台图标顶替**。

**引用方式（LiziAir 原样）**：`<img src="assets/platforms/netease.svg">`，容器 68% 内缩、`object-fit: contain`。

**MD 落地方式（推荐）**：
1. 新建 `mf-desktop/src/assets/icons/platform/`，把上述 SVG **去掉第一行 `<?xml …?>` 与 `<!DOCTYPE svg …>`** 后拷入（其余字节不动）；
2. 直接 `import NeteaseLogo from "@/assets/icons/platform/netease.svg"` —— 走 `webpack.renderer.config.ts:28-44` 的 `@svgr/webpack`，得到 React 组件；
3. 渲染 `<NeteaseLogo width="68%" height="68%" />`（SVG 根上写死的 `width="200" height="200"` 会被 props 覆盖）；
4. **不要**放进 `src/assets/icons/` 根目录 —— 那里的图标受 `SvgAssetIconNames` 联合类型（`components/SvgAsset/index.tsx:3-73`）约束，加一个文件要同步改类型；子目录直接 import 可绕开（`SvgAsset` 的 `require()` 上下文也不会被污染）。

---

# D. 实施清单

> 只列**要改/新建的文件**与估时。合计 **≈ 13.5 人时（1.5 人天）+ 验收 1.5h**。
> 顺序按依赖排：图标 → 筛选器 → 顶栏 → 播放条 → 验收。

## D.1 平台筛选器（约 8.5h）

| # | 动作 | 文件 | 估时 |
| --- | --- | --- | --- |
| 1 | 新建目录并拷入 8 个平台 SVG（去 XML 头），只拷 `netease / qq / kugou-mark / kuwo / qishui / bodian / spotify`（`kugou.svg` 作为备选一起放） | `src/assets/icons/platform/*.svg`（新增） | 0.5h |
| 2 | 新建 `platformLogos.ts`：`key → { logo: ComponentType, bg, ink }`，一张表供筛选器与 `PlatformIcon` 共用（**唯一色值来源**，替换现在的 `PLATFORM_STYLE.color`） | `src/renderer/components/PlatformIcon/platformLogos.ts`（新增） | 1h |
| 3 | 重写筛选器结构：删「全部」砖，改 `<img>`/svgr 图标 + `--i-bg` 同色底 + `border-radius: 28%` + 68% 内缩 | `components/PlatformFilter/index.tsx`、`index.scss` | 2h |
| 4 | 新增 Dock 放大 hook（rAF + cos² + 弹簧 + 让位，含 `prefers-reduced-motion`），并挂到 `.platform-filter` 容器 | `components/PlatformFilter/useDockMagnify.ts`（新增） | 2.5h |
| 5 | 移除 `all` 的状态侧：`normalizeAccountCardPlatform` 不再回 `"all"`、`syncPlatforms` 回落到 `list[0]`、初始 state 延后落位、localStorage 加 v2 key 迁移 | `core/home-feed/account-cards.ts`（`:87-90`、`:455-460`、`:1030-1033`、`:1066-1077`、`:479-500`） | 1.5h |
| 6 | 更新受影响单测（筛选器快照/断言、`account-cards` 的 `all` 用例、`PlatformIcon` 色值断言） | `src/renderer/**/__tests__/*platform*`、`*account-cards*` | 1h |

## D.2 顶栏玻璃（约 2h）

| # | 动作 | 文件 | 估时 |
| --- | --- | --- | --- |
| 7 | 顶栏玻璃改 1 层：`blur(12px) saturate(1.4)` + inset 白双环 + 羽化 28%→18%；删 `::after` 的 90px 加重层 | `components/Header/index.scss` | 1h |
| 8 | 加滚动态 `.is-stuck`（1px 下边线 + 投影）与下沿 28px 渐变暗部；`main-page` 统一绑定滚动状态机（滞回 24/6 + rAF 节流） | `Header/index.scss`、`Header/index.tsx`、`pages/main-page/index.tsx` | 1h |
| 9 | 补 `isolation: isolate`，把 `--skinHeaderFeather` 默认值从 28% 降到 18% | `Header/index.scss`、`core/theme/index.ts:356` 附近 | 0.25h |

## D.3 播放条 / dock（约 1.5h）

| # | 动作 | 文件 | 估时 |
| --- | --- | --- | --- |
| 10 | 播放条删掉 90px 加重层，留 `blur(20px) saturate(1.2)` + 半透明纸色底 + 1px 顶线；补 `isolation` | `components/MusicBar/index.scss` | 1h |
| 11 | （可选，与用户确认后再做）进度条改 `.dock` 形态：渐变带 + `clip-path` 推进 + 顶部 1px 高光 + 2px 发光播放头 | `MusicBar/index.scss`、`widgets/Slider/index.tsx` | 0.5h |

## D.4 门禁与验收（约 1.5h）

| # | 动作 | 命令 / 依据 | 估时 |
| --- | --- | --- | --- |
| 12 | 类型门禁 | `cd mf-desktop && npx --no-install tsc --noEmit -p tsconfig.json`（基线 exit 0） | 0.25h |
| 13 | 单测门禁 | `node scripts/run-tests.mjs`（基线 **1644 条 / 0 fail**） | 0.5h |
| 14 | 真机肉眼验收 | ① 筛选器只有平台、没有「全部」；② 鼠标横扫过去图标逐个鼓起来、**邻居真的被挤开**；③ 空白/未登录平台不再出现；④ 顶栏滚动 24px 后浮起 + 下沿有暗部；⑤ 播放条背景是模糊的内容而不是"透明带"；⑥ 滚动时 DevTools Performance 无长任务 | 0.75h |

---

# E. 需要用户拍板的 3 个决策

1. **删「全部」后，三家混排还有没有出口？**
   删掉那块砖之后，`platform === "all"` 的轮转合并（wy4/tx3/kg3）就没有 UI 入口了。三个选项：
   (a) 彻底不要混排（首页永远单平台）；
   (b) 保留混排但换入口（如标题旁「综合」文字按钮，不是图标砖）；
   (c) 混排只在未筛选时默认展示一次，一旦选了平台就回不去。
   → **这是产品决策，不是技术决策**。上一轮刚修好的「全是网易云的」正是靠混排。

2. **未登录平台要不要显示成灰块（LiziAir 的做法）？**
   MD 现在的规则是「只渲染已登录」（`AccountCards/index.tsx:188-190` 注释：未登录点了只会看到空白）。LiziAir 是**全部列出 + `.is-off` 灰 + 点击跳登录**。
   → 若采 LiziAir，则「一家都没登录」时会出现一排灰块（这时四区本来在显示登录引导），观感需确认。

3. **播放条要不要做成 `.dock` 那种「色带 + 发光播放头」？**
   这是视觉升级（不是玻璃），改动在 `widgets/Slider`，与本次"玻璃"任务可分开验收。若只想解决"玻璃不像"，可以先跳过 D.3 第 11 项。

---

## 附：本报告引用的文件索引

**LiziAir**（`D:\Program Files\LIZI\resources\app\`）
- `public/index.html:85`（topbar 挂 `.lg-surface` + `data-liquid-glass`）
- `public/tokens.css:81-93`（`--ease-out` / `--topbar-h:64` / `--player-h:92`）
- `public/app.css:156-179, 261-270`（顶栏 + is-stuck + 下沿暗部）
- `public/app.css:2018-2029`（`.player` 播放条）
- `public/app.css:3335-3407`（`.dock`）
- `public/app.css:5958-6086, 6093-6113`（平台面板 + 长条）
- `public/app.css:6282-6299`（`.pstrip__icons` / `.pstrip__i`）
- `public/app.css:6694-6784`（3D 翻面 + 平台底色三层渐变）
- `public/app.css:5318-5325`（大面积模糊的性能取舍）
- `public/assets/liquid-glass.css` / `liquid-glass.js`（折射玻璃实现）
- `public/hall/dock.js`（Dock 放大）
- `public/hall/glass-surface.js:1-59`（Chromium 上关掉 SVG 折射的决策）
- `public/win-controls.css:52-92`（app-region 的坑）
- `desktop/main.js:221-225`（透明窗口）
- `public/assets/platforms/*.svg`（8 个平台图标）

**MeloDock**（`D:\AI\Code\music-free\mf-desktop\`）
- `src/renderer/components/PlatformFilter/index.tsx` / `index.scss`
- `src/renderer/components/PlatformIcon/index.tsx` / `index.scss`
- `src/renderer/components/Header/index.tsx` / `index.scss`
- `src/renderer/components/MusicBar/index.scss`
- `src/renderer/components/SvgAsset/index.tsx:3-73`（图标联合类型）
- `src/renderer/core/home-feed/account-cards.ts:87-107, 455-500, 1030-1100`
- `src/renderer/pages/main-page/index.tsx:62-67, 141` / `index.scss:31-36`
- `src/renderer/pages/main-page/views/home-view/components/AccountCards/index.tsx:191-193`
- `src/renderer/pages/main-page/views/account-albums-view/index.tsx:259`
- `src/main/window-manager/index.ts:190-209`
- `config/webpack.renderer.config.ts:20-44`（svg → svgr）