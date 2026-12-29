import { vi } from "vitest";

// Keep one real refused connection test. Repeated Windows TCP retries otherwise
// dominate the filesystem and job-control scenarios.
export function offlineEagle(): string {
  const origin = "http://offline-eagle.invalid";
  const original = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (String(input).startsWith(origin + "/")) {
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    }
    return original(input, init);
  });
  return origin;
}
