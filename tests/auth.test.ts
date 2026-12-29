import { describe, expect, it } from "vitest";
import { createSession, createShareSession, passwordsMatch, readSessionPrincipal } from "../src/server/lib/auth.js";

describe("session auth", () => {
  it("creates verifiable expiring sessions", () => {
    const token = createSession("secret", 60, 1_000_000);
    expect(readSessionPrincipal(token, "secret", 1_020_000)).not.toBeNull();
    expect(readSessionPrincipal(token, "secret", 1_070_000)).toBeNull();
    expect(readSessionPrincipal(token, "other", 1_020_000)).toBeNull();
    expect(readSessionPrincipal(`${token}.suffix`, "secret", 1_020_000)).toBeNull();
  });

  it("preserves administrator and guest roles in signed sessions", () => {
    const admin = createSession("secret", 60, 1_000_000, "admin");
    const guest = createSession("secret", 60, 1_000_000, "guest");
    expect(readSessionPrincipal(admin, "secret", 1_020_000)).toMatchObject({ kind: "admin" });
    expect(readSessionPrincipal(guest, "secret", 1_020_000)).toMatchObject({ kind: "legacyGuest" });
    expect(readSessionPrincipal(guest, "other", 1_020_000)).toBeNull();
  });

  it("compares passwords without plain equality", () => {
    expect(passwordsMatch("correct", "correct")).toBe(true);
    expect(passwordsMatch("wrong", "correct")).toBe(false);
  });

  it("preserves share identity and version", () => {
    const token = createShareSession("secret", 60, "share123", 1, 1_000_000);
    expect(readSessionPrincipal(token, "secret", 1_005_000)).toMatchObject({
      kind: "share", shareId: "share123", sessionVersion: 1,
    });
  });
});
