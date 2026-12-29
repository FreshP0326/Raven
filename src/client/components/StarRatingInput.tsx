import { Star, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

interface StarRatingInputProps {
  value: number;
  editable?: boolean;
  disabled?: boolean;
  showClear?: boolean;
  onChange?: (nextRating: number) => void;
  ariaLabel?: string;
}

export function StarRatingInput({
  value,
  editable = false,
  disabled = false,
  showClear = true,
  onChange,
  ariaLabel = "星级评分",
}: StarRatingInputProps) {
  const [hovered, setHovered] = useState<number | null>(null);
  const [popping, setPopping] = useState<number | null>(null);
  const popTimerRef = useRef<number | null>(null);
  useEffect(() => () => {
    if (popTimerRef.current !== null) window.clearTimeout(popTimerRef.current);
  }, []);
  const clamped = Math.max(0, Math.min(5, Math.round(value)));
  const display = hovered ?? clamped;

  if (!editable) {
    return (
      <div className="star-rating-readonly" aria-label={`${ariaLabel}：${clamped > 0 ? `${clamped} 星` : "未评分"}`}>
        {[1, 2, 3, 4, 5].map((index) => (
          <Star
            key={index}
            size={14}
            className={index <= clamped ? "is-filled" : ""}
            fill={index <= clamped ? "currentColor" : "none"}
          />
        ))}
        <span className="star-rating-label">{clamped > 0 ? `${clamped} 星` : "未评分"}</span>
      </div>
    );
  }

  return (
    <div
      className={`star-rating-editor${disabled ? " is-disabled" : ""}`}
      role="group"
      aria-label={ariaLabel}
      onPointerLeave={() => setHovered(null)}
    >
      <div className="star-rating-buttons">
        {[1, 2, 3, 4, 5].map((index) => {
          const active = index <= display;
          return (
            <button
              key={index}
              type="button"
              className={`star-rating-button${active ? " is-filled" : ""}${popping === index ? " is-popping" : ""}${hovered !== null && index <= hovered ? " is-wave" : ""}`}
              style={hovered !== null && index <= hovered ? { transitionDelay: `${(index - 1) * 18}ms` } : undefined}
              disabled={disabled}
              aria-label={clamped === index ? `取消 ${index} 星评分` : `评为 ${index} 星`}
              aria-pressed={clamped === index}
              title={clamped === index ? "再次点击清除评分" : `评为 ${index} 星`}
              onPointerEnter={() => setHovered(index)}
              onFocus={() => setHovered(index)}
              onBlur={() => setHovered(null)}
              onClick={() => {
                setPopping(index);
                if (popTimerRef.current !== null) window.clearTimeout(popTimerRef.current);
                popTimerRef.current = window.setTimeout(() => setPopping(null), 260);
                onChange?.(clamped === index ? 0 : index);
              }}
            >
              <Star size={16} fill={active ? "currentColor" : "none"} />
            </button>
          );
        })}
      </div>
      <span className="star-rating-label">{clamped > 0 ? `${clamped} 星` : "未评分"}</span>
      {showClear && clamped > 0 && (
        <button
          type="button"
          className="star-rating-clear"
          disabled={disabled}
          onClick={() => onChange?.(0)}
          title="清除评分"
          aria-label="清除评分"
        >
          <X size={12} />
        </button>
      )}
    </div>
  );
}
