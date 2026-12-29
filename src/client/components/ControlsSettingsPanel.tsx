import { Mouse, PanelLeft } from "lucide-react";
import type { ControlPreferences, SidebarDoubleClickAction } from "../ui-preferences";
import { Row, Segment, Toggle } from "./SettingControls";

export function ControlsSettingsPanel({ controls: c, onChange, sidebar, onSidebar }: {
  controls: ControlPreferences; onChange: (next: ControlPreferences) => void;
  sidebar: SidebarDoubleClickAction; onSidebar: (next: SidebarDoubleClickAction) => void;
}) {
  return <div className="pref-stack">
    <section className="settings-card">
      <h2><Mouse size={17}/>鼠标</h2>
      <Row label="鼠标滚轮"><Segment label="鼠标滚轮" options={[["pan","上下移动"],["navigate","左右翻页"],["zoom","缩放图片"]]} value={c.wheelAction} onChange={wheelAction => onChange({...c,wheelAction})}/></Row>
      <Row label="悬停放大"><Toggle label="悬停放大" value={c.hoverZoom} onChange={hoverZoom => onChange({...c,hoverZoom})}/></Row>
      <Row label="双击文件" hint={typeof window !== "undefined" && window.ravenDesktop ? undefined : "网页端受浏览器限制，将在新标签页打开原文件；桌面端将使用系统默认软件打开。"}><Segment label="双击文件" options={[["viewer","在本软件打开"],["default-app","在默认软件中打开"]]} value={c.doubleClickFile} onChange={doubleClickFile => onChange({...c,doubleClickFile})}/></Row>
      <Row label="滚轮按键"><Segment label="滚轮按键" options={[["new-window","新窗口打开"],["plugin","复制原图链接"],["system-default","系统默认"]]} value={c.middleClickAction} onChange={middleClickAction => onChange({...c,middleClickAction})}/></Row>
    </section>
    <section className="settings-card">
      <h2><PanelLeft size={17}/>键盘与侧边栏</h2>
      {typeof window !== "undefined" && window.ravenDesktop?.copyOriginals && (
        <Row label="复制图片时转为 JPG" hint="适用于 Ctrl+C 和「复制图片」。透明区域填白，动图取首帧，原文件不变。">
          <Toggle label="复制图片时转为 JPG" value={c.copyAsJpg} onChange={copyAsJpg => onChange({...c,copyAsJpg})}/>
        </Row>
      )}
      <Row label="空格键"><Segment label="空格键" options={[["quick-preview","快速预览"],["scroll","滚动页面"]]} value={c.spacebarAction} onChange={spacebarAction => onChange({...c,spacebarAction})}/></Row>
      <Row label="双击左侧栏项目"><Segment label="双击左侧栏项目" options={[["toggle","展开 / 收起"],["rename","重命名"]]} value={sidebar} onChange={onSidebar}/></Row>
    </section>
  </div>;
}
