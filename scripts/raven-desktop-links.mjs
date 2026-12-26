// @ts-check

/**
 * @typedef {{ action: "ignore" }
 *   | { action: "download"; url: string }
 *   | { action: "media-window"; url: string }
 *   | { action: "external"; url: string }} DesktopWindowOpenDecision
 */

/**
 * @typedef {{ action: "allow" }
 *   | { action: "block" }
 *   | { action: "external"; url: string }} MediaWindowNavigationDecision
 */

/**
 * @param {string} url
 * @param {string | null | undefined} localUrl
 * @returns {DesktopWindowOpenDecision}
 */
export function classifyDesktopWindowOpen(url, localUrl) {
  const target = URL.parse(url);
  if (!target || (target.protocol !== "http:" && target.protocol !== "https:") || target.username || target.password) {
    return { action: "ignore" };
  }
  const local = localUrl ? URL.parse(localUrl) : null;
  if (local && target.origin === local.origin && !/%(?:2e|2f|5c)/i.test(target.pathname)) {
    if (/^\/media\/[^/]+\/download$/.test(target.pathname)) {
      return { action: "download", url: target.href };
    }
    if (
      /^\/media\/[^/]+\/(?:original|preview|thumbnail)(?:\.webp)?$/.test(target.pathname) ||
      /^\/media\/creator-avatar\/[^/]+(?:\.webp)?$/.test(target.pathname)
    ) {
      return { action: "media-window", url: target.href };
    }
  }
  return { action: "external", url: target.href };
}

/**
 * @param {string} url
 * @param {string} allowedUrl
 * @param {string | null | undefined} localUrl
 * @returns {MediaWindowNavigationDecision}
 */
export function classifyMediaWindowNavigation(url, allowedUrl, localUrl) {
  const target = URL.parse(url);
  if (!target || (target.protocol !== "http:" && target.protocol !== "https:") || target.username || target.password) {
    return { action: "block" };
  }
  const allowed = URL.parse(allowedUrl);
  if (allowed && target.href === allowed.href) {
    return { action: "allow" };
  }
  const local = localUrl ? URL.parse(localUrl) : null;
  if (local && target.origin === local.origin) {
    return { action: "block" };
  }
  return { action: "external", url: target.href };
}
