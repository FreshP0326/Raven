import { useCallback, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { resolveMobileDrawerSwipe } from "./mobile-edge-swipe";

export function useMobileDrawers(blocked: boolean) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [browsePanelOpen, setBrowsePanelOpen] = useState(false);
  const drawerSwipeStart = useRef<{ pointerId: number; x: number; y: number } | null>(null);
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

  const handleDrawerPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== "touch" || window.innerWidth > 820 || blocked)
        return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      const openFromAnywhere = window.matchMedia("(orientation: portrait)").matches;
      const edgeGesture = event.clientX <= 28 || event.clientX >= window.innerWidth - 28;
      if (!sidebarOpen && !browsePanelOpen && !edgeGesture && !openFromAnywhere) return;
      drawerSwipeStart.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [browsePanelOpen, blocked, sidebarOpen],
  );

  const handleDrawerPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const start = drawerSwipeStart.current;
      if (!start || start.pointerId !== event.pointerId) return;
      drawerSwipeStart.current = null;
      if (event.currentTarget.hasPointerCapture(event.pointerId))
        event.currentTarget.releasePointerCapture(event.pointerId);
      const action = resolveMobileDrawerSwipe({
        viewportWidth: window.innerWidth,
        startX: start.x,
        startY: start.y,
        endX: event.clientX,
        endY: event.clientY,
        leftOpen: sidebarOpen,
        rightOpen: browsePanelOpen,
        openFromAnywhere: window.matchMedia("(orientation: portrait)").matches,
      });
      if (action === "open-left") openSidebar();
      else if (action === "open-right") openBrowsePanel();
      else if (action === "close-left") setSidebarOpen(false);
      else if (action === "close-right") setBrowsePanelOpen(false);
    },
    [browsePanelOpen, openBrowsePanel, openSidebar, sidebarOpen],
  );

  const cancelDrawerSwipe = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (drawerSwipeStart.current?.pointerId === event.pointerId) drawerSwipeStart.current = null;
  }, []);

  return {
    sidebarOpen, setSidebarOpen, browsePanelOpen, setBrowsePanelOpen,
    openSidebar, openBrowsePanel, closeDrawers,
    handleDrawerPointerDown, handleDrawerPointerUp, cancelDrawerSwipe,
  };
}
