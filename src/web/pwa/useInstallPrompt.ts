/** STUB: replaced by the real install-prompt hook (beforeinstallprompt). */
export interface InstallPrompt {
  canInstall: boolean;
  installed: boolean;
  promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'>;
}

export function useInstallPrompt(): InstallPrompt {
  return { canInstall: false, installed: false, promptInstall: async () => 'unavailable' };
}
