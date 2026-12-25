/** Deterministic operations, separate from model runs. No command or executable payload. */
export type SkillAction = 'inventory' | 'inspect' | 'history' | 'apply' | 'rollback';
export interface SkillOperationInput {
  id: string;
  node: string;
  target: string;
  action: SkillAction;
  worker_digest: string;
  request: Record<string, unknown>;
}
export interface SkillOperationSpec extends SkillOperationInput { requester: string; }
export interface SkillOperationResult {
  ok: boolean;
  result?: unknown;
  error?: string;
  indeterminate?: boolean;
}
export interface SkillOperationView extends SkillOperationSpec {
  state: 'queued' | 'claimed' | 'succeeded' | 'failed';
  response: SkillOperationResult | null;
  created_at: number;
  finished_at: number | null;
}
