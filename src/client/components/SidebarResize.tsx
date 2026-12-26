import { useEffect, useRef, type RefObject } from "react";
import { getUiZoomFactor } from "../ui-preferences";

const storageKey = "raven-sidebar-width";
const minWidth = 166;
const collapseDistance = 24;
const revealDistance = 8;

interface Props {
  sidebar: RefObject<HTMLElement | null>;
  collapsed: boolean;
  onCollapseChange: (hidden: boolean) => void;
}

export function SidebarResize({ sidebar, collapsed, onCollapseChange }: Props) {
  const drag = useRef<{ id: number; x: number; width: number; hidden: boolean } | null>(null);
  const rafRef = useRef(0);
  const pendingWidthRef = useRef<number | null>(null);

  useEffect(() => {
    const panel = sidebar.current;
    if (!panel) return;
    try {
      const width = Number(localStorage.getItem(storageKey));
      if (Number.isFinite(width) && width >= minWidth) {
        panel.style.setProperty("--preferred-tree-width", `${width}px`);
      }
    } catch {
      // Resizing still works with storage disabled.
    }
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      panel.removeAttribute("data-resizing");
    };
  }, [sidebar]);

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="调整左侧栏宽度"
      className={collapsed ? "sidebar-resize is-hidden" : "sidebar-resize"}
      onPointerDown={(event) => {
        const panel = sidebar.current;
        if (!panel || event.button !== 0 || !event.isPrimary || drag.current) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        panel.setAttribute("data-resizing", "");
        drag.current = {
          id: event.pointerId,
          x: event.clientX,
          width: collapsed ? parseFloat(panel.style.getPropertyValue("--preferred-tree-width")) || minWidth : panel.offsetWidth,
          hidden: collapsed,
        };
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        const panel = sidebar.current;
        if (!start || event.pointerId !== start.id || !panel) return;
        const zoom = getUiZoomFactor();
        const delta = (event.clientX - start.x) / zoom;
        const maxWidth = Math.max(minWidth, window.innerWidth / zoom / 2);
        const width = start.hidden
          ? Math.max(start.width, delta)
          : start.width + delta;
        const hide = start.hidden ? delta < revealDistance : width < minWidth - collapseDistance;
        if (hide !== collapsed) onCollapseChange(hide);
        // Keep the last expanded width when a drag crosses the collapse threshold.
        pendingWidthRef.current = hide ? start.width : Math.round(Math.max(minWidth, Math.min(width, maxWidth)));
        if (!rafRef.current) {
          rafRef.current = requestAnimationFrame(() => {
            rafRef.current = 0;
            if (pendingWidthRef.current !== null && sidebar.current) {
              sidebar.current.style.setProperty("--preferred-tree-width", `${pendingWidthRef.current}px`);
            }
          });
        }
      }}
      onLostPointerCapture={(event) => {
        if (event.pointerId !== drag.current?.id) return;
        if (rafRef.current) {
          cancelAnimationFrame(rafRef.current);
          rafRef.current = 0;
        }
        drag.current = null;
        const panel = sidebar.current;
        if (!panel) return;
        if (pendingWidthRef.current !== null) {
          panel.style.setProperty("--preferred-tree-width", `${pendingWidthRef.current}px`);
          pendingWidthRef.current = null;
        }
        panel.removeAttribute("data-resizing");
        try {
          const width = parseFloat(panel.style.getPropertyValue("--preferred-tree-width"));
          if (width >= minWidth) localStorage.setItem(storageKey, String(width));
        } catch {
          // Keep the current width in memory.
        }
      }}
    />
  );
}
