import { getUiZoomFactor } from "../ui-preferences";
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Heart, type LucideIcon } from "lucide-react";
import { StarRatingInput } from "./StarRatingInput";
import "./context-menu.css";

export type PointMenu = { x: number; y: number };
type Branch = {
  open: HTMLElement | null;
  show: (node: HTMLElement | null, now?: boolean) => void;
  close: () => void;
  glass: boolean;
};
const Menu = createContext<Branch | null>(null);
export function nativeMenu(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.isContentEditable || !!target.closest("input,textarea,select"));
}

export function ContextMenu({
  x,
  y,
  children,
  onClose,
  glass = false,
  parent,
  stacked = false,
}: PointMenu & {
  children: ReactNode;
  onClose: () => void;
  glass?: boolean;
  parent?: HTMLElement;
  stacked?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<HTMLElement | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const ancestor = useContext(Menu);
  const close = ancestor?.close ?? onClose;
  function show(node: HTMLElement | null, now = false) {
    clearTimeout(timer.current);
    if (now) setOpen(node);
    else timer.current = window.setTimeout(() => setOpen(node), 120);
  }
  const dismiss = useRef(onClose);
  dismiss.current = onClose;
  useLayoutEffect(() => {
    const el = panel.current!;
    const previous = document.activeElement;
    const previousPanel = stacked ? parent?.closest<HTMLElement>(".ctx-panel") : null;
    if (previousPanel) previousPanel.style.visibility = "hidden";
    const place = () => {
      const zoom = getUiZoomFactor();
      el.style.maxHeight = (innerHeight - 12) / zoom + "px";
      el.style.maxWidth = (innerWidth - 12) / zoom + "px";
      const { width, height } = el.getBoundingClientRect();
      const rect = parent?.getBoundingClientRect();
      const left = previousPanel ? previousPanel.getBoundingClientRect().left : rect ? rect.right + 9 : Number.isFinite(x) ? x : 6;
      const top = previousPanel ? previousPanel.getBoundingClientRect().top : rect ? rect.top - 6 : Number.isFinite(y) ? y : 6;
      const flip = left + width > innerWidth - 6;
      const back = rect ? rect.left - width - 9 : left - width;
      const finalLeft = Math.max(6, Math.min(innerWidth - width - 6, flip ? back : left));
      const finalTop = Math.max(
        6,
        Math.min(innerHeight - height - 6, top + height > innerHeight - 6 ? (rect?.bottom ?? y) - height : top),
      );
      el.style.left = finalLeft / zoom + "px";
      el.style.top = finalTop / zoom + "px";
      const flippedY = top + height > innerHeight - 6;
      el.style.transformOrigin = `${flip ? "right" : "left"} ${flippedY ? "bottom" : "top"}`;
      el.dataset.origin = stacked ? "stacked" : parent ? "sub" : "root";
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(el);
    const keyboard = parent?.matches(":focus-visible");
    el.focus({ preventScroll: true });
    if (keyboard)
      el.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
    const outside = (event: Event) => {
      const inside = event.target instanceof Element && event.target.closest(".ctx-panel");
      if (!inside || (event.type === "wheel" && inside.scrollHeight <= inside.clientHeight)) dismiss.current();
    };
    const resize = () => dismiss.current();
    if (!parent) {
      window.addEventListener("pointerdown", outside, true);
      window.addEventListener("wheel", outside, true);
      window.addEventListener("scroll", outside, true);
      window.addEventListener("resize", resize);
      window.addEventListener("blur", resize);
    }
    return () => {
      clearTimeout(timer.current);
      observer.disconnect();
      if (previousPanel) previousPanel.style.visibility = "";
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("wheel", outside, true);
      window.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", resize);
      window.removeEventListener("blur", resize);
      if (
        (el.contains(document.activeElement) || document.activeElement === document.body) &&
        previous instanceof HTMLElement
      )
        previous.focus({ preventScroll: true });
    };
  }, [x, y, parent, stacked]);
  return createPortal(
    <Menu.Provider value={{ open, show, close, glass }}>
      <div
        ref={panel}
        className={"ctx-panel" + (glass ? " ctx-glass" : "")}
        role="menu"
        tabIndex={-1}
        onPointerEnter={() => {
          if (parent) ancestor?.show(parent, true);
        }}
        onPointerLeave={() => {
          if (parent && !stacked) ancestor?.show(null);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onScroll={(e) => {
          e.stopPropagation();
          if (open) show(null, true);
        }}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        onWheel={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (
            !["Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Tab", "Home", "End", "Enter", " "].includes(
              e.key,
            )
          )
            return;
          if (e.key === " " && e.target === panel.current) return;
          e.stopPropagation();
          const el = panel.current!;
          const rows = Array.from(el.querySelectorAll<HTMLButtonElement>("button:enabled"));
          const i = rows.findIndex((b) => b === document.activeElement);
          if (e.key === "Escape" || (parent && e.key === "ArrowLeft")) {
            e.preventDefault();
            onClose();
            parent?.focus();
            return;
          }
          if (e.key === "ArrowRight" && rows[i]?.hasAttribute("aria-haspopup")) {
            e.preventDefault();
            rows[i].click();
            return;
          }
          if (!["Home", "End", "ArrowUp", "ArrowDown", "Tab"].includes(e.key) || !rows.length) return;
          e.preventDefault();
          const reverse = e.key === "ArrowUp" || e.shiftKey;
          rows[
            e.key === "Home"
              ? 0
              : e.key === "End"
                ? rows.length - 1
                : i < 0
                  ? reverse
                    ? rows.length - 1
                    : 0
                  : (i + (reverse ? -1 : 1) + rows.length) % rows.length
          ].focus();
        }}
      >
        {stacked && <Row icon={ChevronLeft} keep run={() => { onClose(); parent?.focus(); }}>返回</Row>}
        {children}
      </div>
    </Menu.Provider>,
    document.body,
  );
}

export function Row({
  icon: Icon,
  children,
  hint,
  sub,
  stackOnMobile,
  run,
  disabled,
  danger,
  active,
  keep,
}: {
  icon?: LucideIcon;
  children: ReactNode;
  hint?: string;
  sub?: ReactNode;
  stackOnMobile?: boolean;
  run?: () => unknown;
  disabled?: boolean;
  danger?: boolean;
  active?: boolean;
  keep?: boolean;
}) {
  const menu = useContext(Menu)!;
  const ref = useRef<HTMLButtonElement>(null);
  const expanded = !!sub && !!menu.open && menu.open === ref.current;
  return (
    <>
      <button
        ref={ref}
        type="button"
        role="menuitem"
        className="ctx-row"
        disabled={disabled}
        data-active={active || expanded || undefined}
        data-danger={danger || undefined}
        aria-haspopup={sub ? "menu" : undefined}
        aria-expanded={sub ? expanded : undefined}
        onPointerEnter={(e) => menu.show(sub && !disabled ? e.currentTarget : null)}
        onPointerLeave={() => {
          if (sub && !(stackOnMobile && window.innerWidth <= 480 && expanded)) menu.show(null);
        }}
        onClick={(e) => {
          if (sub) return menu.show(e.currentTarget, true);
          if (!keep) menu.close();
          try {
            const result = run?.();
            if (result instanceof Promise)
              result.catch((error) => window.alert(error instanceof Error ? error.message : "操作失败"));
          } catch (error) {
            window.alert(error instanceof Error ? error.message : "操作失败");
          }
        }}
      >
        {Icon && <Icon size={14} />}
        <span>{children}</span>
        {sub ? <ChevronRight size={13} /> : hint && <small>{hint}</small>}
      </button>
      {expanded && (
        <ContextMenu x={0} y={0} stacked={stackOnMobile && window.innerWidth <= 480} parent={menu.open!} glass={menu.glass} onClose={() => menu.show(null, true)}>
          {sub}
        </ContextMenu>
      )}
    </>
  );
}
export function QuickBar({
  rating,
  onRate,
  heart,
  liked,
  onLike,
  disabled,
}: {
  rating: number;
  onRate: (n: number) => void;
  heart?: ReactNode;
  liked?: boolean;
  onLike?: () => void;
  disabled?: boolean;
}) {
  return (
    <div className="ctx-quick">
      <StarRatingInput value={rating} editable showClear={false} disabled={disabled} onChange={onRate} />
      {heart ?? (
        <button
          type="button"
          disabled={disabled || !onLike}
          aria-label={liked ? "取消收藏" : "收藏"}
          aria-pressed={liked}
          onClick={onLike}
        >
          <Heart size={16} fill={liked ? "currentColor" : "none"} />
        </button>
      )}
    </div>
  );
}
export function SelectionHeader({ count }: { count: number }) {
  return <div className="ctx-count">已选中 {count} 项</div>;
}
export function Divider() {
  return <hr />;
}
