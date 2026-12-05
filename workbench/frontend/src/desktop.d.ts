interface Window {
  workbenchDesktop?: {
    pickDirectory?: () => Promise<string | null>;
    openPath?: (path: string) => Promise<void>;
    setBadge?: (count: number) => void;
    setTitleBarTheme?: (dark: boolean) => void;
    listLiveSources?: () => Promise<Array<{ id: string; title: string }>>;
    captureLiveFrame?: (id: string) => Promise<{ dataUrl: string; width: number; height: number }>;
    openLiveAudience?: () => Promise<void>;
    startLiveOcr?: () => Promise<{ started: true }>;
  };
}
