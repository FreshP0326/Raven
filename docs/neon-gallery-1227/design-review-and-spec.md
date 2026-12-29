# 在线画廊三稿独立评审与优化方案规范

- 评审对象：`C:/Users/Black201/Documents/New project 6/docs/online-gallery-options.html`（A / B / C 三稿，未选稿状态）
- 参照基准：现有应用设计令牌 `src/client/styles/tokens.css` 与在线画廊功能集 `src/client/components/OnlineGallery.tsx`
- 目标视口：桌面 `1440×900`，窄屏 `390×844`
- 交付产物目录：`C:/Users/Black201/Documents/New project 6/docs/neon-gallery-1227/`
- 终版高保真图：`C:/Users/Black201/Documents/New project 6/docs/neon-gallery-1227/pixiv-weekly-ranking-v2.jpg`

---

## 一、独立 UX/UI 评审（按影响程度 P0 至 P2 排序）

说明：以下每条均显式区分 **[观察]**（源码与 DOM/CSS 可直接验证的事实）与 **[推测]**（基于高频任务路径与人体工学的行为影响判断）。

### P0 级阻塞：核心主任务与必留入口在三稿中系统性缺失或断裂

1. **三稿全域：缺少「批量选图与导入文件夹」「查看详情」「返回图库」「搜索补全」「刷新」「随机」入口**
   - **位置**：`online-gallery-options.html` 中 A / B / C 全部 `.bar`、`.tools`、`.grid`、`.hero` 结构。
   - **障碍**：
     - **[观察]** 三稿中的 `<figure>` 均为静态只读元素，无 `<button>`、无复选框、无批选状态条、无文件夹选择器、无详情触发入口；仅 C 稿在非榜单模式下用右侧栏显示 3 行静态文字，一旦进入排行榜模式便被日历完全替代，彻底丧失详情查看通道。
     - **[观察]** 点击「搜索」分区后，`.tools` 仅渲染纯文本 `"标签搜索 / 输入关键词或作者名"`，不存在真实 `<input>`、清空按钮及标签补全弹层；「返回图库」与「刷新」在三稿中均不存在；Pixiv 模式下缺少「随机」入口。
   - **后果**：**[推测]** 直接落稿实施会导致四大核心主任务中的两项（选图看详情、批量导入文件夹）与五项必留能力全部失去承载位，后续硬塞回工具栏极易引发布局溢出与多层折叠。
   - **修正**：在顶栏固化「返回图库、快捷搜索框（聚焦展开补全）、随机、刷新、账号」；画廊图块增加左上角勾选框与点击开右侧按需详情抽屉；有勾选项时在画廊区底部贴边弹出条件式批量导入条。

2. **A / B / C 缩略图与控件碰撞：排名角标占据左上角，与现有勾选框冲突；B 稿与 A 稿裁切纵向插画**
   - **位置**：A / B / C 的 `i em { left: 6px; top: 6px }`、`i { aspect-ratio: 1.55 }`，以及 B 稿 `.B figure:first-child { grid-row: span 2; grid-column: span 2 }` 与 `.B figcaption` 底部叠字渐变。
   - **障碍**：
     - **[观察]** 现有实现 `online-gallery.css` 的 `.online-tile-select` 固定在 `top: 5px; left: 5px`，与三稿 `#01` 角标 `left: 6px; top: 6px` 像素级重叠。
     - **[观察]** A 稿等宽网格锁死 `aspect-ratio: 1.55`，B 稿首图在 `<= 590px` 变成 `grid-row: auto; grid-column: span 2` 的 2:1 窄扁条，且底部叠加 `linear-gradient(transparent, #000d)` 压住画作下沿。
   - **后果**：**[推测]** 用户批量勾选 `#01` 等头部作品时极易误点或被角标遮挡勾选状态；竖构图比例占多数的 Pixiv / Danbooru 插画在 1.55 固定横框中会丢失主体构图，降低挑图准确率。
   - **修正**：勾选框固定左上角（`6px, 6px`），排名角标 `#01` 移至右上角（`top: 6px; right: 6px`），彻底解除空间冲突；作品标题与作者置干图外下方单行（绝不叠字遮图）；桌面高密度浏览支持自适应等高行/温和比例网格（默认 4 列 16:10 或瀑布流切换），详情抽屉采用 `object-fit: contain` 完整无裁切预览。

