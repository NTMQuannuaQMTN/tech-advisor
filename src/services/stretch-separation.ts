/**
 * Stretch separation for the plan-v1 contract (docs/planning-contract.md, "Stretch separation").
 *
 * A small, statement-scoped HEURISTIC, not a language parser. For every mention of a stretch item
 * (or of "stretch work") in core text it decides two things:
 *
 *  1. How certain the reference is:
 *     - "item":     the full stretch item text;
 *     - "explicit": the words "stretch work/items/features…", or an item's head phrase written as
 *                   "optional <head>" / "stretch <head>";
 *     - "partial":  only the head phrase of an item (e.g. "metrics endpoint" for "Metrics endpoint
 *                   with job counts by status"), which may refer to something else.
 *  2. What the sentence containing it says about that mention:
 *     - "excluded":  an exclusion phrase governs the mention ("do not implement X", "X is optional",
 *                    "X is not required for the core") and nothing after it in the sentence states
 *                    requirement-like work;
 *     - "excluded-but-unclear": excluded, but the rest of the sentence also states requirement-like work
 *                    (e.g. "…, but M3 requires it"); pronouns cannot be resolved, so this is not trusted;
 *     - "requires":  a requirement/implementation phrase governs the mention ("implement X",
 *                    "until X is implemented", "X must be built", "requires X");
 *     - "unclear":   none of the above.
 *
 * Decisions are made per mention, so an exclusion of one item never cancels a requirement stated
 * for another. Every unresolved case becomes a warning, never a silent pass and never a claimed dependency.
 */

export type ReferenceStrength = "item" | "explicit" | "partial";
export type StatementClass = "excluded" | "excluded-but-unclear" | "requires" | "unclear";
export type MentionOutcome = "accept" | "warn" | "reject";

export interface CoreText {
  /** Where the text comes from, e.g. "milestone M2", "deliverable 1", "first task". */
  location: string;
  text: string;
  /** Scan only for the generic "stretch work" wording (used for core feature names). */
  markersOnly?: boolean;
}

export interface StretchMention {
  location: string;
  /** The stretch item, or "stretch work" for a generic reference. */
  subject: string;
  matched: string;
  reference: ReferenceStrength;
  statementClass: StatementClass;
  /** The sentence the decision was scoped to. */
  statement: string;
  outcome: MentionOutcome;
}

/** Outcome table: rows = reference strength, columns = statement class. */
const OUTCOMES: Record<ReferenceStrength, Record<StatementClass, MentionOutcome>> = {
  // Naming a stretch item verbatim as core work without excluding it puts it in the core (contract rule).
  item: { excluded: "accept", "excluded-but-unclear": "warn", requires: "reject", unclear: "reject" },
  explicit: { excluded: "accept", "excluded-but-unclear": "warn", requires: "reject", unclear: "warn" },
  // A head phrase alone may name a different, smaller core feature: never rejected on that basis.
  partial: { excluded: "accept", "excluded-but-unclear": "warn", requires: "warn", unclear: "warn" },
};

// ---------------------------------------------------------------------------------------------
// Patterns. `before` / `after` are the parts of the mention's sentence before and after it.
// ---------------------------------------------------------------------------------------------

const STRETCH_WORDS = /\bstretch(?:[ -](?:work|items?|features?|goals?|scope|tasks?|hours|ideas?|additions?|extras?))?\b/gi;
const DET = String.raw`(?:the|a|an|any|all|its|their|this|these|those|optional|stretch|each|every|both|remaining|new|basic|simple)`;

const NEGATION = String.raw`(?:do not|don't|does not|doesn't|did not|will not|won't|should not|shouldn't|must not|mustn't|need not|never|no|not|without|excluding|exclude|excludes|except for|except|skip|skips|skipping|omit|omits|omitting|leave out|leaves out|leaving out|defer|defers|deferring|out of scope:?)`;
const ACTION = String.raw`(?:implement|implementing|build|building|add|adding|include|including|create|creating|write|writing|require|requiring|need|needing|start|starting|use|using|depend on|depending on|rely on|relying on|touch|touching|ship|shipping|work on|working on|wait for|waiting for|plan for|finish|finishing)`;
/** "do not implement [the] X", "no stretch work", "without the X". */
const PREFIX_EXCLUSION = new RegExp(String.raw`\b${NEGATION}\s+(?:${ACTION}\s+)?(?:${DET}\s+){0,3}$`, "i");
/** "roadmap lists X", "future work: X". */
const PREFIX_FUTURE = /\b(?:roadmap|future work|future improvements?|follow-up ideas)\b[^,;:.]{0,40}:?\s*$/i;

