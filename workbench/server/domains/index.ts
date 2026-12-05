export type CoreDomainId = 'code' | 'docs' | 'ops' | 'research' | 'data';

export interface DomainVerifyResult {
  decision: 'PASS' | 'REWORK' | 'NEED_HUMAN';
  score?: number;
  summary: string;
  issues: Array<{ severity: 'blocker' | 'major' | 'minor'; detail: string; location?: string }>;
  errorSignature?: string;
}

export interface DomainPackSpec {
  id: string;
  name: string;
  description: string;
  matchKeywords: string[];
  defaultBudgetTokens: number;
  defaultMaxAutoRounds: number;
  systemGuidance: string;
  verifyChecklist: string[];
}

export interface RoutedSubtask {
  domainId: string;
  domainName: string;
  confidence: number;
  matchedKeywords: string[];
  instruction: string;
  dependsOn: string[];
}

export interface CommandRoutingPlan {
  rawText: string;
  isComposite: boolean;
  primaryDomain: string;
  subtasks: RoutedSubtask[];
}

export const BUILTIN_DOMAIN_PACKS: DomainPackSpec[] = [
  {
    id: 'code',
    name: '代码与工程域',
    description: '多仓库功能开发、Bug 修复、重构、测试与独立代码验收',
    matchKeywords: ['代码', '接口', '重构', '修复', 'bug', '测试', '编译', '构建', 'git', '前端', '后端', '脚本', 'api', '数据库', 'mysql'],
    defaultBudgetTokens: 300_000,
    defaultMaxAutoRounds: 5,
    systemGuidance: '优先读取现状再修改，所有改动须运行类型检查或单元测试验证，禁止口头声称已修改。',
    verifyChecklist: ['改动文件与需求一致', '类型检查与单元测试通过', '无越界修改或凭据泄露'],
  },
  {
    id: 'docs',
    name: '文档与知识生产域',
    description: 'Word/Excel/PDF 读取、方案撰写、标书/报告/周报与审校排版',
    matchKeywords: ['文档', '方案', '标书', '报告', '周报', '总结', 'word', 'docx', 'pdf', 'markdown', '写作', '撰写', '润色', '变更单', '纪要'],
    defaultBudgetTokens: 180_000,
    defaultMaxAutoRounds: 3,
    systemGuidance: '结论先行、结构清晰，所有事实与数据需有明确出处，符合用户既有模板与口吻偏好。',
    verifyChecklist: ['结构完整无遗漏章节', '事实与引用可溯源', '符合用户口吻与排版规范'],
  },
  {
    id: 'ops',
    name: '个人事务与日程域',
    description: '待办承诺提取、日程冲突检查、跟进草稿与跨端分级提醒',
    matchKeywords: ['提醒', '待办', '日程', '会议', '安排', '取件', '快递', '发给', '跟进', '明天', '明早', '下周', '草稿', '通知', '短信'],
    defaultBudgetTokens: 60_000,
    defaultMaxAutoRounds: 2,
    systemGuidance: '明确责任人与时间，检查时间冲突；任何对外发送动作只生成草稿并等待用户确认。',
    verifyChecklist: ['时间与责任人明确', '无日程冲突', '对外动作已设人工确认门禁'],
  },
  {
    id: 'research',
    name: '情报与研究域',
    description: '币圈中长周期研判（3/7/30天）、宏观经济、行业情报与科研文献追踪复盘',
    matchKeywords: ['币圈', 'btc', 'eth', 'zec', '行情', '宏观', 'fomc', 'cpi', '研判', '复盘', '调研', '文献', '论文', '竞品', '新闻', '趋势'],
    defaultBudgetTokens: 150_000,
    defaultMaxAutoRounds: 2,
    systemGuidance: '坚持证据链溯源与反向复核，区分短期噪音与中长期趋势，不编造未验证数据。',
    verifyChecklist: ['每条结论绑定有效证据', '完成反向复核', '标注不确定性与失效条件'],
  },
  {
    id: 'data',
    name: '数据与自动化域',
    description: 'Excel/CSV 清洗统计、报销账目核对、工单流转与定时巡检',
    matchKeywords: ['excel', 'xlsx', 'csv', '表格', '报销', '账目', '对账', '统计', '清洗', '工单', '巡检', '批量', '导入', '导出'],
    defaultBudgetTokens: 120_000,
    defaultMaxAutoRounds: 3,
    systemGuidance: '确保数据处理幂等、字段映射明确，核对行数与金额校验和，显式列出异常记录。',
    verifyChecklist: ['行数与汇总金额校验一致', '执行幂等无副作用', '异常数据已单独标出'],
  },
];

export class DomainRegistry {
  private readonly packs = new Map<string, DomainPackSpec>();

  constructor(initial: DomainPackSpec[] = BUILTIN_DOMAIN_PACKS) {
    for (const pack of initial) {
      this.register(pack);
    }
  }

  register(pack: DomainPackSpec): void {
    const id = pack.id.trim();
    if (!id) throw new Error('DomainPack id 不能为空');
    this.packs.set(id, {
      ...pack,
      id,
      matchKeywords: pack.matchKeywords.map(k => k.toLowerCase()),
    });
  }

  get(id: string): DomainPackSpec | undefined {
    return this.packs.get(id);
  }

  list(): DomainPackSpec[] {
    return [...this.packs.values()];
  }

  /**
   * Route a single or composite natural-language command to one or more DomainPacks
   * with dependency ordering (research/data -> docs -> code -> ops).
   */
  route(rawText: string, preferredDomain?: string): CommandRoutingPlan {
    const text = rawText.trim();
    const lower = text.toLowerCase();

    const scored: Array<{ pack: DomainPackSpec; hits: string[]; score: number }> = [];
    for (const pack of this.packs.values()) {
      const hits = pack.matchKeywords.filter(kw => lower.includes(kw));
      const bonus = preferredDomain && pack.id === preferredDomain ? 1.5 : 0;
      const score = hits.length + bonus;
      if (score > 0) scored.push({ pack, hits, score });
    }

    scored.sort((a, b) => b.score - a.score);

    if (scored.length === 0) {
      const fallback = this.packs.get(preferredDomain ?? 'code') ?? this.packs.values().next().value!;
      return {
        rawText: text,
        isComposite: false,
        primaryDomain: fallback.id,
        subtasks: [{
          domainId: fallback.id,
          domainName: fallback.name,
          confidence: 0.5,
          matchedKeywords: [],
          instruction: text,
          dependsOn: [],
        }],
      };
    }

    // Detect composite multi-domain requests (e.g., docs + code + ops in one sentence)
    const active = scored.filter((item, idx) => idx === 0 || item.hits.length >= 1);
    const stageOrder = ['research', 'data', 'docs', 'code', 'ops'];
    const ordered = [...active].sort((a, b) => {
      const ia = stageOrder.indexOf(a.pack.id);
      const ib = stageOrder.indexOf(b.pack.id);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });

    const subtasks: RoutedSubtask[] = ordered.map((item, idx) => ({
      domainId: item.pack.id,
      domainName: item.pack.name,
      confidence: Math.min(1, 0.55 + item.hits.length * 0.15),
      matchedKeywords: item.hits,
      instruction: text,
      dependsOn: idx === 0 ? [] : [ordered[idx - 1]!.pack.id],
    }));

    return {
      rawText: text,
      isComposite: subtasks.length > 1,
      primaryDomain: scored[0]!.pack.id,
      subtasks,
    };
  }
}
