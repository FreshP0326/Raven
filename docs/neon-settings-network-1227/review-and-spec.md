# Raven 设置整理评审与高保真实施规范（网络与同步）

- 审阅对象：[settings-network-options.html](file:///C:/Users/Black201/Documents/New%20project%206/docs/settings-network-options.html)（方案 A / B / C）及 Raven 现有设置实现
- 产物目录：`C:\Users\Black201\Documents\New project 6\docs\neon-settings-network-1227`
- 高保真方案图：[sync-download-settings-mockup.jpg](file:///C:/Users/Black201/Documents/New%20project%206/docs/neon-settings-network-1227/sync-download-settings-mockup.jpg)（实际 `1248×832` px，目标视口 `1280×800` CSS px）
- 审阅原则：仅做设计与实施规范交付，不修改应用代码；每项问题严格区分**【观察】**（来自草图或现有源码事实）与**【推测】**（基于任务路径与交互规律的评估）。

---

## 一、现状基线与核心问题（观察）

通过核对现有源码（[NetworkSettingsPanel.tsx](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/NetworkSettingsPanel.tsx)、[SyncSettingsPanel.tsx](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/SyncSettingsPanel.tsx)、[SyncTools.tsx](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/SyncTools.tsx)、[SettingsModal.tsx](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/SettingsModal.tsx)、[settings-search.ts](file:///C:/Users/Black201/Documents/New%20project%206/src/client/settings-search.ts)、[reveal-setting.ts](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/reveal-setting.ts)、[network-settings.ts](file:///C:/Users/Black201/Documents/New%20project%206/src/server/network-settings.ts)、[sync-settings.ts](file:///C:/Users/Black201/Documents/New%20project%206/src/server/vault/internal/sync-settings.ts)、[setup-center.ts](file:///C:/Users/Black201/Documents/New%20project%206/src/server/setup-center.ts)），确认以下事实：

1. **命名与语义重复（观察）**：侧栏 `网络与下载` 中的 `下载并发`（1–10，默认 3）与 `请求速率`（1–20，默认 2）在后端仅被 `networkFetch`（标签词典下载）消费；但界面标题写作“下载与传输策略 / 下载并发”，说明写作“同时下载的文件数量”，且 [setup-center.ts:349](file:///C:/Users/Black201/Documents/New%20project%206/src/server/setup-center.ts#L349) 也直接展示“下载并发 / 速率”。而 `同步 > 网络与维护` 另有一项同名 `下载并发`（1–12，默认 6），搜索“下载并发”会命中两个同名项。
2. **两套持久化模型并存（观察）**：`网络与下载` 为应用级配置，采用草稿 + 手动 `保存设置` / `恢复默认`（[SettingsModal.tsx](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/SettingsModal.tsx) 通过 CSS 隐藏顶部 `自动保存` 胶囊）；`同步` 为当前 Vault 图库级配置，逐项即时自动保存。
3. **同步维护动作的误触与弹窗打断（观察）**：[SyncTools.tsx](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/SyncTools.tsx) 点击 `检查环境` 后立即执行并弹出浏览器原生 `window.confirm` 询问导出报告；`配置外部工具` 常驻显示，未限定仅异常提示；`重试失败任务` 使用原生 `window.confirm`；`补齐发布时间` 无二次确认且每 2 秒轮询；[network-settings.css](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/network-settings.css) 存在无限旋转动画 `.network-spinner`。
4. **视觉样式偏离目标审美（观察）**：现有设置页面广泛使用 `#0e0e11` 圆角卡片（`.settings-card`、`12px`）、胶囊标签（`.pref-pill`、`.network-badge`、`20px–999px`）与胶囊分段按钮（`.pref-segment`、`18px`）；而 [settings-network-options.html](file:///C:/Users/Black201/Documents/New%20project%206/docs/settings-network-options.html) 将只读值与操作按钮统一渲染为灰底圆角块 `<b>`，混淆了可点击与不可点击的视觉语义。

---

## 二、方案 A / B / C 独立严格评审（按影响从高到低排序）

以下沿四条主任务路径逐步核查：**任务 1（日常调优同步下载并发与代理例外）**、**任务 2（配置应用代理、单文件上限、词典限流与连接测试）**、**任务 3（执行同步维护与排查恢复）**、**任务 4（无 Vault 库、搜索定位、保存失败、纯键盘与小屏适配）**。

### P0 级（阻断性结构缺陷，决定方案去留）

#### 1. 方案 B 将“手动保存（应用）”与“自动保存（当前库）”混入同一侧栏页，造成持久化模型与无库状态双冲突
- **依据**：【观察】+【推测】
- **位置**：[settings-network-options.html](file:///C:/Users/Black201/Documents/New%20project%206/docs/settings-network-options.html) 方案 B 侧栏 `网络与下载` 内的二级标签 `应用网络` / `当前库同步`；对照 [SettingsModal.tsx:327](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/SettingsModal.tsx#L327) 与 [reveal-setting.ts:4-9](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/reveal-setting.ts#L4-L9)。
- **障碍**：
  - 【观察】同一侧栏页内两个子标签分别绑定完全不同的作用域与保存机制（应用全局手动保存 vs 当前 Vault 自动保存），且现有 `SettingsModal` 顶部状态栏和 `reveal-setting.ts` 均不支持 `network` 页内子标签状态切换。
  - 【推测】用户在 `应用网络` 修改了手动代理地址但尚未点击“保存设置”，顺手切换到 `当前库同步` 调大并发后直接关闭弹窗，极易误以为代理也已自动保存，或被迫在切标签时遭遇拦截弹窗。
- **后果**：未保存修改静默丢失或反复打断；无 Vault 库时，属于应用级的 `网络与下载` 页面内出现失效的 `当前库同步` 子标签；同时把同步排障链路拆散在相距 6 个侧栏项的 `网络与下载` 与 `同步` 之间（【观察】见 [settings-sections.ts:91-125](file:///C:/Users/Black201/Documents/New%20project%206/src/client/settings-sections.ts#L91-L125)），操作成本翻倍。
- **修正**：否决方案 B。坚持**顶层侧栏按作用域和保存模型严格隔离**：`网络与下载` 仅承载应用级手动保存项，`同步` 仅承载当前 Vault 自动保存项，两页之间仅以轻量单向跳转链接衔接。

#### 2. 方案 A 将同步规则、下载参数与高风险维护操作堆叠于单页，且把“来源与调度 / 画师头像”塞入单行折叠导航
- **依据**：【观察】+【推测】
- **位置**：[settings-network-options.html](file:///C:/Users/Black201/Documents/New%20project%206/docs/settings-network-options.html) 方案 A 右栏 `同步`（`<nav>▸ 来源与调度 ▸ 画师头像</nav>` 与底部 `<footer>检查同步环境 重试失败任务 补齐发布时间</footer>`）。
- **障碍**：
  - 【观察】现有 `来源与入库`、`定时调度`、`画师头像` 三个区块包含可拖拽排序列表、多组开关、步进器与状态行（总高度远超单视口）；方案 A 用同一行内的两个横向折叠箭头 `▸ 来源与调度` 与 `▸ 画师头像` 强行收起，并将三个行为迥异的维护动作并排铺成一行纯文字底栏。
  - 【推测】展开任一折叠块后，下载并发与底部维护栏会被推至视口下方很远；且单行并列两个折叠触发器在展开时无法保持合理的块级文档流，键盘 Tab 顺序与焦点落点混乱；更严重的是 `重试失败任务`（批量任务变更）与 `补齐发布时间`（长时后台任务）紧贴日常参数下方且无状态展示区，极易误触且无法就地呈现检查报告或进度。
- **后果**：日常改并发与修改规则互相挤压；顶部的自动保存错误提示在页面滚长后脱离视口；维护动作缺少结果区与异常工具提示落位。
- **修正**：不采用单页堆叠。保留方案 C 的**同步三短页拆分**，将高频下载调优、长表单规则配置与低频维护操作物理隔离。

---

### P1 级（高影响缺陷，直接影响方案 C 及全方案可用性）

#### 3. 方案 C 将面包屑路径与三项子标签硬塞入同一顶部导航行
- **依据**：【观察】+【推测】
- **位置**：[settings-network-options.html](file:///C:/Users/Black201/Documents/New%20project%206/docs/settings-network-options.html) 方案 C `<nav>设置 / 同步 规则与头像 下载 维护</nav>`；对照 [SettingsModal.tsx:322-339](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/SettingsModal.tsx#L322-L339)。
- **障碍**：【观察】Raven 现有设置页顶栏（`52px`）右侧已有保存状态指示、离线帮助按钮与关闭按钮。再把三个子标签塞进同一行，会与右侧工具区冲突，且在语义上混淆了“全局位置面包屑”与“页内 `tablist` 切换器”。
- **后果**：在 `<=900px` 或 `<=720px` 视口下必然折行或截断；屏幕阅读器与键盘 `ArrowLeft/ArrowRight` 导航边界不清晰。
- **修正**：保持顶栏（`48px`）纯粹仅放 `设置 / 同步` 与右侧静态保存状态/帮助/关闭；在其正下方独立设置一行紧凑的 `44px` 页内底划线标签栏（左为 `规则与调度 | 下载 | 维护`，右为 `当前库：主图库`）。

#### 4. 方案 C 将 5 个高频下载项拆成左右双栏，导致条件端口展开时版面失衡与键盘焦点折返
- **依据**：【观察】+【推测】
- **位置**：[settings-network-options.html](file:///C:/Users/Black201/Documents/New%20project%206/docs/settings-network-options.html) 方案 C `并发与重试`（左栏 3 项）与 `代理例外`（右栏 2 项 + 跳转链接）。
- **障碍**：
  - 【观察】左栏仅 3 行、右栏仅 2 行，且右栏标题 `代理例外` 缺少作用域/保存模式说明；更为关键的是，草图完全省略了开启 `Gelbooru WARP` 后动态出现的条件项 `本地代理端口 (1024–65535)`。
  - 【推测】用户开启 WARP 开关后，右栏突然向下撑高而左栏下方留出大片黑洞；使用键盘 Tab 从左栏逐行走到第 3 行后，焦点会突兀跳回右栏顶部；同时单行宽度被腰斩，辅助说明文字（例如“仅用于下载 Gelbooru 文件，本地代理不可用时停止下载”）必然多行折行，破坏密集精简的扫读节奏。
- **后果**：阅读眼动路径呈 Z 字形折返，窄屏下仍需回退单列，增加不必要的响应式布局跳变。
- **修正**：在 `同步 > 下载` 页采用**单列流式清单**（内容最大宽度 `760px`），上下分两节：`并发与重试`（3 行）与 `代理例外`（2 行 + 缩进条件端口子行），底部紧接一行扁平跨页跳转行。整页高度约 `640px`，在 `1280×800` 下单屏全显且无滚动条。

#### 5. 三版草图均缺失条件端口、无库引导、保存失败恢复与维护防误触设计
- **依据**：【观察】
- **位置**：[settings-network-options.html](file:///C:/Users/Black201/Documents/New%20project%206/docs/settings-network-options.html) 全部 A / B / C 区块，及现有 [SyncSettingsPanel.tsx:480-493](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/SyncSettingsPanel.tsx#L480-L493)、[SyncTools.tsx:14-27](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/SyncTools.tsx#L14-L27)。
- **障碍**：
  1. **条件端口缺失**：A/B/C 均仅画 `Gelbooru 专用代理 | WARP 关`，未定义开启后端口输入方式。现有实现用 `Stepper`（`1024–65535`）调端口，加减号按钮对五位数端口毫无效率。
  2. **无 Vault 库死胡同**：现有代码仅输出一句静态提示，无前往 `索引` 挂载/新建 Vault 的操作入口，也未说明应用级 `网络与下载` 仍可用。
  3. **自动保存失败恢复粗糙**：现有 `SyncSettingsPanel` 仅在顶部渲染一条错误条且保存期间锁定整个 `<fieldset disabled>`；失败后输入框静默回滚，用户看不出哪一项失败、原值与尝试值是什么。
  4. **维护动作弹窗打断与误触**：`检查环境` 强弹 `window.confirm` 导出框；`重试失败任务` 依赖原生 `confirm`；`补齐发布时间` 无运行态/停止态区分与误触保护；`外部工具` 入口无论环境是否正常都常驻。
- **后果**：用户遇到失败或异常时缺乏就地恢复手段，排查效率低且易误操作。
- **修正**：
  - WARP 端口改为缩进条件子行 + 带 `127.0.0.1:` 前缀的等宽数值输入框（支持方向键微调，去掉低效加减按钮）。
  - 无 Vault 库时显示紧凑空态与两个明确按钮：`前往索引设置 →` 与 `打开网络与下载`。
  - 自动保存失败采用**行内错误态**（红框 + 原因 + `[重试]` + `[还原]`），仅锁当前行，不冻结整页。
  - `维护` 页内：`检查同步环境` 先输出内联结构化报告，再按需显示 `导出报告 (.json)`；仅当检测到 `gallery-dl` / `FFmpeg` / `7-Zip` 异常时才渲染告警行与 `前往外部工具 →`；`重试失败任务` 采用行内两步确认，彻底移除 `window.confirm`。

---

### P2 级（中影响缺陷：控件一致性、操作成本与可读性）

#### 6. 方案 A/B/C 混淆了只读值、下拉框、开关与操作按钮的视觉形态
- **依据**：【观察】
- **位置**：[settings-network-options.html](file:///C:/Users/Black201/Documents/New%20project%206/docs/settings-network-options.html) 全局 `b` 样式（如 `测试连接`、`1 GiB`、`2 次`、`关闭`、`WARP 关` 全部使用相同灰底块）。
- **障碍**：【观察】在方案 C 中，`同时检查的来源` 和 `同步下载并发` 是 `− 2 ＋` 步进器，但紧邻的 `失败重试` 却退化为纯静态块 `2 次`；在方案 A 中，`代理模式` 用下拉 `跟随系统 ⌄` 替代 3 项直选分段，增加一次点击；`网络与下载` 隐藏了站点 API/媒体逐项检查结果表。
- **后果**：用户无法一眼区分哪些控件可步进、哪些可切换、哪些是动作触发器，增加犹豫时间。
- **修正**：严格统一控件语法：范围小数值（1–8、1–12、0–5、1–10、1–20）一律使用带单位的扁平直角步进器（`4px` 圆角、`1px` 细边框）；布尔开关一律使用紧凑 `role="switch"`；3 选 1 代理模式保留平铺分段按钮（无胶囊圆角）；动作入口使用带明确边框或强调色文字链接。

#### 7. 方案 C 首标签 `规则与头像` 漏掉“定时调度”心智锚点，且未明示全站文案同步点
- **依据**：【观察】+【推测】
- **位置**：[settings-network-options.html](file:///C:/Users/Black201/Documents/New%20project%206/docs/settings-network-options.html) 方案 C 标签 `规则与头像`；对照 [SyncSettingsPanel.tsx:446-464](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/SyncSettingsPanel.tsx#L446-L464) 与 [setup-center.ts:349](file:///C:/Users/Black201/Documents/New%20project%206/src/server/setup-center.ts#L349)。
- **障碍**：【观察】首标签实际包含 `来源与入库`、`定时调度`、`画师头像` 三部分，只写 `规则与头像` 会让想调后台同步周期或时段的用户迟疑；此外 [setup-center.ts:349](file:///C:/Users/Black201/Documents/New%20project%206/src/server/setup-center.ts#L349) 仍在总览里输出“下载并发 3，速率 2/秒”而未标注“标签词典”。
- **后果**：定时调度可发现性下降；配置总览与设置页术语再次分裂。
- **修正**：首标签定名为 `规则与调度`（内部按 `来源与入库`、`定时调度`、`画师头像` 顺序排列）；同步更新 [setup-center.ts](file:///C:/Users/Black201/Documents/New%20project%206/src/server/setup-center.ts) 与 [FirstRunWizard.tsx](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/FirstRunWizard.tsx) 的描述，将应用级并发/速率统一改称为“标签词典并发/速率”。

#### 8. 方案 B 侧栏使用全角空格伪造层级缩进，破坏导航结构与窄屏响应
- **依据**：【观察】
- **位置**：[settings-network-options.html](file:///C:/Users/Black201/Documents/New%20project%206/docs/settings-network-options.html) 方案 B `<aside><strong>网络与下载</strong><br>站点与账号<br>　外部工具<br>　同步</aside>`。
- **障碍**：`外部工具` 与 `同步` 与 `站点与账号` 同属平级系统设置，视觉缩进会制造错误父子隶属感，且在 `@media(max-width:600px)` 横向折叠时留下畸形空白。
- **修正**：保持侧栏扁平分组结构（`外观`、`浏览与交互`、`系统`），不做伪层级缩进。

---

### P3 级（低影响但必须收口的细节：美学合规与搜索定位）

#### 9. 现有样式及草图残留装饰卡片、胶囊徽章与无限旋转动画
- **依据**：【观察】
- **位置**：[components/settings.css](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/settings.css)（`.settings-card`、`.pref-pill`、`.pref-segment`）与 [network-settings.css](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/network-settings.css)（`.network-badge`、`.network-spinner` 无限旋转）。
- **障碍**：大量灰底卡片与胶囊圆角降低纯黑界面信息密度并分散注意力；无限旋转 spinner 违反无持续动画要求。
- **修正**：全量收敛为纯黑 `#000` 统一底色 + `1px` 极细分割线；状态采用 `6px` 静态圆点与等宽数值文本；加载/测试中仅使用静态文案（`测试中…`、`保存中…`、`检查中…`），禁止任何 `infinite` 动画。

#### 10. 搜索命中“下载并发”时的排序与折叠展开链路未定义完整
- **依据**：【观察】
- **位置**：[settings-search.ts:37,71](file:///C:/Users/Black201/Documents/New%20project%206/src/client/settings-search.ts#L37) 与 [reveal-setting.ts:3-10](file:///C:/Users/Black201/Documents/New%20project%206/src/client/components/reveal-setting.ts#L3-L10)。
- **障碍**：现有搜索目录两处均叫 `下载并发`；改为三标签后 `reveal-setting.ts` 需识别 `[role="tablist"] button` 并能自动展开 `标签词典下载` 的 `<details>` 容器。
- **修正**：规范词条名称为 `同步下载并发`（`同步 › 下载`，含别名 `下载并发`）与 `词典下载并发`（`网络与下载 › 标签词典下载`，含别名 `标签词典 并发`）；搜索“下载并发”时将 `同步下载并发` 排第一、`词典下载并发` 排第二，命中后自动切标签或展开折叠块并以 `2px` 左侧强调竖条做短时静态定位提示（1.6s 后移除，无闪烁脉冲）。

---

## 三、明确优化方案：方案 C+（范围分离 + 同步三短页 + 单列纯黑高密度）

### 方案定位与核心取舍

| 维度 | 方案 A | 方案 B | 方案 C（原草图） | **最终建议：方案 C+** |
| --- | --- | --- | --- | --- |
| 持久化边界 | 清晰（按侧栏分） | 混乱（同页混手动/自动） | 清晰（按侧栏分） | **清晰**：侧栏严格按作用域与保存机制分开 |
| 同步页信息密度 | 规则展开后极长，易遮挡 | 拆分到两处，排障割裂 | 3 短页但顶栏拥挤+双栏失衡 | **3 短页单列流**：`规则与调度` / `下载` / `维护` |
| 下载调优效率 | 需越过顶部折叠条 | 需切回 `网络与下载` 子标签 | 少点击但控件不统一、缺端口 | **单屏无滚动**，全量控件统一，WARP 端口就地缩进展开 |
| 维护防误触与外部工具 | 挤在底栏，缺结果区 | 留在同步页但无细节 | 独立 `维护` 页 | **独立 `维护` 页**：内联报告+显式导出、仅异常示外部工具、行内二次确认 |
| 视觉风格合规 | 含灰底块 | 含灰底块+伪缩进 | 含灰底块+双栏不齐 | **纯黑 `#000`**、白主文、零卡片零胶囊零浅灰副标题零长破折号零持续动画 |

**关键取舍说明：**
1. **为什么保留两个侧栏入口而不合并（舍弃 B）**：应用代理/单文件上限在无 Vault 库或纯浏览在线图库时依然生效且必须手动确认保存；同步并发与代理例外绑定具体 Vault 且即时生效。强行并页只会制造“改了没保存”的严重认知风险。
2. **为什么拆成 3 个短页而不是单页折叠（舍弃 A）**：同步规则与画师头像属于低频长表单，下载并发属于中频调优，维护属于低频带副作用操作。拆成 `规则与调度`、`下载`、`维护` 后，日常调并发无需滚动、不会误点维护任务，且 `下载` 页能完整留在单视口内。
3. **为什么 `下载` 页用单列而不用双栏（修正 C）**：仅 5 个固定项 + 1 个条件端口行，单列 `max-width: 760px` 高度仅 ~`640px`，完全不需靠双栏省高度；单列还能确保 WARP 开启时端口子行自然贴合下方、长说明不折行、键盘与眼动完全线性。
4. **为什么将词典并发与速率折叠在 `网络与下载` 底部**：这两个参数仅作用于标签词典下载，普通用户极少调整。默认折叠并在摘要行明示 `标签词典下载 · 并发 3 · 速率 2 次/秒`，既保留原值不丢功能，又彻底根除与 `同步下载并发` 的语义混淆。

### 两页完整信息架构总览

#### 1. 侧栏 `网络与下载`（应用全局 · 手动保存）
- **顶栏**：`设置 / 网络与下载` ｜ 右侧：`应用全局 · 手动保存`（纯文本，无胶囊）+ `?` + `×`
- **区块 1：站点连接测试**（无章节上方副标题，无卡片）
  - 顶部汇总行：`● 网络请求可用 · 上次检查 23:18`（若代理未保存则提示“代理有未保存修改，测试基于已保存配置”）｜ 右侧按钮 `测试全部`（测试中显示静态 `测试中…`，无旋转动画）
  - 3 行紧凑表格：`Pixiv`、`Danbooru`、`Gelbooru` ｜ 列：`API 正常/失败/未检查`、`媒体 正常/失败/未检查`（纯文本色标，无胶囊）、时间、`重测`
- **区块 2：代理与文件上限**
  - `代理模式`：`直连` / `系统代理` / `手动代理`（`4px` 扁平分段组）
  - `代理地址`（仅选择 `手动代理` 时缩进展开，带内联校验错误提示）
  - `单文件上限`：数值输入 + `MiB / GiB` 切换 + 下行 4 个 `4px` 线框快捷值（`256 MiB` / `500 MiB` / `1 GiB` / `5 GiB`）
- **区块 3：标签词典下载（原生 `<details>` 折叠行）**
  - 摘要行：`▸ 标签词典下载` ｜ 右侧摘要：`仅用于标签词典 · 并发 3 · 2 次/秒`
  - 展开行 1：`词典下载并发`（步进器 `1–10`，默认 `3`，单位 `个`）
  - 展开行 2：`词典请求速率`（步进器 `1–20`，默认 `2`，单位 `次/秒`）
- **底部固定操作栏**（纯黑底 + 顶 `1px solid #262626` 线）：
  - 左：`恢复默认` 文字按钮 + 脏状态/错误文本（如 `有 2 项未保存更改`）
  - 右：`放弃更改`（仅脏状态显示）+ `保存设置`（主按钮 `#6ee7b7` 底 `#052e23` 字）

#### 2. 侧栏 `同步`（当前 Vault 库 · 自动保存）
- **顶栏**：`设置 / 同步` ｜ 右侧：`● 已自动保存`（纯文本，无胶囊，无动画）+ `?` + `×`
- **页内标签栏**（`44px`，底 `1px solid #262626`）：左 `规则与调度` | `下载` | `维护`，右 `当前库：主图库`
- **标签 1 `规则与调度`**：`来源与入库`、`定时调度`、`画师头像`（统一纯黑细线风格，去卡片胶囊）
- **标签 2 `下载`（高保真目标页）**：
  - `并发与重试`：`来源并发 (1–8)`、`同步下载并发 (1–12)`、`失败重试次数 (0–5)`
  - `代理例外`：`故障时轮换代理节点`、`Gelbooru WARP 代理` + 条件缩进子行 `本地代理端口 (127.0.0.1:40000, 1024–65535)`
  - 底部跨页行：`应用全局代理与连接测试`（显示当前生效应用代理摘要）｜ 右侧 `前往网络与下载 →`
- **标签 3 `维护`**：
  - `环境检查与报告`：`检查同步环境` 按钮 -> 静态文案 `检查中…` -> 内联结构化报告（`gallery-dl`、`Node`、代理数、允许域名、Gelbooru 环境变量、计划与失败项）+ 独立按钮 `导出环境报告 (.json)`；**仅当检测到外部工具不可用或异常时**，在报告下方显示红色/琥珀色告警行与 `前往外部工具 →` 按钮。
  - `任务修复`：
    - `重试失败任务`：显示当前失败数，采用行内两步确认（点击后展开 `确认重试 N 项失败任务` 与 `取消`），无原生弹窗。
    - `补齐发布时间`：`开始补齐` / `停止补齐` 按钮，下方固定状态行展示静态计数（`运行中：已检查 N · 已补齐 N · 失败 N · 未查到 N · 无可用来源 N`）。
- **无 Vault 库状态（`!profileId`）**：隐藏三标签，直接渲染紧凑纯黑空态（顶底 `1px solid #262626`），标题 `当前未打开 Vault 图库`，说明同步与下载参数按 Vault 独立保存，提供 `前往索引设置 →`（主按钮）与 `打开网络与下载`（次按钮）。

---

## 四、Nano Banana 高保真出图记录与质量核查

- **实际工具与模型**：Antigravity 内置 `invoke_subagent`（`TypeName: "image-generator"`）调用 `generate_image`，模型为 **`gemini-nano-banana-3`**。
- **最终图片可读绝对路径**：`C:\Users\Black201\Documents\New project 6\docs\neon-settings-network-1227\sync-download-settings-mockup.jpg`
- **目标与实际尺寸说明**：目标为 `1280×800` CSS px（`16:10`）；因 `generate_image` 不支持 `16:10` 画幅，选用最接近的原生横向比例 `3:2`，实测输出像素为 **`1248×832` px**（约 0.975× 宽、1.04× 高），**全程未做任何拉伸或二次重编码**。

### 高保真预览

![优化后同步下载设置高保真图（1248x832）](file:///C:/Users/Black201/Documents/New%20project%206/docs/neon-settings-network-1227/sync-download-settings-mockup.jpg)

### 图像逐项质量核查（误字 / 缺失 / 偏差）

1. **结构与审美合规核查（全部通过，无关键结构错误）**：
   - 纯黑 `#000000` 全幅正视单视口、无设备边框、无透视、无标注拼贴：通过。
   - 左侧 17 项 Raven 真实中文导航分组与 `同步` 激活态（`2px` 左竖线 + 低饱和绿底，无胶囊）：全部 17 项文字零误字，通过。
   - 顶部面包屑 `设置 / 同步` + 右侧静态 `● 已自动保存`（无胶囊）+ `?` + `×`：通过。
   - 独立页内子标签栏 `规则与调度 | 下载 | 维护`（`下载` 绿色下划线）+ 右侧库上下文：通过。
   - 两大章节 `并发与重试`（3 个带单位扁平步进器：`2 个`、`6 个`、`2 次`）与 `代理例外`（2 个紧凑开关 + 缩进带左竖线条件行 `本地代理端口` `127.0.0.1:40000`）+ 底部扁平跨页行 `前往网络与下载 →`：无装饰卡片、无胶囊、无章节上方浅灰副标题、无英文长破折号、无持续动画，通过。
2. **细微瑕疵与透明披露**：
   - **字形微糊（4 处 12–14px 小字笔画）**：Row 1 辅助说明中的“更新的”（`更` 笔画略紧）、Row 4 辅助说明中的“服务器”（`器` 略糊）、Row 6 辅助说明中的“端口范围”（`端` 略糊）、底部跨页标题中的“连接测试”（`测` 笔画微畸变）。子代理在首图后已尝试执行 v2 精修，但服务端返回 `HTTP 503 UNAVAILABLE`（`No capacity available for model gemini-nano-banana-3`），按规则未强制重试。
   - **微小文案重复偏差（1 处）**：图中顶栏右侧已有 `● 已自动保存`，子标签栏右侧又写了 `当前库：主图库 · 自动保存`。这属于轻度冗余，已在下方实施规范中明确修正为：顶栏显示动态保存态（`● 已自动保存` / `保存中…`），子标签栏右侧仅显示作用域 `当前库：主图库`。

### 实际使用的完整提示词

```text
Generate ONE high-fidelity, pixel-crisp desktop web application UI screenshot (straight-on orthographic flat 2D screen capture, full-bleed edge-to-edge, NO laptop/monitor/browser frame, NO perspective tilt, NO drop shadows outside viewport, NO callouts, NO redlines, NO annotations, NO collage).

Target viewport: 1280x800 CSS px (16:10 aspect ratio). Use 16:10 aspect ratio if supported; if 16:10 is not supported by the generator, choose the closest native landscape ratio (such as 3:2 or 16:9) with zero stretching, and explicitly report the exact output pixel dimensions and model used.

Design system & strict visual constraints:
- Pure pitch-black background (#000000) across the entire viewport (sidebar, header, tab bar, main content).
- Pure white primary text (#FFFFFF), neutral gray secondary helper text (#8A8A8A), muted tertiary labels (#737373).
- Subtle 1px hairline dividers (#262626 for primary borders/section rules, #1A1A1A for row separators).
- Single restrained mint-teal accent color (#6EE7B7) for active nav bar, active tab underline, ON toggle tracks, and text link.
- STRICTLY NO decorative rounded cards, NO surface-filled card boxes, NO pill/capsule badges, NO light-gray eyebrow/subtitle text above section headings, NO English em-dashes (—), NO spinners or loading animations, NO decorative illustrations.
- Clean Simplified Chinese sans-serif UI typography (like PingFang SC / Microsoft YaHei / Noto Sans SC) with tabular numerals for numbers and monospace font for IP/port. All Chinese characters must be crisp, accurate, and completely free of typos or garbled glyphs.

Exact layout and Simplified Chinese copy (left to right, top to bottom):

1. LEFT SIDEBAR (224px wide, #000000 background, 1px solid #262626 right border):
   - Top search input (34px height, 1px solid #2E2E2E border, 4px corner radius, #000000 background): small magnifying glass icon on left, placeholder text "搜索设置" (#737373), and small bordered keycap "/" on right.
   - Flat navigation list with three subtle group headers (11px, #737373):
     Group "外观": 开始使用, 常用, 缩略图
     Group "浏览与交互": 操控, 预览, 快捷键
     Group "系统": 通知, 安全与分享, 网络与下载, 站点与账号, 外部工具, 远程访问, 索引, 导入与转换, 相似度清理, 同步 (ACTIVE: 2px vertical left bar in #6EE7B7, subtle #0B1612 row highlight, 4px radius, #6EE7B7 icon and text), 关于

2. RIGHT MAIN AREA (remaining width, #000000 background):
   - TOP HEADER BAR (48px height, 1px solid #262626 bottom border):
     - Left: breadcrumb "设置 / 同步" ("设置" in #8A8A8A, "/" in #525252, "同步" in #FFFFFF medium).
     - Right: plain inline status text with a tiny 6px solid #6EE7B7 dot followed by "已自动保存" (#A3A3A3, NO pill/capsule background), followed by "?" help icon and "×" close icon (#A3A3A3).
   - IN-PAGE SUB-TAB BAR (44px height, 1px solid #262626 bottom border):
     - Left horizontal text tabs (24px gap, NO capsule container): "规则与调度" (#8A8A8A), "下载" (#FFFFFF semibold, active, crisp 2px solid #6EE7B7 bottom underline flush with divider), "维护" (#8A8A8A).
     - Right side: plain text "当前库：主图库 · 自动保存" (#8A8A8A, "主图库" in #D4D4D4, NO capsule).
   - MAIN SETTINGS CONTENT (single column, max-width ~760px, left-aligned with 32px left padding, pure #000000 background, NO card boxes):
     SECTION 1 HEADING: "并发与重试" (15px #FFFFFF semibold, 1px solid #262626 bottom hairline, ZERO subtitle above)
       - Row 1: "来源并发" / "同时检查更新的来源数量，范围 1 至 8" | stepper "− 2 +" + "个"
       - Row 2: "同步下载并发" / "同时下载的作品文件数量，范围 1 至 12" | stepper "− 6 +" + "个"
       - Row 3: "失败重试次数" / "单文件下载失败后的自动重试次数，范围 0 至 5" | stepper "− 2 +" + "次"
     SECTION 2 HEADING: "代理例外" (15px #FFFFFF semibold, 1px solid #262626 bottom hairline, ZERO subtitle above)
       - Row 4: "故障时轮换代理节点" / "请求失败时轮换服务器代理列表，不改动应用全局代理" | ON toggle switch (#6EE7B7)
       - Row 5: "Gelbooru WARP 代理" / "仅用于下载 Gelbooru 文件，本地代理不可用时停止下载" | ON toggle switch (#6EE7B7)
       - Row 6 (indented 16px with 2px vertical #333333 guide line): "本地代理端口" / "监听地址 127.0.0.1，端口范围 1024 至 65535" | rectangular monospace input "127.0.0.1:40000"
     CROSS-LINK ROW (1px solid #262626 top border, 1px solid #1A1A1A bottom border):
       - Left: "应用全局代理与连接测试" / "当前生效：系统代理 · 单文件上限 1 GiB · 标签词典限流也在应用网络设置中管理"
       - Right: text link "前往网络与下载 →" (#6EE7B7)
```

---

## 五、前端实施指导（目标视口 `1280×800` CSS px）

### 1. 尺寸与布局栅格（Dimensions & Alignment）

| 区域 / 元素 | CSS 像素规格 | 对齐与约束 |
| --- | --- | --- |
| 目标视口 / 弹窗容器 | `1280×800`（弹窗内 `grid-template-columns: 224px minmax(0, 1fr)`） | 左侧固定 `224px`，右侧自适应 `1056px` |
| 左侧导航栏 `.settings-sidebar` | 宽 `224px`，内边距 `12px 10px`，右边框 `1px solid #262626` | 顶部搜索框高 `34px`；分组标题高 `26px`（上边距 `12px`）；导航项高 `30px`，内边距 `0 10px` |
| 右侧顶栏 `.settings-header` | 高 `48px`，内边距 `0 16px 0 32px`，底边框 `1px solid #262626` | 左右两端对齐（`justify-content: space-between`），垂直居中 |
| 页内子标签栏 `.sync-subtabs` | 高 `44px`，内边距 `0 32px`，底边框 `1px solid #262626` | 左为 `role="tablist"`（间距 `24px`），右为 `当前库：{vaultName}`（不重复写“自动保存”） |
| 主内容区 `.settings-content` | 内边距 `24px 32px 36px`，内容容器 `max-width: 760px` | **左对齐**（与面包屑及标签首字母左缘严格齐平于 `x = 256px`） |
| 章节标题 `h2` | 高度自撑，`padding-bottom: 10px`，底边框 `1px solid #262626` | 章节之间 `margin-top: 28px`；**严禁在 `h2` 上方放置浅灰副标题** |
| 标准设置行 `.settings-row` | `min-height: 58px`，`padding: 12px 0`，底边框 `1px solid #1a1a1a` | 左右 Flex 对齐，中间最小 `gap: 20px`，右侧控件右缘与 `760px` 右边线严格对齐 |
| 条件缩进子行（WARP 端口） | `min-height: 54px`，`margin-left: 2px`，`padding: 10px 0 10px 16px`，左引导线 `2px solid #333333` | 仅当 `warp === true` 时渲染；与上方 WARP 行形成明确父子视觉归属 |
| 跨页跳转行 `.sync-crosslink` | `min-height: 60px`，`margin-top: 28px`，`padding: 14px 0`，顶线 `1px solid #262626`，底线 `1px solid #1a1a1a` | 左侧说明文本，右侧 `前往网络与下载 →` 右对齐 |

### 2. 字体规范（Typography）

- **正文字体栈**：沿用 `--font-sans`（`"Zen Maru Gothic SC", "MiSans VF", "HarmonyOS Sans SC", "PingFang SC", "Microsoft YaHei UI", "Noto Sans SC", system-ui, sans-serif`）。
- **数字与端口字体**：所有计数、范围、端口一律启用 `font-variant-numeric: tabular-nums`；IP/端口与代理 URL 输入框使用 `ui-monospace, SFMono-Regular, Consolas, monospace`。
- **字阶表**：
  - 章节标题（`并发与重试` / `代理例外`）：`15px` / `font-weight: 600` / `line-height: 1.35` / `#FFFFFF`
  - 顶栏当前页、设置行主标题、标签栏文案：`14px` / `font-weight: 500`（激活标签 `600`）/ `line-height: 1.4`
  - 条件子行标题、跨页链接、步进器数字：`13px` / `font-weight: 500` / `line-height: 1.4`
  - 行内辅助说明、保存状态、库名上下文、单位（`个`、`次`）：`12px` / `font-weight: 400` / `line-height: 1.5`
  - 侧栏分组标题（`外观` / `浏览与交互` / `系统`）：`11px` / `font-weight: 500` / `line-height: 1.3`

### 3. 颜色表（Pure Black Token Overrides）

| 用途 | 色值 | 说明 |
| --- | --- | --- |
| 全局画布底色 | `#000000` | 侧栏、顶栏、标签栏、内容区、输入框底色统一纯黑，**禁用 `#0e0e11` 卡片填充** |
| 侧栏激活行底色 | `#0B1612` | 仅用于左侧当前项，搭配左边缘 `2px solid #6EE7B7` 竖条 |
| 控件悬停微亮 | `#141414` | 仅按钮/步进器/行交互 hover 反馈 |
| 主文字 | `#FFFFFF` | 标题、激活标签、当前数值 |
| 次主文字 | `#D4D4D4` | 条件子行标题、跨页行标题、当前库名 |
| 辅助说明文字 | `#8A8A8A` | 行内描述、未激活标签、面包屑前缀、单位 |
| 弱提示文字 | `#737373` | 侧栏分组标签、搜索占位符、`127.0.0.1:` 前缀 |
| 结构主分割线 | `#262626` | 侧栏竖线、顶栏/标签栏底线、章节标题底线、跨页行顶线 |
| 行间细分割线 | `#1A1A1A` | 设置行之间的水平分割线 |
| 控件外框与缩进引导线 | `#333333` | 步进器、端口输入框、搜索框（`#2E2E2E`）、WARP 端口左竖线 |
| 主强调色 | `#6EE7B7` | 激活导航竖条、激活标签 `2px` 底线、开启态开关轨道、跳转文字链接、焦点环 |
| 强调色反字 / 开关滑块 | `#052E23` / `#000000` | 主按钮文字用 `#052E23`，开关滑块圆点用 `#000000` |
| 错误边框 / 错误文字 | `#FF8F84` / `#FFC1BA` | 行内校验失败与保存失败提示，背景纯黑或极暗 `#1F0D0C` 扁平条（非圆角大卡片） |

### 4. 控件与图标规范（Controls & Icons）

- **图标库**：沿用 `lucide-react`，侧栏图标 `15px`、`strokeWidth={1.75}`；步进器 `Minus`/`Plus` `13px`；帮助/关闭 `16px`。章节标题（`并发与重试`、`代理例外`）**不加装饰图标**，保持高密度文字层级。
- **扁平直角步进器**（用于 `来源并发 1–8`、`同步下载并发 1–12`、`失败重试次数 0–5`、`词典下载并发 1–10`、`词典请求速率 1–20`）：
  - 外框：`height: 30px`，`border: 1px solid #333333`，`border-radius: 4px`，`background: #000000`，内部分三格（`30px` 减号按钮 | `42px` 可直接键入的 `<input type="number">` | `30px` 加号按钮），中间以 `1px solid #262626` 分隔；外侧右跟 `8px` 间距的纯文本单位（`个` / `次` / `次/秒`）。
  - 达到上下限时，对应按钮 `disabled` 并降至 `opacity: 0.35`，禁止越界提交。
- **紧凑开关**（用于 `故障时轮换代理节点`、`Gelbooru WARP 代理`）：
  - 尺寸 `36px × 20px`，`border-radius: 10px`（仅开关本体用轨道圆角，其余控件一律 `4px`）。
  - 关闭态：轨道 `#262626`，滑块 `#A3A3A3`（`14px × 14px`，距左 `3px`）。
  - 开启态：轨道 `#6EE7B7`，滑块 `#000000`（`14px × 14px`，距右 `3px`）。
- **WARP 端口输入框**（仅 `warp === true` 时显示）：
  - 容器：`width: 156px`，`height: 30px`，`border: 1px solid #333333`，`border-radius: 4px`，`background: #000000`，`display: inline-flex; align-items: center`。
  - 左侧只读前缀：`127.0.0.1:`（`padding: 0 4px 0 10px`，`#737373`，等宽 `13px`）。
  - 右侧数字输入：`width: 64px`，`#FFFFFF`，等宽 `13px`，`min={1024} max={65535}`，失焦或按 `Enter` 校验并自动保存。

### 5. 反馈、错误恢复与状态机（Feedback & Error Recovery）

1. **零持续动画原则**：严禁使用 `animation: ... infinite`（删除 `.network-spinner` 旋转动画与任何脉冲圆点）。所有异步态使用静态文本切换：
   - 同步自动保存：顶栏右侧 `● 已自动保存` -> 修改请求中显示 `保存中…`（`#8A8A8A`，无圆点闪烁）-> 成功后恢复 `● 已自动保存`（并可选短显时间 `已保存 23:24`）。
   - 网络连接测试：按钮文案切换为 `测试中…` 并禁用重复点击；行状态静态更新为 `正常`（`#6EE7B7`）或 `失败`（`#FFC1BA`）。
2. **自动保存行级错误恢复（同步页）**：
   - 发起单字段保存时，仅对**当前行控件**置 `aria-busy="true"` 与禁用，**不锁死整页 `<fieldset>`**。
   - 若请求失败：保留该控件的尝试值（方便用户看清自己刚改了什么）并给控件外框加 `1px solid #FF8F84`；在该行下方紧贴展开一行 `32px` 内联错误条（左边框 `2px solid #FF8F84`，文案 `保存失败：{reason}`，右侧两枚纯文字按钮 `重试` 与 `还原为 {serverValue}`）。
   - 用户点击 `重试` 重发该字段 patch；点击 `还原为 {serverValue}` 立即回滚并清除错误。
3. **手动保存脏态与防丢保护（网络与下载页）**：
   - 修改任意应用网络项后，底栏左侧静态展示 `有 N 项未保存更改`，右侧显现 `放弃更改` 按钮，`保存设置` 启用。
   - 若在脏状态下修改了代理并点击 `测试连接`，在测试栏上方静态提示 `测试使用已保存配置，请先保存以验证新代理`。
   - 切换侧栏页或按 `Esc` 关闭设置时，若有未保存更改，弹出紧凑双按钮内联确认条（`保存并离开` / `放弃更改` / `继续编辑`），避免静默丢数。
4. **维护页防误触（同步 > 维护）**：
   - `检查同步环境`：点击后仅拉取诊断并在页面内渲染紧凑键值表，不再弹出 `window.confirm`；表格底栏提供独立的 `导出环境报告 (.json)` 按钮；仅当 `gallery-dl`、`FFmpeg` 或 `7-Zip` 异常时渲染警告行 + `前往外部工具 →`。
   - `重试失败任务`：点击后原地切换为 `确认重试 N 项失败任务`（主色）+ `取消`，5 秒无操作或按 `Esc` 自动收起。
   - `补齐发布时间`：单按钮在 `开始补齐` / `停止补齐` 间切换，状态文字固定显示在按钮下方独立行，绝不造成按钮跳位。

### 6. 键盘交互与焦点管理（Keyboard & Focus）

- **焦点样式**：所有可交互元素统一使用 `:focus-visible { outline: 2px solid #6EE7B7; outline-offset: 2px; }`；禁止用 `box-shadow` 发光晕替代清晰轮廓。
- **Tab 顺序**（线性单向，无折返）：
  1. 侧栏搜索框（`/` 全局快捷聚焦，`Esc` 优先清空搜索再关闭弹窗）
  2. 侧栏导航项
  3. 顶栏 `?` 帮助 -> `×` 关闭
  4. 页内子标签栏（`role="tablist"`，单个 Tab 停靠点，内部通过 `ArrowLeft` / `ArrowRight` / `Home` / `End` 切换 `规则与调度`、`下载`、`维护`）
  5. 主内容按从上到下顺序：`来源并发`（`−` / 输入 / `+`）-> `同步下载并发` -> `失败重试次数` -> `故障时轮换代理节点` -> `Gelbooru WARP 代理` ->（仅开启时）`本地代理端口` -> `前往网络与下载 →`
- **步进器键盘**：聚焦数值框时支持 `ArrowUp` / `ArrowDown` 增减、`Enter` 立即提交、`Esc` 放弃本次编辑并还原。
- **搜索定位（`reveal-setting.ts`）**：命中 `同步 › 下载` 或 `网络与下载 › 标签词典下载` 时，先切换对应标签/展开 `<details>`，滚动目标行至视口居中，给目标行添加左侧 `2px solid #6EE7B7` 静态高亮条 1.6s，并将焦点移至该行主控件或 `tabindex="-1"` 行容器。

### 7. 窄屏与小屏适配（Responsive Breakpoints）

| 断点 | 布局变化 |
| --- | --- |
| `<= 960px` | 主内容区左右内边距由 `32px` 收敛至 `20px`；顶栏与标签栏同步收敛至 `20px`；主内容仍占满可用宽度。 |
| `<= 720px` | 侧栏由左侧 `224px` 竖栏转为顶部单行横向可滚导航条（保留搜索框在最上方，隐藏分组小标题）；顶栏高 `44px`；子标签栏在空间不足时允许右侧 `当前库：主图库` 折至标签栏下方一行（`height: auto; padding: 8px 14px`），不与三个标签挤压碰撞。 |
| `<= 540px` | `.settings-row` 允许右侧控件自动换至第二行左对齐（`flex-wrap: wrap; row-gap: 10px`），确保中文字标题与说明不挤成单字竖列；WARP 端口输入框扩至 `width: min(100%, 220px)`；步进器按钮与开关触控热区扩大至至少 `36px × 36px`（通过内边距或伪元素热区实现，不破坏紧凑视觉）。 |

### 8. 视觉锚点（Visual Anchors）

1. **第一锚点（定位锚）**：左侧 `同步` 激活项的 `2px` 薄荷绿竖条 + 顶栏 `设置 / 同步` + 标签栏 `下载` 的 `2px` 薄荷绿底线，三者组成从左到右的清晰定位链，0.5 秒内确认“我在当前库同步的下载页”。
2. **第二锚点（操作锚）**：右侧垂直对齐的控件列（3 个直角步进器 + 2 个薄荷绿开关 + 1 个等宽 `127.0.0.1:40000` 端口框），沿 `x = 1016px` 右缘形成整齐的扫描竖线。
3. **第三锚点（边界出口锚）**：底部由 `1px solid #262626` 托起的跨页跳转行与薄荷绿 `前往网络与下载 →`，在不打断主流程的前提下提供明确的应用级代理出口。

### 9. 验收标准（Acceptance Criteria）

- [ ] **零命名重复**：搜索“下载并发”仅返回 `同步下载并发`（排第一，定位到 `同步 › 下载`）与 `词典下载并发`（排第二，定位到 `网络与下载 › 标签词典下载` 并自动展开 `<details>`）。
- [ ] **作用域与保存模型严格隔离**：`网络与下载` 全项手动保存（含脏态提示、放弃更改、恢复默认）；`同步` 全项按当前 Vault 自动保存；两页之间不混用持久化机制。
- [ ] **参数范围与条件逻辑完整**：应用级词典并发 `1–10`、速率 `1–20`、单文件上限 `50 MiB–20 GiB`、代理模式三选一及手动地址校验、API/媒体连接测试；Vault 级来源并发 `1–8`、同步下载并发 `1–12`、重试 `0–5`、故障轮换、Gelbooru WARP 及开启时才显示的 `127.0.0.1` 端口 `1024–65535`。
- [ ] **视觉禁令零违规**：全页纯黑 `#000000` 底、白主文 `#FFFFFF`，无装饰卡片、无胶囊徽章、无章节上方浅灰副标题、无英文长破折号（`—`）、无无限循环持续动画。
- [ ] **边缘场景完备**：无 Vault 库时 `同步` 展示空态与直达 `索引` / `网络与下载` 入口；自动保存失败时仅标红失败行并提供行内 `重试` 与 `还原`；`检查同步环境` 不弹 `window.confirm` 且仅在工具异常时提示 `前往外部工具`；`重试失败任务` 使用行内两步确认。
- [ ] **键盘与窄屏可用**：仅用键盘可完成全部标签切换、数值调节、端口编辑与搜索定位，焦点环清晰；在 `1280×800` 单屏无纵向滚动，在 `540px` 窄屏无截断重叠。
- [ ] **全局文案一致**：`setup-center.ts` 与 `FirstRunWizard.tsx` 中不再把应用级词典限流称作通用“下载并发”。
