export type DshRuntimeState = 'stopped' | 'starting' | 'running' | 'error';

export interface DshRuntimeStatus {
  state: DshRuntimeState;
  dshRoot: string;
  rootAvailable: boolean;
  version: string | null;
  profileDir: string;
  error: string | null;
  logs: string[];
}

export interface DshIndexSource {
  url: string;
  title: string | null;
  error?: string;
}

export interface DshInstallTarget {
  spec: string;
  registry?: string;
}

export interface DshMarketVersion {
  version: string;
  published: string;
  compatibility?: unknown;
  install: DshInstallTarget;
}

export interface DshMarketEntry {
  name: string;
  title: string;
  description?: string;
  author?: string;
  homepage?: string;
  repository?: { url: string; directory?: string };
  category?: string;
  labels: string[];
  sortKeys?: Record<string, number | null>;
  installation: string;
  defaultVersion: DshMarketVersion | null;
  versionCount: number;
}

export interface DshMarketPage {
  index: string | null;
  entries: DshMarketEntry[];
  total: number;
  nextOffset: number | null;
}

export interface DshBundleView {
  name: string;
  title: string;
  description: string;
  version: string | null;
  official: boolean;
  optional: boolean;
  installed: boolean;
  enabled: boolean;
  removable: boolean;
  availability: string;
  installTarget: { spec: string; version?: string } | null;
  error: string | null;
  tools: string[];
}

export interface DshSnapshot {
  status: DshRuntimeStatus;
  indexes: DshIndexSource[];
  bundles: DshBundleView[];
  pluginTools: string[];
  baselineReady: boolean;
}

export interface DshActionResponse {
  snapshot: DshSnapshot;
  message: string;
  detail?: string;
  pendingBuilds?: string[];
}
