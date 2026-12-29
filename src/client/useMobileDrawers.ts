import { useCallback, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { resolveMobileDrawerSwipe } from "./mobile-edge-swipe";
import { prefersReducedMotion } from "./motion";

export function useMobileDrawers(blocked: boolean) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [browsePanelOpen, setBrowsePanelOpen] = useState(false);
  const drawerSwipeStart = useRef<{
    pointerId: number;
    x: number;
    y: number;
    time: number;
    axis: "pending" | "x" | "y";
    target: "left" | "right" | null;
    sidebarEl: HTMLElement | null;
    browseEl: HTMLElement | null;
    scrimEl: HTMLElement | null;
  } | null>(null);

  const openSidebar = useCallback(() => {
    setBrowsePanelOpen(false);
    setSidebarOpen(true);
  }, []);

  const openBrowsePanel = useCallback(() => {
    setSidebarOpen(false);
    setBrowsePanelOpen(true);
  }, []);

  const closeDrawers = useCallback(() => {
    setSidebarOpen(false);
    setBrowsePanelOpen(false);
  }, []);

  const clearDragStyles = useCallback((state: NonNullable<typeof drawerSwipeStart.current>) => {
    if (state.sidebarEl) {
      state.sidebarEl.classList.remove("is-dragging");
      state.sidebarEl.style.transform = "";
      state.sidebarEl.style.visibility = "";
    }
    if (state.browseEl) {
      state.browseEl.classList.remove("is-dragging");
      state.browseEl.style.transform = "";
      state.browseEl.style.visibility = "";
    }
    if (state.scrimEl) {
      state.scrimEl.style.opacity = "";
    }
  }, []);

  const handleDrawerPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "touch" || window.innerWidth > 820 || blocked) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      const openFromAnywhere = window.matchMedia("(orientation: portrait)").matches;
      const edgeGesture = event.clientX <= 28 || event.clientX >= window.innerWidth - 28;
      if (!sidebarOpen && !browsePanelOpen && !edgeGesture && !openFromAnywhere) return;
      drawerSwipeStart.current = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        time: performance.now(),
        axis: "pending",
        target: sidebarOpen ? "left" : browsePanelOpen ? "right" : null,
        sidebarEl: event.currentTarget.querySelector<HTMLElement>(".sidebar"),
        browseEl: event.currentTarget.querySelector<HTMLElement>(".mobile-browse-panel"),
        scrimEl: event.currentTarget.querySelector<HTMLElement>(".drawer-scrim"),
      };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [browsePanelOpen, blocked, sidebarOpen],
  );

  const handleDrawerPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const start = drawerSwipeStart.current;
      if (!start || start.pointerId !== event.pointerId || prefersReducedMotion()) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      if (start.axis === "pending") {
        if (Math.hypot(dx, dy) < 10) return;
        if (Math.abs(dy) > Math.abs(dx) * 1.15) {
          start.axis = "y";
          return;
        }
        start.axis = "x";
        if (!start.target) {
          if (dx > 0 && (start.x <= 28 || window.matchMedia("(orientation: portrait)").matches)) start.target = "left";
          else if (dx < 0 && (start.x >= window.innerWidth - 28 || window.matchMedia("(orientation: portrait)").matches)) start.target = "right";
          else return;
        }
      }
      if (start.axis !== "x" || !start.target) return;

      if (start.target === "left" && start.sidebarEl) {
        const w = start.sidebarEl.offsetWidth || 280;
        const progress = sidebarOpen
          ? Math.max(0, Math.min(1, 1 + dx / w))
          : Math.max(0, Math.min(1, dx / w));
        start.sidebarEl.classList.add("is-dragging");
        start.sidebarEl.style.visibility = "visible";
        start.sidebarEl.style.transform = `translate3d(${(progress - 1) * 100}%, 0, 0)`;
        if (start.scrimEl) start.scrimEl.style.opacity = String(progress);
      } else if (start.target === "right" && start.browseEl) {
        const w = start.browseEl.offsetWidth || 320;
        const progress = browsePanelOpen
          ? Math.max(0, Math.min(1, 1 - dx / w))
          : Math.max(0, Math.min(1, -dx / w));
        start.browseEl.classList.add("is-dragging");
        start.browseEl.style.visibility = "visible";
        start.browseEl.style.transform = `translate3d(${(1 - progress) * 100}%, 0, 0)`;
        if (start.scrimEl) start.scrimEl.style.opacity = String(progress);
      }
    },
    [browsePanelOpen, sidebarOpen],
  );

  const handleDrawerPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const start = drawerSwipeStart.current;
      if (!start || start.pointerId !== event.pointerId) return;
      drawerSwipeStart.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      clearDragStyles(start);
      const elapsed = Math.max(16, performance.now() - start.time);
      const velocity = (event.clientX - start.x) / elapsed;
      const fastFlick = Math.abs(velocity) > 0.45 && Math.abs(event.clientX - start.x) > 32;
      const action = resolveMobileDrawerSwipe({
        viewportWidth: window.innerWidth,
        startX: start.x,
        startY: start.y,
        endX: event.clientX,
        endY: event.clientY,
        leftOpen: sidebarOpen,
        rightOpen: browsePanelOpen,
        openFromAnywhere: window.matchMedia("(orientation: portrait)").matches,
        threshold: fastFlick ? 32 : 64,
      });
      if (action === "open-left") openSidebar();
      else if (action === "open-right") openBrowsePanel();
      else if (action === "close-left") setSidebarOpen(false);
      else if (action === "close-right") setBrowsePanelOpen(false);
    },
    [browsePanelOpen, clearDragStyles, openBrowsePanel, openSidebar, sidebarOpen],
  );

  const cancelDrawerSwipe = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const start = drawerSwipeStart.current;
    if (start && start.pointerId === event.pointerId) {
      clearDragStyles(start);
      drawerSwipeStart.current = null;
    }
  }, [clearDragStyles]);

  return {
    sidebarOpen, setSidebarOpen, browsePanelOpen, setBrowsePanelOpen,
    openSidebar, openBrowsePanel, closeDrawers,
    handleDrawerPointerDown, handleDrawerPointerMove, handleDrawerPointerUp, cancelDrawerSwipe,
  };
}
