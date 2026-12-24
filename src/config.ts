import "./env.js";
import { z } from "zod";

const envSchema = z.object({
  DEEPGRAM_API_KEY: z.string().min(1),
  GITHUB_TOKEN: z.string().min(1),
  GITHUB_OWNER: z.string().min(1),
  GITHUB_REPO: z.string().min(1),
  GITHUB_BRANCH: z.string().min(1).optional(),
  GITHUB_API_URL: z.string().url().optional(),
  TRANSCRIPT_BASE_PATH: z.string().min(1).default("transcripts"),
  // The pipeline's own hosted Supabase project (podcast_transcripts + sync state).
  SUPABASE_URL: z.string().url(),
  SUPABASE_SECRET_KEY: z.string().min(1)
});

export type AppConfig = z.infer<typeof envSchema>;

export function getConfig(): AppConfig {
  return envSchema.parse(process.env);
}
