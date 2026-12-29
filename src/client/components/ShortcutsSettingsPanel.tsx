import { Segment } from "./SettingControls";
import { useEffect, useMemo, useState } from "react";
import { ChevronDown, FileCode, Plus, RotateCcw, Search, Trash2, X } from "lucide-react";
import {
  SHORTCUT_COMMANDS,
  SHORTCUT_COMMAND_MAP,
  SHORTCUT_GROUP_LABELS,
  SHORTCUT_GROUP_ORDER,
  SHORTCUT_WHEN_OPTIONS,
  createDefaultShortcutBindings,
  eventToKeyCombo,
  findShortcutConflict,
  formatKeyLabel,
  getDefaultShortcutKeys,
  isBindingModified,
  normalizeShortcutBindings,
} from "../shortcuts";
import type { ShortcutBinding, ShortcutCommandId, ShortcutWhen } from "../shortcuts";

interface ShortcutsSettingsPanelProps {
  bindings: ShortcutBinding[];
  onChange: (next: ShortcutBinding[]) => void;
  searchTarget?: import("../settings-search").SettingsHit;
  onRecordingChange?: (recording: boolean) => void;
}

export function ShortcutsSettingsPanel({
  bindings,
  onChange,
  onRecordingChange,
  searchTarget,
}: ShortcutsSettingsPanelProps) {
  const [searchQuery, setSearchQuery] = useState("");
  useEffect(() => { if (searchTarget) setSearchQuery(""); }, [searchTarget]);
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [addCommand, setAddCommand] = useState<ShortcutCommandId>(SHORTCUT_COMMANDS[0].id);
  const [addWhen, setAddWhen] = useState<ShortcutWhen>(SHORTCUT_COMMANDS[0].defaultWhen);
  const [addKeys, setAddKeys] = useState<string[]>([]);
  const [addRecording, setAddRecording] = useState(false);
  const [jsonMode, setJsonMode] = useState(false);
  const [jsonDraft, setJsonDraft] = useState("");
  const [jsonError, setJsonError] = useState("");
  const [conflictNote, setConflictNote] = useState<{ id: string; message: string } | null>(null);

  const anyRecording = recordingId !== null || addRecording;

  useEffect(() => {
    onRecordingChange?.(anyRecording);
    return () => onRecordingChange?.(false);
  }, [anyRecording, onRecordingChange]);

  useEffect(() => {
    if (!recordingId) return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setRecordingId(null);
        return;
      }
      if (event.key === "Backspace" && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
        onChange(bindings.map((item) => (item.id === recordingId ? { ...item, keys: [] } : item)));
        setConflictNote(null);
        setRecordingId(null);
        return;
      }
      const combo = eventToKeyCombo(event);
      if (!combo) return;
      const target = bindings.find((item) => item.id === recordingId);
      const conflict = target ? findShortcutConflict(bindings, recordingId, combo, target.when) : null;
      onChange(bindings.map((item) => (item.id === recordingId ? { ...item, keys: combo } : item)));
      setConflictNote(
        conflict
          ? { id: recordingId, message: `与“${SHORTCUT_COMMAND_MAP[conflict.command].label}”按键冲突` }
          : null,
      );
      setRecordingId(null);
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [bindings, onChange, recordingId]);

  useEffect(() => {
    if (!addRecording) return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setAddRecording(false);
        return;
      }
      const combo = eventToKeyCombo(event);
      if (!combo) return;
      setAddKeys(combo);
      setAddRecording(false);
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [addRecording]);

  const filteredBindings = useMemo(() => {
    const q = searchQuery.trim().toLocaleLowerCase();
    if (!q) return bindings;
    return bindings.filter((binding) => {
      const meta = SHORTCUT_COMMAND_MAP[binding.command];
      const keyText = binding.keys.map((token) => formatKeyLabel(token)).join(" ").toLocaleLowerCase();
      return (
        meta.label.toLocaleLowerCase().includes(q) ||
        SHORTCUT_GROUP_LABELS[meta.group].toLocaleLowerCase().includes(q) ||
        binding.when.toLocaleLowerCase().includes(q) ||
        SHORTCUT_WHEN_OPTIONS.some(opt => opt.value === binding.when && opt.label.includes(q)) ||
        keyText.includes(q)
      );
    });
  }, [bindings, searchQuery]);

  const groupedBindings = useMemo(() => {
    return SHORTCUT_GROUP_ORDER.map((group) => ({
      group,
      label: SHORTCUT_GROUP_LABELS[group],
      items: filteredBindings.filter((binding) => SHORTCUT_COMMAND_MAP[binding.command].group === group),
    })).filter((entry) => entry.items.length > 0);
  }, [filteredBindings]);

  const hasAnyModified = useMemo(() => bindings.some((binding) => isBindingModified(binding)), [bindings]);

  const openJsonEditor = (): void => {
    if (!jsonMode) {
      setJsonDraft(JSON.stringify(bindings, null, 2));
      setJsonError("");
      setRecordingId(null);
      setAddRecording(false);
    }
    setJsonMode((value) => !value);
  };

  const applyJsonDraft = (): void => {
    try {
      const parsed: unknown = JSON.parse(jsonDraft);
      if (!Array.isArray(parsed)) {
        setJsonError("配置必须是快捷键数组");
        return;
      }
      const normalized = normalizeShortcutBindings(parsed);
      onChange(normalized);
      setJsonError("");
      setJsonMode(false);
    } catch (error) {
      setJsonError(error instanceof Error ? `JSON 格式无效：${error.message}` : "JSON 格式无效");
    }
  };

  const resetSingle = (binding: ShortcutBinding): void => {
    const meta = SHORTCUT_COMMAND_MAP[binding.command];
    onChange(bindings.map((item) => (
      item.id === binding.id
        ? { ...item, keys: getDefaultShortcutKeys(binding.command), when: meta.defaultWhen }
        : item
    )));
    if (conflictNote?.id === binding.id) setConflictNote(null);
  };

  const removeCustom = (id: string): void => {
    onChange(bindings.filter((item) => item.id !== id));
    if (conflictNote?.id === id) setConflictNote(null);
  };

  const saveNewBinding = (): void => {
    if (addKeys.length === 0) return;
    const id = `custom:${addCommand}:${Date.now()}`;
    const conflict = findShortcutConflict(bindings, id, addKeys, addWhen);
    onChange([
      ...bindings,
      {
        id,
        command: addCommand,
        keys: addKeys,
        when: addWhen,
        custom: true,
      },
    ]);
    setConflictNote(
      conflict
        ? { id, message: `与“${SHORTCUT_COMMAND_MAP[conflict.command].label}”按键冲突` }
        : null,
    );
    setAdding(false);
    setAddKeys([]);
    setAddRecording(false);
  };

  return (
    <div className="shortcuts-settings-panel">
      <section className="settings-section-block">
        <div className="shortcuts-heading-row">
          <h2 className="settings-section-heading">快捷键</h2>
          {hasAnyModified && (
            <button
              type="button"
              className="shortcuts-reset-all"
              onClick={() => {
                onChange(createDefaultShortcutBindings());
                setConflictNote(null);
                setRecordingId(null);
              }}
            >
              <RotateCcw size={13} />
              <span>恢复默认</span>
            </button>
          )}
        </div>

        <div className="settings-card shortcuts-toolbar-card">
          <div className="shortcuts-toolbar">
            <div className="shortcuts-search">
              <Search size={14} aria-hidden="true" />
              <input
                type="text"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="搜索快捷键"
                aria-label="搜索快捷键"
              />
              {searchQuery && (
                <button
                  type="button"
                  className="settings-search-clear"
                  onClick={() => setSearchQuery("")}
                  aria-label="清除搜索"
                >
                  <X size={13} />
                </button>
              )}
            </div>

            <button
              type="button"
              className={`shortcuts-add-button${adding ? " is-active" : ""}`}
              onClick={() => {
                setJsonMode(false);
                setRecordingId(null);
                setAddRecording(false);
                setAdding((value) => !value);
              }}
            >
              <Plus size={14} />
              <span>添加快捷键</span>
            </button>

            <button
              type="button"
              className={`shortcuts-json-button${jsonMode ? " is-active" : ""}`}
              onClick={openJsonEditor}
              aria-label="编辑 JSON 配置"
              title="编辑 JSON 配置"
            >
              <FileCode size={15} />
            </button>
          </div>

          {adding && (
            <div className="shortcuts-add-form">
              <details className="pref-command">
                <summary aria-label="选择命令">{SHORTCUT_COMMAND_MAP[addCommand].label}</summary>
                <div>{SHORTCUT_COMMANDS.map(cmd => (
                  <button type="button" key={cmd.id} aria-pressed={cmd.id === addCommand} onClick={event => {
                    setAddCommand(cmd.id);
                    setAddWhen(cmd.defaultWhen);
                    const details = event.currentTarget.closest("details");
                    if (details) {
                      details.open = false;
                      details.querySelector("summary")?.focus();
                    }
                  }}>{cmd.label}</button>
                ))}</div>
              </details>

              <Segment label="生效条件" value={addWhen} options={whenOptions} onChange={setAddWhen}/>

              <button
                type="button"
                className={`shortcut-keycap-button${addRecording ? " is-recording" : ""}`}
                aria-label="录制新快捷键"
                onClick={() => {
                  setRecordingId(null);
                  setAddRecording((value) => !value);
                }}
              >
                {addRecording ? (
                  <span className="shortcut-recording-label">按下快捷键…</span>
                ) : addKeys.length > 0 ? (
                  addKeys.map((token, idx) => <kbd key={`${token}-${idx}`}>{formatKeyLabel(token)}</kbd>)
                ) : (
                  <span className="shortcut-unbound">点击录制按键</span>
                )}
              </button>

              <button
                type="button"
                className="shortcuts-save-button"
                disabled={addKeys.length === 0}
                onClick={saveNewBinding}
              >
                保存
              </button>
            </div>
          )}

          {jsonMode && (
            <div className="shortcuts-json-editor">
              <textarea
                value={jsonDraft}
                onChange={(event) => setJsonDraft(event.target.value)}
                spellCheck={false}
                aria-label="快捷键 JSON 配置"
              />
              {jsonError && <p className="settings-row-error" role="alert">{jsonError}</p>}
              <div className="shortcuts-json-actions">
                <button type="button" onClick={() => setJsonMode(false)}>取消</button>
                <button type="button" className="is-primary" onClick={applyJsonDraft}>应用配置</button>
              </div>
            </div>
          )}
        </div>
      </section>

      {groupedBindings.length > 0 ? (
        groupedBindings.map(({ group, label, items }) => (
          <section key={group} className="settings-section-block">
            <h2 className="settings-section-heading">{label}</h2>
            <div className="settings-card shortcuts-list-card">
              {items.map((binding) => {
                const meta = SHORTCUT_COMMAND_MAP[binding.command];
                const isRecording = recordingId === binding.id;
                const modified = isBindingModified(binding);
                const rowConflict = conflictNote?.id === binding.id ? conflictNote.message : null;
                return (
                  <div key={binding.id} className={`shortcut-row${isRecording ? " is-recording" : ""}`}>
                    <div className="shortcut-row-info">
                      <strong>{meta.label}</strong>
                      <div className="shortcut-when-line">
                        <span>生效条件</span>
                        <details className="pref-when">
                          <summary className="pref-pill">{SHORTCUT_WHEN_OPTIONS.find(opt => opt.value === binding.when)?.label}<ChevronDown size={12}/></summary>
                          <Segment label={meta.label + " 生效条件"} value={binding.when}
                            options={whenOptions}
                            onChange={(nextWhen) => {
                              const nextBindings = bindings.map((item) => (
                                item.id === binding.id ? { ...item, when: nextWhen } : item
                              ));
                              onChange(nextBindings);
                              const conflict = findShortcutConflict(nextBindings, binding.id, binding.keys, nextWhen);
                              setConflictNote(
                                conflict
                                  ? { id: binding.id, message: `与“${SHORTCUT_COMMAND_MAP[conflict.command].label}”按键冲突` }
                                  : (conflictNote?.id === binding.id ? null : conflictNote),
                              );
                            }}/>
                        </details>
                      </div>
                      {rowConflict && <p className="shortcut-conflict-note" role="status" aria-live="polite">{rowConflict}</p>}
                    </div>

                    <div className="shortcut-row-actions">
                      {binding.custom ? (
                        <button
                          type="button"
                          className="shortcut-row-icon-btn"
                          onClick={() => removeCustom(binding.id)}
                          aria-label={`删除自定义快捷键 ${meta.label}`}
                          title="删除"
                        >
                          <Trash2 size={14} />
                        </button>
                      ) : modified ? (
                        <button
                          type="button"
                          className="shortcut-row-icon-btn"
                          onClick={() => resetSingle(binding)}
                          aria-label={`恢复默认快捷键 ${meta.label}`}
                          title="恢复默认"
                        >
                          <RotateCcw size={14} />
                        </button>
                      ) : null}

                      <button
                        type="button"
                        className={`shortcut-keycap-button${isRecording ? " is-recording" : ""}`}
                        aria-label={`${meta.label} 快捷键：${isRecording ? "正在录制" : binding.keys.length > 0 ? binding.keys.map((token) => formatKeyLabel(token)).join(" + ") : "未绑定"}`}
                        onClick={() => {
                          setAddRecording(false);
                          setRecordingId((current) => (current === binding.id ? null : binding.id));
                        }}
                        title={isRecording ? "按下新快捷键，Esc 取消，Backspace 清除" : "点击修改快捷键"}
                      >
                        {isRecording ? (
                          <span className="shortcut-recording-label" aria-live="polite">按下快捷键…</span>
                        ) : binding.keys.length > 0 ? (
                          binding.keys.map((token, idx) => (
                            <kbd key={`${token}-${idx}`}>{formatKeyLabel(token)}</kbd>
                          ))
                        ) : (
                          <span className="shortcut-unbound">未绑定</span>
                        )}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ))
      ) : (
        <div className="settings-card shortcuts-empty">未找到匹配的快捷键</div>
      )}
    </div>
  );
}

const whenOptions = SHORTCUT_WHEN_OPTIONS.map(opt => [opt.value,opt.label] as const);
