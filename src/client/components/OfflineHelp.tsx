import { useRef, useState } from "react";
import { CircleHelp, X } from "lucide-react";
import guide from "../../../docs/guide.html?raw";
import "./maintenance.css";

// Only the bundled, repository-owned manual is rendered here.
const manual = guide.split("<main>")[1].split("</main>")[0]
  .replaceAll('<a href="https:', '<a target="_blank" rel="noopener noreferrer" href="https:');

export function OfflineHelp({ chapter, label = "离线帮助" }: { chapter?: "password" | "tools"; label?: string }) {
  const [opened, setOpened] = useState(false);
  const ref = useRef<HTMLDialogElement>(null);
  return <>
    <button type="button" className="help-link" onClick={() => {
      const drawer = ref.current!;
      setOpened(true);
      drawer.showModal();
      requestAnimationFrame(() => {
      drawer.scrollTop = 0;
      if (chapter) drawer.querySelector("#" + chapter)?.scrollIntoView();
      });
    }}><CircleHelp size={15}/>{label}</button>
    <dialog onClose={() => setOpened(false)} className="help-drawer" ref={ref} aria-label="Raven 离线帮助" onClick={event => {
      const drawer = event.currentTarget;
      if (event.target === drawer && event.clientX < drawer.getBoundingClientRect().left) drawer.close();
      const link = event.target instanceof Element && event.target.closest("a");
      if (link && link.hash && link.getAttribute("href")?.startsWith("#")) {
        event.preventDefault();
        drawer.querySelector(link.hash)?.scrollIntoView();
      }
    }}>
      <header><strong>离线帮助</strong><button type="button" className="help-link" aria-label="关闭帮助" onClick={() => ref.current?.close()}><X size={18}/></button></header>
      {opened && <article dangerouslySetInnerHTML={{ __html: manual }}/>}
    </dialog>
  </>;
}
