import { useEffect, useEffectEvent } from "react";
import { localEntry, type CollectionDraft } from "./import/collection";
import type { ImportEntry } from "./import/types";
import { isEditableElement } from "./shortcuts";

export function useClipboardImport(
  enabled: boolean,
  importFiles: (entries: ImportEntry[]) => void,
  openDraft: (draft: CollectionDraft) => void,
) {
  const onFiles = useEffectEvent(importFiles);
  const onDraft = useEffectEvent(openDraft);
  useEffect(() => {
    if (!enabled) return;
    function paste(event: ClipboardEvent) {
      if (
        event.defaultPrevented ||
        !event.clipboardData ||
        isEditableElement(event.target) ||
        document.querySelector('[aria-modal="true"]')
      )
        return;
      const files = Array.from(event.clipboardData.files);
      if (files.length) {
        event.preventDefault();
        const entries = files.map((file) => {
          if (!file.type.startsWith("image/") || !/^(image|blob)(\.\w+)?$/i.test(file.name)) return localEntry(file);
          const ext = file.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
          return localEntry(
            new File([file], "截图 " + new Date().toISOString().replace(/[:T]/g, "-").slice(0, 23) + "." + ext, {
              type: file.type,
            }),
          );
        });
        onFiles(entries);
        return;
      }
      const text = event.clipboardData.getData("text/plain");
      if (!text.trim()) return;
      event.preventDefault();
      const lines = text
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const links = lines.every((line) => /^https?:\/\//i.test(line));
      onDraft({ kind: links ? "links" : "note", text });
    }
    document.addEventListener("paste", paste);
    return () => document.removeEventListener("paste", paste);
    // The hooks plugin predates React 19.2. Effect events must stay out of the dependency list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);
}
