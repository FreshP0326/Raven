# Nano Banana 高保真界面示例图生成提示词与核查清单

> 目标工具：Antigravity `invoke_subagent` (`TypeName: "image-generator"`) -> `generate_image` (`gemini-nano-banana-3`)
> 目标比例：`3:2`（对应 `960×640 CSS px` 弹窗原比例，正视满幅、禁止拉伸）
> 风格参考：`C:\Users\Black201\Documents\New project 6\neon-site-review-1227\catalog-1440-light-default.png`

---

## 可直接复跑的完整提示词

```text
Generate a single high-fidelity desktop UI mockup image using Nano Banana for Raven's redesigned "站点与账号" (Sites & Accounts) modal dialog.

Reference visual style file (match its light theme palette, crisp flat UI aesthetic, icons, spacing, and typography feel):
C:\Users\Black201\Documents\New project 6\neon-site-review-1227\catalog-1440-light-default.png

Output requirements:
- Aspect ratio: 3:2 (representing a 960x640 CSS px modal rendered crisp at high resolution; if exact 960x640 is not supported, use exact 3:2 aspect ratio and report actual pixel dimensions, no stretching).
- Framing: Single flat UI viewport, straight-on orthographic front view, full-bleed modal filling the entire 3:2 canvas with subtle 16px rounded outer corners and crisp 1px #E5E7EB border. NO device bezels, NO monitor/laptop frame, NO 3D perspective, NO callout arrows, NO annotations, NO collage, NO watermarks.
- Style: Clean modern desktop app UI matching Raven's default light green theme. Flat hierarchy with hairline #E5E7EB dividers, NO decorative nested cards, NO em-dashes ("——" or "—"), crisp Simplified Chinese sans-serif typography (Microsoft YaHei / PingFang SC / Noto Sans SC style).
- Color palette:
  - Right workspace & header background: #FFFFFF
  - Left sidebar & bottom strip background: #F7F8F9
  - Hairline borders/dividers: #E5E7EB
  - Primary text: #18181B; Muted text: #6B7280
  - Primary green accent (primary button, search focus ring, 3px left active bar, connected status): #0F7B4E
  - Soft mint tint (connected strip & green badges): #EAF6F0
  - Warm amber badge ("待连接"): #FEF3DC background, #9A5B13 text
  - Soft neutral badge ("可选", "按实例"): #ECEFF2 background, #525866 text

Exact Layout & Simplified Chinese Copy (render EVERY Chinese character accurately and legibly):

1. TOP HEADER BAR (full width, ~56px height, white bg, 1px bottom border #E5E7EB):
   - Left: Bold title "站点与账号" (17px #18181B) next to a small light-gray rounded pill "12 个站点" (12px #6B7280).
   - Right: Search input box (~270px wide, 34px tall, rounded 8px, #F9FAFB bg, 1.5px #0F7B4E green focus border) with a magnifying glass icon and placeholder text "搜索站点或域名...", followed on the far right by a clean dark-gray "×" close icon.

2. MIDDLE TWO-COLUMN WORKSPACE (~488px height, split 30% left / 70% right):
   - LEFT SIDEBAR (~288px wide, #F7F8F9 bg, 1px right border #E5E7EB, compact vertical spacing so all 8 rows fit cleanly with zero clipping):
     - Top segmented filter bar (#EBEEF1 bg, rounded 8px, 3 equal tabs): active white pill "全部 12", inactive "待连接 2", inactive "已连接 3".
     - Small muted group heading (11px #6B7280): "需授权 · 4"
       - Row 1 (SELECTED ACTIVE ROW: white rounded-10 background, subtle shadow, 3px vertical #0F7B4E green indicator bar on left edge): blue Pixiv "p" icon + "Pixiv" + right green mint pill "● 已连接"
       - Row 2: black rounded-square white "X" logo icon + "X" + right warm amber pill "待连接"
       - Row 3: Instagram gradient camera icon + "Instagram" + right warm amber pill "待连接"
       - Row 4: blue Gelbooru "G" icon + "Gelbooru" + right green mint pill "已连接"
     - Small muted group heading (11px #6B7280): "可选与分实例 · 4"
       - Row 5: brown Danbooru box icon + "Danbooru" + right neutral gray pill "可选"
       - Row 6: blue Bluesky butterfly icon + "Bluesky" + right neutral gray pill "可选"
       - Row 7: green Misskey "Mi" icon + "Misskey" + right green mint pill "1 个实例"
       - Row 8: purple Mastodon "M" icon + "Mastodon" + right neutral gray pill "按实例"

   - RIGHT ACTION WORKSPACE (~672px wide, pure #FFFFFF bg, generous 24px horizontal padding, flat layout using 1px #E5E7EB dividers instead of boxed cards, clean whitespace at bottom with NO undo toast or unrelated site notice):
     - Site Identity Row: 36x36 rounded-10 blue Pixiv "p" icon + bold title "Pixiv" (18px) with muted subtitle "订阅画师与收藏" (12.5px #6B7280) + right-aligned green status pill "● 已连接".
     - 1px horizontal divider (#E5E7EB).
     - Connected Account Status Band (single flat #EAF6F0 rounded-10 banner, NO outer card border):
       - Left: green shield-checkmark icon + bold dark-green "已连接账号：mika_demo" + smaller muted line "上次验证：今天 14:20 · 连接正常"
       - Right: white button with 1px border "验证连接" + subtle text button "断开连接" (#6B7280)
     - 1px horizontal divider (#E5E7EB).
     - Direct Re-authorization Section (flat on white):
       - Semibold title "更换或更新授权" (14px #18181B)
       - Short muted description "在 Pixiv 官方页面重新授权后返回 Raven，无需手动配置。" (13px #6B7280)
       - Primary solid green button (#0F7B4E bg, white text, rounded 8px): "重新授权 Pixiv ↗"
     - 1px horizontal divider (#E5E7EB).
     - Quiet Status & Scope Notes (flat on white, compact 12.5px #6B7280):
       - Small semibold label "状态与异常说明" (#374151)
       - Line 1: "• 网络异常或触发限流时保留当前账号，稍后重试即可"
       - Line 2: "• 下载测试与链接检查已移至“添加订阅”步骤"

3. BOTTOM FULL-WIDTH ZERO-CONFIG STRIP (~96px height, spanning full 960px width across both columns, #F7F8F9 bg, 1px top border #E5E7EB):
   - Top row: semibold "公开内容优先 · 4" (13px #18181B) + muted caption "无需右栏配置，直接粘贴链接订阅，受限作品另行提示" (12px #6B7280).
   - Bottom row: 4 equal-width flat columns (NO bordered cards, crisp icons and aligned text):
     - Col 1: blue ArtStation triangle icon + "ArtStation" + muted sub-label "公开优先"
     - Col 2: blue Behance "Bē" icon + "Behance" + muted sub-label "公开优先"
     - Col 3: red Pinterest "P" icon + "Pinterest" + muted sub-label "公开优先"
     - Col 4: pink Bilibili TV icon + "Bilibili" + muted sub-label "专栏"
```

