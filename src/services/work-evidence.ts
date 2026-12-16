/**
 * Employment evidence: which work entry a citation names, and how the source passage qualifies the cited excerpt.
 *
 * Identity. A citation names an entry by its ref ("work-2") within the submitted profile snapshot. A readable label
 * ("Developer at Example Labs") is accepted only when exactly one entry has it; a label shared by several entries is
 * rejected, never resolved to the first. Stored evidence keeps the ref, a fingerprint of the entry as analysed, and a
 * separate display label that includes the dates (and the ref when even the dates are shared).
 *
 * Qualifier. Finding the excerpt in the entry is not enough to treat it as performed work. The enclosing sentence is
 * recovered and a small, fixed set of rules decides whether the clause the excerpt sits in is future-only ("Planning
 * to migrate …", "… and will migrate …", "Next quarter, …"), performed (completed or ongoing), or uncertain (the excerpt
 * mixes both, or matches passages that disagree). These are keyword rules over one sentence: they catch the common
 * future-only phrasings; they do not prove that any capability claim is semantically correct.
 */
import { createHash } from "node:crypto";
import { workLabel, workRef, type Profile, type WorkExperience } from "../schemas/profile.ts";
import type { ProfileEvidence, ProfileEvidenceReport } from "../schemas/recommendation.ts";
import { containsExcerpt, normalizeForMatch } from "../utils/text.ts";

export type WorkQualifier = "performed" | "planned" | "uncertain";

/** Fingerprint of one work entry as analysed (employer, role, dates, description). */
export function workEntryFingerprint(w: WorkExperience): string {
  return createHash("sha256")
    .update(JSON.stringify({ employer: w.employer, role: w.role, period: w.period, description: w.description }))
    .digest("hex");
}

const dated = (w: WorkExperience) => workLabel(w) + (w.period ? ` (${w.period})` : "");

/** Display label: "Role at Employer (dates)", plus "(entry work-N)" when another entry would read the same. */
export function workDisplayLabel(profile: Profile, index: number): string {
  const entries = profile.work_experience ?? [];
  const w = entries[index]!;
  const label = dated(w);
  const clash = entries.some((o, i) => i !== index && dated(o).toLowerCase() === label.toLowerCase());
  return clash ? `${label} (entry ${workRef(index)})` : label;
}

export type WorkCitation = { ok: true; index: number; ref: string; byLabel: boolean } | { ok: false; reason: "unknown" | "ambiguous" };

function labelMatches(sourceName: string, profile: Profile): number[] {
  const name = sourceName.trim().toLowerCase();
  return (profile.work_experience ?? [])
    .map((w, i) => ({ w, i }))
    .filter(({ w, i }) => [workLabel(w), dated(w), workDisplayLabel(profile, i)].some((l) => l.toLowerCase() === name))
    .map(({ i }) => i);
}

/** Resolves an employment citation to exactly one entry, by ref or by a label no other entry shares. */
export function resolveWorkCitation(sourceName: string, profile: Profile): WorkCitation {
  const name = sourceName.trim().toLowerCase();
  const entries = profile.work_experience ?? [];
  const byRef = entries.findIndex((_, i) => workRef(i) === name);
  if (byRef >= 0) return { ok: true, index: byRef, ref: workRef(byRef), byLabel: false };
  const matches = labelMatches(sourceName, profile);
  if (matches.length === 1) return { ok: true, index: matches[0]!, ref: workRef(matches[0]!), byLabel: true };
  return { ok: false, reason: matches.length > 1 ? "ambiguous" : "unknown" };
}

/* ---- Passage qualifier ------------------------------------------------------------------------------------------ */

