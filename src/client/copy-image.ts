import type { GalleryItem } from "./types";

export function canCopyImage(item?: GalleryItem): item is GalleryItem {
  return item?.mediaType === "image" || item?.mediaType === "animation";
}

let copyInFlight = false;

async function pngFrom(url: string): Promise<Blob> {
  const response = await fetch(url);
  if (!response.ok) throw new Error("图片读取失败（HTTP " + response.status + "）");
  const blob = await response.blob();
  const header = await blob.slice(0, 8).arrayBuffer();
  if (header.byteLength === 8 && new DataView(header).getBigUint64(0) === 0x89504e470d0a1a0an) {
    return blob.type === "image/png" ? blob : blob.slice(0, blob.size, "image/png");
  }
  const image = await createImageBitmap(blob).catch(() => { throw new Error("无法解码原图，请使用桌面端复制原文件"); });
  const canvas = document.createElement("canvas");
  try {
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法转换图片");
    ctx.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(
      data => data ? resolve(data) : reject(new Error("无法生成 PNG")), "image/png"));
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    image.close();
  }
}

export async function copyImage(original: string): Promise<void> {
  if (copyInFlight) throw new Error("正在复制上一张图片，请稍候");
  copyInFlight = true;
  try {
    const png = pngFrom(original);
    if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
      try {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      } catch (error) {
        await png;
        if (error instanceof DOMException && error.name === "NotAllowedError") throw new Error("浏览器拒绝写入剪贴板，请检查网站权限和窗口焦点");
        throw new Error("浏览器写入图片失败，请重试");
      }
      return;
    }
    // Plain HTTP LAN pages lack the asynchronous Clipboard API.
    const img = document.createElement("img");
    img.src = URL.createObjectURL(await png);
    img.style.cssText = "position:fixed;left:-100000px;top:0";
    const selection = window.getSelection();
    const saved = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
    try {
      document.body.append(img);
      await img.decode();
      const range = document.createRange();
      range.selectNode(img);
      selection?.removeAllRanges();
      selection?.addRange(range);
      if (!selection || !document.execCommand("copy")) throw new Error("当前浏览器不支持复制图片，请使用桌面端或 HTTPS");
    } finally {
      selection?.removeAllRanges();
      if (saved) selection?.addRange(saved);
      img.remove();
      URL.revokeObjectURL(img.src);
    }
  } finally {
    copyInFlight = false;
  }
}