---

## 生成后必检清单（容量恢复后执行）

1. **画幅与构图**：严格单视口正视满幅 `3:2`（无显示器/笔记本外框、无透视倾斜、无标注箭头或拼贴）。
2. **12 站完整与计数一致**：左栏 8 站（`需授权 · 4` + `可选与分实例 · 4`）+ 底栏 4 站（ArtStation / Behance / Pinterest / Bilibili），分段计数 `全部 12 / 待连接 2 / 已连接 3` 与列表状态完全吻合。
3. **关键控件无遗漏与无状态矛盾**：顶栏搜索框 + 关闭键；左栏 X / Instagram 为 `待连接`（与 `待连接 2` 一致）；右栏 Pixiv 副文案为 `订阅画师与收藏`（无 `OAuth` 字样），包含 `验证连接`、`断开连接`、`重新授权 Pixiv ↗`，且无与 Pixiv 无关的撤销条；底栏标题为 `公开内容优先 · 4`，Bilibili 标注 `专栏`。
4. **品牌图标与中文清晰度**：检查 X 图标是否为黑底白 X、各中文字符有无错字/糊字、是否出现禁用词（`gallery-dl`、`Cookie`、`测试同步`）或长破折号（`——`、`—`）。
5. **无装饰卡片**：右栏与底栏不得出现多层圆角描边卡片堆叠。
