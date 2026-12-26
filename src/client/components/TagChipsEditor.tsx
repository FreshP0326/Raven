import {ContextMenu,Divider,Row,type PointMenu} from "./ContextMenu";
import {Copy,Filter,MinusCircle} from "lucide-react";
export function TagRows({tag,filter,remove}:{tag:string;filter:(tag:string)=>void;remove?:()=>void}){
  return <><Row icon={Filter} disabled={tag.includes('"')} run={()=>filter(tag)}>按此标签筛选</Row>
    <Row icon={Copy} run={()=>navigator.clipboard.writeText(tag)}>复制标签名</Row>
    {remove&&<><Divider/><Row danger icon={MinusCircle} run={remove}>从此作品移除</Row></>}</>;
}
import { Plus, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { TagSummary } from "../types";

interface TagChipsEditorProps {
  tags: string[];
  allTags?: TagSummary[];
  onNeedTags?: () => void;
  editable?: boolean;
  disabled?: boolean;
  placeholder?: string;
  allowRemoval?:boolean;
  onSelectTag?: (tag: string) => void;
  onChange?: (nextTags: string[]) => void;
}

function normalizeTagKey(value: string): string {
  return value.normalize("NFKC").trim().toLocaleLowerCase();
}

export function TagChipsEditor({
  tags,
  allTags = [],
  onNeedTags,
  editable = false,
  disabled = false,
  placeholder = "输入或粘贴多个标签…",
  onSelectTag,allowRemoval,
  onChange,
}: TagChipsEditorProps) {
  const [menu,setMenu]=useState<PointMenu & {tag:string}>();
  const [draft, setDraft] = useState("");
  const [focused, setFocused] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const existingKeys = useMemo(
    () => new Set(tags.map((tag) => normalizeTagKey(tag))),
    [tags],
  );

  const prenormalizedTags = useMemo(
    () => allTags.map((entry) => ({ entry, key: normalizeTagKey(entry.tag) })),
    [allTags],
  );

  const suggestions = useMemo(() => {
    if (!editable) return [];
    const needle = normalizeTagKey(draft);
    const out: TagSummary[] = [];
    for (let i = 0; i < prenormalizedTags.length; i += 1) {
      const { entry, key } = prenormalizedTags[i];
      if (existingKeys.has(key)) continue;
      if (needle && !key.includes(needle)) continue;
      out.push(entry);
      if (out.length >= 8) break;
    }
    return out;
  }, [draft, editable, existingKeys, prenormalizedTags]);

  const addTags = (values: string[]): void => {
    const keys = new Set(existingKeys);
    const next = [...tags];
    for (const value of values) {
      const tag = value.trim();
      const key = normalizeTagKey(tag);
      if (!key || tag.length > 100 || /[\r\n\0]/.test(tag) || keys.has(key)) continue;
      keys.add(key);
      next.push(tag);
    }
    if (next.length !== tags.length) onChange?.(next);
    setDraft("");
    setActiveIndex(0);
  };

  const removeTag = (target: string): void => {
    const key = normalizeTagKey(target);
    onChange?.(tags.filter((tag) => normalizeTagKey(tag) !== key));
  };

  return (
    <div className="tag-editor">
      {menu&&onSelectTag&&<ContextMenu {...menu} glass={!!document.querySelector(".lightbox")} onClose={()=>setMenu(undefined)}>
        <TagRows tag={menu.tag} filter={onSelectTag} remove={(allowRemoval??editable)&&!disabled?()=>removeTag(menu.tag):undefined}/>
      </ContextMenu>}
      <div className="lightbox-info-tags">
        {tags.length === 0 && !editable && <span className="inspector-empty-value">暂无标签</span>}
        {tags.map((tag) => (
          <span key={tag} className={"tag-chip"+(menu?.tag===tag?" ctx-target":"")} onContextMenu={e=>{if(onSelectTag){e.preventDefault();e.stopPropagation();setMenu({tag,x:e.clientX,y:e.clientY});}}}>
            {onSelectTag && !tag.includes('"') ? (
              <button
                type="button"
                className="tag-chip-label"
                onClick={() => onSelectTag(tag)}
                title={`按标签搜索：${tag}`}
              >
                {tag}
              </button>
            ) : (
              <span className="tag-chip-label" title={tag.includes('"') ? "包含引号的标签暂不能直接搜索" : tag}>
                {tag}
              </span>
            )}
            {editable && (
              <button
                type="button"
                className="tag-chip-remove"
                disabled={disabled}
                aria-label={`移除标签 ${tag}`}
                title={`移除标签 ${tag}`}
                onClick={() => removeTag(tag)}
              >
                <X size={11} />
              </button>
            )}
          </span>
        ))}
      </div>
      {editable && (
        <div className="tag-input-wrap">
          <input
            ref={inputRef}
            type="text"
            className="tag-add-input"
            value={draft}
            disabled={disabled}
            placeholder={placeholder}
            aria-label="添加标签"
            onFocus={() => {
              onNeedTags?.();
              setFocused(true);
              setActiveIndex(0);
            }}
            onBlur={() => {
              window.setTimeout(() => setFocused(false), 120);
            }}
            onChange={(event) => {
              setDraft(event.target.value);
              setActiveIndex(0);
            }}
            onPaste={(event) => {
              const text = event.clipboardData.getData("text/plain");
              if (!/[,，;；\r\n\t]/.test(text)) return;
              event.preventDefault();
              const { selectionStart, selectionEnd } = event.currentTarget;
              const input = draft.slice(0, selectionStart ?? draft.length) + text + draft.slice(selectionEnd ?? draft.length);
              addTags(input.split(/[,，;；\r\n\t]+/));
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "ArrowDown" && suggestions.length > 0) {
                event.preventDefault();
                setActiveIndex((index) => (index + 1) % suggestions.length);
                return;
              }
              if (event.key === "ArrowUp" && suggestions.length > 0) {
                event.preventDefault();
                setActiveIndex((index) => (index - 1 + suggestions.length) % suggestions.length);
                return;
              }
              if (event.key === "Enter" || event.key === "," || event.key === "，") {
                event.preventDefault();
                if (draft.trim()) {
                  addTags([draft]);
                } else if (focused && suggestions[activeIndex]) {
                  addTags([suggestions[activeIndex].tag]);
                }
                return;
              }
              if (event.key === "Backspace" && !draft && tags.length > 0) {
                event.preventDefault();
                removeTag(tags[tags.length - 1]!);
                return;
              }
              if (event.key === "Escape") {
                event.stopPropagation();
                setFocused(false);
                inputRef.current?.blur();
              }
            }}
          />
          <button
            type="button"
            className="tag-add-button"
            disabled={disabled || !draft.trim()}
            onClick={() => addTags([draft])}
            aria-label="确认添加标签"
            title="添加标签"
          >
            <Plus size={14} />
          </button>
          {focused && suggestions.length > 0 && (
            <div className="tag-suggestions" role="listbox" aria-label="常用标签建议">
              {suggestions.map((entry, index) => (
                <button
                  key={entry.tag}
                  type="button"
                  role="option"
                  aria-selected={index === activeIndex}
                  className={index === activeIndex ? "is-active" : ""}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    addTags([entry.tag]);
                    inputRef.current?.focus();
                  }}
                >
                  <span>{entry.tag}</span>
                  <em>{entry.count}</em>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
