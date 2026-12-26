export type MediaType =
  | "image"
  | "animation"
  | "video"
  | "audio"
  | "model3d"
  | "document"
  | "design"
  | "font"
  | "archive"
  | "other";

export const renderedFormats = ["pdf-page", "psd-composite", "clip-embedded", "package-preview", "raster-preview", "text-preview"] as const;
export type PreviewRenderer = typeof renderedFormats[number] | "video-frame";
export type PreviewCapability = typeof renderedFormats[number] | "native-image" | "native-video" | "native-audio" | "model-3d" | "font-sample" | "thumbnail-only";

export function isRenderedPreview(value: PreviewCapability): value is typeof renderedFormats[number] {
  return renderedFormats.some((renderer) => renderer === value);
}

export type FormatTool = "ffmpeg" | "7zip";

export function normalizeExtension(value: string): string {
  return value.trim().replace(/^\./, "").toLocaleLowerCase("en-US");
}

// Shared by the client, indexers and workers. Keep executable code out of this manifest.
function format<const Id extends string, const Capability extends PreviewCapability>(
  id: Id, mediaType: MediaType, capability: Capability, names: string,
  options: {
    tool?: FormatTool;
    conditionalTool?: FormatTool;
    metadata?: "sharp" | "photoshop";
    streaming?: boolean;
  } = {},
) {
  return { id, mediaType, capability, extensions: names.split(" "), ...options };
}

export const formatPlugins = [
  format("image", "image", "native-image", "jpg jpeg jpe jfif png webp avif svg bmp", { metadata: "sharp" }),
  format("animation", "animation", "native-image", "gif apng", { metadata: "sharp" }),
  format("raster", "image", "raster-preview", "tif tiff insp", { metadata: "sharp" }),
  format("ffmpeg-image", "image", "raster-preview", "heic heif hif ico jxl tga dds exr hdr iff", { tool: "ffmpeg", metadata: "sharp" }),
  format("icns", "image", "raster-preview", "icns"),
  format("base64", "image", "raster-preview", "base64"),
  format("raw", "image", "raster-preview", "3fr arw cr2 cr3 crw dng erf mrw nef nrw orf pef raf raw rw2 sr2 srw x3f", { metadata: "sharp" }),
  format("video", "video", "native-video", "mp4 webm mov mkv avi m4v mpeg mpg flv f4v ts mts m2ts 3gp ogv rm rmvb wmv", { tool: "ffmpeg", streaming: true }),
  format("audio", "audio", "native-audio", "mp3 wav flac ogg aac m4a opus aiff aif caf"),
  format("model", "model3d", "model-3d", "glb gltf obj fbx vrm stl ply vtk pcd xyz 3ds 3mf dae amf kmz vox usdz usdc"),
  format("blender", "model3d", "raster-preview", "blend blender", { streaming: true }),
  format("text", "document", "text-preview", "txt md markdown json jsonl csv tsv xml html htm mhtml url css js jsx tsx py java c h cpp hpp cs go rs rb php kt swift lua sql yaml yml toml ini log sh vue ies cube 3dl", { streaming: true }),
  format("pdf", "document", "pdf-page", "pdf"),
  format("illustrator", "design", "pdf-page", "ai"),
  format("photoshop", "design", "psd-composite", "psd psb psdt", { metadata: "photoshop" }),
  format("clip", "design", "clip-embedded", "clip"),
  format("eps", "design", "raster-preview", "eps"),
  format("indesign", "design", "raster-preview", "indd indt"),
  format("design-package", "design", "package-preview", "kra procreate cdr sketch xd xmind idml mindnode curve"),
  format("live-photo", "design", "package-preview", "livp", { conditionalTool: "ffmpeg" }),
  format("document-package", "document", "package-preview", "pages key numbers docx xlsx pptx potx epub"),
  format("lottie", "animation", "package-preview", "lottie"),
  format("zip", "archive", "package-preview", "zip ipa apk"),
  format("archive", "archive", "package-preview", "rar 7z tar gz bz2", { tool: "7zip" }),
  format("font", "font", "font-sample", "ttf otf woff woff2 ttc"),
  format("stored-design", "design", "thumbnail-only", "fig af afdesign afphoto afpub c4d dwg graffle skp pxd principle skt"),
  format("stored-document", "document", "thumbnail-only", "ppt xls doc eddx emmx"),
  format("stored-model", "model3d", "thumbnail-only", "ifc 3dm lwo spline splinecode bvh"),
  format("stored-animation", "animation", "thumbnail-only", "swf svga pag"),
] as const;

