/** Small, deterministic text helpers for evidence matching and duplicate detection. */

export function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * True if `excerpt` appears verbatim (case/whitespace-insensitive) in `source`.
 * Leading/trailing quotes, ellipses and punctuation are ignored. Excerpts shorter than
 * 3 characters are rejected as non-evidence.
 */
export function containsExcerpt(source: string, excerpt: string): boolean {
  const cleaned = normalizeForMatch(excerpt)
    .replace(/^["'`.…\s]+/, "")
    .replace(/["'`.…,;:\s]+$/, "");
  if (cleaned.length < 3) return false;
  return normalizeForMatch(source).includes(cleaned);
}

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "for", "with", "of", "to", "in", "on", "using", "via", "based",
  "simple", "basic", "my", "your", "project", "app", "application", "system", "tool",
]);

export function significantTokens(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9+#]+/)
      .filter((t) => t.length > 1 && !STOPWORDS.has(t)),
  );
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

export function textSimilarity(a: string, b: string): number {
  return jaccard(significantTokens(a), significantTokens(b));
}

export function unique<T>(items: Iterable<T>): T[] {
  return [...new Set(items)];
}
