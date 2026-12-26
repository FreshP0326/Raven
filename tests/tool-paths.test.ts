import { expect, it } from "vitest";
import { isToolPath } from "../src/server/desktop-maintenance.js";

it("accepts only absolute tool paths with the platform's expected file name", () => {
  expect(isToolPath("ffmpeg", "C:\\Program Files\\ffmpeg.EXE", "win32")).toBe(true);
  expect(isToolPath("ffmpeg", "\\\\server\\share\\ffmpeg.exe", "win32")).toBe(false);
  expect(isToolPath("gallery", "/opt/homebrew/bin/gallery-dl", "darwin")).toBe(true);
  expect(isToolPath("7zip", "/usr/bin/7zz", "linux")).toBe(true);
  expect(isToolPath("ffmpeg", "/usr/bin/ffmpeg.exe", "linux")).toBe(false);
  expect(isToolPath("gallery", "../gallery-dl", "darwin")).toBe(false);
  expect(isToolPath("gallery", "/usr/bin/ffmpeg", "linux")).toBe(false);
});