3. **A / B 日期区间语义不可见，C 稿日历无法翻月且常驻侵占画廊视野**
   - **位置**：A / B `.tools` 中 `<input type="date">` 与 `〈` / `〉`；C 稿 `aside`（`222px` 常驻右侧栏）及 `.cal`。
   - **障碍**：
     - **[观察]** A / B 使用浏览器原生 `<input type="date">`，选日期时无法直观看到 Pixiv 周榜的「滚动 7 天（2026-12-15 对应 12/09 至 12/15）」或 Danbooru Popular「自然周/自然月」覆盖区间，只能选完后看右侧灰字 `12/9 至 12/15`（且缺前导零）。
     - **[观察]** C 稿 `.cal` 头部 `2026 年 12 月` 两侧无上月/下月按钮，用户根本无法选择 2026 年 11 月及更早的历史榜单；同时 `222px` 日历栏常驻占宽，单图模式下首屏只看得到 1 张大图 + 6 张无标题无排名的微缩图。
     - **[观察]** 原型脚本第 23 行中 Danbooru Popular 自然周计算 `d - d % 7` 仅因 2026-12-01 为周二而巧合对齐周一至周日，跨月必然算错。
   - **后果**：**[推测]** 在 C 稿中挑 5 至 10 张图批量导入需要反复点击缩略图，效率远低于网格；而在 A / B 稿中，用户容易把 Pixiv 滚动周榜误解为自然周，反复试错选日期。
   - **修正**：采用「A 稿全宽网格 + C 稿按需月历弹层」融合设计：第二行筛选条直出 `‹` `[ 📅 2026-12-15 · 滚动7天 12/09 至 12/15 ▾ ]` `›` `最新`，点击即在下方展开带前后翻月、周/月区间高亮与未来日期禁用的月历弹层，选完自动收起并归还全部画廊空间。自然周/滚动 7 天区间由标准日期库按 ISO 周一或 `anchor - 6d` 精确计算。

---

### P1 级高影响：账号缺失、窄屏 390px 崩坏与切站效率偏低

4. **窄屏 `390px` 适配失效：B 稿侧栏挤死主区、A 稿日期框截断且藏掉账号、C 稿操作链过长**
   - **位置**：`@media (max-width: 590px)` 与 `@media (max-width: 900px)` 规则块。
   - **障碍**：
     - **[观察]** B 稿在 `390px` 下 `aside` 仍保持 `96px` 左右分栏，留给筛选条与 2 列画廊的净宽仅约 `284px`，控件折行 3 至 4 层，图注缩至 `10px`。
     - **[观察]** A 稿在 `<= 590px` 时把 `.bar span`（账号状态）直接 `display: none`，B 稿全断点均无账号状态；A 稿 `.tools input` 硬设为 `width: 116px`，在移动端原生日期控件下会截断 `2026-12-15`；`.grid figure:nth-child(n+5) { display: none }` 直接裁掉 4 张之后的作品（虽为演示稿偷懒写法，但也未给出移动端滚动加载方案）。
     - **[观察]** A / C 顶栏 7 至 8 个分区按钮在 `390px` 下折成两行，垂直 `padding: 3px 0` 导致可点击高度不足 `24px`，远低于触控最低 `36px`（建议 `44px`）标准。
   - **后果**：**[推测]** 390px 窄屏用户无法感知登录态、无法稳定点击分区与前/后一天箭头，B 稿几乎不可用。
   - **修正**：390px 下顶栏压缩为「返回箭头 + 站点下拉 + 快捷搜索图标 + 账号状态点」单行（44px），分区改为横向不折行平滑滚动条（`min-height: 36px`，边缘无遮挡），筛选条主保留类型/榜单/日期触发器（弹出底部抽屉式月历），画廊采用 2 列全宽网格，详情改为全屏覆盖抽屉。

5. **切站与切区交互成本与状态失真**
   - **位置**：三稿 `.bar select[data-k="site"]` 与 `B` 稿 `aside select`；`change()` 中的 `reset()`。
   - **障碍**：
     - **[观察]** 三稿把最高频的「切站（Pixiv / Danbooru / Gelbooru）」藏进原生 `<select>` 下拉框（需 2 次点击），且未在 UI 上明确表达三站时间能力差异：Gelbooru 高分无日期、Danbooru Hot 近 48h 无日期、Danbooru Popular 自然日/周/月。
     - **[观察]** B 稿把 7 个分区放进 `142px` 常驻左栏，在 `1440×900` 下垂直方向仅用掉上半截，下方约 `600px` 全部留空，白白切走 ~10% 的画廊水平宽度。
   - **后果**：**[推测]** 桌面端频繁在 Pixiv / Danbooru / Gelbooru 间横向找图时，下拉切站多一次操作；B 稿左侧死黑空带降低首屏作品密度。
   - **修正**：桌面端（`>= 1024px`）将 3 个站点直出为顶栏平铺分段 tab（总宽约 185px，一击切换），右侧直接接当前站点的分区 tab；切至 Danbooru Hot / Gelbooru 高分时，第二行筛选条直接移除日期控件并清晰声明 `近 48 小时热度排序` / `全站高分 · 无日期筛选`，消除无效控件与认知歧义。

---

### P2 级体验缺陷：键盘可达性、误触恢复与控件辨识度

6. **键盘导航与无障碍语义严重不足**
   - **位置**：全局样式 `button:focus-visible`、`.tools button`、`.grid figure`、`.cal button`。
   - **障碍**：
     - **[观察]** 仅 `button:focus-visible` 定义了焦点轮廓，`<select>` 与 `<input>` 缺失 `:focus-visible` 样式；`〈` / `〉` 按钮无 `aria-label`、在边界日（`d === 1` 或 `d === maxDay`）未设置 `disabled`；分区按钮与日历日期缺少 `aria-current` / `aria-pressed` / `aria-selected`。
     - **[观察]** 画廊 `<figure>` 不可聚焦，键盘用户无法在网格中移动、勾选、打开详情或一键导入。
   - **后果**：**[推测]** 键盘高频用户（桌面端常见挑图方式）完全无法完成「方向键选图 + 空格勾选 + 回车看详情」的核心闭环。
   - **修正**：建立完整键盘映射（`/` 聚焦搜索、`[` / `]` 切前一天/后一天、网格方向键移动、`Space` 勾选、`Enter` 开详情、`Shift+Click` 连续区间选图、`Esc` 分级关闭：弹层 -> 大图 -> 详情抽屉，不直接退出整个在线画廊）。

