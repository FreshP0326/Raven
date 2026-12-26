const seen = new Set<string>();

export function markStartup(stage: "bootstrap" | "gallery" | "thumbnail") {
  if (seen.has(stage)) return;
  seen.add(stage);
  const report = () => console.info(`[raven-startup] ${stage}`);
  if (stage === "bootstrap") report();
  else requestAnimationFrame(() => requestAnimationFrame(report));
}
