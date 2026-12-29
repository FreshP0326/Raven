import { NOTIFICATION_EVENTS } from "./notifications";
import { SHORTCUT_COMMANDS, SHORTCUT_GROUP_LABELS } from "./shortcuts";
import { filterSettingsSections, type SettingsSectionId, type SettingsSectionMeta } from "./settings-sections";

type Entry = string | readonly [label: string, aliases: string, fallback?: string];
type Group = { tab?: string; entries: readonly Entry[] };

const catalog: Record<SettingsSectionId, Group[]> = {
  about: [{ entries: [["更新记录", "版本 日志 version"], ["项目许可", "license 版权"], "第三方声明", ["字体与源码", "开源"]] }],
  setup: [{ entries: ["配置总览", ["重新打开向导", "首次引导 wizard"], "使用场景", "配置清单"] }],
  general: [{ entries: [
    ["配色模式", "深色 浅色 跟随系统"], ["主题", "星夜 绯樱 森野 深海 余烬"], ["UI 缩放比例", "界面缩放"],
    ["顶部栏与侧边栏隐藏方式", "自动隐藏 手动隐藏"], "在侧栏显示图片数量", ["开机自动启动", "开机自启动 启动项"],
  ] }],
  thumbnails: [{ entries: ["效果预览", "透明缩略图背景", ["最大宽度", "缩略图尺寸 清晰度 质量 省流"]] }],
  controls: [{ entries: [
    ["鼠标滚轮", "上下移动 左右翻页 缩放图片"], "悬停放大", ["双击文件", "默认软件 本软件打开"],
    ...(typeof window !== "undefined" && window.ravenDesktop?.copyOriginals
      ? [["复制图片时转为 JPG", "剪贴板 JPEG Ctrl+C 格式转换"] as const] : []),
    ["滚轮按键", "中键 新窗口 复制原图链接"], ["空格键", "快速预览 滚动页面"], ["双击左侧栏项目", "侧边栏 文件夹 展开 收起 重命名"],
  ] }],
  preview: [{ entries: [
    ["放大细节", "像素化 平滑显示"], "记住上次查看位置", ["默认看图比率", "原始大小 智能判断"],
    "旋转图片", ["透明网格背景", "棋盘格"], "字体缩略图样文",
  ] }],
  shortcuts: [{ entries: [["添加快捷键", "录制 生效条件"], "编辑 JSON 配置",
    ...SHORTCUT_COMMANDS.map(({ label, group }) => [label, SHORTCUT_GROUP_LABELS[group], "添加快捷键"] as const),
  ] }],
  notifications: [{ entries: [["提示音效", "声音 试听"], ["弹出通知", "消息 提醒"],
    ...NOTIFICATION_EVENTS.map(({ label, description }) => [label, description] as const),
  ] }],
  security: [
    { tab: "口令与设备", entries: [["管理员口令", "密码"], "当前口令", "新口令", "确认新口令", "修改后退出其他设备会话", ["登录设备", "撤销 会话"]] },
    { tab: "访客权限", entries: ["访客权限", ["启用访客口令登录", "游客"], "允许访客下载原图", "授权文件夹", ["设置访客口令", "更换访客口令", "更换访客口令"], "有效期", ["自定义过期时间", "", "有效期"], "以访客身份预览"] },
    { tab: "分享链接", entries: ["分享链接"] },
  ],
  network: [{ entries: [["测试连接", "站点连通性 诊断"], "代理模式", ["代理地址", "HTTP HTTPS SOCKS5", "代理模式"], "标签词典下载", "词典下载并发", ["词典请求速率", "限速"], ["单文件上限", "文件大小 视频"]] }],
  sites: [{ entries: ["添加站点", ["Pixiv", "Cookie refresh token", "添加站点"], ["Danbooru", "API key", "添加站点"],
    ["Gelbooru", "API key", "添加站点"], ["X", "Twitter", "添加站点"], ["组件状态与下载验证", "gallery-dl"]] }],
  tools: [{ entries: [["gallery-dl", "下载"], ["FFmpeg", "视频"], ["7-Zip", "7z 归档"]] }],
  remote: [{ entries: [
    "访问模式", "仅本机访问", "局域网访问", ["公网访问引导", "HTTPS Tailscale Cloudflare Tunnel"],
    "监听端口", ["扫码访问当前选中地址", "手机 二维码", "局域网访问"], ["Windows 防火墙放行指引", "", "局域网访问"],
    ["HTTPS 公网访问地址", "", "公网访问引导"], ["同时允许局域网手机通过 HTTP 访问", "", "公网访问引导"],
  ] }],
  index: [
    { tab: "素材库", entries: ["运行状态", "索引任务", "上次同步", "素材库文件", "Eagle API 加速", "调色板索引",
      "筛选元数据", "自动恢复", "我的素材库", ["修复路径", "当前素材库路径"], ["添加已有库", "添加已有素材库路径"], ["新建 Vault 库", "新建Vault-V1目录路径 新Vault名称"], "自动发现"] },
    { tab: "备份与维护", entries: ["索引数据库", ["索引备份记录", "恢复", "索引数据库"], ["Vault-V1 引擎", "快照", "索引数据库"],
      "创建备份", "从异盘备份重建", ["一致性快照", "", "索引数据库"], ["安全弹出", "", "索引数据库"],
      ["重新挂载 Vault-V1", "", "索引数据库"], ["完整性审计", "", "索引数据库"],
      ["异盘增量备份", "异盘备份目标目录", "索引数据库"]] },
    { tab: "Eagle 迁移", entries: ["迁移到 Vault-V1", "选择已有 Eagle 库", "源 Eagle 素材库路径", "目标 Vault-V1 目录路径",
      "迁移后新 Vault 名称", "高级迁移参数", "文件模式", "并发度", "事务批大小"] },
  ],
  conversion: [{ entries: ["导入后自动转换", "自动转换成功后替换原图",
    ["目标格式", "AVIF WebP PNG", "导入后自动转换"], ["压缩画质", "质量", "导入后自动转换"],
    ...["进阶编码参数", "编码强度", "同时转换", "源文件最小大小", "最小节省比例"].map(label => [label, "进阶编码参数", "导入后自动转换"] as const),
  ] }],
  similarity: [{ entries: [["清理方式", "pHash 重复图片"], "手动清理阈值", "自动清理阈值", "检查全部画师文件夹"] }],
  sync: [
    { tab: "规则与调度", entries: [
      "默认下载站", "自定义全局下载站", ["来源策略", "优先级 全部尝试"], ["新作品处理", "自动入库 待审核"],
      ["社交平台同步视频", "社交媒体 Twitter X Misskey Mastodon Bluesky Bilibili"],
      ["每次同步上限", "同步数量 上限 限制 每批上限"],
      ["后台自动同步", "定时调度"], ["默认周期", "", "后台自动同步"], ["启动时自动补跑", "", "后台自动同步"],
      ["同步时段", "", "后台自动同步"], ["周期（小时）", "自定义周期", "默认周期"],
      ["开始时间（整点）", "", "同步时段"], ["结束时间（整点）", "", "同步时段"], ["画师头像", "avatar 优先顺序 Pixiv"],
      "导入画师时自动获取头像", "为已有画师补全头像", "重新刷新全部头像",
    ] },
    { tab: "下载", entries: [["来源并发", "枚举并发"], "同步下载并发", ["失败重试次数", "网络重试"],
      ["故障时轮换代理节点", "网络故障自动换节点"], ["Gelbooru WARP 代理", "SOCKS5"], ["本地代理端口", "", "Gelbooru WARP 代理"]] },
    { tab: "维护", entries: [["检查同步环境", "检查环境 环境诊断 导出环境报告"], "重试失败任务", ["补齐发布时间", "插图 发布日期 作品时间"]] },
  ],
};