7. **误触恢复机制缺失：切换站点、点「最新」、切换作品类型或清空批选均不可逆**
   - **位置**：脚本 `change()` 函数中 `if (key === 'site') reset()`、`if (key === 'kind' && a.period >= ...) a.period = 0`、日期按钮 `最新`。
   - **障碍**：
     - **[观察]** 切换站点直接调用 `reset()`，无条件丢弃用户刚调好的历史日期、筛选条件与已勾选作品。
     - **[观察]** 在查看历史榜单（如 `2026-12-15`）时若误点「最新」，会立即跳到最新日期，无法一键回到刚才的日期。
     - **[观察]** 从「综合 + AI 生成」切到「漫画」时，脚本静默把榜单重置为 `0`（日榜），无任何状态提示。
   - **后果**：**[推测]** 批量挑图挑到第 12 张时误点顶部站点或「最新」，前期筛选工作全部报废，挫败感极强。
   - **修正**：
     1. 按站点缓存各自最后一次视图状态（分区、榜单、日期、滚动位置），切走再切回原样恢复。
     2. 已勾选 `>= 1` 张图时，若触发切站/切区/切日等会重置列表的操作，优先弹出轻量非阻断确认或保留「待导入队列」跨页累积；点击「清除选择」或「最新」后底部弹出 5 秒可撤销轻提示（`已清除 3 项选择 · 撤销` / `已切至最新榜 · 返回 2026-12-15`）。
     3. 当作品类型切换导致原榜单周期不适用时，自动回落至最接近的有效周期并显示 4 秒状态提示（例如 `漫画暂不支持 AI 生成榜，已切至周榜`）。

8. **视觉细节偏差：控件暗底融边与装饰边界模糊**
   - **位置**：`select, input { background: #151518; border: 0 }` 与 `〈` / `〉` 零内边距文字按钮。
   - **障碍**：
     - **[观察]** 在纯黑 `#000` 基底上，`#151518` 无边框输入/下拉框边缘对比度极低；`〈` / `〉` 无点击热区尺寸控制。
   - **后果**：**[推测]** 在高亮度环境光或低对比度显示器下，可交互下拉框与前/后翻日按钮不够明确，增加寻视与误点成本。
   - **修正**：所有可交互输入/下拉/翻日按钮统一使用 `1px solid #28282e` 细线边框 + `#101014` 暗底 + `28px` 最小高（窄屏 `36px`）+ `3px` 锐利微圆角；彻底禁止大圆角胶囊、装饰性卡片盒与浅灰眉题。

---

## 二、明确优化方案与关键取舍

### 推荐方案：**A 基底全宽多列画廊 + C 按需月历区间弹层 + 按需右侧详情抽屉 + 条件式底部批量导入条**

| 维度 | 最终选择 | 显式取舍与理由 |
| --- | --- | --- |
| 顶栏导航 | 桌面单行 44px：`← 图库` \| 三站直出平铺 \| 分区平铺 \| 紧凑搜索框 + 随机 + 刷新 + `● 已登录` | 舍弃 B 稿常驻左侧栏（省出 `142px` 横向画廊空间，且规避窄屏左右分栏崩坏）；舍弃 A 稿下拉切站（3 站名极短，平铺一击直达）。 |
| 日期与榜单 | 第二行 40px 语境筛选条 + 点击日期触发 C 稿精华「月历区间弹层」 | 舍弃 C 稿常驻 222px 右侧日历（用户 90% 时间在看图而非选日，且非榜单页无处安放）；舍弃 A/B 原生 `<input type="date">`（无法表达滚动 7 天/自然周区间）。 |
| 作品浏览 | 4 列全幅无边框画廊网格（关闭详情时自动扩为 5 列）+ 标题/作者置图外下方 | 舍弃 B 稿首图 2×2 放大与底部叠字渐变（保持榜单扫描节奏一致、零遮挡画作）；舍弃 C 稿单图锁死模式（单图浏览无法支撑高密度批量挑图）。 |
| 作品详情 | 点击任意作品在右侧展开 `352px` 贴边详情抽屉（`1440px` 下推挤式布局，网格由 5 列平滑缩至 4 列） | 既能完整无裁切看大图、查画师、读全量标签与单张导入，又不打断左侧榜单滚动位置与多选上下文；窄屏 `390px` 自动降级为全屏详情层。 |
| 批量导入 | 图块左上角勾选框 + 右上角 `#01` 排名；已选 `>= 1` 张时在画廊底部固定 44px 批量导入条 | 零选中时不占任何垂直像素；选中后一步选目标文件夹、勾选按创作者归档并薄荷绿主按钮触发批量导入，减少弹窗中断。 |
| 视觉纪律 | `#000000` 纯黑底 + `#FFFFFF` 主文 + `#6EE7B7` 薄荷绿强调 + `1px` 结构细线 | 严格零装饰卡片、零胶囊标签（标签用中圆点 `·` 纯文本排列）、零浅灰眉题、零英文长破折号、零持续动画。 |