const WORDS_0_4 = String.raw`(?:\s+[^\s.;,]+){0,4}?`;
const COPULA = String.raw`(?:is|are|was|were|remains?|stays?|gets?|(?:will|would|should|can|may|must) (?:be|stay|remain))`;
const ADVERB = String.raw`(?:(?:explicitly|deliberately|entirely|intentionally|kept|considered|treated as|left|strictly)\s+)?`;
const EXCLUDED_PREDICATE = String.raw`(?:excluded|optional|deferred|left out|out of scope|out of (?:the )?core|outside (?:the )?(?:core|scope)|beyond (?:the )?core|unnecessary|for later|future work|follow-up work|stretch(?: work)?|separate from (?:the )?core|not (?:required|needed|necessary|included|part of (?:the )?core|in (?:the )?(?:core|scope|this milestone)|built|implemented|covered|started))`;
const NEG_COPULA = String.raw`(?:isn't|aren't|won't be|shouldn't be|mustn't be|(?:will|would|should|must|need|may) not be|(?:does|do) not need to be|(?:doesn't|don't) need to be|(?:is|are) never)`;
const NEG_PREDICATE = String.raw`(?:required|needed|necessary|included|part of (?:the )?core|in (?:the )?(?:core|scope|this milestone)|built|implemented|started|done|touched|a (?:dependency|prerequisite))`;
const SUFFIX_EXCLUSIONS = [
  /^\s*\((?:optional|stretch|out of scope|not in (?:the )?core|later|excluded|future work)\)/i,
  new RegExp(String.raw`^${WORDS_0_4}\s+${COPULA}\s+${ADVERB}${EXCLUDED_PREDICATE}\b`, "i"),
  new RegExp(String.raw`^${WORDS_0_4}\s+${NEG_COPULA}\s+${ADVERB}${NEG_PREDICATE}\b`, "i"),
  /^\s+(?:(?:is|are)\s+)?(?:for later|as (?:an? )?(?:stretch(?: goal| item| feature)?|future work|follow-up|optional extra)|out of (?:the )?(?:core|scope))\b/i,
  /^(?:\s+[^\s.;,]+){0,3}?\s+(?:only\s+)?(?:after|once)\s+(?:the\s+)?core\b/i,
];

const REQUIRE_ACTION = String.raw`(?:implement(?:s|ed|ing)?|build(?:s|ing)?|built|add(?:s|ed|ing)?|create[sd]?|creating|write|writes|writing|wrote|integrate[sd]?|integrating|wire[sd]?|wiring|expose[sd]?|exposing|call(?:s|ed|ing)?|extend(?:s|ed|ing)?|include[sd]?|including|ship(?:s|ped|ping)?|finish(?:es|ed|ing)?|complete[sd]?|completing|deliver(?:s|ed|ing)?|require[sd]?|requiring|need(?:s|ed|ing)?|use[sd]?|using|depend(?:s|ing)? on|rel(?:y|ies|ying) on|on top of|based on|built on|test(?:s|ed|ing)?(?:\s+(?:for|of|covering))?|cover(?:s|ed|ing)?|verif(?:y|ies|ied|ying)|demonstrat(?:e|es|ed|ing)|demo(?:s|ing)?|start(?:s|ing)?|enable[sd]?|enabling|support(?:s|ed|ing)?|wait(?:s|ing)? for|together with|along with|plus)`;
/** "implement [the] X", "requires X", "tests for the X". */
const REQUIRE_BEFORE = new RegExp(String.raw`\b${REQUIRE_ACTION}\s+(?:${DET}\s+){0,3}$`, "i");
/** "until [the optional] X …", "after the X …". */
const TEMPORAL_BEFORE = new RegExp(String.raw`\b(?:until|unless|after|once)\s+(?:${DET}\s+){0,3}$`, "i");
/** "X is implemented", "X must be built", "X is required". */
const REQUIRE_AFTER = [
  /^(?:\s+[^\s.;,]+){0,3}?\s+(?:is|are|was|were|gets?|has been|have been|(?:must|should|will|needs? to|has to|have to) be)\s+(?:(?:fully|also|first|already|then)\s+)?(?:implemented|built|added|integrated|wired(?: up)?|exposed|working|done|finished|complete|completed|in place|ready|deployed|shipped|tested|included|required|needed|mandatory|a prerequisite|a dependency|part of (?:the )?core|not optional)\b/i,
  /^(?:\s+[^\s.;,]+){0,2}?\s+(?:must|should|needs? to|has to|have to)\s+(?:work|exist|run|pass)\b/i,
];
/** Requirement-like wording anywhere after an exclusion in the same sentence. */
const LOOSE_REQUIREMENT =
  /\b(?:until|unless|requires?|required|requiring|depends? on|relies on|needs?|needed|must|uses?|using|implement\w*|build|builds|building|built|add|adds|adding|integrat\w*|finish\w*|complet(?:e|es|ed|ing)|call|calls|calling|extend\w*)\b/i;
