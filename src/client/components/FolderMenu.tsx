import { createContext, memo, useContext, useMemo, useState } from "react";
import { Folder, FolderHeart, FolderOpen, Bookmark, Tag, Image, Check, RotateCcw } from "lucide-react";
import { Divider, Row } from "./ContextMenu";
import type { Folder as Node } from "../types";
const icons = [Folder, FolderOpen, FolderHeart, Bookmark, Tag, Image];
type Style = { icon: number; color: number };
type Command = { ids: Set<string>; expand: boolean; rename?: string };
const DEFAULT_STYLE: Style = { icon: 0, color: -1 };
const styleCache = new Map<string, Style>();
export const FolderStyleContext = createContext<{
  key: string;
  revision: number;
}>({ key: "", revision: 0 });
export const FolderContext = createContext<{
  command?: Command;
  consumeRename?: () => void;
  target?: string;
}>({});
export function folderCommand(nodes: Node[], expand: boolean, rename?: string): Command {
  const ids = new Set<string>();
  function add(list: Node[]) {
    for (const n of list) {
      ids.add(n.id);
      add(n.children ?? []);
    }
  }
  add(nodes);
  return { ids, expand, rename };
}
function read(key: string): Style {
  const cached = styleCache.get(key);
  if (cached) return cached;
  try {
    const parsed: Style = JSON.parse(localStorage.getItem(key) ?? "null") ?? DEFAULT_STYLE;
    styleCache.set(key, parsed);
    return parsed;
  } catch {
    styleCache.set(key, DEFAULT_STYLE);
    return DEFAULT_STYLE;
  }
}
export const FolderGlyph = memo(function FolderGlyph({ id }: { id: string }) {
  const ctx = useContext(FolderStyleContext);
  const style = useMemo(() => (ctx.revision >= 0 ? read(ctx.key + id) : DEFAULT_STYLE), [ctx.key, ctx.revision, id]);
  const Icon = icons[style.icon] ?? Folder;
  return <Icon size={15} strokeWidth={1.7} style={{ color: tones[style.color] }} />;
});
const tones = [
  "var(--accent)",
  "var(--danger)",
  "var(--text-secondary)",
  ...["midnight", "grove", "rose", "ember", "ocean"].map((name) => "var(--preset-accent-" + name + ")"),
];
export function FolderPalette({ storage, onChange }: { storage: string; onChange: () => void }) {
  const [style, set] = useState(() => read(storage));
  function apply(next: Style) {
    try {
      localStorage.setItem(storage, JSON.stringify(next));
    } catch {
      // Keep the updated style in memory when storage is unavailable.
    }
    styleCache.set(storage, next);
    set(next);
    onChange();
  }
  return (
    <>
      <div className="ctx-strip">
        {tones.map((color, i) => (
          <button key={color} aria-label={"颜色 " + (i + 1)} onClick={() => apply({ ...style, color: i })}>
            <span
              style={{
                background: color,
                width: 17,
                height: 17,
                borderRadius: "50%",
                display: "grid",
                placeItems: "center",
                color: "var(--surface)",
              }}
            >
              {style.color === i && <Check size={12} />}
            </span>
          </button>
        ))}
      </div>
      <Divider />
      <div className="ctx-strip">
        {icons.map((Icon, i) => (
          <button
            key={i}
            aria-label={"图标 " + (i + 1)}
            aria-pressed={style.icon === i}
            onClick={() => apply({ ...style, icon: i })}
          >
            <Icon size={15} />
          </button>
        ))}
      </div>
      <Divider />
      <Row icon={RotateCcw} run={() => apply({ icon: 0, color: -1 })}>
        恢复默认
      </Row>
    </>
  );
}