---

## 三、Nano Banana 高保真出图记录与验图评审

### 1. 工具、模型、尺寸与文件路径

- **调用链**：Antigravity 内置 `invoke_subagent (TypeName="image-generator")` -> 底层工具 `generate_image`（Nano Banana；工具响应未暴露具体内部模型版本号 ID）。
- **目标比例与实际尺寸**：目标视口为 `1440×900`（`16:10`）；`generate_image` 仅支持 `1:1`、`2:3`、`3:2`、`3:4`、`4:3`、`9:16`、`16:9`，不支持 `16:10`。按「最近比例且禁止拉伸」要求选用 `16:9`，实测像素尺寸 **`1344 × 756`**（无拉伸、无二次重编码）。
- **原始输出绝对路径**：
  - 初版（存在结构偏差，未作为终版交付）：`C:\Users\Black201\.t3\userdata\providers\antigravity\ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32\antigravity-acp\brain\72183f1c-8fda-446a-b1f6-5396e135c766\pixiv_weekly_ranking_v1_1798347385537.jpg`
  - 终版原图（v2）：`C:\Users\Black201\.t3\userdata\providers\antigravity\ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32\antigravity-acp\brain\72183f1c-8fda-446a-b1f6-5396e135c766\pixiv_weekly_ranking_v2_1798347476196.jpg`
- **交付目录无损副本路径（SHA-256 与终版原图完全一致）**：
  - `C:/Users/Black201/Documents/New project 6/docs/neon-gallery-1227/pixiv-weekly-ranking-v2.jpg`

### 2. 验图核查：v1 检出偏差、已修正项与 v2 残余偏差

- **v1 检出的关键结构与规范偏差（已通过 v2 精修全部修复）**：
  1. 画廊 `#01` 至 `#12` 缩略图带有外层圆角暗框及上下黑边留白，形成装饰性卡片感（违反「禁装饰卡片、高密度」）。**v2 已修复**：全部缩略图改为满幅无外框直贴 `#000` 画布，仅选中项 `#01`、`#03`、`#05` 紧贴画作边缘加 `2px solid #6EE7B7` 框线。
  2. 右侧详情抽屉头部 `#01` 堆叠在 `霜晨松谷` 上方，接近眉题排布。**v2 已修复**：改为 `#01  霜晨松谷` 单行基线齐平，右侧齐平 `×` 关闭钮。
  3. 右侧详情大图框内存在上下黑边留白；顶栏右侧 `随机`、刷新、`● 已登录` 带矩形外框。**v2 已修复**：预览图满幅无内边距，顶栏工具组压平为无框平铺控件。
- **v2 终版逐项复验结果**：
  - **中文误字检查**：**0 处误字**。全图核验通过：`← 图库`、`Pixiv` / `Danbooru` / `Gelbooru`、`推荐 / 发现 / 关注新作 / 全站新作 / 排行榜 / 搜索 / 收藏`、`搜索标签或画师`、`随机`、`● 已登录`、`综合`、`周榜`、`2026-12-15 · 滚动7天 12/09 至 12/15`、`最新`、`第 1 页 · 50 项`、`#01` 至 `#12`、`霜晨松谷 / 林间渡`、`潮退灯塔 / 白屿`、`秋岚红桥 / 青禾`、`雪岭孤驿 / 北川晴`、`雨后梯田 / 苏墨`、`暮色风车 / 远帆`、`星夜湖亭 / 迟云`、`春溪石桥 / 南风`、`已选 3 项 / 全选本页 / 清除选择 / 目标文件夹 / 风景参考 / 按创作者归档 / 批量导入 3 项`、`作者：林间渡`、`Pixiv · #12480931 · 2560 × 1440`、`查看画师作品 / 打开原页`、`标签：风景 · 晨雾 · 松林 · 山谷 · 日出`、`目标：风景参考`、`导入此作品`。
  - **控件完整度检查**：**无缺失**。四大主任务与五项必留功能均可见且布局无重叠。
  - **客观残余微偏差（开发落地时以第四节 CSS 规范为准）**：
    1. 比例为 `16:9`（`1344×756`），在真实 `1440×900`（`16:10`）视口下纵向多出约 `144px` 净高，可多展示近半行第三排作品与更丰富的详情标签。
    2. 筛选条中 `<`、`>`、`综合 ▾`、`周榜 ▾` 圆角实测略大于 3px（约 4px 至 5px），代码落地时严格锁定 `border-radius: 3px`。
    3. 右侧详情区 `标签` 与底部固定导入区之间留白偏多（因示例仅排 5 个标签），真实数据中此处将承载完整双语标签与可选「按创作者归档」反查区。
    4. 月历区间弹层与搜索补全弹层为按需展开态，为避免遮挡 `#01` 主图未在静态总览图中常开，其像素级规范见第四节。

### 3. 完整生图提示词记录

#### 初版生成提示词（v1）

