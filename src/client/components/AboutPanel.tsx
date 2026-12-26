import { useEffect, useId, useRef, useState } from "react";
import { Check, Copy, X } from "lucide-react";
import { version } from "../../../package.json";
import changes from "../../../CHANGELOG.md?raw";
import license from "../../../LICENSE?raw";
import notices from "../../../docs/redistribution.html?raw";
import build from "../../../docs/native-build.html?raw";
import packages from "../../../docs/windows-dependencies.json";
import "./about.css";

const tabs = ["更新记录", "项目许可", "第三方声明", "字体与源码"];
const desktop = window.ravenDesktop;
const platformLabel = desktop?.platform === "win32"
  ? "Windows"
  : desktop?.platform === "darwin"
    ? "macOS"
    : desktop?.platform === "linux"
      ? "Linux"
      : desktop?.platform;
const platform = desktop ? `${platformLabel} ${desktop.arch}` : "网页版";
const copyText = `Raven ${version} (${platform})`;
const nativeBundle = import.meta.env.VITE_NATIVE_NOTICES === "1";

// Only display release sections, excluding the unpublished working notes.
const releases = changes.split(/^## /m).slice(1).filter(section => /^\d/.test(section)).map(section => {
  const [heading, ...lines] = section.trim().split(/\r?\n/);
  const [number, note] = heading.split("（");
  return { number, note: note?.replace("）", ""), lines: lines.filter(Boolean) };
});

// Keep the wording of the shipped manuals without navigating to installer-relative files.
function manual(source: string) {
  const doc = new DOMParser().parseFromString(source, "text/html");
  return [...doc.querySelectorAll("h2,p,pre")].map((node, i) => {
    if (node.tagName === "H2") return <h3 key={i}>{node.textContent}</h3>;
    if (node.tagName === "PRE") return <pre key={i}>{node.textContent}</pre>;
    return <p key={i}>{node.textContent}</p>;
  });
}

const thirdParty = manual(notices);
const sourceGuide = manual(build);

function LocalText({ file }: { file: "font-licenses.txt" | "native-notices.txt" }) {
  const [text, setText] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/" + file, { signal: controller.signal }).then(response => {
      if (!response.ok || response.headers.get("content-type")?.includes("text/html")) throw Error(file);
      return response.text();
    }).then(body => {
      if (!body.trim()) throw Error(file);
      setText(body);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [file, attempt]);
  if (failed) return <p role="alert">无法读取 {file}。<button type="button" onClick={() => {
    setFailed(false);
    setAttempt(n => n + 1);
  }}>重试读取</button></p>;
  if (!text) return <p role="status">正在读取声明…</p>;
  // Separate components so the browser can skip layout of offscreen notices.
  return text.split(/(?=^==== )/m).map((part, i) => <pre key={i}>{part}</pre>);
}

function Documents({ tab }: { tab: number }) {
  if (tab === 0) return releases.map(({ number, note, lines }) => <article key={number}>
    <h3>{number}<small>{number === version ? "当前版本 · " : ""}{note}</small></h3>
    {lines.map((line, i) => line.startsWith("- ")
      ? <div className="about-change" key={i}>{line.slice(2)}</div> : <p key={i}>{line}</p>)}
  </article>);
  if (tab === 1) return <pre>{license}</pre>;
  if (tab === 2) return <>
    {!nativeBundle && <p>当前构建未附带配套原生声明，以下为 Windows x64 分发说明。</p>}
    {thirdParty}
    <h3>Windows 生产依赖</h3>
    {packages.map(pkg => <div className="about-dep" key={pkg.name}>
      <span>{pkg.name} · {pkg.versions.join(", ")}</span><span>{pkg.license}</span>
    </div>)}
    {nativeBundle && <LocalText file="native-notices.txt" />}
  </>;
  return <>
    <h3>随附字体</h3>
    <LocalText file="font-licenses.txt" />
    <h3>原生组件对应源码</h3>
    {sourceGuide}
  </>;
}

export default function AboutPanel() {
  const [tab, setTab] = useState(0);
  const [copy, setCopy] = useState<"idle" | "done" | "manual">("idle");
  const copyButton = useRef<HTMLButtonElement>(null);
  const reset = useRef<number | undefined>(undefined);
  const id = useId();
  useEffect(() => () => window.clearTimeout(reset.current), []);
  async function copyVersion() {
    try {
      await navigator.clipboard.writeText(copyText);
      setCopy("done");
      window.clearTimeout(reset.current);
      reset.current = window.setTimeout(() => setCopy("idle"), 2000);
    } catch {
      window.clearTimeout(reset.current);
      setCopy("manual");
    }
  }
  return <div className="about-panel">
    <div className="about-id">
      <img src="/favicon.svg" width="52" height="52" alt="" />
      <div><h2>Raven <span>{version} · {platform}</span></h2>
        <p>非商业共享许可 1.0 · 复制内容不含个人信息</p></div>
      <button type="button" ref={copyButton} className="pref-primary" onClick={copyVersion} aria-live="polite">
        {copy === "done" ? <><Check size={15}/>已复制版本信息</> : <><Copy size={15}/>复制版本信息</>}
      </button>
    </div>
    {copy === "manual" && <div className="about-manual">
      <label>请手动复制版本信息<input readOnly value={copyText} ref={input => { input?.focus(); input?.select(); }}/></label>
      <button type="button" aria-label="关闭复制提示" onClick={() => { setCopy("idle"); copyButton.current?.focus(); }}><X size={16}/></button>
    </div>}
    <div role="tablist" aria-label="关于 Raven">
      {tabs.map((label, i) => <button type="button" key={label} role="tab" id={id + i}
        aria-selected={tab === i} aria-controls={id} tabIndex={tab === i ? 0 : -1}
        onClick={() => setTab(i)} onKeyDown={event => {
          const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[event.key];
          if (next === undefined) return;
          event.preventDefault();
          const index = (next + tabs.length) % tabs.length;
          setTab(index);
          document.getElementById(id + index)?.focus();
        }}>{label}</button>)}
    </div>
    <div role="tabpanel" tabIndex={0} id={id} aria-labelledby={id + tab} key={tab}>
      <Documents tab={tab} />
    </div>
    <footer>© 2026 FreshP0326 及项目贡献者 · 独立开发，与 Eagle 官方无隶属关系。</footer>
  </div>;
}
