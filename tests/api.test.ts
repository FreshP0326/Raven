import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, api } from "../src/client/api.js";

afterEach(() => vi.unstubAllGlobals());

describe("api error messages", () => {
  it("surfaces Fastify's detailed message over its generic error label", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      statusCode: 500,
      error: "Internal Server Error",
      message: "素材库文件夹变化过于频繁，请稍后重试",
    }), { status: 500, headers: { "Content-Type": "application/json" } })));

    await expect(api("/api/library?fresh=1")).rejects.toMatchObject({
      message: "素材库文件夹变化过于频繁，请稍后重试",
      status: 500,
    } satisfies Partial<ApiError>);
  });
});