```text
A flat, straight-on, full-bleed single desktop web application UI screenshot (1440x900 style, edge-to-edge pure black #000000 interface). NO device mockup, NO monitor frame, NO OS window bar, NO perspective tilt, NO drop shadows around the screen, NO explanatory callouts, NO side-by-side comparison collage.

Visual system:
- Pure black #000000 primary background, subtle #0a0a0c dark charcoal secondary surfaces, crisp 1px structural hairline borders (#242428).
- Crisp pure white #FFFFFF primary Chinese sans-serif UI text (Microsoft YaHei / PingFang SC style), neutral muted gray #A3A3A3 secondary text, and fresh mint green #6EE7B7 accent color (with deep pine ink #052E23 on solid mint buttons).
- High-density utilitarian precision aesthetic. STRICTLY NO decorative rounded pill badges or capsules, NO floating rounded cards, NO tiny light-gray eyebrow kicker labels, NO English em-dashes, NO glowing neon effects. All controls have sharp rectangular edges (2px to 4px radius max).

Layout:
1. Top Primary Navigation Bar (44px, #000000, 1px bottom border #242428):
   Left: flat "← 图库", 1px separator, site tabs "Pixiv" (active mint #6EE7B7 + 2px underline), "Danbooru", "Gelbooru", 1px separator, seven Pixiv tabs "推荐", "发现", "关注新作", "全站新作", "排行榜" (active mint + 2px underline), "搜索", "收藏".
   Right: dark rectangular search input ("搜索标签或画师"), flat "随机", refresh icon, flat "● 已登录" (mint dot + white text).
2. Second Context Filter Bar (40px, #08080A, 1px bottom border #1F1F23):
   Left: "综合 ▾", "周榜 ▾", 1px separator, "‹", calendar trigger "2026-12-15 · 滚动7天 12/09 至 12/15 ▾", "›", "最新".
   Right: "第 1 页 · 50 项".
3. Main Split Workspace (1px vertical hairline #242428, ~75% left gallery pane / ~25% right detail drawer):
   Left 4-column high-density landscape illustration grid (#01–#08 + top edge of #09–#12), fictional safe nature landscapes:
   #01 霜晨松谷 / 林间渡 (selected), #02 潮退灯塔 / 白屿, #03 秋岚红桥 / 青禾 (selected), #04 雪岭孤驿 / 北川晴, #05 雨后梯田 / 苏墨 (selected), #06 暮色风车 / 远帆, #07 星夜湖亭 / 迟云, #08 春溪石桥 / 南风.
   Titles and artists on a single line directly below each image (no overlay on artwork).
   Docked bottom Batch Action Bar (44px, #0C0C0F, 1px top border): "已选 3 项", "全选本页", "清除选择" | "目标文件夹" "风景参考 ▾", checked "按创作者归档", solid mint CTA "批量导入 3 项".
   Right Detail Drawer (~25%, #0A0A0C): header "#01 霜晨松谷" + "×", uncropped #01 preview, "作者：林间渡", "Pixiv · #12480931 · 2560 × 1440", buttons "查看画师作品" & "打开原页", plain dot-separated tags "标签：风景 · 晨雾 · 松林 · 山谷 · 日出", bottom import block "目标：风景参考 ▾" + solid mint "导入此作品".
```

#### 二版精修提示词（v2，基于 v1 图生图修正）

```text
Perform ONE surgical visual refinement edit on v1 preserving ALL Chinese text, numbers, dates, and landscape artworks verbatim:
1. Remove decorative card frames & inner black letterbox strips on all gallery tiles (#01–#12): full-bleed rectangular artworks directly on #000000 with 2px sharp corners, zero outer card box on unselected tiles, 2px solid #6EE7B7 border directly hugging selected tiles (#01, #03, #05), top-left mint checkbox and top-right translucent dark #01–#12 tag cleanly overlaid on corners.
2. Fix eyebrow-style stacking in right detail drawer header: place "#01" (mint) and "霜晨松谷" (white bold) on ONE single horizontal baseline next to "×".
3. Remove black letterbox padding inside the right drawer preview frame so #01 fills cleanly edge-to-edge with 2px corners.
4. Flatten top-bar utility controls ("随机", refresh icon, "● 已登录") to borderless flat controls on #000000 and tighten all control corners to sharp 2px–3px corners.
```

---

## 四、CSS 像素级布局、字号、颜色与间距规范

### 1. 色彩与排版令牌（复用并校准至 `tokens.css`）

