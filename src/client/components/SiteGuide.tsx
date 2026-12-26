import { ArrowUpRight, ChevronDown } from "lucide-react";
import { useState } from "react";
import { downloads, isPublicSite, isUnsupportedSite, type SiteId } from "../site-registry";

function guide(id: SiteId, domain: string) {
  if (isUnsupportedSite(id)) return {
    url: "", link: "",
    steps: ["该站点当前版本暂不支持作为同步源，后续版本再评估支持。"],
  };
  if (isPublicSite(id)) return {
    url: downloads[id][0], link: "打开站点",
    steps: [downloads[id][1], "创作者主页同步默认仅下载动态图片；在「同步设置」允许下载视频后，可通过 yt-dlp 同步投稿视频。", "可选：展开下方登录配置填入 Bilibili Cookie（Netscape 格式）以降低风控。"],
  };
  switch (id) {
    case "pixiv": return {
      url: "https://www.pixiv.net/", link: "登录 Pixiv",
      steps: ["用 Chrome 或 Edge 登录 Pixiv，停在首页。", "按 F12，打开「应用程序（Application）→ 存储 → Cookie → https://www.pixiv.net」。", "搜索 PHPSESSID，复制「值」到下方同名框。配置 PHPSESSID 后即可浏览收藏与同步画师作品。"],
    };
    case "danbooru": return {
      url: "https://danbooru.donmai.us/api_keys", link: "打开 API Keys",
      steps: ["登录后点 My Account → Profile，把个人资料页上的账号名填入「用户名」，不要用邮箱。", "进入 API Keys，选择 New API Key，按提示确认密码，创建用于读取作品的密钥。", "复制新密钥的完整值到「API Key」。若只看到遮罩且无法查看原值，请新建一枚。"],
    };
    case "gelbooru": return {
      url: "https://gelbooru.com/index.php?page=account&s=options", link: "打开账号选项",
      steps: ["登录后进入 My Account → Options，在页面中查找 API Access 或 API Key。", "在页面给出的参数串里，复制 user_id= 后的数字，填入「用户 ID」。", "复制 api_key= 后到下一个 & 或末尾之间的值，填入「API Key」。不用复制整条链接。"],
    };
    case "x": return {
      url: "https://x.com/home", link: "打开 X",
      steps: ["在 Chrome 或 Edge 登录自己的 X 账号，打开 x.com 首页。", "按 F12，点「应用程序（Application）→ 存储 → Cookie → https://x.com」。", "依次搜索 auth_token 和 ct0，分别复制同一会话中两行的「值」到同名输入框。ct0 末尾是数字 0。", "绑定创作者主页（如 https://x.com/用户名）后仅下载创作者发布的图片，设置允许时同时下载视频。"],
    };
    case "misskey": return {
      url: domain && "https://" + domain + "/settings/api", link: "打开实例 API 设置",
      steps: ["公开创作者主页（如 https://misskey.io/@用户名）通常无需访问令牌即可同步。", "如需访问受限实例，在「设置 → API → 发行访问令牌」生成令牌并填入下方。", "同步时仅下载创作者本人发布的图片（不含转发/回复父帖），设置允许时同时下载视频。"],
    };
    case "mastodon": return {
      url: domain && "https://" + domain + "/settings/applications", link: "打开实例开发设置",
      steps: ["公开创作者主页（如 https://mastodon.social/@用户名）通常无需访问令牌即可同步。", "如需访问需登录的实例，在「偏好设置 → 开发 → 新建应用」获取 Your access token 填入下方。", "同步时仅下载创作者本人发布的图片（不含转发），设置允许时同时下载视频。"],
    };
    case "bluesky": return {
      url: "https://bsky.app/", link: "打开 Bluesky",
      steps: ["绑定创作者主页（如 https://bsky.app/profile/handle）即可通过公开接口同步，无需登录凭据。", "同步时仅下载创作者本人发布的图片（不含转帖与引用帖媒体），设置允许时同时下载视频。"],
    };
    default: return {
      url: "", link: "",
      steps: ["该站点当前版本暂不支持作为同步源。"],
    };
  }
}

export function SiteGuide({ id, domain }: { id: SiteId; domain: string }) {
  const [sync, setSync] = useState(false);
  const { url, link, steps } = guide(id, domain);
  return <details open className="catalog-guide">
    <summary>配置教程<ChevronDown size={16} /></summary>
    <div className="catalog-links">
      {id === "pixiv" && <>
        <button type="button" aria-pressed={!sync} onClick={() => setSync(false)}>网页会话</button>
        <button type="button" aria-pressed={sync} onClick={() => setSync(true)}>同步令牌</button>
      </>}
      {url && !sync && <a href={url} target="_blank" rel="noopener noreferrer">{link}<ArrowUpRight size={13} /></a>}
    </div>
    {sync ? <ol>
      <li><span>在已安装 gallery-dl 的电脑上打开 PowerShell，运行 <code>gallery-dl oauth:pixiv</code>。</span></li>
      <li>在打开的 Pixiv 授权页按 F12，切到「网络（Network）」后再登录。按终端提示找到 callback 请求中的 code，30 秒内回填到本机终端并回车。</li>
      <li>从终端输出中复制 refresh-token 的值填入下方同步令牌框，不含引号。不要把一次性 code 填到 Raven。</li>
    </ol> : <ol>{steps.map(step => <li key={step}>{step}</li>)}</ol>}
    {(id === "pixiv" || id === "x") && <small>会话等同登录权限，请勿分享或截图。</small>}
  </details>;
}
