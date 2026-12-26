export type SettingsSectionId =
  | "setup"
  | "thumbnails"
  | "general"
  | "conversion"
  | "controls"
  | "preview"
  | "shortcuts"
  | "notifications"
  | "security"
  | "index"
  | "sync"
  | "similarity"
  | "network"
  | "tools"
  | "sites"
  | "remote"
  | "about";

export type SettingsSectionGroup = "basic" | "interaction" | "system";

export interface SettingsSectionMeta {
  id: SettingsSectionId;
  label: string;
  group: SettingsSectionGroup;
  description: string;
  keywords: readonly string[];
  adminOnly?: boolean;
}

export const SETTINGS_GROUP_LABELS: Record<SettingsSectionGroup, string> = {
  basic: "外观",
  interaction: "浏览与交互",
  system: "系统",
};

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  {
    id: "setup",
    label: "开始使用",
    group: "basic",
    description: "查看图库、账号、网络、远程访问与分享的实时配置状态，或重新运行首次引导",
    keywords: ["开始", "引导", "向导", "配置中心", "首次", "检查", "状态", "setup", "wizard", "onboarding"],
    adminOnly: true,
  },
  {
    id: "general",
    label: "常用",
    group: "basic",
    description: "配色模式、主题、UI 缩放比例、顶部栏隐藏方式、侧栏数量显示与开机自动启动",
    keywords: ["常用", "通用", "外观", "配色", "主题", "深色", "浅色", "跟随系统", "缩放", "顶部栏", "隐藏", "手动隐藏", "自动隐藏", "移动端", "数量", "开机", "自启动", "启动项", "general"],
  },
  { id: "thumbnails", label: "缩略图", group: "basic", description: "调整缩略图像素尺寸并对照实际效果", keywords: ["缩略图", "尺寸", "清晰度", "质量", "省流", "thumbnail"] },
  {
    id: "controls",
    label: "操控",
    group: "interaction",
    description: "鼠标滚轮、悬停放大、双击文件、滚轮按键与空格键行为",
    keywords: ["左栏", "侧边栏", "文件夹", "重命名", "展开", "收起", "导航", "sidebar", "操控", "控制", "鼠标", "滚轮", "悬停", "放大", "双击", "中键", "空格", "快速预览", "翻页", "默认软件", "本软件打开", "controls"],
  },
  {
    id: "preview",
    label: "预览",
    group: "interaction",
    description: "放大细节、记住位置、默认看图比率、旋转图片模式与透明网格背景",
    keywords: ["字体", "样文", "预览", "图像", "查看器", "灯箱", "像素化", "平滑", "位置", "比率", "原始大小", "旋转", "透明网格", "棋盘格", "preview"],
  },
  {
    id: "shortcuts",
    label: "快捷键",
    group: "interaction",
    description: "自定义导航、视图切换与查看器快捷键及生效条件",
    keywords: ["快捷键", "键盘", "热键", "绑定", "录制", "json", "shortcuts", "keyboard"],
  },
  {
    id: "notifications",
    label: "通知",
    group: "system",
    description: "提示音效与弹出通知总开关及各操作独立通知设置",
    keywords: ["通知", "音效", "声音", "弹出", "提醒", "提示", "消息", "试听", "notifications"],
  },
  {
    id: "security",
    label: "安全与分享",
    group: "system",
    description: "管理员口令、访客权限与预览、分享链接和登录设备管理",
    keywords: ["安全", "登录", "设备", "会话", "账号", "退出", "撤销", "密码", "口令", "访客", "游客", "分享", "预览", "security", "share", "guest"],
    adminOnly: true,
  },
  {
    id: "network", label: "网络与下载", group: "system", adminOnly: true,
    description: "代理配置、站点连通性诊断、下载并发、请求速率与单文件上限",
    keywords: ["网络", "下载", "代理", "连接", "诊断", "并发", "速率", "视频", "文件上限", "network"],
  },
  {
    id: "sites", label: "站点与账号", group: "system", adminOnly: true,
    description: "统一管理 Pixiv、Danbooru、Gelbooru、X 凭据与下载组件能力验证",
    keywords: ["站点", "账号", "登录", "pixiv", "danbooru", "gelbooru", "twitter", "api key", "cookie", "refresh", "gallery-dl", "组件", "下载验证", "sites"],
  },
  {
    id: "tools", label: "外部工具", group: "system", adminOnly: true,
    description: "检查下载、视频与归档工具，选择本机程序",
    keywords: ["组件", "下载", "检测", "诊断", "工具", "路径", "gallery-dl", "ffmpeg", "7-zip", "7z"],
  },
  {
    id: "remote", label: "远程访问", group: "system", adminOnly: true,
    description: "配置本机/局域网/公网 HTTPS 访问、手机扫码与 Windows 防火墙引导",
    keywords: ["远程", "局域网", "公网", "手机", "扫码", "二维码", "tailscale", "cloudflare", "tunnel", "端口", "防火墙", "https", "remote", "lan"],
  },
  {
    id: "index",
    label: "索引",
    group: "system",
    description: "素材库路径、索引监控、运行状态与数据库备份恢复",
    keywords: ["索引", "素材库", "备份", "恢复", "数据库", "路径", "迁移", "端口", "快照", "审计", "挂载", "弹出", "Vault", "自动发现", "index"],
    adminOnly: true,
  },
  {
    id: "conversion", label: "导入与转换", group: "system", adminOnly: true,
    description: "图片处理、导入后自动转换、压缩画质与进阶编码参数",
    keywords: ["转换", "avif", "webp", "并发", "格式", "节省", "编码强度"],
  },
  {
    id: "similarity", label: "相似度清理", group: "system", adminOnly: true,
    description: "按画师文件夹检查相似图片，设置手动与自动清理阈值",
    keywords: ["相似度", "相似图片", "重复图片", "清理", "pHash", "自动清理", "手动清理", "similarity"],
  },
  {
    id: "sync", label: "同步", group: "system", adminOnly: true,
    description: "后台同步、画师头像来源与优先级、下载、限流恢复、环境诊断",
    keywords: ["画师", "头像", "avatar", "Pixiv", "X", "Twitter", "社交媒体", "同步", "进度", "监控", "调度", "下载", "限流", "代理", "诊断", "gallery-dl"],
  },
  {
    id: "about", label: "关于", group: "system",
    description: "版本信息、更新记录、项目许可、第三方声明、字体与源码",
    keywords: ["Raven", "about", "version", "license", "版权", "开源", "日志"],
  },
] as const;

export function getVisibleSettingsSections(isAdmin: boolean): SettingsSectionMeta[] {
  return SETTINGS_SECTIONS.filter((section) => isAdmin || !section.adminOnly);
}

export function filterSettingsSections(
  sections: readonly SettingsSectionMeta[],
  rawQuery: string,
): SettingsSectionMeta[] {
  const query = rawQuery.trim().toLocaleLowerCase();
  if (!query) return [...sections];
  return sections.filter((section) => {
    if (section.label.toLocaleLowerCase().includes(query)) return true;
    if (section.description.toLocaleLowerCase().includes(query)) return true;
    return section.keywords.some((keyword) => keyword.toLocaleLowerCase().includes(query));
  });
}

export function resolveActiveSettingsSection(
  sections: readonly SettingsSectionMeta[],
  requested: SettingsSectionId,
): SettingsSectionMeta {
  return sections.find((section) => section.id === requested) ?? sections[0] ?? SETTINGS_SECTIONS[0];
}