export interface SettingsHit {
  section: SettingsSectionMeta;
  label: string;
  tab?: string;
  fallback?: string;
}

const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, "");

export function searchSettings(sections: readonly SettingsSectionMeta[], raw: string): SettingsHit[] {
  const query = normalize(raw);
  if (!query) return [];
  const hits: SettingsHit[] = [];
  const pages = filterSettingsSections(sections, raw);
  for (const section of sections) {
    const start = hits.length;
    for (const { tab, entries } of catalog[section.id]) {
      for (const entry of entries) {
        const [label, aliases, fallback] = typeof entry === "string" ? [entry, ""] : entry;
        if (normalize(label).includes(query) || normalize(aliases).includes(query)
          || (tab && normalize(tab).includes(query))) {
          hits.push({ section, label, tab, fallback });
        }
      }
    }
    if (pages.includes(section) && (hits.length === start || section.label.includes(query))) {
      hits.push({ section, label: section.label });
    }
  }
  const rank = (hit: SettingsHit) => query === "下载并发" && hit.section.id === "sync" ? -1 : normalize(hit.label) === query ? 0
    : hit.label === hit.section.label ? 3 : normalize(hit.label).includes(query) ? 1 : 2;
  return hits.sort((a, b) => rank(a) - rank(b));
}
