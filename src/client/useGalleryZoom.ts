import { useEffect, useState } from "react";

const ZOOM_KEY = "raven-gallery-zoom";
const MIN_ZOOM = 40;
const MAX_ZOOM = 250;

function readGalleryZoom(): number {
  try {
    const saved = Number(localStorage.getItem(ZOOM_KEY));
    return Number.isFinite(saved) && saved >= MIN_ZOOM && saved <= MAX_ZOOM ? saved : 100;
  } catch {
    return 100;
  }
}

export function useGalleryZoom(): number {
  const [galleryZoom, setGalleryZoom] = useState<number>(readGalleryZoom);

  useEffect(() => {
    const syncZoom = (event: Event): void => {
      const value = (event as CustomEvent<number>).detail;
      if (typeof value === "number" && Number.isFinite(value)) {
        const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value));
        setGalleryZoom((current) => (current === clamped ? current : clamped));
      }
    };
    window.addEventListener("gallery-zoom-change", syncZoom);
    return () => window.removeEventListener("gallery-zoom-change", syncZoom);
  }, []);

  return galleryZoom;
}
