/**
 * Capability labels must name a skill or capability. Evidence statuses and gap classifications live in their own
 * validated fields; a label that is only one of those tokens (e.g. "not_evidenced", "Claimed only", " UNKNOWN ")
 * means the model put a status where the name belongs, so the entry has no meaning to carry forward.
 *
 * This is a structural check on labels only. It does not, and cannot, prove that the model's assertions about the
 * profile are correct.
 */
import { CapabilityStatusSchema, GapClassificationSchema } from "./recommendation.ts";

export const EVIDENCE_STATUS_TOKENS: readonly string[] = [
  ...new Set([...CapabilityStatusSchema.options, ...GapClassificationSchema.options]),
];

/** Case-, whitespace-, hyphen- and underscore-insensitive form, with surrounding quotes/punctuation removed. */
function tokenForm(label: string): string {
  return label
    .trim()
    .replace(/^["'`“”‘’([{<\s]+|["'`“”‘’)\]}>.,;:!?\s]+$/g, "")
    .toLowerCase()
    .replace(/[\s_-]+/g, "_");
}

const TOKEN_FORMS = new Set(EVIDENCE_STATUS_TOKENS.map(tokenForm));

/** Why `label` is not a meaningful capability label, or null when it is acceptable. */
export function capabilityLabelProblem(label: unknown): string | null {
  if (typeof label !== "string" || tokenForm(label) === "") return "is empty";
  if (TOKEN_FORMS.has(tokenForm(label))) {
    return `is the evidence status "${label.trim()}", not a skill or capability name`;
  }
  return null;
}
