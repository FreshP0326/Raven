import { useState } from "react";
import { api } from "../api";
import "./read-feed.css";

type Props = {
  profileId: string;
  creatorId?: string;
  unreadOnly: boolean;
  onChanged: () => void | Promise<void>;
};

async function dismiss(button: HTMLButtonElement, unreadOnly: boolean) {
  const gallery = button.closest(".gallery-scroll");
  if (!gallery || matchMedia("(prefers-reduced-motion: reduce)").matches) return [];
  const bounds = gallery.getBoundingClientRect();
  const selector = unreadOnly ? ".image-tile, [data-unread-count]" : "[data-unread-count]";
  const targets = [...gallery.querySelectorAll<HTMLElement>(selector)].filter(element => {
    const rect = element.getBoundingClientRect();
    return rect.bottom > bounds.top && rect.top < bounds.bottom;
  });
  // Individual transforms preserve the virtual gallery's translate3d positions.
  const animations = targets.map((element, index) => element.animate([
    { scale: 1, rotate: "0deg", opacity: 1 },
    { scale: 1.04, offset: 0.2 },
    { scale: 0, rotate: unreadOnly ? "10deg" : "0deg", opacity: 0 },
  ], {
    duration: unreadOnly ? 320 : 220,
    delay: index * Math.min(36, 180 / Math.max(1, targets.length)),
    easing: "cubic-bezier(0.32, 0, 0.67, 0)",
    fill: "forwards",
  }));
  animations.push(button.animate([
    { transform: "none" },
    { transform: "translateY(-6px) rotate(8deg)", offset: 0.3 },
    { transform: "translateY(24px) scale(0)", opacity: 0 },
  ], {
    duration: 280,
    delay: unreadOnly ? Math.min(200, targets.length * 36) : 60,
    easing: "cubic-bezier(0.32, 0, 0.67, 0)",
    fill: "forwards",
  }));
  await Promise.allSettled(animations.map(animation => animation.finished));
  return animations;
}

export function ReadFeedButton({ profileId, creatorId, unreadOnly, onChanged }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const label = creatorId !== undefined ? "一键已读 · 仅当前创作者" : "一键已读";

  async function markRead(button: HTMLButtonElement) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const scope = creatorId === undefined ? { action: "readFeed" } : { action: "readCreatorFeed", id: creatorId };
      await api("/api/admin/creators", {
        method: "POST", headers: { "x-raven-admin": "1" }, body: JSON.stringify({ profileId, ...scope }),
      });
      // Kick off count/state refresh immediately in parallel with the exit animation when not clearing tiles.
      if (!unreadOnly) {
        await Promise.all([dismiss(button, false), Promise.resolve(onChanged())]);
      } else {
        const animations = await dismiss(button, true);
        try {
          await onChanged();
        } finally {
          animations.forEach(animation => animation.cancel());
        }
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "标记已读失败");
    } finally {
      setBusy(false);
    }
  }

  return <div className="read-feed">
    {error && <span role="alert">{error}</span>}
    <button type="button" disabled={busy} aria-label={label} onClick={event => void markRead(event.currentTarget)}>
      <svg viewBox="0 0 48 48" aria-hidden="true" stroke="var(--accent-ink)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
        <rect x="4" y="11" width="40" height="29" rx="5" fill="var(--accent)" />
        <path d="M6 14L24 28 42 14" fill="none" />
        <circle cx="34" cy="34" r="11" fill="var(--surface-raised)" stroke="var(--accent)" />
        <path d="M29 34l3 3 7-7" fill="none" stroke="var(--accent)" />
      </svg>
    </button>
  </div>;
}
