import { create } from "fontkit";

export interface FontPreviewMetadata {
  postscriptName: string | null;
  fullName: string | null;
  familyName: string | null;
  styleName: string | null;
  version: string | null;
  designer: string | null;
  manufacturer: string | null;
  copyright: string | null;
  trademark: string | null;
  glyphCount: number;
  glyphGroups: Array<{ name: string; characters: string[] }>;
}

const MAX_GLYPHS_PER_GROUP = 160;
const RE_LATIN = /\p{Script=Latin}/u;
const RE_CYRILLIC = /\p{Script=Cyrillic}/u;
const RE_GREEK = /\p{Script=Greek}/u;
const RE_NUMBER = /\p{Number}/u;
const RE_SYMBOL = /[\p{P}\p{S}]/u;

const GROUP_NAMES = ["Latin", "Cyrillic", "Greek", "Number", "Symbol", "Other"] as const;

export function parseFontPreviewMetadata(bytes: Uint8Array): FontPreviewMetadata {
  const parsed = create(bytes);
  const font = "characterSet" in parsed ? parsed : parsed.fonts[0];
  if (!font) throw new Error("字体文件中没有可读取的字族");

  // Single-pass classification with early exit once every bucket reaches 160 glyphs.
  const buckets: string[][] = [[], [], [], [], [], []];
  let remainingBuckets = GROUP_NAMES.length;
  for (const codePoint of font.characterSet) {
    if (codePoint <= 0x20 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) continue;
    const ch = String.fromCodePoint(codePoint);
    let bucketIndex = 5;
    if (RE_LATIN.test(ch)) bucketIndex = 0;
    else if (RE_CYRILLIC.test(ch)) bucketIndex = 1;
    else if (RE_GREEK.test(ch)) bucketIndex = 2;
    else if (RE_NUMBER.test(ch)) bucketIndex = 3;
    else if (RE_SYMBOL.test(ch)) bucketIndex = 4;

    const bucket = buckets[bucketIndex];
    if (bucket.length < MAX_GLYPHS_PER_GROUP) {
      bucket.push(ch);
      if (bucket.length === MAX_GLYPHS_PER_GROUP) {
        remainingBuckets -= 1;
        if (remainingBuckets === 0) break;
      }
    }
  }

  return {
    postscriptName: font.postscriptName,
    fullName: font.fullName,
    familyName: font.familyName,
    styleName: font.subfamilyName,
    version: font.version,
    designer: font.getName("designer"),
    manufacturer: font.getName("manufacturer"),
    copyright: font.getName("copyright"),
    trademark: font.getName("trademark"),
    glyphCount: font.numGlyphs,
    glyphGroups: GROUP_NAMES.flatMap((name, i) => (buckets[i].length ? [{ name, characters: buckets[i] }] : [])),
  };
}
