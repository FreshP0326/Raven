# Raven「添加站点与账号配置」三版选稿、批判评审与优化设计规范

> 目标画布：`900×720 CSS px`（兼容 `360px` 窄屏两级切换）  
> 产物目录：`C:/Users/Black201/Documents/New project 6/docs/neon-site-accounts-1225/`  
> 唯一选定底稿：**方案 B（左选站点 · 右侧边看边填）**，严格沿方案 B 的左右主从结构优化，不另起第四方向。

---

## 1. 三版原稿（A / B / C）逐张实看观察与统一标准选稿

### 1.1 逐张渲染图实看观察（基于高分辨率读图）
- **`initial-A.png`（A 双列目录 · 就地展开教程）**  
  【观察】顶栏与下划线分类条下方是 6 行 × 2 列 12 站卡片，每张卡片右侧并排挤着一个书本图标按钮和薄荷绿 `✓ 已添加` / `+ 添加` 按钮；最底部的 `Pixiv · 配置教程` 仅展示 3 行文字和右下角 `去配置 ›` 按钮，**弹窗内完全没有输入框与验证控件**，前四站全部显示相同的薄荷绿 `✓ 已添加`；同时 Gelbooru 的蓝色 `G` 图标明显发糊。
- **`initial-B.png`（B 左选站点 · 右侧边看边填）**  
  【观察】顶栏与分类条下方直接分为左列 12 站列表与右列 `Danbooru · 配置教程` 工作区，右侧自上而下连续承接 `01 / 02 / 03` 编号步骤、`用户名` 与 `API Key` 两个实填输入框、左下角 `已添加 · 未配置` 与右下角薄荷绿 `保存并验证`，**是三版中唯一在一屏内走完“选站 → 看教程 → 填凭据 → 保存并验证”全链路的方案**；但其左侧列表隐藏了所有副标题与添加/配置/验证状态，仅剩图标与站名，且 Danbooru/Gelbooru 图标有低清缩放模糊感。
- **`initial-C.png`（C 账号列表 · 分步配置）**  
  【观察】左侧标题 `站点与账号` 下方附带灰字说明“选择右侧的配置教程，随时重新查看。”且仅列出已添加的 4 个站点（每行右侧放 `配置教程` 按钮），**完全没有搜索框、分类栏、未添加的 8 个站点及 `+ 添加` 入口**；右侧 `配置账号` 用 `01 准备凭据 / 02 填写 / 03 验证` 三个互斥 Tab 切分流程，导致点击 `下一步 ›` 进入填写时教程步骤直接消失。

### 1.2 统一五维标准对比与选稿结论

| 评估标准 | 方案 A（双列 + 底部教程） | 方案 B（左选 + 右侧边看边填） | 方案 C（账号行 + 分步 Tab） |
| --- | --- | --- | --- |
| **1. 主任务闭环效率**（查找 → 添加 → 看教程 → 配置 → 验证） | 差：看教程与填凭据割裂在两个界面，需点 `去配置 ›` 跳离 | **优**：单视口内完整闭环，无往返跳转 | 差：缺失添加站点主入口，且分步 Tab 割裂看与填 |
| **2. 信息层级与扫描性** | 良：12 站 2×6 一屏可见，但底部教程距顶部选中卡片跨度 > 400px | **良（易修正）**：左右视动线短，仅需在左栏补齐状态与定位 | 中：仅展示已添加 4 站，无目录全局视角 |
| **3. 防错、状态语义与恢复** | 差：书本按钮与整卡重复且紧邻 `+ 添加` 易误触；绿 `✓ 已添加` 掩盖未配置/未验证 | **良（易修正）**：边看边填天然防错，补齐左栏四态与草稿缓存即可完善 | 差：切到 `02 填写` 后防错提醒消失，易填错字段 |
| **4. 12 站差异化与多实例承载** | 差：底部区域窄矮，难以承载 Pixiv 分用途块与多实例切换 | **优**：右侧独立工作区天然适合按站点切换 4 类专属模板 | 中：受限于固定三步 Tab，难以表达公开下载优先站与多实例 |
| **5. 键盘导航与 360px 窄屏扩展** | 中：卡片多热区导致 Tab 冗余 | **优（规范重排后）**：桌面拓宽至 900px，360px 切两级单列视图 | 中：无法独立承担移动端添加站点流程 |

### 1.3 唯一选稿决定与落选说明
- **唯一胜出稿：方案 B（左选站点 · 右侧边看边填）**。  
  原因：只有方案 B 在不增加跳转成本的前提下同时满足“搜索/分类选站”与“边看教程边填凭据并验证”两条核心任务线，且在目标画布 `900×720 CSS px` 下，方案 B 的左右主从结构具备最清晰的扩展空间，只需在原结构内补强左侧状态可见性、右侧 4 类站点差异化模板、多实例管理和 360px 两级切换，即可一次性解决全部痛点。
