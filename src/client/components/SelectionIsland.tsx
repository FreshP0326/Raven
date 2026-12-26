import { useEffect, useRef, useState } from "react";
import { CheckCheck, Columns2, Ellipsis, RotateCcw, SlidersHorizontal, Trash2, X, Zap } from "lucide-react";
import "./selection-island.css";

type SelectionProps = {
  count: number;
  allLoaded: boolean;
  selectLoaded: () => void;
  clear: () => void;
  compare: () => void;
  edit?: () => void;
  classify?: () => void;
  recognize?: () => void;
  recognizing: boolean;
  convert?: () => void;
  group?: () => void;
  grouping: boolean;
  addToLibrary?: () => void;
  restore?: () => void;
  remove?: () => void;
};

export function SelectionIsland(props: SelectionProps) {
  const { count, allLoaded, selectLoaded, clear, compare, edit, classify, restore, remove } = props;
  const [open, setOpen] = useState(false);
  const more = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const visible = count > 0;
  const [lastCount, setLastCount] = useState(count);
  if (visible && count !== lastCount) setLastCount(count);
  const minimum = count < 2 ? "需至少选择 2 项" : undefined;
  const selectLabel = allLoaded ? "取消全选" : "全选";
  const dangerLabel = restore ? "永久删除所选" : "移入回收站 (Delete)";
  const tooMany = restore && count > 500;

  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!more.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    window.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("keydown", escape, true);
    };
  }, [open]);

  if (!visible && open) setOpen(false);

  const direct = [
    edit && { name: "edit", label: "标签/星级", Icon: SlidersHorizontal, run: edit },
    restore && { name: "edit", label: "还原所选", Icon: RotateCcw, run: restore },
    classify && { name: "classify", label: "快速分类", Icon: Zap, run: classify },
    { name: "compare", label: "并排对比", Icon: Columns2, run: compare, reason: minimum },
  ];
  const menu: Array<{
    name?: string;
    label: string;
    run?: () => void;
    reason?: string;
    hint?: string;
  } | undefined> = [
    { name: "select", label: selectLabel, run: allLoaded ? clear : selectLoaded },
    { name: "clear", label: "清除选择", run: clear },
    ...direct,
    { label: props.recognizing ? "识别中…" : "识别画师", run: props.recognize,
      reason: props.recognizing ? "正在识别画师" : count !== 1 ? "仅支持选择 1 张图片" : undefined },
    { label: "图片转换", run: props.convert },
    { label: "组为作品", run: props.group, reason: minimum ?? (count > 500 ? "最多选择 500 项" : props.grouping ? "正在组合" : undefined),
      hint: "按选择顺序组合，第一张作为封面" },
    { label: "添加到其他库…", run: props.addToLibrary },
  ];

  return (
    <div className="selection-anchor" inert={!visible}>
      <div className="bulk-selection-bar" role="group" aria-label="多选操作">
        <strong aria-live="polite" aria-label={`已选 ${lastCount} 项`}><span>已选 </span>{lastCount}<span> 项</span></strong>
        <button type="button" className="selection-all" title={allLoaded ? selectLabel : "全选当前已加载项"}
          aria-label={selectLabel} onClick={allLoaded ? clear : selectLoaded}>
          <CheckCheck size={16} /><span>{selectLabel}</span>
        </button>
        <button type="button" className="selection-clear" title="清除选择 (Esc)" aria-label="清除选择" onClick={clear}>
          <X size={16} />
        </button>
        <i />
        {direct.map(action => action && (
          <button type="button" key={action.name} className={action.name} title={action.reason ?? action.label}
            aria-label={action.label} disabled={!!action.reason} onClick={action.run}>
            <action.Icon size={16} /><span>{action.label}</span>
          </button>
        ))}
        <div className={props.addToLibrary ? "selection-more" : "selection-more overflow-only"} ref={more}>
          <button type="button" ref={trigger} aria-label="更多" title="更多" aria-expanded={open}
            onClick={() => setOpen(!open)}>
            <Ellipsis size={17} /><span>更多</span>
          </button>
          {open && (
            <div className="selection-menu" role="group" aria-label="更多多选操作">
              {menu.map(action =>
                action && action.run && (
                  <button type="button" key={action.label} className={action.name}
                    disabled={!!action.reason} title={action.reason ?? action.hint}
                    onClick={() => { setOpen(false); action.run?.(); }}>
                    {action.label}
                  </button>
                ))}
            </div>
          )}
        </div>
        {remove && <>
          <i />
          <button type="button" className="selection-danger" title={tooMany ? "最多选择 500 项" : dangerLabel}
            aria-label={dangerLabel} disabled={tooMany} onClick={remove}>
            <Trash2 size={16} />
          </button>
        </>}
      </div>
    </div>
  );
}
