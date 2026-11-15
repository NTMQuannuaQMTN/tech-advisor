import { z } from "zod";
import { IdSchema } from "./profile.ts";

/**
 * Target job descriptions. These are user-supplied (or synthetic) text and are
 * treated as untrusted data. The system must not invent requirements beyond them.
 */

export const MAX_JOBS = 10;
export const MAX_JOB_DESCRIPTION_CHARS = 8000;

export const JobSchema = z
  .object({
    id: IdSchema,
    title: z.string().trim().min(1).max(150),
    company: z.string().trim().min(1).max(150),
    description: z
      .string({ error: "description is required" })
      .trim()
      .min(30, "description is missing or too short to analyze (minimum 30 characters)")
      .max(MAX_JOB_DESCRIPTION_CHARS),
    source_url: z.url().nullable(),
    synthetic: z.boolean().optional(),
  })
  .strict();

export type Job = z.infer<typeof JobSchema>;

export const JobsFileSchema = z
  .object({
    jobs: z.array(JobSchema).min(1, "at least one job description is required").max(MAX_JOBS),
    note: z.string().max(500).optional(),
  })
  .strict()
  .superRefine((file, ctx) => {
    const ids = new Set<string>();
    for (const job of file.jobs) {
      if (ids.has(job.id)) {
        ctx.addIssue({ code: "custom", path: ["jobs"], message: `duplicate job id: "${job.id}"` });
      }
      ids.add(job.id);
    }
  });

export type JobsFile = z.infer<typeof JobsFileSchema>;
