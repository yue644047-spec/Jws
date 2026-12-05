/** agent.md 规则文件的作用域：library = 集中规则仓库，workspace = 工作区根目录。 */
export type AgentDocScope = 'library' | 'workspace';

export interface AgentDocFile {
  scope: AgentDocScope;
  workspaceName: string;
  workspacePath: string;
  /** 实际文件绝对路径，便于用户直接定位。 */
  path: string;
  exists: boolean;
  content: string;
  bytes: number;
  updatedAt: number | null;
  /** 上一次覆盖前留下的备份时间，没有备份则为 null。 */
  backupAt: number | null;
}

export interface AgentDocEntry {
  workspaceName: string;
  path: string;
  bytes: number;
  updatedAt: number;
}

export interface AgentDocsOverview {
  /** 规则仓库根目录（默认 D:\app\Jws\agent.md）。 */
  libraryRoot: string;
  workspaceName: string;
  workspacePath: string;
  library: AgentDocFile;
  workspace: AgentDocFile;
  entries: AgentDocEntry[];
}
