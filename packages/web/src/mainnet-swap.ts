export function isMainnetSwapEnabled(value: unknown): boolean {
  return value === "true";
}

export function resolveAppTab(value: string | null | undefined, mainnetSwapEnabled: boolean): "launches" | "agents" | "swap" {
  const tab = value?.toLowerCase();
  if (tab === "agents") return "agents";
  if (tab === "swap" && mainnetSwapEnabled) return "swap";
  return "launches";
}
