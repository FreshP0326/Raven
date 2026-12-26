import { existsSync } from "node:fs";
import { inspectFormatTools } from "../src/server/format-tools.js";

if (existsSync(".env")) process.loadEnvFile(".env");

for (const tool of await inspectFormatTools()) {
  const status = tool.state === "available" ? tool.version : tool.state === "missing" ? "未找到" : "无法运行或版本不匹配";
  console.log(`${tool.name}  ${status}`);
  for (const group of tool.formats) {
    const usage = group.plugin === "video" ? "视频首帧" : group.conditional ? "部分文件" : "静态预览";
    console.log(`  ${usage}  ${group.extensions.join(" ")}`);
  }
  console.log(`  配置  ${tool.variable}    下载  ${tool.download}\n`);
}
