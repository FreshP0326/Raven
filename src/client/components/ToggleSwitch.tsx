import type { ReactNode } from "react";

export interface ToggleSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  description?: ReactNode;
  ariaLabel?: string;
  disabled?: boolean;
  compact?: boolean;
  labelPosition?: "left" | "right";
  className?: string;
  id?: string;
}

export function ToggleSwitch({
  checked,
  onChange,
  label,
  description,
  ariaLabel,
  disabled = false,
  compact = false,
  labelPosition = "right",
  className,
  id,
}: ToggleSwitchProps) {
  const button = (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel ?? (typeof label === "string" ? label : undefined)}
      disabled={disabled}
      className={`settings-switch${checked ? " is-checked" : ""}${compact ? " is-compact" : ""}`}
      onClick={(event) => {
        event.stopPropagation();
        if (!disabled) onChange(!checked);
      }}
    >
      <span className="settings-switch-thumb" aria-hidden="true" />
    </button>
  );

  if (label == null && description == null) {
    return button;
  }

  return (
    <span
      className={`ui-toggle-wrap${labelPosition === "left" ? " is-label-left" : ""}${disabled ? " is-disabled" : ""}${compact ? " is-compact" : ""}${className ? ` ${className}` : ""}`}
      onClick={() => {
        if (!disabled) onChange(!checked);
      }}
    >
      {labelPosition === "left" && (
        <span className="ui-toggle-copy">
          {label != null && <span className="ui-toggle-label">{label}</span>}
          {description != null && <span className="ui-toggle-desc">{description}</span>}
        </span>
      )}
      {button}
      {labelPosition === "right" && (
        <span className="ui-toggle-copy">
          {label != null && <span className="ui-toggle-label">{label}</span>}
          {description != null && <span className="ui-toggle-desc">{description}</span>}
        </span>
      )}
    </span>
  );
}