```css
:root {
  /* 基底与边界（零装饰阴影、纯黑高密度） */
  --og-bg: #000000;
  --og-bar-bg: #000000;
  --og-subbar-bg: #08080a;
  --og-drawer-bg: #0a0a0c;
  --og-dock-bg: #0c0c0f;
  --og-control-bg: #111115;
  --og-control-hover: #1a1a20;
  --og-popover-bg: #0e0e12;

  /* 1px 结构细线 */
  --og-line: #222226;
  --og-line-subtle: #1a1a1f;
  --og-line-strong: #303038;

  /* 文本与数值 */
  --og-text-1: #ffffff;
  --og-text-2: #a3a3a3;
  --og-text-3: #767680;

  /* 薄荷绿强调色（对齐现有 --accent） */
  --og-accent: #6ee7b7;
  --og-accent-ink: #052e23;
  --og-accent-tint: #0f3328;      /* 日历滚动7天/自然周区间底色 */
  --og-accent-soft: rgba(110, 231, 183, 0.12);
  --og-accent-border: rgba(110, 231, 183, 0.45);

  /* 危险与警示 */
  --og-danger: #ff8f84;
  --og-warn: #f0c15d;

  /* 字体与圆角（严禁胶囊圆角） */
  --og-font-sans: var(--font-sans);
  --og-font-mono: ui-monospace, "Cascadia Mono", "Consolas", monospace;
  --og-radius-xs: 2px;            /* 图块、角标、勾选框 */
  --og-radius-sm: 3px;            /* 按钮、下拉、输入框、弹层 */
}
```

### 2. 桌面 `1440×900` 像素级网格与控件尺寸

| 区域 | 尺寸与定位 | 字体 / 字号 / 行高 | 颜色与边框 | 内外间距 |
| --- | --- | --- | --- | --- |
| 顶栏主导航 `.og-topbar` | `height: 44px; flex: none` | `13px / 1.2`，当前项 `font-weight: 600` | 底 `#000000`，下边框 `1px solid #222226` | `padding: 0 14px; gap: 14px` |
| 返回按钮 `← 图库` | `height: 30px; padding: 0 6px` | `13px / 1`，`500` | `#ffffff`，悬停 `#6ee7b7` | 图标与字 `gap: 5px` |
| 垂直分割线 `.og-sep` | `width: 1px; height: 16px` | 无 | `#26262c` | 左右随父级 `gap` |
| 站点 tab / 分区 tab | `height: 44px; padding: 0 2px` | `13px / 1`，选中 `600` | 未选 `#a3a3a3`，悬停 `#fff`，选中 `#6ee7b7` + `border-bottom: 2px solid #6ee7b7` | 站点组内 `gap: 14px`，分区组内 `gap: 16px` |
| 顶栏搜索框 `.og-search` | `width: 210px`（聚焦扩至 `280px`），`height: 30px` | `12px / 1.2` | 底 `#111115`，`1px solid #28282e`，聚焦 `border-color: #6ee7b7` | `padding: 0 8px; gap: 6px; border-radius: 3px` |
| 顶栏工具组（随机/刷新/账号） | 按钮 `height: 30px; padding: 0 6px`；无外框 | `12px / 1` | 默认透明底 `#d4d4d8`，悬停 `#1a1a20` `#fff`；随机激活态 `#6ee7b7`；账号绿点 `6px×6px` `#6ee7b7` | 组内 `gap: 6px` |
| 第二行筛选条 `.og-filterbar` | `height: 40px; flex: none` | `12px / 1.2`，数字 `font-variant-numeric: tabular-nums` | 底 `#08080a`，下边框 `1px solid #1a1a1f` | `padding: 0 14px; gap: 8px` |
| 下拉框（综合/周榜） | `height: 28px; padding: 0 8px` | `12px / 1` | 底 `#111115`，`1px solid #28282e`，文 `#fff` | `border-radius: 3px` |
| 日期步进与区间触发器 | `‹` / `›`：`28px × 28px`；主按钮 `height: 28px; padding: 0 10px` | `12px / 1`，`tabular-nums` | 日期 `#fff`，区间 `12/09 至 12/15` `#6ee7b7` 或 `#a3a3a3`，展开态边框 `#6ee7b7` | 步进组内 `gap: 4px` |
| 主体分栏 `.og-body` | `flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) 352px`（无详情时 `1fr`） | 继承 | 抽屉左侧 `border-left: 1px solid #222226` | `gap: 0` |
| 画廊网格 `.og-grid` | 无详情 5 列（`repeat(5, minmax(0, 1fr))`）；开详情 4 列（`repeat(4, minmax(0, 1fr))`） | 标题 `13px / 1.3 #fff`；作者 `12px / 1.3 #8a8a93` | 画布 `#000000`；图块无外框、`border-radius: 2px`；选中 `outline: 2px solid #6ee7b7; outline-offset: -2px` | 容器 `padding: 12px 14px 16px`；`column-gap: 10px; row-gap: 14px`；图下标题 `margin-top: 6px` |
| 排名角标 `#01` | `top: 6px; right: 6px; height: 20px; padding: 0 5px` | `11px / 20px` 等宽 `600` | `background: rgba(0, 0, 0, 0.78); color: #fff; border-radius: 2px` | 无外边距 |
| 图块勾选框 | `top: 6px; left: 6px; width: 20px; height: 20px`（热区扩至 `32×32`） | 图标 `12px` | 未选：悬停/聚焦/批选态显现，底 `rgba(0,0,0,0.65)` 框 `1px solid rgba(255,255,255,0.55)`；已选：底 `#6ee7b7`，勾 `#052e23` | `border-radius: 2px` |
| 底部批量导入条 `.og-batchbar` | `height: 44px; flex: none`（仅 `selectedCount > 0` 显示） | 计数 `13px 600 #fff`；次按钮 `12px #a3a3a3`；主按钮 `12px 600 #052e23` | 底 `#0c0c0f`，上边框 `1px solid #222226`；主按钮 `#6ee7b7` | `padding: 0 14px; gap: 12px` |
| 右侧详情抽屉 `.og-drawer` | `width: 352px; display: flex; flex-direction: column` | 头部 `#01` `13px mono #6ee7b7` + 标题 `15px 600 #fff`（同行）；元数据 `12px #a3a3a3`；标签 `12px / 1.65 #d4d4d8` | 底 `#0a0a0c`，头下与导入区上各 `1px solid #222226` | 头部 `height: 44px; padding: 0 14px`；正文 `padding: 14px; gap: 12px`；底部导入区 `padding: 12px 14px; gap: 8px` |
| 月历区间弹层 `.og-cal-pop` | `width: 264px; position: absolute; top: calc(100% + 4px)` | 月份 `13px 600 #fff`；星期 `11px #767680`；日期 `12px tabular-nums` | 底 `#0e0e12`，`1px solid #303038`；区间日 `.is-range` 底 `#0f3328` 文 `#d1fae5`；锚点日 `.is-anchor` 底 `#6ee7b7` 文 `#052e23` `600`；未来禁用 `#484852` | `padding: 10px`；7 列网格 `gap: 2px`；单元格 `height: 28px; border-radius: 2px` |
| 搜索补全弹层 `.og-ac-pop` | `width: 360px`（贴搜索框右对齐），`max-height: 420px` | 词条 `13px #fff`；译名/来源 `11px #8a8a93`；计数 `12px tabular-nums` | 底 `#0e0e12`，`1px solid #303038`，行底线 `1px solid #1c1c21`，当前高亮行 `#1a1a20` | 顶部来源与模糊匹配开关条 `height: 34px; padding: 0 10px`；单行词条 `min-height: 34px; padding: 6px 10px` |