export type FormatPlugin = typeof formatPlugins[number];
export type WorkerPlugin = Extract<FormatPlugin, { capability: typeof renderedFormats[number] | "native-video" }>;

const byExtension = new Map<string, FormatPlugin>();
export const GALLERY_IMAGE_EXTENSIONS = new Set<string>();
for (const plugin of formatPlugins) {
  for (const ext of plugin.extensions) {
    if (byExtension.has(ext)) throw new Error(`重复注册文件格式 ${ext}`);
    byExtension.set(ext, plugin);
    if (plugin.mediaType === "image" || plugin.capability === "native-image") GALLERY_IMAGE_EXTENSIONS.add(ext);
  }
}
export const IMAGE_EXTENSIONS = GALLERY_IMAGE_EXTENSIONS;

export function formatFor(extension: string) {
  return byExtension.get(normalizeExtension(extension));
}

function isWorkerPlugin(plugin: FormatPlugin): plugin is WorkerPlugin {
  return plugin.capability === "native-video" || isRenderedPreview(plugin.capability);
}

export function workerPluginFor(extension: string) {
  const plugin = formatFor(extension);
  if (!plugin || !isWorkerPlugin(plugin)) return undefined;
  const renderer: PreviewRenderer = plugin.capability === "native-video" ? "video-frame" : plugin.capability;
  return { plugin, renderer };
}

export function classifyMediaType(extension: string): MediaType {
  return formatFor(extension)?.mediaType ?? "other";
}

export function isGalleryImageExtension(extension: string): boolean {
  return GALLERY_IMAGE_EXTENSIONS.has(normalizeExtension(extension));
}

export function previewCapabilityFor(extension: string): PreviewCapability {
  return formatFor(extension)?.capability ?? "thumbnail-only";
}

const mimeTypes: Record<string, string> = {
  jpe: "image/jpeg", jfif: "image/jpeg", apng: "image/apng",
  heic: "image/heic", heif: "image/heif", hif: "image/heif", jxl: "image/jxl",
  tif: "image/tiff", tiff: "image/tiff", ico: "image/x-icon", icns: "image/icns",
  avi: "video/x-msvideo", mkv: "video/x-matroska", mpeg: "video/mpeg", mpg: "video/mpeg",
  flv: "video/x-flv", f4v: "video/mp4", ts: "video/mp2t", mts: "video/mp2t", m2ts: "video/mp2t",
  "3gp": "video/3gpp", ogv: "video/ogg", wmv: "video/x-ms-wmv", caf: "audio/x-caf",
  ttc: "font/collection", stl: "model/stl", "3mf": "model/3mf", vrm: "model/gltf-binary",
  psb: "image/vnd.adobe.photoshop", psdt: "image/vnd.adobe.photoshop",
  epub: "application/epub+zip", rar: "application/vnd.rar", "7z": "application/x-7z-compressed",
  txt: "text/plain", md: "text/plain", json: "application/json",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  gif: "image/gif",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  flac: "audio/flac",
  ogg: "audio/ogg",
  aac: "audio/aac",
  m4a: "audio/mp4",
  opus: "audio/opus",
  aiff: "audio/aiff",
  aif: "audio/aiff",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  obj: "model/obj",
  fbx: "application/octet-stream",
  pdf: "application/pdf",
  ttf: "font/ttf",
  otf: "font/otf",
  woff: "font/woff",
  woff2: "font/woff2",
  psd: "image/vnd.adobe.photoshop",
  clip: "application/octet-stream",
  zip: "application/zip",
};

export function mimeForExtension(ext: string): string {
  const key = normalizeExtension(ext);
  return Object.hasOwn(mimeTypes, key) ? mimeTypes[key] : "application/octet-stream";
}

export function normalizeSourceDomain(value: string): string {
  const input = value.trim();
  if (!input) return "";
  try {
    const parsed = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(input) ? input : `https://${input}`);
    return parsed.hostname.toLocaleLowerCase("en-US").replace(/^www\./, "").replace(/\.$/, "");
  } catch {
    return "";
  }
}

export function normalizeTag(value: string): string {
  return value.normalize("NFKC").trim().toLocaleLowerCase();
}
