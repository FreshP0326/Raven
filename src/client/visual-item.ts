const NON_VISUAL_CAPABILITIES = new Set(["native-video", "native-audio", "model-3d", "font-sample"]);
export function isImageVisualItem(item: { previewCapability: string }): boolean {
  return !NON_VISUAL_CAPABILITIES.has(item.previewCapability);
}
