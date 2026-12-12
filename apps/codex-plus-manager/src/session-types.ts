import type { ManagedSession, SessionProjectCount, SessionSourceGroupSummary, SessionSourceRule } from "./management-model";

type CommandResult<T> = T & { status: string; message: string };

export function isSuccessStatus(status?: string) {
  return status === "ok" || status === "accepted";
}

export type LocalSession = ManagedSession;

export type LocalSessionsResult = CommandResult<{
  dbPath: string;
  dbPaths: string[];
  sessions: LocalSession[];
  offset: number;
  limit: number;
  hasMore: boolean;
  /** 筛选后的会话总数。 */
  totalCount: number;
  /** 筛选结果里每个项目的会话数（不受分页影响）。 */
  projects: SessionProjectCount[];
  /** 这一页对应的搜索词和归档筛选。 */
  query: string;
  archived: boolean | null;
  sourceGroups: SessionSourceGroupSummary[];
  sourceGroupKey: string | null;
  sourceRulesRevision: string;
}>;

export type SaveSessionSourceRulesResult = CommandResult<{
  rules: SessionSourceRule[];
  sourceRulesRevision: string;
  settingsRevision: string;
  disabledPolicyGroupKeys: string[];
}>;

export type SessionRetentionPolicyInput = {
  groupKey: string;
  enabled: boolean;
  olderThanDays: number | null;
  keepLatestCount: number | null;
  includeArchived: boolean;
};

export type SessionRetentionPolicy = SessionRetentionPolicyInput & {
  approvedRulesDigest?: string;
};

export type SaveSessionRetentionPolicyResult = CommandResult<{
  policies: SessionRetentionPolicy[];
  settingsRevision: string;
}>;

type SweepSummary = {
  status: "completed" | "deferred" | "partial" | "failed" | "disabled";
  deferredReason?: string | null;
  finishedAtMs: number;
  deleted: number;
  skipped: Record<string, number>;
  failed: number;
};

type RetentionRecord = {
  operationId: string;
  threadId: string;
  status: "pending" | "deleted" | "partial" | "restored";
};

export type SessionRetentionStatusResult = CommandResult<{
  running: boolean;
  stateError?: string | null;
  lastSweep?: SweepSummary | null;
  records: RetentionRecord[];
  protectedCount: number;
  deferredReason?: string | null;
}>;

type UndoStatus = "available" | "missing" | "corrupt" | "conflict" | "partial" | "alreadyRestored" | "unverified";

export type SessionRetentionUndoResult = CommandResult<{
  operationId: string;
  threadId: string;
  undoStatus: UndoStatus;
  parts: { token: string; dbPath?: string | null; status: UndoStatus; reason?: string | null }[];
  canUndo: boolean;
}>;