/** Negated phrases are stripped before LOOSE_REQUIREMENT is applied ("not needed to finish the demo"). */
const NEGATED_PHRASE = /\b(?:not|no|never|without|\w+n't)\b(?:\s+[^\s.;,]+){0,3}/gi;
/** Copula + one word right after a prefix-negated mention ("No X | are needed | …"). */
const NEGATED_SUBJECT_PREDICATE = /^\s+(?:is|are|was|were|gets?|will be|would be)\s+[^\s.;,]+/i;
/** Two mentions joined only by a list separator share the earlier mention's statement class. */
const COORDINATION = new RegExp(String.raw`^\s*(?:,\s*)?(?:(?:and|or|nor)\s+)?(?:${DET}\s+){0,2}$`, "i");
const SENTENCE_END = /[.!?;](?=\s|$)|\n/g;
/** Words that end an item's head phrase: "Metrics endpoint | with job counts by status". */
const HEAD_CUT = /\s+(?:with|that|which|for|to|using|via|in|on|by|from|across|of)\s+|[,(:;]|\s+[-–—]\s+/i;

// ---------------------------------------------------------------------------------------------

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Same cleaning as containsExcerpt: case/whitespace-insensitive, ignoring surrounding quotes and punctuation. */
function cleanItem(item: string): string {
  return item
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'`.…\s]+/, "")
    .replace(/["'`.…,;:\s]+$/, "");
}

function phraseRegex(phrase: string): RegExp {
  const body = phrase.split(" ").map(escapeRegex).join(String.raw`\s+`);
  return new RegExp(`${/^\w/.test(phrase) ? "\\b" : ""}${body}${/\w$/.test(phrase) ? "\\b" : ""}`, "gi");
}

/** The leading noun phrase of a stretch item, or null when it is too short or the whole item. */
export function itemHead(item: string): string | null {
  const full = cleanItem(item);
  const head = full.split(HEAD_CUT)[0]!.trim();
  if (head.split(" ").length < 2 || head.length < 8 || head.toLowerCase() === full.toLowerCase()) return null;
  return head;
}

interface Span {
  start: number;
  end: number;
  subject: string;
  reference: ReferenceStrength;
}

function findSpans(text: string, items: string[], markersOnly: boolean): Span[] {
  const spans: Span[] = [];
  for (const m of text.matchAll(STRETCH_WORDS)) {
    spans.push({ start: m.index, end: m.index + m[0].length, subject: "stretch work", reference: "explicit" });
  }
  if (!markersOnly) {
    for (const item of items) {
      const full = cleanItem(item);
      if (full.length < 3) continue;
      for (const m of text.matchAll(phraseRegex(full))) {
        spans.push({ start: m.index, end: m.index + m[0].length, subject: item, reference: "item" });
      }
      const head = itemHead(item);
      if (!head) continue;
      for (const m of text.matchAll(phraseRegex(head))) {
        const qualified = /\b(?:optional|stretch)\s+$/i.test(text.slice(0, m.index));
        spans.push({ start: m.index, end: m.index + m[0].length, subject: item, reference: qualified ? "explicit" : "partial" });
      }
    }
  }
  // Keep the longest span at each position; drop overlaps (a full item contains its head).
  spans.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const kept: Span[] = [];
  for (const s of spans) if (!kept.some((k) => s.start < k.end && k.start < s.end)) kept.push(s);
  return kept;
}

function sentenceBounds(text: string, start: number, end: number): [number, number] {
  let from = 0;
  let to = text.length;
  for (const m of text.matchAll(SENTENCE_END)) {
    if (m.index < start) from = m.index + 1;
    else if (m.index >= end) {
      to = m.index;
      break;
    }
  }
  return [from, to];
}

function classify(before: string, after: string): StatementClass {
  let exclusionEnd: number | null = null;
  if (PREFIX_EXCLUSION.test(before) || PREFIX_FUTURE.test(before)) exclusionEnd = 0;
  else {
    for (const re of SUFFIX_EXCLUSIONS) {
      const m = after.match(re);
      if (m) {
        exclusionEnd = m[0].length;
        break;
      }
    }
  }
  if (exclusionEnd !== null) {
    let rest = after.slice(exclusionEnd);
    // "No X are needed": the predicate directly after a negated subject belongs to the exclusion.
    if (exclusionEnd === 0) rest = rest.replace(NEGATED_SUBJECT_PREDICATE, "");
    rest = rest.replace(NEGATED_PHRASE, " ");
    return LOOSE_REQUIREMENT.test(rest) ? "excluded-but-unclear" : "excluded";
  }
  if (REQUIRE_BEFORE.test(before) || TEMPORAL_BEFORE.test(before) || REQUIRE_AFTER.some((re) => re.test(after))) {
    return "requires";
  }
  return "unclear";
}

function excerpt(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 100 ? `${t.slice(0, 99)}…` : t;
}

/** Finds and classifies every stretch mention in the given core texts. Pure and deterministic. */
export function findStretchMentions(texts: CoreText[], stretchItems: string[]): StretchMention[] {
  const mentions: StretchMention[] = [];
  for (const { location, text, markersOnly } of texts) {
    // Same length as `text`, so span offsets apply to both.
    const norm = text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
    let prev: { end: number; sentence: number; cls: StatementClass } | null = null;
    for (const span of findSpans(norm, stretchItems, markersOnly === true)) {
      const [from, to] = sentenceBounds(norm, span.start, span.end);
      const between = norm.slice(prev?.end ?? 0, span.start);
      const cls: StatementClass =
        prev && prev.sentence === from && COORDINATION.test(between)
          ? prev.cls
          : classify(norm.slice(from, span.start), norm.slice(span.end, to));
      prev = { end: span.end, sentence: from, cls };
      mentions.push({
        location,
        subject: span.subject,
        matched: text.slice(span.start, span.end),
        reference: span.reference,
        statementClass: cls,
        statement: excerpt(text.slice(from, to)),
        outcome: OUTCOMES[span.reference][cls],
      });
    }
  }
  return mentions;
}

const subjectText = (m: StretchMention) =>
  m.subject === "stretch work"
    ? "stretch work"
    : m.reference === "partial"
      ? `"${m.matched}", which resembles stretch item "${m.subject}"`
      : `stretch item "${m.subject}"`;
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Rejection reason or warning text for one mention (null when accepted). */
export function describeMention(m: StretchMention): string | null {
  if (m.outcome === "accept") return null;
  if (m.outcome === "reject") {
    return m.statementClass === "requires"
      ? `core work requires ${subjectText(m)} (${m.location}: "${m.statement}")`
      : `${m.location} names ${subjectText(m)} as core work without excluding it ("${m.statement}")`;
  }
  const why =
    m.statementClass === "excluded-but-unclear"
      ? "excludes it, but the same sentence also states other required work"
      : m.statementClass === "requires"
        ? "appears to require it, but the reference may be to a different, smaller core feature"
        : "does not say whether the core needs it";
  return `${capitalize(m.location)} mentions ${subjectText(m)} and ${why} ("${m.statement}"). The plan checker could not tell whether the core depends on it; confirm the core can be finished without it.`;
}
