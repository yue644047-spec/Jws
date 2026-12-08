export interface QuestionOption { label: string; description?: string }
export interface QuestionAnswer { selected: string[]; text: string }
export interface AgentQuestion {
  id: string;
  question: string;
  options: QuestionOption[];
  multiple: boolean;
  status: 'pending' | 'answered' | 'cancelled' | 'interrupted';
  answer?: QuestionAnswer;
  createdAt: number;
  answeredAt?: number;
}
export interface AgentPlan {
  explanation: string;
  steps: Array<{ step: string; status: 'pending' | 'in_progress' | 'completed' }>;
  updatedAt: number;
}
export type PluginTemplate = 'workspace_search' | 'web_reader' | 'document_reader' | 'project_check' | 'knowledge_search';
export interface PluginBlueprint {
  id: string;
  name: string;
  description: string;
  template: PluginTemplate;
  path?: string;
  pattern?: string;
  script?: string;
  /** 从本地精选市场安装时记录的市场条目标识；导入的插件包不保留该关联。 */
  source?: string;
  createdAt: number;
}
export interface PluginStatus {
  id: string;
  name: string;
  description: string;
  builtIn: boolean;
  enabled: boolean;
  available: boolean;
  reason: string | null;
  tools: string[];
  source: string | null;
}
export interface PluginSnapshot {
  plugins: PluginStatus[];
  templates: Array<{ id: PluginTemplate; name: string; description: string }>;
}
export type PluginMarketCategory = 'search' | 'web' | 'document' | 'check' | 'knowledge';
export interface MarketPlugin {
  id: string;
  name: string;
  description: string;
  category: PluginMarketCategory;
  template: PluginTemplate;
  path?: string;
  pattern?: string;
  script?: string;
  tags: string[];
  /** 已安装时对应自建插件的标识，未安装为 null。 */
  installedId: string | null;
}
export interface PluginMarketSnapshot {
  items: MarketPlugin[];
  categories: Array<{ id: PluginMarketCategory; name: string }>;
}
export const PLUGIN_PACKAGE_FORMAT = 'jws-plugin';
export interface PluginPackage {
  format: typeof PLUGIN_PACKAGE_FORMAT;
  version: 1;
  exportedAt: number;
  plugin: PluginBlueprint;
}
