import { MissingFormatTool } from "./format-tools.js";
import { renderPreviewJob, type PreviewRenderJob } from "./preview-renderers.js";

process.on("message", (message: PreviewRenderJob) => {
  void renderPreviewJob(message).then(() => {
    process.send?.({ ok: true });
  }).catch((error: unknown) => {
    process.send?.({
      ok: false,
      missingTool: error instanceof MissingFormatTool ? error.tool : undefined,
      error: error instanceof Error ? error.message : "预览处理失败",
    });
  });
});
