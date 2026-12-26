import { Range } from "./SettingControls";
import { useEffect, useRef, useState } from "react";

const presets = [
  "#111111", "#FFFFFF", "#9E9E9E", "#A48057", "#FC85B3",
  "#FF2727", "#FFA34B", "#FFD534", "#47C595", "#51C4C4", "#2B76E7", "#6D50ED",
];

interface HsvColor {
  hue: number;
  saturation: number;
  value: number;
}

interface ColorFilterProps {
  value: string;
  accuracy: number;
  onChange: (value: string) => void;
  onAccuracyChange: (value: number) => void;
}

const clamp = (value: number, minimum = 0, maximum = 1): number => Math.min(maximum, Math.max(minimum, value));

function hsvToHex({ hue, saturation, value }: HsvColor): string {
  const chroma = value * saturation;
  const section = ((hue % 360) + 360) % 360 / 60;
  const x = chroma * (1 - Math.abs(section % 2 - 1));
  const [red, green, blue] = section < 1 ? [chroma, x, 0]
    : section < 2 ? [x, chroma, 0]
      : section < 3 ? [0, chroma, x]
        : section < 4 ? [0, x, chroma]
          : section < 5 ? [x, 0, chroma]
            : [chroma, 0, x];
  const offset = value - chroma;
  return `#${[red, green, blue].map((channel) => Math.round((channel + offset) * 255).toString(16).padStart(2, "0")).join("")}`.toUpperCase();
}

function hexToHsv(hex: string): HsvColor | null {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return null;
  const channels = [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16) / 255);
  const maximum = Math.max(...channels);
  const minimum = Math.min(...channels);
  const difference = maximum - minimum;
  let hue = 0;
  if (difference > 0) {
    if (maximum === channels[0]) hue = 60 * (((channels[1] - channels[2]) / difference) % 6);
    else if (maximum === channels[1]) hue = 60 * ((channels[2] - channels[0]) / difference + 2);
    else hue = 60 * ((channels[0] - channels[1]) / difference + 4);
  }
  return { hue: hue < 0 ? hue + 360 : hue, saturation: maximum === 0 ? 0 : difference / maximum, value: maximum };
}

export function ColorFilter({ value, accuracy, onChange, onAccuracyChange }: ColorFilterProps) {
  const [open, setOpen] = useState(false);
  const [picker, setPicker] = useState<HsvColor>(() => hexToHsv(value) ?? hexToHsv("#0087EF") as HsvColor);
  const [hexInput, setHexInput] = useState(value.startsWith("#") ? value : "#0087EF");
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!value.startsWith("#")) return;
    const next = hexToHsv(value);
    if (next) {
      setPicker(next);
      setHexInput(value.toUpperCase());
    }
  }, [value]);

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

  const rafRef = useRef<number | null>(null);
  const pendingColorRef = useRef<HsvColor | null>(null);
  const flushPendingColor = (): void => {
    rafRef.current = null;
    const next = pendingColorRef.current;
    if (!next) return;
    pendingColorRef.current = null;
    const hex = hsvToHex(next);
    setPicker(next);
    setHexInput(hex);
    onChange(hex);
  };
  useEffect(() => () => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
  }, []);

  const selectHsv = (next: HsvColor, immediate = true): void => {
    if (immediate) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      pendingColorRef.current = null;
      const hex = hsvToHex(next);
      setPicker(next);
      setHexInput(hex);
      onChange(hex);
      return;
    }
    pendingColorRef.current = next;
    if (rafRef.current === null) {
      rafRef.current = requestAnimationFrame(flushPendingColor);
    }
  };

  const updateSaturationValue = (element: HTMLElement, clientX: number, clientY: number, immediate = true): void => {
    const rect = element.getBoundingClientRect();
    selectHsv({
      ...picker,
      saturation: clamp((clientX - rect.left) / rect.width),
      value: 1 - clamp((clientY - rect.top) / rect.height),
    }, immediate);
  };

  const updateHue = (element: HTMLElement, clientY: number, immediate = true): void => {
    const rect = element.getBoundingClientRect();
    selectHsv({ ...picker, hue: clamp((clientY - rect.top) / rect.height) * 360 }, immediate);
  };

  const selectPreset = (next: string): void => {
    if (next === value) {
      onChange("");
      return;
    }
    onChange(next);
    const hsv = hexToHsv(next);
    if (hsv) {
      setPicker(hsv);
      setHexInput(next);
    }
  };

  return (
    <div className="color-filter" ref={rootRef}>
      <button
        type="button"
        className={`color-filter-button ${value ? "is-active" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="按颜色筛选"
        title="按颜色筛选"
        onClick={() => setOpen((current) => !current)}
      >
        {value.startsWith("#") ? <i style={{ backgroundColor: value }} /> : value === "gray" ? <i className="is-gray" /> : <span className="color-wheel" />}
      </button>
      {open && (
        <div className="color-filter-menu" role="dialog" aria-label="颜色筛选">
          <div className="color-picker-area">
            <div
              className="color-saturation-value"
              style={{ backgroundColor: `hsl(${picker.hue} 100% 50%)` }}
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture(event.pointerId);
                updateSaturationValue(event.currentTarget, event.clientX, event.clientY, true);
              }}
              onPointerMove={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) updateSaturationValue(event.currentTarget, event.clientX, event.clientY, false);
              }}
            >
              <b style={{ left: `${picker.saturation * 100}%`, top: `${(1 - picker.value) * 100}%` }} />
            </div>
            <div
              className="color-hue"
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture(event.pointerId);
                updateHue(event.currentTarget, event.clientY, true);
              }}
              onPointerMove={(event) => {
                if (event.currentTarget.hasPointerCapture(event.pointerId)) updateHue(event.currentTarget, event.clientY, false);
              }}
            >
              <b style={{ top: `${picker.hue / 360 * 100}%` }} />
            </div>
          </div>
          <div className="color-presets">
            <button type="button" className={`color-none ${!value ? "is-selected" : ""}`} aria-label="清除颜色筛选" onClick={() => onChange("")} />
            <button type="button" className={`color-gray ${value === "gray" ? "is-selected" : ""}`} aria-label="黑白图片" onClick={() => onChange(value === "gray" ? "" : "gray")} />
            {presets.map((preset) => (
              <button
                type="button"
                key={preset}
                className={value.toUpperCase() === preset ? "is-selected" : ""}
                aria-label={`筛选颜色 ${preset}`}
                style={{ backgroundColor: preset }}
                onClick={() => selectPreset(preset)}
              />
            ))}
          </div>
          <label className="color-hex-field">
            <i style={{ backgroundColor: value.startsWith("#") ? value : hsvToHex(picker) }} />
            <input
              value={hexInput}
              maxLength={7}
              spellCheck={false}
              aria-label="十六进制颜色"
              onChange={(event) => {
                const next = event.target.value.toUpperCase();
                setHexInput(next);
                if (/^#[0-9A-F]{6}$/.test(next)) {
                  onChange(next);
                  const nextPicker = hexToHsv(next);
                  if (nextPicker) setPicker(nextPicker);
                }
              }}
            />
            <span className="color-wheel" />
          </label>
          {value.startsWith("#") && (
            <label className="color-accuracy">
              <span>准确度</span>
              <Range min="5" max="40" step="1" value={accuracy} onChange={(event) => onAccuracyChange(Number(event.target.value))} />
              <small>{accuracy}</small>
            </label>
          )}
        </div>
      )}
    </div>
  );
}
