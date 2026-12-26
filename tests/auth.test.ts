import { describe, expect, it } from "vitest";
import { createSession, createShareSession, passwordsMatch, readSessionRole, rotateSession, verifySession } from "../src/server/lib/auth.js";

describe("session auth", () => {
  it("creates verifiable expiring sessions", () => {
    const token = createSession("secret", 60, 1_000_000);
    expect(verifySession(token, "secret", 1_020_000)).toBe(true);
    expect(verifySession(token, "secret", 1_070_000)).toBe(false);
    expect(verifySession(token, "other", 1_020_000)).toBe(false);
    expect(verifySession(`${token}.suffix`, "secret", 1_020_000)).toBe(false);
  });

  it("preserves administrator and guest roles in signed sessions", () => {
    const admin = createSession("secret", 60, 1_000_000, "admin");
    const guest = createSession("secret", 60, 1_000_000, "guest");
    expect(readSessionRole(admin, "secret", 1_020_000)).toBe("admin");
    expect(readSessionRole(guest, "secret", 1_020_000)).toBe("guest");
    expect(readSessionRole(guest, "other", 1_020_000)).toBeNull();
  });

  it("compares passwords without plain equality", () => {
    expect(passwordsMatch("correct", "correct")).toBe(true);
    expect(passwordsMatch("wrong", "correct")).toBe(false);
  });

  it("rotates sessions to prevent session fixation", () => {
    const adminToken = createSession("secret", 60, 1_000_000, "admin");
    const guestToken = createSession("secret", 60, 1_000_000, "guest");
    const shareToken = createShareSession("secret", 60, "share123", 1, 1_000_000);

    // 轮换应该创建新token但保留角色
    const rotatedAdmin = rotateSession(adminToken, "secret", 60, 1_005_000);
    const rotatedGuest = rotateSession(guestToken, "secret", 60, 1_005_000);
    const rotatedShare = rotateSession(shareToken, "secret", 60, 1_005_000);

    expect(rotatedAdmin).toBeTruthy();
    expect(rotatedGuest).toBeTruthy();
    expect(rotatedShare).toBeTruthy();

    // 新token应该不同于旧token
    expect(rotatedAdmin).not.toBe(adminToken);
    expect(rotatedGuest).not.toBe(guestToken);
    expect(rotatedShare).not.toBe(shareToken);

    // 新token应该有效且角色正确
    expect(readSessionRole(rotatedAdmin!, "secret", 1_010_000)).toBe("admin");
    expect(readSessionRole(rotatedGuest!, "secret", 1_010_000)).toBe("guest");

    // 无效token应该返回null
    expect(rotateSession("invalid", "secret", 60, 1_005_000)).toBeNull();
    expect(rotateSession(adminToken, "wrongsecret", 60, 1_005_000)).toBeNull();
  });
});
