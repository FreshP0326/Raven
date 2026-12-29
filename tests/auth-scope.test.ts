import { expect, it } from "vitest";
import { authScopeKey } from "../src/client/auth-scope";

it("separates roles, profiles and shares independently", () => {
  const admin = authScopeKey("admin", undefined, "profile-1");
  expect(authScopeKey("guest", undefined, "profile-1")).not.toBe(admin);
  expect(authScopeKey("admin", undefined, "profile-2")).not.toBe(admin);
  const share = (shareId: string) => authScopeKey("share", { role: "share", shareId }, "profile-1");
  expect(share("a")).not.toBe(share("b"));
});

it("changes when a share loses original-download permission", () => {
  expect(authScopeKey("share", { role: "share", shareId: "share-1", allowOriginalDownload: true }, "profile-1"))
    .not.toBe(authScopeKey("share", { role: "share", shareId: "share-1", allowOriginalDownload: false }, "profile-1"));
});
