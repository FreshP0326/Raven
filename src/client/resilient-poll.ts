export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  return error instanceof Error && error.name === "AbortError";
}

export interface ResilientPollerOptions {
  poll: (signal: AbortSignal) => Promise<number | null>;
  initialDelayMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  backoffFactor?: number;
  onError?: (error: unknown, consecutiveErrors: number, nextDelayMs: number) => void;
}

export interface ResilientPollerHandle {
  stop: () => void;
  triggerNow: () => void;
}

function isPageVisible(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState !== "hidden" && !document.hidden;
}

function isBrowserOnline(): boolean {
  if (typeof navigator === "undefined") return true;
  return navigator.onLine !== false;
}

export function createResilientPoller(options: ResilientPollerOptions): ResilientPollerHandle {
  const baseBackoffMs = options.baseBackoffMs ?? 2_000;
  const maxBackoffMs = options.maxBackoffMs ?? 60_000;
  const backoffFactor = options.backoffFactor ?? 2;

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | null = null;
  let activeRunId = 0;
  let consecutiveErrors = 0;
  let wantsResume = false;
  let paused = false;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const abortInFlight = () => {
    if (controller) {
      const current = controller;
      controller = null;
      current.abort();
    }
  };

  const schedule = (delayMs: number) => {
    if (stopped) return;
    clearTimer();
    if (!isPageVisible() || !isBrowserOnline()) {
      paused = true;
      wantsResume = true;
      return;
    }
    paused = false;
    wantsResume = false;
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, Math.max(0, delayMs));
  };

  const run = async () => {
    if (stopped) return;
    if (!isPageVisible() || !isBrowserOnline()) {
      paused = true;
      wantsResume = true;
      return;
    }
    clearTimer();
    abortInFlight();
    paused = false;
    wantsResume = false;

    const runId = ++activeRunId;
    const currentController = new AbortController();
    controller = currentController;

    try {
      const nextDelay = await options.poll(currentController.signal);
      if (stopped || runId !== activeRunId || currentController.signal.aborted) return;
      controller = null;
      consecutiveErrors = 0;
      if (nextDelay !== null && Number.isFinite(nextDelay)) {
        schedule(nextDelay);
      }
    } catch (error) {
      if (stopped || runId !== activeRunId || isAbortError(error, currentController.signal)) return;
      controller = null;
      consecutiveErrors += 1;
      const delay = Math.min(
        maxBackoffMs,
        Math.round(baseBackoffMs * Math.pow(backoffFactor, consecutiveErrors - 1)),
      );
      options.onError?.(error, consecutiveErrors, delay);
      schedule(delay);
    }
  };

  const handlePause = () => {
    if (stopped) return;
    if (timer !== undefined || controller !== null) {
      wantsResume = true;
    }
    paused = true;
    activeRunId += 1;
    clearTimer();
    abortInFlight();
  };

  const handleVisibilityChange = () => {
    if (stopped) return;
    if (!isPageVisible()) {
      handlePause();
      return;
    }
    if (isBrowserOnline() && (paused || wantsResume)) {
      paused = false;
      wantsResume = false;
      void run();
    }
  };

  const handleOffline = () => {
    handlePause();
  };

  const handleOnline = () => {
    if (stopped) return;
    consecutiveErrors = 0;
    if (isPageVisible() && (paused || wantsResume || timer !== undefined)) {
      paused = false;
      wantsResume = false;
      void run();
    }
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
  }

  const initialDelay = options.initialDelayMs ?? 0;
  if (isPageVisible() && isBrowserOnline()) {
    if (initialDelay > 0) {
      schedule(initialDelay);
    } else {
      void run();
    }
  } else {
    paused = true;
    wantsResume = true;
  }

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      activeRunId += 1;
      clearTimer();
      abortInFlight();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("offline", handleOffline);
        window.removeEventListener("online", handleOnline);
      }
    },
    triggerNow() {
      if (stopped) return;
      if (!isPageVisible() || !isBrowserOnline()) {
        paused = true;
        wantsResume = true;
        return;
      }
      clearTimer();
      abortInFlight();
      paused = false;
      wantsResume = false;
      void run();
    },
  };
}
