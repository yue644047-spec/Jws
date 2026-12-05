export interface QaTemplate {
  id: string;
  title: string;
  prompt: string;
  tag?: string;
  createdAt: number;
  updatedAt: number;
}

export interface QaTemplateInput {
  title: string;
  prompt: string;
  tag?: string;
}

export interface QaTemplateSnapshot {
  templates: QaTemplate[];
}
