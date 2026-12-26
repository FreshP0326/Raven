import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function signingConfig(env) {
  const thumbprint = (env.RAVEN_SIGN_CERT_SHA1 ?? env.EAGLE_SIGN_CERT_SHA1)?.trim();
  if (!thumbprint) {
    if ((env.RAVEN_REQUIRE_SIGNING ?? env.EAGLE_REQUIRE_SIGNING) === "1") throw new Error("需要正式签名证书 RAVEN_SIGN_CERT_SHA1");
    return null;
  }
  if (!/^[a-f0-9]{40}$/i.test(thumbprint)) throw new Error("证书指纹须为 40 位十六进制");
  const timestamp = new URL((env.RAVEN_SIGN_TIMESTAMP_URL ?? env.EAGLE_SIGN_TIMESTAMP_URL) || "http://timestamp.digicert.com");
  if (!["http:", "https:"].includes(timestamp.protocol)) throw new Error("时间戳服务须使用 HTTP 或 HTTPS");
  return { tool: (env.RAVEN_SIGNTOOL_PATH ?? env.EAGLE_SIGNTOOL_PATH) || "signtool.exe", thumbprint, timestamp: timestamp.href };
}

export function signFile(config, path, run = execFileSync) {
  const options = { stdio: "inherit", windowsHide: true };
  run(config.tool, ["sign", "/sha1", config.thumbprint, "/fd", "SHA256", "/tr", config.timestamp, "/td", "SHA256", path], options);
  run(config.tool, ["verify", "/pa", "/all", "/tw", "/v", path], options);
}

// Inno expands $f to a quoted filename for both Setup and Uninstall.
export function innoSigningArgs() {
  const quote = path => "$q" + path.replaceAll("$", () => "$$") + "$q";
  return ["/DSignedBuild", "/Sraven=" + quote(process.execPath) + " " + quote(fileURLToPath(import.meta.url)) + " $f"];
}

if (import.meta.main) {
  const config = signingConfig(process.env);
  if (!config || !process.argv[2]) throw new Error("缺少签名证书或待签文件");
  signFile(config, process.argv[2]);
}
