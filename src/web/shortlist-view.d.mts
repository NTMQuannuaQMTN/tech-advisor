export const SHORTLIST_HEADING: string;
export const SHORTLIST_EXPLANATION: string;
export const STALE_SHORTLIST: string;
export const ADVISORY_HEADING: string;
export const PLAN_FAILURE_HEADING: string;
export const PLAN_FAILURE_EXPLANATION: string;

export interface ShortlistViewOptions {
  sample?: boolean;
  offline?: boolean;
  stale?: boolean;
  mode?: "live" | "mock";
  allowance?: { calls_used: number; max_calls: number; estimated_cost_usd: number | null; max_cost_usd: number | null } | null;
  plannedConceptIds?: string[];
}
export function renderShortlist(shortlist: unknown, options?: ShortlistViewOptions): string;
export function renderPlanFailure(result: unknown): string;
