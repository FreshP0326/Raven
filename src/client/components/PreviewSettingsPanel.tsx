import type { PreviewPreferences } from "../ui-preferences";
import { Row, Segment, Toggle } from "./SettingControls";

export function PreviewSettingsPanel({ preview, onChange }: {
  preview: PreviewPreferences; onChange: (next: PreviewPreferences) => void;
}) {
  return <div className="pref-stack">
    <section className="settings-card">
      <h2>图片显示</h2>
      <Row label="放大细节"><Segment label="放大细节" options={[["pixelated","像素化"],["smooth","平滑显示"]]} value={preview.zoomDetail} onChange={zoomDetail => onChange({...preview,zoomDetail})}/></Row>
      <Row label="记住上次查看位置"><Toggle label="记住上次查看位置" value={preview.rememberLastPosition} onChange={rememberLastPosition => onChange({...preview,rememberLastPosition})}/></Row>
      <Row label="默认看图比率"><Segment label="默认看图比率" options={[["smart","智能判断"],["actual","原始大小"]]} value={preview.defaultRatio} onChange={defaultRatio => onChange({...preview,defaultRatio})}/></Row>
      <Row label="旋转图片" hint="仅预览时切图复原，写入时只在本浏览器保存角度，原图不变。"><Segment label="旋转图片" options={[["preview","仅预览"],["write","写入"]]} value={preview.rotateMode} onChange={rotateMode => onChange({...preview,rotateMode})}/></Row>
      <Row label="透明网格背景"><Toggle label="透明网格背景" value={preview.transparentGrid} onChange={transparentGrid => onChange({...preview,transparentGrid})}/></Row>
    </section>
    <section className="settings-card">
          <label className="font-sample-setting">
            <span className="settings-row-copy">
              <strong>字体缩略图样文</strong>
              <p>每行显示一段文字，最多 120 个字符。</p>
            </span>
            <textarea
              value={preview.fontSampleText}
              maxLength={120}
              rows={3}
              aria-label="字体缩略图样文"
              onChange={(event) => onChange({ ...preview, fontSampleText: event.currentTarget.value })}
            />
          </label>
    </section>
  </div>;
}
