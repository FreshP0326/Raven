import { useMemo } from "react";
import { encodeQr } from "../qr";

function buildQrPath(value: string, quiet: number): { total: number; d: string; size: number; modules: boolean[][] } | null {
  try {
    const qr = encodeQr(value);
    const total = qr.size + quiet * 2;
    const parts: string[] = [];
    for (let y = 0; y < qr.size; y++) {
      for (let x = 0; x < qr.size; x++) {
        if (qr.modules[y]![x]) parts.push(`M${x + quiet},${y + quiet}h1v1h-1z`);
      }
    }
    return { total, d: parts.join(""), size: qr.size, modules: qr.modules };
  } catch {
    return null;
  }
}

export function downloadQrPng(value: string, filename = "share-qrcode.png", pixelSize = 512): boolean {
  const qr = buildQrPath(value, 4);
  if (!qr || typeof document === "undefined") return false;
  const canvas = document.createElement("canvas");
  canvas.width = pixelSize;
  canvas.height = pixelSize;
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;

  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, pixelSize, pixelSize);
  const scale = pixelSize / qr.total;
  ctx.fillStyle = "#111";
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (qr.modules[y]![x]) {
        const px = Math.floor((x + 4) * scale);
        const py = Math.floor((y + 4) * scale);
        const pw = Math.ceil((x + 5) * scale) - px;
        const ph = Math.ceil((y + 5) * scale) - py;
        ctx.fillRect(px, py, pw, ph);
      }
    }
  }

  const triggerDownload = (href: string, revoke?: boolean) => {
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    if (revoke) setTimeout(() => URL.revokeObjectURL(href), 1500);
  };

  if (typeof canvas.toBlob === "function") {
    canvas.toBlob((blob) => {
      if (blob) triggerDownload(URL.createObjectURL(blob), true);
    }, "image/png");
  } else {
    triggerDownload(canvas.toDataURL("image/png"));
  }
  return true;
}

export function QrCode({
  value,
  label,
  size = 148,
  padding = 0,
}: {
  value: string;
  label: string;
  size?: number;
  padding?: number;
}) {
  const quiet = padding > 0 ? 1 : 4;
  const path = useMemo(() => buildQrPath(value, quiet), [value, quiet]);

  if (!path) return null;
  return (
    <svg
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${path.total} ${path.total}`}
      shapeRendering="crispEdges"
      style={{
        display: "block",
        boxSizing: "border-box",
        padding,
        flexShrink: 0,
        background: "#fff",
        borderRadius: 10,
        border: "1px solid var(--line)",
      }}
    >
      <rect width={path.total} height={path.total} fill="#fff" />
      <path d={path.d} fill="#111" />
    </svg>
  );
}
