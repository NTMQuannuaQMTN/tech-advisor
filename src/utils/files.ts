import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { z } from "zod";
import { InputError, OutputExistsError } from "./errors.ts";

export const MAX_INPUT_FILE_BYTES = 1_000_000;

/**
 * Formats Zod issues as "path: message" lines. Never includes the offending input values,
 * so profile contents do not leak into logs.
 */
export function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
    return `${where}: ${issue.message}`;
  });
}

export function parseWithSchema<T>(schema: z.ZodType<T>, data: unknown, label: string): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new InputError(`Invalid ${label}:\n- ${formatZodIssues(result.error).join("\n- ")}`);
  }
  return result.data;
}

export function readJsonFile<T>(filePath: string, schema: z.ZodType<T>, label: string): T {
  if (!existsSync(filePath)) {
    throw new InputError(`${label} file not found: ${filePath}`);
  }
  const raw = readFileSync(filePath);
  if (raw.byteLength > MAX_INPUT_FILE_BYTES) {
    throw new InputError(`${label} file exceeds ${MAX_INPUT_FILE_BYTES} bytes: ${filePath}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new InputError(`${label} file is not valid JSON: ${filePath}`);
  }
  return parseWithSchema(schema, data, label);
}

/**
 * Ensures an output directory is usable. Refuses to write into a non-empty directory
 * unless `overwrite` is true, so previous results are never silently replaced.
 */
export function prepareOutputDir(dir: string, overwrite: boolean): void {
  if (existsSync(dir)) {
    const entries = readdirSync(dir);
    if (entries.length > 0 && !overwrite) {
      throw new OutputExistsError(
        `Output directory is not empty: ${dir}\nRe-run with --overwrite to replace existing results, or choose a new --output path.`,
      );
    }
  } else {
    mkdirSync(dir, { recursive: true });
  }
}

/** Writes a single file, refusing to replace an existing file unless `overwrite` is true. */
export function writeFileSafe(filePath: string, content: string, overwrite: boolean): void {
  if (existsSync(filePath) && !overwrite) {
    throw new OutputExistsError(`Refusing to overwrite existing file: ${filePath} (use --overwrite)`);
  }
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
}

export function toJson(data: unknown): string {
  return `${JSON.stringify(data, null, 2)}\n`;
}
