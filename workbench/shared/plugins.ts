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
}
export interface PluginSnapshot {
  plugins: PluginStatus[];
  templates: Array<{ id: PluginTemplate; name: string; description: string }>;
}
