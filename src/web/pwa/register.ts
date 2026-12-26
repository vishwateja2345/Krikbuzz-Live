/** STUB: replaced by the real registration helper (workbox-window, update prompt). */
export interface RegisterOptions {
  onUpdate?: (applyUpdate: () => void) => void;
  onOfflineReady?: () => void;
}

export function registerServiceWorker(_opts: RegisterOptions = {}): void {
  // no-op until the real implementation lands
}
