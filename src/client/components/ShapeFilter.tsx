import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Shapes, X } from "lucide-react";
import type { ShapeCounts, ShapeFilterKey } from "../types";

const shapeOptions: Array<{ key: Exclude<ShapeFilterKey, "custom">; label: string }> = [
  { key: "landscape", label: "横图" },
  { key: "portrait", label: "竖图" },
  { key: "square", label: "方形" },
  { key: "panoramic-landscape", label: "细长横图" },
  { key: "panoramic-portrait", label: "细长竖图" },
  { key: "4:3", label: "4:3" },
  { key: "3:4", label: "3:4" },
  { key: "16:9", label: "16:9" },
  { key: "9:16", label: "9:16" },
];

interface ShapeFilterProps {
  selected: ShapeFilterKey[];
  customWidth: string;
  customHeight: string;
  countsKey: string;
  loadCounts: (signal?: AbortSignal) => Promise<ShapeCounts>;
  onToggle: (shape: ShapeFilterKey) => void;
  onCustomWidthChange: (value: string) => void;
  onCustomHeightChange: (value: string) => void;
  onClear: () => void;
}

export function ShapeFilter({
  selected,
  customWidth,
  customHeight,
  countsKey,
  loadCounts,
  onToggle,
  onCustomWidthChange,
  onCustomHeightChange,
  onClear,
}: ShapeFilterProps) {
  const [open, setOpen] = useState(false);
  const [counts, setCounts] = useState<ShapeCounts | null>(null);
  const [loading, setLoading] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    void loadCounts(controller.signal)
      .then((nextCounts) => { if (!controller.signal.aborted) setCounts(nextCounts); })
      .catch(() => { if (!controller.signal.aborted) setCounts(null); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [countsKey, loadCounts, open]);

  useEffect(() => {
    if (!open) return;
    const closeOnOutside = (event: PointerEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [open]);

  const normalizeDimension = (value: string): string => value.replace(/\D/g, "").slice(0, 5);

  return (
    <div className="shape-filter" ref={rootRef}>
      <button
        className={`shape-filter-button ${selected.length > 0 ? "is-active" : ""}`}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="按形状筛选"
        title="按形状筛选"
        onClick={() => setOpen((value) => !value)}
      >
        <Shapes size={16} />
        {selected.length > 0 && <b>{selected.length}</b>}
      </button>
      {open && (
        <div className="shape-filter-menu" role="menu" aria-label="图片形状筛选">
          <div className="shape-filter-head">
            <strong>形状</strong>
            {selected.length > 0 && <button type="button" onClick={onClear}>清除</button>}
          </div>
          <div className="shape-filter-list" aria-busy={loading}>
            {shapeOptions.map((option) => {
              const checked = selectedSet.has(option.key);
              return (
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={checked}
                  className={checked ? "is-checked" : ""}
                  key={option.key}
                  onClick={() => onToggle(option.key)}
                >
                  <i>{checked && <Check size={12} strokeWidth={2.5} />}</i>
                  <span>{option.label}</span>
                  <small>{loading && !counts ? "…" : counts ? counts[option.key].toLocaleString() : "—"}</small>
                </button>
              );
            })}
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={selectedSet.has("custom")}
              className={selectedSet.has("custom") ? "is-checked" : ""}
              onClick={() => onToggle("custom")}
            >
              <i>{selectedSet.has("custom") && <Check size={12} strokeWidth={2.5} />}</i>
              <span>自定</span>
              <small />
            </button>
            {selectedSet.has("custom") && (
              <div className="custom-shape-inputs">
                <input
                  inputMode="numeric"
                  value={customWidth}
                  aria-label="自定义形状宽度比例"
                  placeholder="宽"
                  onChange={(event) => onCustomWidthChange(normalizeDimension(event.target.value))}
                />
                <span>:</span>
                <input
                  inputMode="numeric"
                  value={customHeight}
                  aria-label="自定义形状高度比例"
                  placeholder="高"
                  onChange={(event) => onCustomHeightChange(normalizeDimension(event.target.value))}
                />
                {(customWidth || customHeight) && (
                  <button type="button" aria-label="清除自定义比例" onClick={() => { onCustomWidthChange(""); onCustomHeightChange(""); }}>
                    <X size={13} />
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
