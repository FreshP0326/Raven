import { useRef, useState, type ComponentProps, type ReactNode } from "react";
import { useSlidingIndicator } from "../motion";

export function Segment<T extends string | number>({ label, value, options, onChange, disabled, unavailable }: {
  label: string; value: T; options: readonly (readonly [T, string])[];
  onChange: (next: T) => void; disabled?: boolean; unavailable?: { label: string; reason: string };
}) {
  const ref = useRef<HTMLDivElement>(null);
  useSlidingIndicator(ref, 'button[aria-pressed="true"]', `${String(value)}:${options.length}`);
  return <div ref={ref} className="pref-segment" role="group" aria-label={label}>
    {options.map(([key, name]) => <button type="button" key={key} disabled={disabled}
      aria-pressed={key === value} onClick={() => onChange(key)}>{name}</button>)}
    {unavailable && <button type="button" disabled title={unavailable.reason}>{unavailable.label}</button>}
  </div>;
}

export function Toggle({ label, value, onChange, disabled }: {
  label: string; value: boolean; onChange: (next: boolean) => void; disabled?: boolean;
}) {
  return <button type="button" role="switch" aria-label={label} aria-checked={value}
    className={"settings-switch" + (value ? " is-checked" : "")} onClick={() => onChange(!value)} disabled={disabled}><span className="settings-switch-thumb" /></button>;
}

export function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <div className="settings-row">
    <div className="settings-row-copy"><strong>{label}</strong>{hint && <p>{hint}</p>}</div>
    {children}
  </div>;
}

export function Range({ value, min, max, ...props }: ComponentProps<"input"> & { value: number; min: number | string; max: number | string }) {
  const fill = 100 * (value - Number(min)) / (Number(max) - Number(min));
  return <input {...props} className={("pref-range " + (props.className ?? "")).trim()} type="range"
    value={value} min={min} max={max} style={{...props.style, backgroundImage:
      "linear-gradient(to right,var(--accent) " + fill + "%,var(--line-strong) " + fill + "%)"}} />;
}

// Keep pointer and keyboard drafts local until the gesture ends.
export function Slider({ label, value, min, max, step, disabled, format = String, save }: {
  label: string; value: number; min: number; max: number; step: number; disabled: boolean;
  format?: (v: number) => string; save: (v: number) => void;
}) {
  const [draft, setDraft] = useState<number>();
  function commit() {
    if (draft !== undefined && draft !== value) save(draft);
    setDraft(undefined);
  }
  return <div className="pref-slider">
    <Range aria-label={label} min={min} max={max} step={step} disabled={disabled} value={draft ?? value}
      onChange={e => setDraft(e.currentTarget.valueAsNumber)}
      onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)} onPointerUp={commit} onPointerCancel={() => setDraft(undefined)} onKeyUp={commit} onBlur={commit} />
    <output className="pref-pill">{format(draft ?? value)}</output>
  </div>;
}