const BULLET_RE = /^[-*•◦▪‣·]\s*/;
// Clause boundaries inside a sentence. Coordinating boundaries ("," "and" "or" "then") carry a governing intention
// forward ("Planning to build the API and deploy it …": both actions are planned). Contrasting boundaries (";" ":"
// "but" "while" "whereas" "so") end it. "that"/"which" are not boundaries: "Built a tool that will page …" is about the
// tool that was built, not about future work.
const CLAUSE_BOUNDARY_RE = /\s*([;:])\s*|,?\s+(and then|and|or|then|but|while|whereas|so)\s+|\s*(,)\s*/g;
const BREAKS = new Set([";", ":", "but", "while", "whereas", "so"]);
const LEAD_PREFIX = "(?:(?:i|we|i'm|we're|i am|we are|i was|we were|the team is|our team is|currently|now|also|then|soon)\\s+)*";
// A clause whose lead is a future or intention marker (optionally after a subject or an adverb) is future-only.
const FUTURE_LEAD_RE = new RegExp(
  `^${LEAD_PREFIX}(?:planning to|plan to|plans to|planned to|intend to|intends to|intending to|intended to|aim to|aims to|aiming to|hope to|hopes to|hoping to|going to|will|shall|preparing to|scheduled to|set to|expect to|expects to|expecting to|looking to|want to|wants to|would like to|upcoming|incoming)\\b`,
);
// A sentence that opens with a future time ("Next quarter, migrate …") is future-only throughout.
const FUTURE_SENTENCE_RE = /^(?:next (?:week|month|quarter|year|sprint|semester|term|phase)|upcoming|in the coming|later this (?:week|month|quarter|year)|in the future)\b/;
// A clause that opens by negating its own action ("never deployed …", "did not migrate …") does not describe work done.
const NEGATED_LEAD_RE = /^(?:(?:i|we)\s+)?(?:have never|has never|had never|never|have not|has not|had not|did not|didn't|haven't|hasn't|not yet|no longer)\b/;
const ADVERBS = "(?:(?:then|subsequently|later|eventually|successfully|also)\\s+)*";
const COMPLETION_PAST = "completed|finished|delivered|shipped|launched|rolled out|deployed|migrated|implemented|released";
// A coordinated clause that itself reports a completed action ("… and completed an unrelated documentation update").
const COMPLETION_LEAD_RE = new RegExp(`^${ADVERBS}(?:${COMPLETION_PAST})\\b`);
// Completion wording anywhere later in the sentence; base forms count only when negated ("have not complete…").
const COMPLETION_MENTION_RE = new RegExp(`\\b(?:${COMPLETION_PAST}|done|complete|finish)\\b`, "g");
const NEGATION_RE = /\b(?:not|never|no|n't|yet to|failed to|unable to|without)\b|n't\b/;
const CONDITIONAL_RE =
  /\b(?:once|when|after|until|before|if|unless|as soon as|would|could|should|might|may|will|shall|expects? to|expected to|hopes? to|hoped to|aims? to|aimed to|plans? to|planned to|planning to|going to|to be)\b/;
const IRREGULAR_PAST = new Set(["built", "led", "made", "wrote", "ran", "drove", "took", "gave", "won", "began", "grew", "held", "kept", "met", "sent", "spent", "taught", "brought", "found", "got", "did", "went", "rebuilt", "rewrote", "oversaw", "undertook"]);
const NOT_PAST = new Set(["need", "embed", "feed", "seed", "speed", "proceed", "succeed", "exceed", "breed", "shred", "bleed", "shed"]);
function hasPastLead(clause: string): boolean {
  const w = clause.match(new RegExp(`^${ADVERBS}([a-z]+)`))?.[1];
  return !!w && (IRREGULAR_PAST.has(w) || (/^[a-z]{3,}ed$/.test(w) && !NOT_PAST.has(w)));
}
const STOP = new Set(
  "the a an to of for in on at by with and or it its this that these those them which our my their his her was were has have had been be is are as from into via using next quarter month year week sprint jan feb mar apr may jun jul aug sep sept oct nov dec january february march april june july august september october november december".split(" "),
);
/** Content-word stems (first five letters), used only to tie a completion to the cited task. */
function stems(text: string): string[] {
  return [...new Set((text.match(/[a-z][a-z0-9+#]*(?:[.-][a-z0-9+#]+)*/g) ?? []).filter((w) => w.length >= 3 && !STOP.has(w)).map((w) => w.slice(0, 5)))];
}

/* ---- Completion attribution ---------------------------------------------------------------------------------------
 * Sharing a word with the cited task never ties a completion to it: "completed the migration plan" and "completed
 * deployment training" share "migrat-"/"deploy-" with the planned migration or deployment, yet report a different,
 * completed activity. The completed thing must *be* the cited task. The rule reads the noun phrase that was completed
 * (the object of "completed …", or the subject of "… was completed") and accepts it only when
 *   - its head noun (the last word before a preposition) names the cited action ("the migration", "the Kubernetes
 *     migration"), or the completion verb is the cited action itself ("… and deployed the service to Kubernetes"), and
 *   - every other content word in that phrase, and in any "of/for/to/from/into/onto" complement, already appears in the
 *     cited action ("the database migration" names a different migration).
 * Time, place and manner adjuncts ("in May 2025", "in production", "as planned") are ignored. A phrase that only refers
 * back ("it", "which", "the work", "the project") cannot be tied to the cited task and leaves it uncertain; anything else
 * leaves it planned with an explanation. The completed item keeps counting as evidence of its own activity when cited.
 */
const REFERENCE_WORDS = new Set("it this that these those them which both all everything work project task effort initiative job".split(" "));
const DETERMINERS = new Set("the a an our my its their his her this that these those all both each every".split(" "));
// Words that end the completed noun phrase once it has begun: "the migration successfully", "… 2 weeks early", "… last month".
const PHRASE_END_RE = /^(?:\d.*|[a-z]+ly|last|ahead|earlier|yesterday|recently)$/;
const PREPOSITIONS = new Set(
  "in on at by of for to from into onto with without during within as ahead before after under over across via using through until per".split(" "),
);
const COMPLEMENT_PREPOSITIONS = new Set(["of", "for", "to", "from", "into", "onto"]);
// Modifiers that describe the task's schedule or extent, not a different thing ("the planned migration").
const NEUTRAL_MODIFIERS = new Set("planned scheduled proposed full entire whole".split(" "));
const PASSIVE_TAIL_RE = /\b(?:was|were|is|are|been|being|got|gets|get)(?:\s+(?:then|subsequently|later|eventually|successfully|also|fully))*\s*$/;
const words = (text: string) => text.match(/[a-z0-9][a-z0-9+#]*(?:[.'-][a-z0-9+#]+)*/g) ?? [];

interface CompletedPhrase {
  /** The completed noun phrase as words, determiners removed ("migration plan"). */
  phrase: string[];
  /** Content words of "of/for/to/…" complements after the phrase. */
  complements: string[];
}
/** Splits words into the leading noun phrase and the complement words that follow it. */
function nounPhrase(ws: string[]): CompletedPhrase {
  let i = 0;
  while (i < ws.length && DETERMINERS.has(ws[i]!)) i++;
  const phrase: string[] = [];
  while (i < ws.length && !PREPOSITIONS.has(ws[i]!) && !(phrase.length > 0 && PHRASE_END_RE.test(ws[i]!))) phrase.push(ws[i++]!);
  const complements: string[] = [];
  let inComplement = false;
  for (; i < ws.length; i++) {
    if (PREPOSITIONS.has(ws[i]!)) inComplement = COMPLEMENT_PREPOSITIONS.has(ws[i]!);
    else if (inComplement) complements.push(ws[i]!);
  }
  return { phrase, complements };
}
/** The completed thing for a completion verb: its subject when passive ("the migration was completed"), else its object. */
function completedPhrase(before: string, after: string): CompletedPhrase {
  if (PASSIVE_TAIL_RE.test(before)) {
    const subject = nounPhrase(words(before.replace(PASSIVE_TAIL_RE, "")));
    // The passive subject is the last noun phrase before the auxiliary ("… , and the migration was completed").
    return { phrase: subject.phrase, complements: [...subject.complements, ...nounPhrase(["in", ...words(after)]).complements] };
  }
  return nounPhrase(words(after));
}
type Attribution = { kind: "task" } | { kind: "reference" } | { kind: "related"; item: string } | { kind: "other" };
/** Decides whether a completion names the cited action (see the rule above). */
function attribute(verb: string, done: CompletedPhrase, action: string): Attribution {
  const actionStems = stems(action);
  const actionStem = actionStems[0];
  const cited = new Set(actionStems);
  if (done.phrase.length === 0 || done.phrase.every((w) => REFERENCE_WORDS.has(w))) return { kind: "reference" };
  const head = done.phrase[done.phrase.length - 1]!;
  const verbIsAction = !!actionStem && stems(verb)[0] === actionStem;
  const headIsAction = !!actionStem && stems(head)[0] === actionStem;
  const modifiers = verbIsAction ? done.phrase : done.phrase.slice(0, -1);
  const rest = stems([...modifiers.filter((w) => !NEUTRAL_MODIFIERS.has(w)), ...done.complements].join(" "));
  if ((verbIsAction || headIsAction) && rest.every((st) => cited.has(st))) return { kind: "task" };
  const shares = stems([...done.phrase, ...done.complements].join(" ")).some((st) => cited.has(st)) || verbIsAction;
  return shares ? { kind: "related", item: done.phrase.join(" ") } : { kind: "other" };
}

interface Clause {
  start: number;
  end: number;
  boundary: "start" | "coord" | "break";
  text: string;
}
function clausesOf(ns: string): Clause[] {
  const out: Clause[] = [];
  let start = 0;
  let boundary: Clause["boundary"] = "start";
  for (const m of ns.matchAll(CLAUSE_BOUNDARY_RE)) {
    out.push({ start, end: m.index, boundary, text: ns.slice(start, m.index) });
    boundary = BREAKS.has((m[1] ?? m[2] ?? m[3])!) ? "break" : "coord";
    start = m.index + m[0].length;
  }
  out.push({ start, end: ns.length, boundary, text: ns.slice(start) });
  return out;
}

interface ClauseQualifier {
  qualifier: WorkQualifier;
  notes: string[];
}

/** The text of `fragment` (a normalized slice) as written in the source sentence, when it can be found. */
function asWritten(sentence: string, fragment: string): string {
  const i = sentence.toLowerCase().indexOf(fragment);
  return (i >= 0 ? sentence.slice(i, i + fragment.length) : fragment).replace(/[.;:,]+$/, "").trim();
}

/**
 * Whether a planned clause is later said to be done. Only an affirmative, non-conditional completion of the cited task
 * itself ("… and completed the migration"; see "Completion attribution") upgrades it. A negated, conditional or
 * hypothetical completion, or one of a different or related item ("… and completed the migration plan"), leaves it
 * planned; one that only refers back ("… and completed it", "… and finished the project") leaves it uncertain.
 */
function completionOverride(sentence: string, ns: string, clauses: Clause[], index: number, from: number): ClauseQualifier {
  const cited = clauses[index]!;
  const action = cited.text.replace(FUTURE_LEAD_RE, "").trim();
  const notes: string[] = [];
  let pronoun: string | null = null;
  for (const m of ns.matchAll(COMPLETION_MENTION_RE)) {
    if (m.index < from) continue;
    const clause = clauses.find((c) => m.index >= c.start && m.index < c.end + 1) ?? cited;
    const before = ns.slice(clause.start, m.index);
    const quoted = asWritten(sentence, clause.text);
    const base = m[0] === "complete" || m[0] === "finish";
    if (NEGATION_RE.test(before)) {
      notes.push(`A completion in the same sentence is negated (“${quoted}”), so the planned work is not treated as done.`);
      continue;
    }
    if (CONDITIONAL_RE.test(before)) {
      notes.push(`Its completion is conditional or hypothetical (“${quoted}”), so the planned work is not treated as done.`);
      continue;
    }
    if (base) continue; // "planning to complete …" is itself the plan, not a report of completion
    const after = ns.slice(m.index + m[0].length, clause.end);
    const done = completedPhrase(clause === cited ? "" : before, after);
    const verdict = attribute(m[0], done, action);
    if (verdict.kind === "reference") {
      pronoun ??= quoted;
      continue;
    }
    if (clause !== cited && verdict.kind === "task") {
      return { qualifier: "performed", notes: [`Described as planned, then later described as completed (“${quoted}”).`] };
    }
    if (verdict.kind === "related") {
      const item = asWritten(sentence, verdict.item);
      notes.push(
        `A completion in the same sentence (“${quoted}”) is about “${item}”, not the cited task itself. Because it is not about the cited work, ` +
          `the planned work is not treated as done; the completed item can still support a capability of its own.`,
      );
      continue;
    }
    notes.push(`A completion in the same sentence (“${quoted}”) is not about the cited work, so the planned work is not treated as done.`);
  }
  if (pronoun) {
    return {
      qualifier: "uncertain",
      notes: [`A later completion (“${pronoun}”) only refers back to something (with a word such as “it”, “which” or “the project”), so it cannot be tied to the cited work.`, ...notes],
    };
  }
  return { qualifier: "planned", notes };
}

/** Qualifies every clause of a normalized sentence, carrying a future intention across coordinated clauses. */
function qualifyClauses(sentence: string, ns: string, clauses: Clause[], at: number): ClauseQualifier[] {
  const futureSentence = FUTURE_SENTENCE_RE.test(ns);
  let governor: Clause | null = null;
  const base: ClauseQualifier[] = clauses.map((c) => {
    if (futureSentence || FUTURE_LEAD_RE.test(c.text)) {
      governor = c;
      return { qualifier: "planned", notes: [] };
    }
    if (c.boundary !== "coord") governor = null;
    if (!governor) {
      if (NEGATED_LEAD_RE.test(c.text)) {
        return { qualifier: "uncertain", notes: [`The passage negates this action (“${asWritten(sentence, c.text)}”), so it does not describe work done.`] };
      }
      return { qualifier: "performed", notes: [] };
    }
    const g = asWritten(sentence, (governor as Clause).text);
    // "Planned to migrate … and have not completed the migration": the plan is explicitly not yet done.
    if (NEGATED_LEAD_RE.test(c.text)) {
      return { qualifier: "planned", notes: [`The passage says this has not been done (“${asWritten(sentence, c.text)}”).`] };
    }
    if (COMPLETION_LEAD_RE.test(c.text)) return { qualifier: "performed", notes: [] };
    if (hasPastLead(c.text)) {
      return {
        qualifier: "uncertain",
        notes: [`This action is coordinated with planned work (“${g}”) but written in the past tense, so whether it was done is unclear.`],
      };
    }
    return { qualifier: "planned", notes: [`This action is coordinated with “${g}”, so the same intention applies to it.`] };
  });
  return base.map((q, i) => (q.qualifier === "planned" ? mergeOverride(q, completionOverride(sentence, ns, clauses, i, Math.max(at, clauses[i]!.start))) : q));
}
function mergeOverride(q: ClauseQualifier, o: ClauseQualifier): ClauseQualifier {
  return o.qualifier === "planned" ? { qualifier: "planned", notes: [...q.notes, ...o.notes] } : o;
}

function cleanExcerpt(excerpt: string): string {
  return normalizeForMatch(excerpt)
    .replace(/^["'`.…\s]+/, "")
    .replace(/["'`.…,;:\s]+$/, "");
}

/** Bullets start a passage; other lines continue the current one. Each passage is split into sentences. */
function sentencesOf(text: string): string[] {
  const passages: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (BULLET_RE.test(line) || passages.length === 0) passages.push(line.replace(BULLET_RE, ""));
    else passages[passages.length - 1] += ` ${line}`;
  }
  return passages.flatMap((p) => p.split(/(?<=[.!?;])\s+(?=\S)/)).map((s) => s.trim()).filter(Boolean);
}

interface Occurrence {
  sentence: string;
  qualifier: WorkQualifier;
  note: string | null;
}

/**
 * Qualifies one occurrence of the (cleaned) excerpt at index `at` of the normalized sentence: the clause the excerpt
 * starts in plus every clause that starts inside it. All the same → that qualifier; a mix → uncertain.
 */
function qualifyAt(sentence: string, ns: string, at: number, length: number): Occurrence {
  const clauses = clausesOf(ns);
  const qualified = qualifyClauses(sentence, ns, clauses, at);
  const touched = clauses
    .map((c, i) => ({ c, q: qualified[i]! }))
    .filter(({ c }, i) => (c.start <= at && (clauses[i + 1]?.start ?? Infinity) > at) || (c.start > at && c.start < at + length));
  const kinds = new Set(touched.map((t) => t.q.qualifier));
  const notes = [...new Set(touched.flatMap((t) => t.q.notes))];
  if (kinds.size > 1) {
    return { sentence, qualifier: "uncertain", note: ["The excerpt mixes completed work with planned or intended work.", ...notes].join(" ") };
  }
  return { sentence, qualifier: [...kinds][0]!, note: notes.length ? notes.join(" ") : null };
}

function occurrencesIn(sentence: string, excerpt: string): Occurrence[] {
  const ns = normalizeForMatch(sentence);
  const out: Occurrence[] = [];
  for (let at = ns.indexOf(excerpt); at >= 0; at = ns.indexOf(excerpt, at + 1)) out.push(qualifyAt(sentence, ns, at, excerpt.length));
  return out;
}

export interface WorkExcerptQualifier {
  qualifier: WorkQualifier;
  /** The enclosing sentence of the source text, or null when the excerpt cannot be tied to one. */
  passage: string | null;
  note: string | null;
}

/**
 * Qualifies an excerpt by the source passage it comes from. Returns null when the excerpt is not in `text`.
 * An excerpt that spans several sentences is qualified sentence by sentence; one that matches several passages with
 * different qualifiers is "uncertain" (it cannot be tied to one passage).
 */
export function classifyWorkExcerpt(text: string, excerpt: string): WorkExcerptQualifier | null {
  if (!containsExcerpt(text, excerpt)) return null;
  const cleaned = cleanExcerpt(excerpt);
  const sentences = sentencesOf(text);
  let found = sentences.flatMap((s) => occurrencesIn(s, cleaned));
  if (found.length === 0) {
    // Spans sentences: qualify each sentence-sized piece; every piece must be found.
    const pieces = excerpt.split(/(?<=[.!?;])\s+(?=\S)/).map(cleanExcerpt).filter((p) => p.length >= 3);
    const perPiece = pieces.map((p) => sentences.flatMap((s) => occurrencesIn(s, p)));
    if (pieces.length < 2 || perPiece.some((o) => o.length === 0)) {
      return { qualifier: "uncertain", passage: null, note: "The excerpt spans several passages, so how the résumé qualifies it cannot be told apart." };
    }
    found = perPiece.flat();
    const kinds = new Set(found.map((o) => o.qualifier));
    if (kinds.size === 1) return { qualifier: found[0]!.qualifier, passage: unique(found.map((o) => o.sentence)).join(" "), note: found.find((o) => o.note)?.note ?? null };
    return { qualifier: "uncertain", passage: null, note: "The excerpt mixes completed work with planned or intended work." };
  }
  const kinds = [...new Set(found.map((o) => o.qualifier))];
  if (kinds.length > 1) {
    return {
      qualifier: "uncertain",
      passage: null,
      note: `The excerpt appears in more than one passage with different qualifiers (${kinds.join(", ")}), so it cannot be tied to one: ${unique(
        found.map((o) => o.sentence),
      )
        .map((t) => `“${t}”`)
        .join(" / ")}.`,
    };
  }
  const sentencesFound = unique(found.map((o) => o.sentence));
  const qualifier = kinds[0]!;
  const specific = unique(found.flatMap((o) => (o.note ? [o.note] : []))).join(" ") || null;
  const note = qualifier === "planned" ? [PLANNED_NOTE, specific].filter(Boolean).join(" ") : specific;
  return { qualifier, passage: sentencesFound.length === 1 ? sentencesFound[0]! : null, note };
}

export const PLANNED_NOTE = "The source passage describes planned or intended work, not completed work.";

/* ---- Capability fit -----------------------------------------------------------------------------------------------
 * A performed passage is real work, but it shows a capability only if it reports doing what the capability names.
 * "Completed deployment training" was done, yet it shows "Deployment training", not "Kubernetes deployment".
 *
 * The check applies only when the capability name contains an operational action this module already guards
 * (deploy, migrate, implement, release, deliver, launch, ship, roll out; noun or verb form). It reads the clause(s) of
 * the source passage the quote comes from, and the clause shows the capability when it carries the action out:
 *   - the clause's verb is the action ("Deployed …", "Helped deploy …", "Responsible for deploying …", "… was
 *     deployed …", "Rolled out …"), or
 *   - its object's head noun is the action and the verb is not a preparation verb ("Led the Kubernetes migration",
 *     "Currently maintaining the Kubernetes deployments"), or
 *   - the capability is a different activity named by its head word, and the clause's verb or object head is that
 *     activity ("Migration planning" ← "Planned the Kubernetes migration"; "Deployment training" ← "Completed
 *     deployment training"). A capability whose head word is the action itself ("Kubernetes deployment") can only be
 *     shown by the action being carried out; other name words ("Kubernetes") describe its domain, not the activity.
 * A clause does not show it when it mentions the action only as the subject of other work (a modifier or complement:
 * "deployment training", "the migration plan", "a course on deployments"; or under a preparation verb: "Planned the
 * migration"), or when its verb only completes or prepares an item the capability does not name ("Completed Kubernetes
 * training", "Studied Kubernetes"). Other clauses that never mention the action ("Set up the Kubernetes cluster") are
 * not judged: whether such wording supports a capability is outside what this deterministic check can decide. Planned or uncertain passages are left to the
 * qualifier. The passage and its qualifier are kept unchanged; the evidence is marked `shows_capability: false` with a
 * note, so it counts neither towards a demonstrated status nor as a strength.
 */
interface Action {
  noun: RegExp;
  verb: RegExp;
  needsOut?: boolean;
}
const ACTIONS: Action[] = [
  { noun: /^deployments?$/, verb: /^deploy(?:s|ed|ing)?$/ },
  { noun: /^migrations?$/, verb: /^migrat(?:e|es|ed|ing)$/ },
  { noun: /^implementations?$/, verb: /^implement(?:s|ed|ing)?$/ },
  { noun: /^releases?$/, verb: /^releas(?:e|es|ed|ing)$/ },
  { noun: /^deliver(?:y|ies)$/, verb: /^deliver(?:s|ed|ing)?$/ },
  { noun: /^launch(?:es)?$/, verb: /^launch(?:es|ed|ing)?$/ },
  { noun: /^shipments?$/, verb: /^ship(?:s|ped|ping)?$/ },
  { noun: /^roll-?outs?$/, verb: /^roll(?:s|ed|ing)?$/, needsOut: true },
];
// Verbs whose object is studied, prepared or described rather than carried out ("Planned the migration").
const PREPARATION_VERB_RE =
  /^(?:plan(?:s|ned|ning)?|scop(?:e|es|ed|ing)|propos(?:e|es|ed|ing)|draft(?:s|ed|ing)?|outlin(?:e|es|ed|ing)|design(?:s|ed|ing)?|prepar(?:e|es|ed|ing)|research(?:es|ed|ing)?|stud(?:y|ies|ied|ying)|document(?:s|ed|ing)?|estimat(?:e|es|ed|ing)|schedul(?:e|es|ed|ing)|learn(?:s|ed|t|ing)?|practi[cs](?:e|es|ed|ing)|review(?:s|ed|ing)?|evaluat(?:e|es|ed|ing)|assess(?:es|ed|ing)?|shadow(?:s|ed|ing)?|observ(?:e|es|ed|ing)|attend(?:s|ed|ing)?)$/;
// Words before the activity that do not change who did it: subjects, adverbs, auxiliaries, and involvement wording
// ("Helped deploy …", "Responsible for deploying …", "Worked on the migration").
const FIT_LEAD = new Set(
  "i we also then currently now later subsequently eventually successfully fully was were is am are been being have has had".split(" "),
);
// Verbs whose object is a finished item (a course, a certificate, a document) rather than an operation.
const ITEM_COMPLETION_RE = /^(?:complet(?:e|es|ed|ing)|finish(?:es|ed|ing)?|pass(?:es|ed)|earn(?:s|ed)|obtain(?:s|ed))$/;
const INVOLVEMENT = new Set("helped help helping assisted assisting responsible accountable worked working contributed contributing participated participating involved".split(" "));
const INVOLVEMENT_LINK = new Set(["to", "on", "with", "for", "in"]);
const AUXILIARY = new Set("was were is are been being got gets".split(" "));
const ADVERB_WORDS = new Set("then subsequently later eventually successfully also fully".split(" "));

/** Same word family: the first min(5, length) letters agree ("plan"/"planning", "manage"/"management"). */
function sameStem(a: string, b: string): boolean {
  const k = Math.min(5, a.length, b.length);
  return k >= 3 && a.slice(0, k) === b.slice(0, k);
}
const verbLike = (w: string | undefined) =>
  !!w && (IRREGULAR_PAST.has(w) || (/^[a-z]{3,}(?:ed|ing)$/.test(w) && !NOT_PAST.has(w)) || PREPARATION_VERB_RE.test(w));

type ClauseFit = { kind: "shows" } | { kind: "not"; item: string | null } | { kind: "silent" };

function clauseFit(text: string, named: Action[], nameHead: string | null): ClauseFit {
  const ws = words(text);
  const verbAt = (i: number) => !!ws[i] && named.some((a) => a.verb.test(ws[i]!) && (!a.needsOut || ws[i + 1] === "out"));
  const isNoun = (w: string | undefined) => !!w && named.some((a) => a.noun.test(w));
  // The capability's own activity, when it is not the action: "training" in "Deployment training".
  const inName = (w: string | undefined) => !!w && !!nameHead && sameStem(nameHead, w);
  // Passive anywhere: "… was (successfully) deployed …".
  for (let i = 0; i < ws.length; i++) {
    if (!AUXILIARY.has(ws[i]!)) continue;
    let j = i + 1;
    while (ADVERB_WORDS.has(ws[j] ?? "")) j++;
    if (verbAt(j)) return { kind: "shows" };
  }
  let i = 0;
  while (i < ws.length && FIT_LEAD.has(ws[i]!)) i++;
  if (INVOLVEMENT.has(ws[i] ?? "")) {
    i++;
    if (INVOLVEMENT_LINK.has(ws[i] ?? "")) i++;
  }
  if (verbAt(i)) return { kind: "shows" };
  const verb = verbLike(ws[i]) ? ws[i++]! : null;
  if (verb && inName(verb)) return { kind: "shows" };
  // The object noun phrase: after determiners, up to a preposition, an auxiliary or a phrase-ending word.
  const rest = ws.slice(i);
  let k = 0;
  while (k < rest.length && DETERMINERS.has(rest[k]!)) k++;
  const phrase: string[] = [];
  while (k < rest.length && !PREPOSITIONS.has(rest[k]!) && !AUXILIARY.has(rest[k]!) && !(phrase.length > 0 && PHRASE_END_RE.test(rest[k]!))) phrase.push(rest[k++]!);
  const head = phrase[phrase.length - 1];
  const item = phrase.length ? phrase.join(" ") : null;
  if (isNoun(head)) return verb && PREPARATION_VERB_RE.test(verb) ? { kind: "not", item: null } : { kind: "shows" };
  if (inName(head)) return { kind: "shows" };
  const mention = rest.find((w, j) => isNoun(w) || named.some((a) => a.verb.test(w) && (!a.needsOut || rest[j + 1] === "out")));
  if (mention) return { kind: "not", item };
  // No mention: judged only when the verb completes or prepares an item ("Completed Kubernetes training").
  return verb && (ITEM_COMPLETION_RE.test(verb) || PREPARATION_VERB_RE.test(verb)) ? { kind: "not", item } : { kind: "silent" };
}

export interface CapabilityFit {
  shows: false;
  note: string;
}

/**
 * Whether a performed work passage shows the named capability (see "Capability fit"). Returns null when the check does
 * not apply or finds no contradiction, and a note when the cited clause only mentions the capability's action as the
 * subject of other work.
 */
export function capabilityFit(capabilityName: string, excerpt: string, passage: string | null | undefined): CapabilityFit | null {
  const nameWords = words(normalizeForMatch(capabilityName)).filter((w) => w.length >= 3 && !STOP.has(w));
  const named = ACTIONS.filter((a) => nameWords.some((w, i) => a.noun.test(w) || (a.verb.test(w) && (!a.needsOut || nameWords[i + 1] === "out"))));
  if (named.length === 0) return null;
  // The name's head word: an action verb that opens it ("Deploying to Kubernetes"), else the last word before a
  // preposition ("Kubernetes deployment", "Deployment of services", "Deployment training").
  const lead = named.some((a) => a.verb.test(nameWords[0]!) && !a.noun.test(nameWords[0]!));
  const headPhrase = lead ? [nameWords[0]!] : nameWords.slice(0, (nameWords.findIndex((w) => PREPOSITIONS.has(w)) + 1 || nameWords.length + 1) - 1);
  const head = headPhrase[headPhrase.length - 1] ?? nameWords[nameWords.length - 1]!;
  const nameHead = named.some((a) => a.noun.test(head) || a.verb.test(head)) ? null : head;
  const cleaned = cleanExcerpt(excerpt);
  const source = passage ? normalizeForMatch(passage) : cleaned;
  let at = source.indexOf(cleaned);
  const ns = at >= 0 ? source : cleaned;
  if (at < 0) at = 0;
  const clauses = clausesOf(ns);
  const touched = clauses.filter((c, i) => (c.start <= at && (clauses[i + 1]?.start ?? Infinity) > at) || (c.start > at && c.start < at + cleaned.length));
  // A planned lead that the qualifier has already resolved as completed ("Planned to migrate … and completed the
  // migration") is judged by its action, not by "planned to".
  const fits = touched.map((c) => clauseFit(c.text.replace(FUTURE_LEAD_RE, "").trim(), named, nameHead));
  if (fits.some((f) => f.kind === "shows")) return null;
  const not = fits.find((f): f is Extract<ClauseFit, { kind: "not" }> => f.kind === "not");
  if (!not) return null;
  const written = passage ?? excerpt;
  const cited = touched.map((c) => asWritten(written, c.text)).join(", ");
  const item = not.item ? asWritten(written, not.item) : null;
  const action = nameWords.find((w, i) => named.some((a) => a.noun.test(w) || (a.verb.test(w) && (!a.needsOut || nameWords[i + 1] === "out"))))!;
  return {
    shows: false,
    note:
      `The cited work (“${cited}”) does not report ${action}${action.endsWith("ing") ? "" : " work"} being carried out${item ? `; it reports “${item}”` : ""}, ` +
      `so it does not show “${capabilityName}”. The passage is kept and can support a capability named for what it reports.`,
  };
}

/** Marks performed employment evidence that does not show the given capability; every other piece is returned unchanged. */
export function withCapabilityFit(ev: ProfileEvidenceReport, capabilityName: string): ProfileEvidenceReport {
  if (ev.source !== "employment" || (ev.qualifier ?? "performed") !== "performed") return ev;
  const fit = capabilityFit(capabilityName, ev.excerpt, ev.passage);
  return fit ? { ...ev, shows_capability: false, capability_note: fit.note } : ev;
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/* ---- Resolution of one employment citation ---------------------------------------------------------------------- */

export type EmploymentResolution = { ok: true; evidence: ProfileEvidenceReport; warning: string | null } | { ok: false; warning: string | null };

/**
 * Resolves and qualifies one employment citation against the submitted profile. The excerpt must appear in the entry
 * the citation names (employer, role, dates or description). Header-only matches are qualified on the header text.
 */
export function resolveEmploymentEvidence(ev: ProfileEvidence, profile: Profile): EmploymentResolution {
  const cited = resolveWorkCitation(ev.source_name, profile);
  if (!cited.ok) {
    const count = labelMatches(ev.source_name, profile).length;
    return {
      ok: false,
      warning:
        cited.reason === "ambiguous"
          ? `Employment citation “${ev.source_name}” matches ${count} work entries; it was not used because it does not say which one.`
          : null,
    };
  }
  const w = (profile.work_experience ?? [])[cited.index]!;
  const header = [w.employer ?? "", w.role ?? "", w.period ?? ""].join("\n");
  const q = classifyWorkExcerpt(w.description, ev.excerpt) ?? classifyWorkExcerpt(header, ev.excerpt);
  if (!q) return { ok: false, warning: null };
  return {
    ok: true,
    evidence: {
      source: "employment",
      source_name: cited.ref,
      excerpt: ev.excerpt,
      work_ref: cited.ref,
      work_entry_sha256: workEntryFingerprint(w),
      source_label: workDisplayLabel(profile, cited.index),
      passage: q.passage,
      qualifier: q.qualifier,
      qualifier_note: q.note,
    },
    warning: cited.byLabel ? `Employment citation “${ev.source_name}” was cited by its label; resolved to ${cited.ref}, the only entry with that label.` : null,
  };
}
