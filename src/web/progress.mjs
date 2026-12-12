// Uses redacted server progress only; never executes or renders model-provided HTML.
export function describeRunProgress(log, busy) {
  const lines = Array.isArray(log) ? log : [];
  const last = lines.at(-1) || '';
  const stages = { 'analyze-jobs':'Reviewing the target job', 'analyze-profile':'Comparing your experience with the target role', 'analyze-profile-compact':'Comparing your experience with the target role', 'generate-candidates':'Preparing project plans', 'generate-concepts':'Sketching a shortlist of project ideas', 'generate-plan':'Planning your selected project' };
  const stage = [...lines].reverse().map(line=>line.match(/stage=([a-z-]+)/)?.[1]).find(Boolean);
  const label = stages[stage] || 'Processing your request';
  if (/failed:/.test(last)) return 'Generation failed. ' + last.slice(last.indexOf('failed:') + 7).trim();
  if (/automatic retries stopped/.test(last)) return label + ': the provider failed after a long wait. Automatic retries have stopped.';
  const retry = last.match(/retry (\d+)\/(\d+)/);
  if (retry) return label + ': provider request failed; automatic retry ' + retry[1] + ' of ' + retry[2] + '.';
  if (!busy && /done:/.test(last)) return 'Generation finished; loading the report response.';
  if (/ started$/.test(last)) return label + '…';
  if (/ ok /.test(last)) return label + ' completed; moving to the next step.';
  return label + '…';
}
