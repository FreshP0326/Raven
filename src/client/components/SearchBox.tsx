import { Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import type { SearchSuggestionResponse } from "../types";

interface SearchBoxProps {
  value: string;
  onChange: (value: string) => void;
  folder: string | null;
  includeSubfolders: boolean;
  trash?: boolean;
  error: { message: string; start?: number; end?: number } | null;
}

export function SearchBox({ value, onChange, folder, includeSubfolders, trash = false, error }: SearchBoxProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState(value);
  const lastEmittedRef = useRef(value);
  const blurTimerRef = useRef<number | null>(null);
  const emitTimerRef = useRef<number | null>(null);
  const [focused, setFocused] = useState(false);
  const [response, setResponse] = useState<SearchSuggestionResponse | null>(null);
  const [active, setActive] = useState(0);
  const [caretRevision, setCaretRevision] = useState(0);
  const requestId = useRef(0);

  // Sync external prop changes (tag clicks, clear filters, restored search) without clobbering newer typing.
  useEffect(() => {
    if (value !== lastEmittedRef.current) {
      if (emitTimerRef.current !== null) {
        window.clearTimeout(emitTimerRef.current);
        emitTimerRef.current = null;
      }
      lastEmittedRef.current = value;
      setDraft(value);
    }
  }, [value]);

  useEffect(() => () => {
    if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current);
    if (emitTimerRef.current !== null) window.clearTimeout(emitTimerRef.current);
  }, []);

  const emitChange = (next: string, immediate = false): void => {
    setDraft(next);
    if (emitTimerRef.current !== null) {
      window.clearTimeout(emitTimerRef.current);
      emitTimerRef.current = null;
    }
    if (immediate) {
      lastEmittedRef.current = next;
      if (next !== value) onChange(next);
      return;
    }
    emitTimerRef.current = window.setTimeout(() => {
      emitTimerRef.current = null;
      lastEmittedRef.current = next;
      onChange(next);
    }, 180);
  };

  useEffect(() => {
    if (!focused) return;
    const id = ++requestId.current;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const input = inputRef.current;
      const params = new URLSearchParams({ query: draft, caret: String(input?.selectionStart ?? draft.length) });
      if (trash) params.set("trash", "true");
      else if (folder) params.set("folder", folder);
      if (!trash && folder && includeSubfolders) params.set("includeSubfolders", "true");
      void api<SearchSuggestionResponse>(`/api/search/suggestions?${params}`, { signal: controller.signal }).then((next) => {
        if (requestId.current !== id || controller.signal.aborted) return;
        setResponse(next);
        setActive(0);
      }).catch(() => {
        if (requestId.current === id && !controller.signal.aborted) setResponse(null);
      });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [caretRevision, draft, focused, folder, includeSubfolders, trash]);

  useEffect(() => {
    if (!error || error.start === undefined) return;
    inputRef.current?.setSelectionRange(error.start, error.end ?? error.start + 1);
  }, [error]);

  const suggestions = response?.suggestions ?? [];
  const applySuggestion = (index: number): void => {
    const suggestion = suggestions[index];
    if (!suggestion || !response) return;
    const next = `${draft.slice(0, response.replace.start)}${suggestion.insertText}${draft.slice(response.replace.end)}`;
    const caret = response.replace.start + suggestion.insertText.length;
    emitChange(next, true);
    setResponse(null);
    window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(caret, caret);
    }, 0);
  };

  return (
    <div className={`search-box ${error ? "has-error" : ""}`}>
      <label className="search-field">
        <Search size={17} />
        <input
          ref={inputRef}
          value={draft}
          onChange={(event) => emitChange(event.target.value)}
          onFocus={() => {
            if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current);
            setFocused(true);
          }}
          onBlur={() => { blurTimerRef.current = window.setTimeout(() => setFocused(false), 120); }}
          onClick={() => setCaretRevision((current) => current + 1)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "ArrowDown" && suggestions.length > 0) {
              event.preventDefault();
              setActive((current) => (current + 1) % suggestions.length);
            } else if (event.key === "ArrowUp" && suggestions.length > 0) {
              event.preventDefault();
              setActive((current) => (current - 1 + suggestions.length) % suggestions.length);
            } else if ((event.key === "Enter" || event.key === "Tab") && suggestions.length > 0) {
              event.preventDefault();
              applySuggestion(active);
            } else if (event.key === "Enter") {
              emitChange(draft, true);
            } else if (event.key === "Escape") {
              setResponse(null);
            }
          }}
          placeholder="搜索作品、标签"
          aria-label="搜索作品、标签"
          title="可输入 类型:视频、格式:psd 等筛选条件"
          aria-invalid={Boolean(error)}
          aria-describedby={error ? "search-error" : undefined}
          autoComplete="off"
        />
        {draft && <button type="button" onClick={() => emitChange("", true)} aria-label="清除搜索"><X size={15} /></button>}
      </label>
      {focused && suggestions.length > 0 && (
        <div className="search-suggestions" role="listbox">
          {suggestions.map((suggestion, index) => (
            <button
              type="button"
              role="option"
              aria-selected={index === active}
              className={index === active ? "is-active" : ""}
              key={`${suggestion.kind}-${suggestion.insertText}-${index}`}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applySuggestion(index)}
            >
              <span><strong>{suggestion.label}</strong><small>{suggestion.insertText}</small></span>
              {suggestion.count !== null && <em>{suggestion.count.toLocaleString()}</em>}
            </button>
          ))}
        </div>
      )}
      {error && <div className="search-error" id="search-error">{error.message}</div>}
    </div>
  );
}