- **方案 A 落选原因**：把教程塞在 6 行双列网格底部，既让“选站→看教程”跨度过长，又被迫把“填凭据”踢出弹窗造成双界面往返；卡片内“整卡 + 书本按钮 + 添加按钮”三热区重叠且容易误触。
- **方案 C 落选原因**：本质是“已添加账号分步编辑页”而非“添加站点弹窗”，缺少搜索、分类与 8 个未添加站点；且把“准备凭据”和“填写”拆成互斥步骤 Tab，填字段时看不到刚才的教程提示，直接拉高填错率。（仅吸收其**“账号设置主列表每行提供配置教程回看入口”**的联动入口能力，点击后直接打开优化后的方案 B 工作台并定位到该站点。）

---

## 2. 沿方案 B 结构的独立批判评审与逐项修正（按影响排序）

基线参照：原弹窗截图（580×720）、`initial-B.png`、现网代码（[SiteAccountsSettingsPanel.tsx](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/SiteAccountsSettingsPanel.tsx)、[site-accounts.css](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/site-accounts.css)、[tokens.css](file:///C:/Users/Black201/Documents/New%20project%206/src/client/styles/tokens.css)）及 [site-account-options.html](file:///C:/Users/Black201/Documents/New%20project%206/docs/site-account-options.html)。以下严格区分**【观察】**与**【推测】**。

### P0-1：方案 B 左侧隐藏了全部状态与定位，且前四站混同“已添加 / 已配置 / 已验证”
- **位置**：`initial-B.png` 左侧站点列表（`.split article :is(small,button){display:none}`）及右侧底栏 `已添加 · 未配置`；原图前四站绿色 `✓ 已添加` 按钮。
- **障碍**：
  - 【观察】`initial-B.png` 左侧 12 行仅显示图标与站名，无法看出哪 4 站已添加、哪站已配置或已验证；且右侧底部文案写死 `i<4 ? '已添加 · 未配置' : '尚未添加'`，没有区分“已配置未验证 / 已验证 / 部分配置”。
  - 【观察】原应用现网代码中，点击非多实例的已添加按钮为 `undefined` 空操作，无法从目录进入再配置。
- **后果**：
  - 【推测】用户打开弹窗后无法快速盘点未配置或验证失败的站点，不得不逐一点选排查；或误把“已添加”当成“已可用”直接离开导致下载/同步失败。
- **修正**：
  - 在方案 B 拓宽后的左侧选站区恢复每站定位短语与低噪声 **6px 状态圆点 + 精确状态短语**（`已验证` `#6ee7b7`、`部分配置` / `已配置 · 未验证` `#f0c15d`、`已添加 · 未配置` `#89898f`、`多实例` / `未添加` / `公开下载`），右侧给出动作提示（`配置中` / `重新配置` / `去验证` / `去配置` / `+ 添加`），已添加站点一律可直接再配置。

### P0-2：360px 窄屏沿用方案 B 33%/67% 强行双栏会彻底挤死，且缺少多实例管理机制
- **位置**：`site-account-options.html` 方案 B `@media(max-width:570px){.split{grid-template-columns:33% 1fr}}`；Misskey / Mastodon 表单数据定义。
- **障碍**：
  - 【观察】在 360px 宽屏下，方案 B 左侧压缩成约 105px 的窄缝，站点名易换行截断，右侧输入区不足 200px。
  - 【观察】`site-registry.ts` 中 Misskey 与 Mastodon 为 `multiInstance: true`，现网具备常用实例 chips 与多实例并行能力，但初案 B 仅把 `实例域名|访问令牌` 当作普通单组字段，缺失常用实例快捷填入与“已添加实例切换 / 继续新增实例”。
- **后果**：
  - 【推测】360px 移动端无法正常粘贴核对长令牌；联邦用户无法在同一平台维护多个实例。
- **修正**：
  - 桌面端依托 `900×720 CSS px` 拓宽方案 B（左选站区 `492px` 采用 2×6 紧凑网格使 12 站连同状态一屏全显，右工作台 `408px` 专用于教程与表单）；`≤ 720px`（含 `360px`）自动切为**单列两级视图**（目录页 → 选中推入工作台，顶栏带 `← 返回站点列表`）。
  - 在右侧工作台为 Misskey / Mastodon 提供专属多实例切换条 + 域名校验输入 + 常用实例一键填入 + 访问令牌。

### P1-1：右侧表单模板一刀切，未落实 Pixiv 按用途分块与其他 5 站公开下载验证优先
- **位置**：`initial-B.png` 右侧 `.fields` 通用渲染逻辑与底部单一 `保存并验证` 按钮。
- **障碍**：
  - 【观察】初案 B 将 12 站全部套用同一种输入框堆叠模板：Pixiv 未把 `PHPSESSID（在线浏览与收藏）` 与 `refresh-token（后台画师同步）` 拆成带独立状态和清除入口的两个用途区块；Bilibili 等 5 站把 `Cookie 文件内容` 放在第一位而非优先“公开作品链接下载验证”；X / Twitter 与前 3 站的验证能力差异未被诚实表达。
- **后果**：
  - 【推测】Pixiv 用户误以为两项必填而被 `refresh-token` 劝退；公开下载站用户误以为必须提供 Cookie 才能使用。
- **修正**：
  - 保持方案 B 右侧“上教程、下表单、底操作”的固定骨架不变，按站点能力细化为 4 套精准内部模板（详见第 4 节），并拆出独立次按钮 `仅验证连接`（或 `测试公开下载`）。

### P1-2：方案 B 左侧键盘无障碍断链，且部分站点位图图标模糊、对比度失衡
- **位置**：`initial-B.png` 左侧 `<article>` 列表与 `Danbooru / Gelbooru / X / Behance` 图标；全局按钮焦点样式。
- **障碍**：
  - 【观察】方案 B 隐藏 `<article>` 内部按钮后，站点项本身无 `tabindex`、无 `role`、无 `aria-selected`，键盘 Tab 完全无法触达任何站点；所有按钮缺少 `:focus-visible` 焦点环，且右上角关闭按钮在初案中被设为 `disabled`。
  - 【观察】`initial-B.png` 中 Gelbooru（16×16 放大）明显模糊，Danbooru 为低清位图，暗色底上各品牌尺寸与明度重心不一致。
- **后果**：
  - 【推测】纯键盘操作在方案 B 中完全中断；高 DPI 屏下锯齿图标拉低整体质感。
- **修正**：
  - 全部 12 站替换为统一 `30×30px`（右侧顶头 `32×32px`）矢量 SVG 品牌图标盒（底色 `#16161c`，`1px solid rgba(255,255,255,0.10)`，X 反白、Behance/Gelbooru 提亮，Danbooru 使用清晰矢量纸箱徽标）。
  - 左侧选站区实施 `role="listbox"` + `role="option"` + Roving Tabindex（方向键导航，Enter 进入右侧表单），全控件统一 `2px solid #6ee7b7` + `2px offset` 的 `:focus-visible`。

### P2-1：跨站切换草稿丢失、缺少脱敏留空与失败恢复闭环
- **位置**：`site-account-options.html` 方案 B 选站回调 `show(i)` 与假输入框 `.field`。
- **障碍**：
  - 【观察】点击左侧另一站点直接覆盖右侧 DOM，未保存输入瞬间清空；未表现已保存凭据的“留空保留”脱敏占位与二次确认清除；缺少验证失败后的错误定位与重试。
- **后果**：
  - 【推测】用户在填写长令牌时误点其他站点导致前功尽弃。
- **修正**：
  - 按 `siteId` 缓存会话草稿并在左栏标记 `未保存`；关闭弹窗时若有草稿唤出内联确认条；验证失败保留用户输入并显示原因、排查建议与 `重试验证`。

### P2-2：色板轻微漂移、顶栏与分类条随内容滚出
- **位置**：初案 CSS（`#17171b` / `#303035` / `#60edc5`）与原弹窗 `.site-catalog-modal { overflow: auto }`。
- **障碍**：
  - 【观察】色板与 `tokens.css`（`#000` / `#0e0e11` / `#16161b` / `#6ee7b7`）存在偏差；整窗滚动导致搜索框与关闭按钮滚出视口。
- **修正**：
  - 严格对齐 `tokens.css` 纯黑薄边薄荷绿体系；锁定顶栏、分类栏与右侧底部操作栏，左右主体独立滚动；保持方案 B 扁平下划线分类 Tab，彻底摒弃圆角胶囊。

### 保留的方案 B 核心优点
1. **左选右填、边看边填的单视口闭环**：始终在同一模态内完成选站、读教程、填字段与验证。
2. **扁平下划线分类栏与 `01 / 02 / 03` 薄荷绿序号教程**：克制、高密度、无装饰胶囊、无标题上方灰副标题、无英文长破折号。
3. **安全克制的教程边界**：不展示真实凭据、不教授违规提取凭据操作。

---

## 3. 目标视口（900×720 CSS px）像素级实施规范

### 3.1 色彩与表面层级（对齐 `src/client/styles/tokens.css`）

| 角色 | Token / 色值 | 使用场景 |
| --- | --- | --- |
| 模态与左栏主背景 | `#000000` (`--bg`) | 顶栏、左选站区背景、画布基底 |
| 右侧工作台表面 | `#0c0c0f` | 右侧教程与配置工作台主底面 |
| 左侧站点条目标面 | `#0c0c0f` / Hover `#141419` | 12 站条目默认与悬停底色 |
| 选中站点薄荷底 | `#0b1915`（`rgba(110,231,183,0.08)` over `#000`） | 当前选中站点条目底色 |
| 输入框 / 状态汇总底 | `#050507` / `#07070a` | 凭据输入框、验证汇总条 |
| 吸底操作栏底面 | `#08080b` | 右侧固定 footer |
| Logo 统一底板 | `#16161c` | 12 站矢量品牌 Logo 容器 |
| 薄边线 / 内部分割线 | `1px solid #242429` / `1px solid #222227` | 顶栏底边、中缝分割线、条目边框、表单分组线 |
| 主文 / 次文 / 弱文 | `#FFFFFF` / `#a3a3a3` / `#89898f` | 标题站点名 / 标签次操作 / 定位占位时间戳 |
| 薄荷绿主强调 | `#6ee7b7`（主按钮文字 `#052e23`） | 激活分类底线、选中边框、步骤号、已验证点、聚焦框、主 CTA |
| 琥珀警告 / 失败红 | `#f0c15d` / `#ffc1ba`（边框 `rgba(255,143,132,0.32)`） | 部分配置与未验证状态 / 校验失败与清除确认 |

> **严格禁项**：禁止圆角胶囊（`border-radius: 999px` 分类或状态徽章）、禁止章节上方灰色 kicker 副标题、禁止英文长破折号 `—`（统一使用 `·` 或中文冒号 `：`）、禁止持续循环动画（过渡统一 `140ms cubic-bezier(0.16, 1, 0.3, 1)`，遵循 `prefers-reduced-motion`）。

### 3.2 区域尺寸、对齐与间距（`900 × 720 CSS px`）

```text
总容器：900 × 720px，box-sizing: border-box，overflow: hidden，border: 1px solid #242429，border-radius: 12px
├─ 顶栏 Header：900 × 56px（固定），padding: 0 20px，flex-center，gap: 16px，border-bottom: 1px solid #242429
│  ├─ 左侧标题组：gap 10px，「添加站点」16px/600/#FFFFFF + 「已添加 4 / 12」12px/400/#89898f（tabular-nums）
│  ├─ 中右搜索框：margin-left: auto，width: 340px，height: 34px，padding: 0 10px，radius: 6px，bg #0a0a0d，border 1px solid #2c2c32（focus #6ee7b7）
│  │  └─ Search 14px (#89898f) + input 13px/400 (#fff, placeholder #89898f) + 清空按钮（有输入时）
│  └─ 右侧关闭「×」：32 × 32px，radius: 6px，16px (#a3a3a3)，hover bg #1c1c22 / #fff
│
└─ 方案 B 左右主从 Body：900 × 664px，display: grid，grid-template-columns: 492px 408px
   ├─ 左栏选站区（492 × 664px，bg #000000，border-right: 1px solid #242429，flex-column）
   │  ├─ 分类 Tab 栏：492 × 42px（固定），padding: 0 20px，gap: 18px，border-bottom: 1px solid #1f1f24
   │  │  └─ 5 项扁平下划线 Tab（「全部」「二次元图库」「社交与联邦」「设计作品集」「国内平台」）：
   │  │     13px/500/#a3a3a3；激活态 600/#6ee7b7 + 2px solid #6ee7b7 底线
   │  └─ 12 站紧凑网格：flex: 1（622px），overflow-y: auto，padding: 16px 20px，
   │     grid-template-columns: repeat(2, 220px)，gap: 10px 12px，align-content: start（6 行总高 550px，一屏全显无需滚动）
   │     └─ 单项 Tile：220 × 76px，padding: 10px 11px，radius: 8px，bg #0c0c0f，border 1px solid #242429（选中态 #6ee7b7 + bg #0b1915）
   │        ├─ 上行（32px）：30×30px 品牌 Logo 盒（radius 7px，bg #16161c）+ 9px gap + 站点名（13.5px/600/#fff）与定位（11px/400/#89898f）
   │        └─ 下行（margin-top 8px，18px）：左 6×6px 状态圆点 + 11.5px/500 状态短语；右 11.5px/500 动作提示（配置中/重新配置/去验证/去配置/+ 添加）
   │
   └─ 右栏教程与配置工作台（408 × 664px，bg #0c0c0f，flex-column）
      ├─ 顶头（64px，固定）：padding: 14px 20px，border-bottom: 1px solid #222227，flex-between
      │  ├─ 左：32×32px 品牌 Logo 盒 + 站点名 16px/600/#fff + 状态行 12px/400/#a3a3a3
      │  └─ 右：13px ShieldCheck (#6ee7b7) + 「DPAPI 本地加密」11.5px/400/#89898f
      ├─ 滚动内容区（flex: 1，542px，overflow-y: auto，padding: 16px 20px，gap: 16px）
      │  ├─ 配置教程区（无外框装饰）：标题「配置教程」13px/600/#fff + 右侧「收起 ⌃ / 展开 ⌄」12px/#89898f；
      │  │  三步编号 `01`/`02`/`03`（12px/600 monospace #6ee7b7）+ 正文 12.5px/400/#d4d4d8，line-height 1.55，行距 8px
      │  ├─ 1px 分割线（#222227）
      │  ├─ 站点专属配置表单：分组头 12.5px/600/#fff + 右侧状态点与短语；字段标签 12px/500/#a3a3a3；
      │  │  输入框 height 36px，bg #050507，border 1px solid #2a2a30（focus #6ee7b7），radius 6px，padding 0 10px，12.5px/#fff（placeholder #71717a），内嵌「清除」或显隐眼标；帮助文案 11.5px/#89898f
      │  └─ 验证状态汇总条：bg #07070a，border 1px solid #222227，radius 6px，padding 10px 12px，行距 6px，12px（tabular-nums）
      └─ 吸底操作栏（58px，固定）：padding: 12px 20px，bg #08080b，border-top: 1px solid #222227，flex-between
         ├─ 左侧次按钮：height 34px，padding 0 12px，radius 6px，border 1px solid #303038，12.5px/500/#e4e4e7
         └─ 右侧主按钮：height 34px，padding 0 16px，radius 6px，bg #6ee7b7，color #052e23，12.5px/600
```

### 3.3 12 站品牌 Logo 矢量规范（全面替换原字母占位）
全部 12 站采用内置矢量 SVG（`SiteBrandIcon`），置入 `30×30px` 暗底容器（`#16161c`，`1px solid rgba(255,255,255,0.10)`，圆角 `7px`），图标主体 `18–20px`：
1. **Pixiv**：蓝色圆润 `p` 字标（`#0096FA`）
2. **Danbooru**：官方棕色立体纸箱矢量徽标（`#B88B5A` / `#8C6239`，确保与现网及原图心智一致，不拉伸 16px 位图）
3. **Gelbooru**：提亮蓝色矢量 `G` 徽标（`#3B8DFF`，消除原图模糊）
4. **X / Twitter**：官方双线几何 `X`，暗色反白 `#FFFFFF`（浅色 `#111111`）
5. **Misskey**：标志性绿色 `Mi` 矢量标（`#96D04A`）
6. **Mastodon**：紫色长毛象气泡剪影（`#6364FF` + 内部白轮廓）
7. **Bluesky**：天蓝色蝴蝶矢量标（`#1185FE`）
8. **Bilibili**：粉色小电视轮廓（`#FB7299`）
9. **Behance**：提亮蓝色 `Bē` 品牌字标（`#3B82F6`）
10. **ArtStation**：青蓝色三角形棱镜 `A`（`#13AFF0`）
11. **Instagram**：品牌相机矢量轮廓（暗色下可用简洁高对比白线或柔和品红 `#E4405F`，无发光滤镜）
12. **Pinterest**：红色圆形 `P` 标识（`#E60023` + 白色 `P`）

---

## 4. 12 站点差异化右侧模板与安全教程矩阵

安全底线：**全站教程与示例仅说明用途、官方入口名称与验证规则，绝不展示真实凭据、仿真密钥或浏览器提取凭据操作。**

1. **Pixiv（分用途双字段模板）**：
   - 独立追踪 `PHPSESSID`（在线浏览与收藏）与 `refresh-token`（后台画师同步），允许仅填一项；已保存项展示占位 `已保存 · 留空保留现有会话` 及独立 `清除` 按钮；底部汇总条分两行展示 `浏览与收藏` 与 `后台画师同步` 状态；底栏左 `仅验证连接`、右 `保存并验证`。
2. **Danbooru（标准双字段）**：
   - `用户名`（提示“勿填邮箱”）+ `API Key`（掩码输入）。教程指向个人资料 `API Keys` 创建只读密钥，保存后验证连接。
3. **Gelbooru（数字 ID + API Key）**：
   - `用户 ID（数字）`（`inputMode="numeric"`，拦截非数字）+ `API Key`（提醒“勿粘贴整段链接”）。教程指向 `My Account → Options → API Access`。
4. **X / Twitter（同会话双字段）**：
   - `auth_token` + `ct0`（双掩码字段，标注“需来自同一登录会话，仅本机加密保存，勿分享”）。底栏如实对应现网能力：左 `清除凭据`（已配置时）、右 `保存会话`。
5. **Misskey / Mastodon（联邦多实例模板）**：
   - 教程下方提供**已添加实例切换条**（如 `misskey.io · 已配置` / `+ 新增实例`，平底轻边框无胶囊）+ `实例域名` 输入（自动剥离协议与尾斜杠，下方提供常用实例一键填入：`misskey.io` / `nijimiss.moe` / `misskey.design` 或 `mastodon.social` / `pawoo.net` / `mstdn.jp`）+ `访问令牌（可选）`（Misskey 指向 `设置 → API`，Mastodon 指向 `偏好设置 → 开发`）。底栏左 `测试公开下载`、右 `添加实例并保存` / `保存实例配置`。
6. **Bluesky（用户名模板）**：
   - `用户名`（占位 `例如 name.bsky.social`，说明“不填显示昵称或密码”）。底栏左 `测试公开下载`、右 `添加并保存` / `保存用户名`。
7. **Bilibili / Behance / ArtStation / Instagram / Pinterest（公开下载验证优先模板）**：
   - **主操作区**：`公开作品链接` 输入框（按站提示动态/项目/作品/帖子/Pin 链接）+ 按钮 `验证公开下载`。
   - **次操作区（默认折叠）**：`需登录内容？查看可选 Cookie 配置示意 ⌄`，展开后提示“当前适配器按 Cookie 文件读取，请勿填写账号密码；凭据保存成功不代表下载必然可用”。

---

## 5. 主账号设置页回看教程入口（保留方案 C 核心联动）

在 [SiteAccountsSettingsPanel.tsx](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/SiteAccountsSettingsPanel.tsx) 中同步落地：
- 将每行 `.site-monogram` 字母块替换为统一 `SiteBrandIcon`（`28×28px`）。
- 去掉圆角胶囊 `.site-identity-pill`，改为与方案 B 一致的 `6px` 状态圆点 + 精确状态短语（区分已添加未配置 / 部分配置 / 已配置未验证 / 已验证）。
- 在每行右侧 `配置 / 更新` 旁增加轻量化 `配置教程` 入口，点击直接打开优化后的方案 B 工作台并自动选中该站点且展开教程，保证用户任何时候都能零门槛回看。

---

## 6. 交互反馈、异常恢复、防误触与键盘焦点顺序

- **状态反馈**：保存/验证期间主按钮切换为 `保存并验证中…` 并设置 `aria-busy="true"`（无持续动画）；成功后状态汇总条与左侧对应条目同步刷新；失败时**保留全部已填内容**，在汇总条以暗红细边展示具体原因与可点击排查建议，主按钮变为 `重试验证`。
- **草稿防丢与清除保护**：弹窗会话内按 `siteId` 缓存未提交草稿，切换站点不丢失并在左栏标记 `未保存`；点击 `×` / 遮罩 / `Esc` 且存在草稿时，在 footer 上方展开内联确认条 `[继续编辑] [放弃并关闭]`（不弹浏览器原生 `confirm`）；字段内 `清除` 需 3 秒内二次点击 `确认清除?`。
- **焦点顺序与快捷键**：
  - 打开模态默认聚焦搜索框（若从账号设置行“配置教程”进入则聚焦右侧首个目标输入框），模态内实施 Focus Trap。
  - Tab 顺序：`搜索框` → `关闭 ×` → `分类 Tab（←/→）` → `左栏 12 站网格（Roving Tabindex，↑↓←→ 切换，Enter 进入右侧）` → `收起/展开教程` → `右侧表单与清除/显隐` → `Footer 次按钮` → `Footer 主按钮`。
  - `Esc` 逐级退回（清搜索 → 窄屏返目录 → 关闭/草稿确认）；`Ctrl+Enter` 触发主保存操作；全控件统一 `2px solid #6ee7b7` + `2px offset` 的 `:focus-visible`。

---

## 7. 360px 窄屏响应式重排规范

- **`721px – 940px`**：保持方案 B 左右双栏，模态宽 `calc(100vw - 32px)`，左栏 `< 410px` 时自动降为单列完整卡片（保留 Logo、定位与状态）。
- **`≤ 720px`（含 `360px` 目标窄屏）**：切换为全屏 `100vw × 100dvh` **单列两级视图**（彻底消除初案 B 的 33% 狭缝）：
  1. **目录视图**：两行顶栏（第 1 行 `添加站点 · 4/12` + 44px `×`；第 2 行全宽 36px 搜索框）→ 横向可滚单行下划线分类条 → 单列全宽卡片（`336px` 宽、最小高度 `68px`，完整展示 Logo、名称、定位、状态与右侧动作）。
  2. **详情配置视图**：点击站点推入，顶栏左为 `← 返回列表`（44px 触控区）+ 站点 Logo 与名称 + 右 `×`；正文按教程（可折叠）→ 40px 触控高度全宽表单 → 验证汇总条排列；吸底双按钮最小高 `40px` 并适配底部安全区。

---

## 8. 视觉锚点与开发验收标准

### 视觉锚点
1. **12 站全品牌 Logo**：2×6 网格彻底消除 `P/D/G/X/M/B/Be/A/I` 字母占位。
2. **前四站四态一眼可辨**：Pixiv（`部分配置` 琥珀点 + 薄荷绿选中框）、Danbooru（`已验证` 薄荷绿点）、Gelbooru（`已配置 · 未验证` 琥珀点）、X / Twitter（`已添加 · 未配置` 灰点）。
3. **方案 B 右侧同屏边看边填**：Pixiv 工作台上方 `01/02/03` 编号教程（带 `收起`）+ 下方 `在线浏览与收藏 (PHPSESSID)` 与 `后台画师同步 (refresh-token)` 独立用途块 + 汇总条 + 吸底双按钮。
4. **纯黑高密度薄边美学**：`#000` 基底、1px 细边、扁平下划线分类、无胶囊、无章节灰副标题、无英文长破折号、无持续动画、无真实凭据。

### 验收清单
- [ ] 对齐 `tokens.css` 纯黑/薄边/薄荷绿体系，零胶囊、零英文长破折号、零持续动画。
- [ ] 12 站全部使用矢量 SVG 品牌 Logo（实装时 Danbooru 采用官方棕色纸箱矢量标，Gelbooru/Behance 暗底提亮，X 反白）。
- [ ] 前四站明确区分已添加未配置 / 部分配置 / 已配置未验证 / 已验证 / 失败，点击已添加项可直接再配置。
- [ ] 12 站分别匹配对应模板（Pixiv 分用途、Danbooru 用户名+Key、Gelbooru 数字 ID+Key、X 双字段、Misskey/Mastodon 多实例域名+快捷实例、Bluesky 用户名、其他 5 站公开下载优先）。
- [ ] 主账号设置页每行具备直达教程回看入口；全程无真实凭据与提取教学。
- [ ] 完整键盘焦点流、草稿防丢、验证失败保留输入与 360px 两级单列重排均通过验证。

---

## 9. 高保真界面示例图交付与审查记录

- **最终图片绝对路径**（已复用符合方案 B 优化结构的成品并归档至允许目录）：  
  `C:\Users\Black201\Documents\New project 6\docs\neon-site-accounts-1225\site-accounts-b-optimized.jpg`
- **实际工具与模型**：Antigravity 内置 `invoke_subagent`（`TypeName: "image-generator"`）调用 **Nano Banana（`generate_image`）**。
- **实际尺寸与比例说明**：目标画布为 `900×720 CSS px`（`5:4`），Nano Banana 不直接支持 `5:4`，已按最接近比例 **`4:3`** 无拉伸生成，实测像素尺寸 **`1152 × 864 px`**（JPG，零裁切、零拉伸）。
- **逐项视觉自检结果**：
  - 结构与构图：单视口、正视平铺、满幅、无设备模型/透视/标注/拼贴；严格沿方案 B「左选站点 · 右侧边看边填」结构展开。
  - 中文与文案：顶栏、5 分类、12 站名与定位、四态标签、Pixiv 三步教程、双用途字段、汇总条、吸底按钮全部逐字核对，**0 错别字、0 英文长破折号、0 真实凭据**。
  - 细微实装校准项（非结构缺陷）：示例中 Danbooru 呈现为蓝色方盒，前端实装 SVG 时请按 3.3 节采用官方棕色纸箱矢量标以与 Raven 现网及 `initial-B.png` 保持完全一致。
- **完整生成提示词（Prompt）**：

```text
Generate a single high-fidelity desktop application UI mockup image for "Raven" (a dark-mode digital art & illustration library desktop app), showing the redesigned "添加站点" (Add & Configure Sites) modal dialog.

CRITICAL FRAMING & COMPOSITION RULES:
- Aspect ratio: 5:4 (matching target viewport 900×720 CSS px). If 5:4 is not directly supported, use the nearest supported aspect ratio (such as 4:3) without stretching and report the exact pixel dimensions and model/tool used.
- Full-bleed, strictly orthographic, straight-on flat 2D UI screenshot filling 100% of the canvas edge to edge.
- NO device mockup, NO monitor/laptop bezel, NO browser chrome, NO 3D perspective tilt, NO floating drop shadow backdrop, NO annotation callouts, NO arrows, NO spec labels, NO side-by-side collage.

VISUAL DESIGN LANGUAGE (RAVEN DARK HIGH-DENSITY UTILITARIAN UI):
- Background: pure black #000000 for the left directory pane and outer frame; deep charcoal #0c0c0f for the right configuration workbench; #050507 for input fields.
- Borders: ultra-thin crisp 1px hairlines (#242429).
- Typography: clean sans-serif Chinese UI font (MiSans / PingFang SC / Microsoft YaHei aesthetic), crisp sharp anti-aliased rendering, pure white #FFFFFF primary text, neutral gray #a3a3a3 / #89898f secondary text.
- Accent color: soft mint green #6ee7b7 (used ONLY for active category underline, selected card border, verified dots, focused input border, tutorial step numbers 01/02/03, and the primary CTA button with dark ink #052e23).
- Status amber: #f0c15d (for partial configuration / unverified dots).
- STRICT EXCLUSIONS: NO rounded pill capsules (no border-radius: 999px badges or category pills), NO decorative glow/gradients/glass blur, NO gray kicker subtitle above section headings, NO English em-dashes (—), NO real credentials/secrets, NO animation trails.

EXACT LAYOUT STRUCTURE (TWO-COLUMN SPLIT WORKBENCH):
1. TOP HEADER BAR (full width, ~56px tall, #000000 background, 1px bottom border #242429):
- Left: Bold white title "添加站点" followed by muted gray count "已添加 4 / 12" (plain text, no pill).
- Center-right: Clean dark search input (#0a0a0d, 1px #2c2c32 border, 6px radius) with small magnifying glass icon and gray placeholder "搜索站点名称...".
- Far right: Minimal gray close icon "×".

2. LEFT COLUMN (~55% width, #000000 background, 1px right border #242429):
- Category filter bar at top (flat horizontal underline tabs, NO pills): "全部" (active: mint green #6ee7b7 text with crisp 2px mint bottom underline), "二次元图库", "社交与联邦", "设计作品集", "国内平台" (all muted gray #a3a3a3).
- Below tabs: High-density 2-column × 6-row grid displaying ALL 12 sites simultaneously inside compact flat dark bordered tiles (#0c0c0f, 1px #242429 border, 8px radius). Each tile has a crisp 28×28px recognizable BRAND LOGO inside a subtle dark #16161c rounded-square container (NO generic letter placeholder boxes!), site title in white, short Chinese tagline in gray below title, and a clean bottom status line with a 6px status dot + status text on left and compact action text on right:
  Row 1 Left (SELECTED STATE: 1px mint green #6ee7b7 border, subtle #0b1915 dark mint tint): Blue Pixiv "p" brand logo | "Pixiv" / "插画社区" | amber dot "部分配置" | mint text "配置中"
  Row 1 Right: Blue/cyan Danbooru brand icon | "Danbooru" / "标签图库" | mint dot "已验证" | gray text "重新配置"
  Row 2 Left: Blue Gelbooru brand icon | "Gelbooru" / "开放图库" | amber dot "已配置 · 未验证" | light gray text "去验证"
  Row 2 Right: Crisp white X brand logo | "X / Twitter" / "社交网络" | gray dot "已添加 · 未配置" | light gray text "去配置"
  Row 3 Left: Lime-green Misskey "Mi" logo | "Misskey" / "联邦实例" | gray text "多实例" | "+ 添加"
  Row 3 Right: Purple Mastodon elephant logo | "Mastodon" / "联邦实例" | gray text "多实例" | "+ 添加"
  Row 4 Left: Sky-blue Bluesky butterfly logo | "Bluesky" / "社交网络" | gray text "未添加" | "+ 添加"
  Row 4 Right: Pink Bilibili little TV logo | "Bilibili" / "国内平台" | gray text "公开下载" | "+ 添加"
  Row 5 Left: Royal-blue Behance "Bē" logo | "Behance" / "设计作品集" | gray text "公开下载" | "+ 添加"
  Row 5 Right: Cyan-blue ArtStation geometric A prism logo | "ArtStation" / "设计作品集" | gray text "公开下载" | "+ 添加"
  Row 6 Left: Recognizable Instagram camera brand icon | "Instagram" / "社交网络" | gray text "公开下载" | "+ 添加"
  Row 6 Right: Red Pinterest circular P logo | "Pinterest" / "灵感图库" | gray text "公开下载" | "+ 添加"

3. RIGHT COLUMN (~45% width, #0c0c0f surface, showing Pixiv tutorial + purpose-split configuration workbench):
- Header row (bottom 1px #222227 border): Left 32×32px blue Pixiv logo + bold white "Pixiv" + muted subtitle "插画社区 · 已添加 · 部分配置"; Right tiny mint shield icon + muted gray text "DPAPI 本地加密"
- Tutorial Section (clean open typography, NO card box): white "配置教程" on left, gray "收起 ⌃" on right; 3 numbered steps with mint green monospace numerals:
  "01" "先确认用途：在线浏览与收藏填 PHPSESSID，画师同步填 refresh-token。"
  "02" "两项凭据按需单独填写，仅填浏览会话即可使用在线浏览与收藏。"
  "03" "保存后执行验证，分别确认浏览与同步两项连接状态。"
- Thin 1px horizontal divider (#222227).
- Purpose-Split Credential Form (NO real credentials or values, only placeholders):
  - Group 1 header: white "在线浏览与收藏" on left, mint dot + mint text "已验证" on right; Field label "PHPSESSID"; Dark input box (#050507, 1px #2a2a30 border, 6px radius): gray placeholder "已保存 · 留空保留现有会话" and small subtle text "清除" inside right edge.
  - Group 2 header: white "后台画师同步" on left, amber dot + amber text "未配置" on right; Field label "refresh-token" on left, muted "可选" on right; Dark input box (#050507, active mint focus border 1px #6ee7b7, 6px radius): gray placeholder "输入 gallery-dl Pixiv 同步令牌" and subtle eye icon on right; Muted helper line below: "用于画师订阅自动同步，留空不影响浏览与收藏。"
- Compact Status Summary Strip (#07070a, 1px #222227 border, 6px radius): Row 1 "浏览与收藏" / mint dot + "已验证 · 10:42"; Row 2 "后台画师同步" / amber dot + "待配置".
- Pinned Bottom Footer Bar (#08080b, top 1px #222227 border): Left button "仅验证连接" (dark outline 1px #303038, white text, 6px radius); Right primary button "保存并验证" (solid mint green #6ee7b7 background, dark #052e23 bold text, 6px radius).
```
