import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseFontPreviewMetadata } from "../src/client/font-preview";

describe("parseFontPreviewMetadata", () => {
  it("extracts metadata and caps single-pass glyph groups at 160 characters", () => {
    const fontPath = path.resolve(
      process.cwd(),
      "src/client/fonts/subsets/zen-maru-medium/zen-maru-medium-00.woff2",
    );
    const bytes = new Uint8Array(readFileSync(fontPath));
    const meta = parseFontPreviewMetadata(bytes);

    expect(meta.glyphCount).toBeGreaterThan(0);
    expect(meta.familyName).toBeTruthy();
    expect(meta.glyphGroups.length).toBeGreaterThan(0);
    for (const group of meta.glyphGroups) {
      expect(group.characters.length).toBeGreaterThan(0);
      expect(group.characters.length).toBeLessThanOrEqual(160);
    }
  });
});