### 3. 窄屏 `390px` 响应规则（`@media (max-width: 720px)`）

- **顶栏（44px）**：`←`（仅图标 36×36）+ 站点原生 `<select>`（`height: 30px`，如 `Pixiv ▾`）+ 右侧弹性推开：`搜索图标`（点开全宽搜索覆盖条，带自动补全）+ `随机图标` + `刷新图标` + `账号绿点按钮`（36×36，绝不隐藏）。
- **分区行（38px）**：独立水平滚动条（`overflow-x: auto; scrollbar-width: none; white-space: nowrap`），单项 `height: 38px; padding: 0 10px; font-size: 13px`，触控热区稳定不折行。
- **筛选条（38px，可横向微滚或两项紧凑排布）**：Pixiv 排行榜显示 `综合 ▾` + `周榜 ▾` + `12-15 (7天) ▾`；点击日期从底部弹出 `height: auto; max-height: 70vh` 的月历底部抽屉（含 `‹` 翻日、`›` 翻日、`最新` 与完整月历）。
- **画廊网格**：`grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 8px; row-gap: 12px; padding: 10px`，标题 `12px` 单行省略，作者保留或缩为次行 `11px`（确保不丢信息，也不删第 5 张之后的作品）。
- **详情与批量导入**：详情抽屉改为 `position: fixed; inset: 0; width: 100%; z-index: 20` 全屏抽屉；批量导入条 `height: 52px`，左侧显示 `已选 3` + `取消`，右侧显示 `文件夹 ▾` + `导入 (3)`。

---

## 五、状态机、站点规则与交互验收规范

### 1. 三站分区与时间规则矩阵

| 站点 | 分区列表 | 排行榜 / 热门时间语义 | 第二行筛选条内容 |
| --- | --- | --- | --- |
| **Pixiv** | `推荐` `发现` `关注新作` `全站新作` `排行榜` `搜索` `收藏` | `排行榜`：日榜（单日）、周榜（**滚动 7 天**，`2026-12-15` -> `12/09 至 12/15`）、月榜（滚动 30 天）、新人榜（滚动 7 天）、原创（滚动 7 天）、AI 生成 / 男性向 / 女性向（单日）。受作品类型联动约束（综合 8 项、插画 4 项、动图 2 项、漫画 4 项）。 | 排行榜：`类型 ▾` + `榜单 ▾` + `‹ 日期 · 区间 ▾ ›` + `最新` + 页码统计。发现/推荐：说明文字 + `换一批`。搜索：`模糊匹配` + `来源开关(Pixiv/词典/本地)` + 可选日期范围。 |
| **Danbooru** | `最新` `Hot` `Popular` `搜索` `收藏` `作品集` | `Hot`：**近 48 小时热度排序（无日期选择器）**；`Popular`：**自然日 / 自然周（周一至周日，如 2026-12-15 周二对应 `12/14 至 12/20`）/ 自然月（1 日至月末）**。 | Hot：`近 48 小时热度排序` + 页码统计。Popular：`自然日 / 自然周 / 自然月` + `‹ 日期 · 区间 ▾ ›` + `最新` + 页码统计。 |
| **Gelbooru** | `最新` `高分` `搜索` `收藏` `作品集` `已存搜索` `精选画师` | `高分`：**全站评分从高到低，无日期筛选**。 | 高分：`全站评分从高到低 · 无日期筛选` + 页码统计（严禁渲染日期控件）。 |

