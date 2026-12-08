import type { PluginMarketCategory, PluginTemplate } from '../shared/plugins.ts';

export interface MarketPreset {
  id: string;
  name: string;
  description: string;
  category: PluginMarketCategory;
  template: PluginTemplate;
  path?: string;
  pattern?: string;
  script?: string;
  tags: readonly string[];
}

export const MARKET_CATEGORIES: ReadonlyArray<{ id: PluginMarketCategory; name: string }> = [
  { id: 'search', name: '资料检索' },
  { id: 'web', name: '网页读取' },
  { id: 'document', name: '文档解析' },
  { id: 'check', name: '项目检查' },
  { id: 'knowledge', name: '知识查询' },
];

/**
 * 本地精选插件目录。
 *
 * 所有条目只复用插件工厂已有的模板和执行器，不包含可执行代码、远程地址或安装脚本；
 * 安装时仍走与自建插件相同的标识、目录和脚本校验。
 */
export const MARKET_PRESETS: readonly MarketPreset[] = [
  {
    id: 'docs_search', name: '项目文档检索', category: 'search', template: 'workspace_search',
    description: '只检索 docs 目录下的 Markdown 说明，输入关键词返回文件路径和行号。',
    path: 'docs', pattern: '**/*.md', tags: ['文档', 'Markdown'],
  },
  {
    id: 'server_code_search', name: '服务端源码检索', category: 'search', template: 'workspace_search',
    description: '检索 workbench/server 下的 TypeScript 源码，用于定位接口、服务与实现细节。',
    path: 'workbench/server', pattern: '**/*.ts', tags: ['源码', 'TypeScript', '服务端'],
  },
  {
    id: 'frontend_code_search', name: '前端组件检索', category: 'search', template: 'workspace_search',
    description: '检索工作台前端组件源码，快速找到页面、面板和交互实现。',
    path: 'workbench/frontend/src', pattern: '**/*.tsx', tags: ['前端', 'React', '组件'],
  },
  {
    id: 'test_search', name: '测试用例检索', category: 'search', template: 'workspace_search',
    description: '只在测试目录中查找用例、断言和故障复现步骤。',
    path: 'workbench/test', pattern: '**/*.ts', tags: ['测试', '用例'],
  },
  {
    id: 'script_search', name: '脚本与自动化检索', category: 'search', template: 'workspace_search',
    description: '在 scripts 目录中检索启动、构建和验收脚本。',
    path: 'scripts', pattern: '**/*.mjs', tags: ['脚本', '自动化'],
  },
  {
    id: 'diagram_search', name: '架构图册检索', category: 'search', template: 'workspace_search',
    description: '在 diagrams 目录中查找架构图册页面和说明。',
    path: 'diagrams', pattern: '**/*.html', tags: ['架构', '图册'],
  },
  {
    id: 'web_reader', name: '网页正文读取', category: 'web', template: 'web_reader',
    description: '输入公开 HTTPS 地址，读取网页正文、标题和来源；不执行网页脚本。',
    tags: ['网页', 'HTTPS', '正文'],
  },
  {
    id: 'doc_reader', name: '需求文档读取', category: 'document', template: 'document_reader',
    description: '输入工作区内文档路径，提取 Word、PDF、Markdown 或文本内容。',
    tags: ['Word', 'PDF', '文档'],
  },
  {
    id: 'frontend_typecheck', name: '前端类型检查', category: 'check', template: 'project_check',
    description: '在 workbench/frontend 执行 typecheck，返回真实退出码和错误输出。',
    path: 'workbench/frontend', script: 'typecheck', tags: ['前端', '类型检查', 'TypeScript'],
  },
  {
    id: 'workbench_test', name: '工作台测试', category: 'check', template: 'project_check',
    description: '运行工作台 test:workbench 脚本，覆盖服务端与宿主测试。',
    path: 'workbench', script: 'test:workbench', tags: ['工作台', '测试'],
  },
  {
    id: 'hub_test', name: '中枢测试', category: 'check', template: 'project_check',
    description: '运行 hub 的 test 脚本，检查接收、归档与提醒链路。',
    path: 'hub', script: 'test', tags: ['中枢', '测试'],
  },
  {
    id: 'desktop_test', name: '桌面端测试', category: 'check', template: 'project_check',
    description: '运行 desktop 的 test 脚本，检查桌面壳与提醒集成。',
    path: 'desktop', script: 'test', tags: ['桌面端', '测试'],
  },
  {
    id: 'full_verify', name: '全量验证', category: 'check', template: 'project_check',
    description: '在项目根目录执行 verify：前端类型检查、各端测试与前端构建。',
    script: 'verify', tags: ['全量', '验收', '构建'],
  },
  {
    id: 'project_knowledge', name: '项目知识问答', category: 'knowledge', template: 'knowledge_search',
    description: '在当前项目可用的知识范围内检索，回答项目问题并保留来源。',
    tags: ['知识', '问答', '检索'],
  },
];
