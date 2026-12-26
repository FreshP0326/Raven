interface ResponseLifecycle {
  once(event: "finish" | "close", listener: () => void): unknown;
}

const BACKGROUND_GET_PATHS = new Set([
  "/api/health",
  "/api/admin/index",
  "/api/admin/vault/health",
  "/api/admin/similarity/status",
  "/api/admin/trash/status",
  "/api/admin/vault/migrate/status",
]);

export function isBackgroundHttpRequest(method: string, url: string): boolean {
  return method.toUpperCase() === "GET" && BACKGROUND_GET_PATHS.has(url.split("?", 1)[0]);
}

/** Tracks both recent requests and responses that are still in flight. */
export class HttpActivityTracker {
  private activeRequests = 0;
  private lastActivityAt = Date.now();

  track(response: ResponseLifecycle): void {
    this.lastActivityAt = Date.now();
    this.activeRequests += 1;
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      this.activeRequests -= 1;
      this.lastActivityAt = Date.now();
    };
    response.once("finish", finish);
    response.once("close", finish);
  }

  isIdle(quietPeriodMs = 10_000): boolean {
    return this.activeRequests === 0 && Date.now() - this.lastActivityAt >= quietPeriodMs;
  }
}