### 2. 键盘交互规范

- `/`：聚焦顶栏搜索框并展开标签补全（在输入框内键入时除外）。
- `ArrowUp / ArrowDown / ArrowLeft / ArrowRight`：画廊网格聚焦时在图块间移动；月历弹层打开时在日期格子间移动；补全弹层打开时上下选择候选标签。
- `Space`：切换当前聚焦图块的勾选状态。
- `Shift + Click` / `Shift + Space`：从上次勾选图块到当前图块做连续区间批量勾选。
- `Enter`：打开当前聚焦图块的右侧详情抽屉；在搜索框中提交搜索并切至 `搜索` 分区。
- `[` / `]`：在排行榜 / Popular 模式下切换上一天 / 下一天（到达最小或最大可选日时静音忽略）。
- `r`：在非输入焦点下刷新当前列表。
- `Escape`（严格层级消费，防止误退出画廊）：1. 关闭搜索补全或月历弹层 -> 2. 关闭大图灯箱 -> 3. 关闭右侧详情抽屉 -> 4. 关闭登录/文件夹弹窗；返回本地图库必须显式点击 `← 图库` 或按 `Alt + Left`。
- 所有可聚焦元素统一使用 `:focus-visible { outline: 2px solid #6ee7b7; outline-offset: -2px; }`。

### 3. 误触恢复与非阻塞反馈

- **每站视图记忆**：切站或切分区时，在内存中保留原站点的 `(section, kind, period, date, page, scrollTop)`，切回即原位恢复。
- **批选保护**：已有 `>= 1` 张图勾选时，点击「清除选择」执行清空后，底部弹出 5 秒单行撤销条 `已清除 3 项选择  [撤销]`；点击「最新」从历史日跳走时弹出 5 秒撤销条 `已切至最新榜  [返回 2026-12-15]`。
- **作品类型联动降级提示**：例如从 `综合 + AI 生成` 切至 `漫画` 时，自动落至有效周期并在筛选条右侧显示 4 秒静态状态文 `漫画不支持 AI 生成榜，已切至周榜`。
- **异常与状态展示（零持续动画）**：
  - 加载中：状态位显示静态文本 `加载中...`，分页/提交按钮 `disabled`，禁止旋转图标或骨架屏呼吸闪烁动画。
  - 未登录访问收藏/关注新作：画廊空态居中显示清晰操作引导（如 `登录 Pixiv 后可查看个人收藏` + 单一实体按钮 `登录 Pixiv`）。
  - 网络错误/导入部分失败：底部固定状态条展示明确原因与 `重试` 按钮，导入失败项保留勾选态以便一键重试。

---

## 六、前端实现与设计验收清单

1. **视觉禁令验收**
   - [ ] 页面主背景纯黑 `#000000`，主文字纯白 `#FFFFFF`，唯一强调色为薄荷绿 `#6EE7B7`（实心按钮文字 `#052E23`）。
   - [ ] 检查 DOM 与 CSS：不存在 `border-radius > 4px` 的胶囊按钮/标签（圆形账号状态指示点 6px 除外）；图块无外层卡片框与投影；无浅灰小号眉题；全文无英文长破折号；无 `animation-iteration-count: infinite` 持续动画。
2. **结构与密度验收（`1440×900`）**
   - [ ] 顶栏 44px 单行不折行，包含 `← 图库`、3 站点、7 个 Pixiv 分区、搜索框、`随机`、刷新、`● 已登录`。
   - [ ] 筛选条 40px 单行不折行，Pixiv 周榜 `2026-12-15` 精确显示 `12/09 至 12/15`；点击展开的月历弹层同时高亮 `12/09` 至 `12/14`（`#0F3328`）与 `12/15`（`#6EE7B7`），且支持前后翻月与未来日禁用。
   - [ ] 勾选框在左上角、排名 `#01` 在右上角，零重叠；标题/作者位于图外下方，零遮挡画面。
   - [ ] 勾选 3 项后底部出现 44px 批量导入条，可一键选目标文件夹、切换按创作者归档并触发导入；点击任意图块在右侧展开 352px 详情抽屉，不遮挡画廊主网格。
3. **三站规则验收**
   - [ ] 切至 Danbooru `Hot` 时不显示日期选择器，明确标示 `近 48 小时`。
   - [ ] 切至 Danbooru `Popular` 时支持自然日/自然周/自然月，且 `2026-12-15` 自然周正确高亮 `12/14 至 12/20`（跨月计算正确）。
   - [ ] 切至 Gelbooru `高分` 时不显示日期选择器，明确标示无日期筛选。
4. **键盘、误触恢复与窄屏 `390px` 验收**
   - [ ] 纯键盘可完成 `/` 搜索补全、方向键选图、`Space` 勾选、`Enter` 开详情、`[`/`]` 切日期、`Esc` 逐层关闭。
   - [ ] 误点「最新」或「清除选择」后 5 秒内可一键撤销；切站返回后原日期与位置保留。
   - [ ] `390×844` 视口下零横向溢出，账号状态始终可见可点击，分区单行横滑且触控高度 `>= 36px`，画廊 2 列全量可滚动加载，详情与月历均以全屏/底部抽屉形式完整可用。
