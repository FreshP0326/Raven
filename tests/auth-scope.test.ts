import { expect, it } from "vitest";
import { authScopeKey } from "../src/client/auth-scope";

it("changes when the authenticated role or share changes", () => {
  expect(authScopeKey("admin", undefined, "profile-1")).not.toBe(authScopeKey("share", { role: "share", shareId: "share-1" }, "profile-1"));
  expect(authScopeKey("share", { role: "share", shareId: "share-1" }, "profile-1")).not.toBe(authScopeKey("share", { role: "share", shareId: "share-2" }, "profile-1"));
});

it("changes when a share loses original-download permission", () => {
  expect(authScopeKey("share", { role: "share", shareId: "share-1", allowOriginalDownload: true }, "profile-1"))
    .not.toBe(authScopeKey("share", { role: "share", shareId: "share-1", allowOriginalDownload: false }, "profile-1"));
});
