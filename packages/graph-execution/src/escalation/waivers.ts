import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { renameReplacing } from "../fs/rename.js";

/** One finding a resolution waived (docs/prd/test-escalation.md): it never blocks the review again. */
export const waiverSchema = z.object({
  findingId: z.string().min(1),
  escalationId: z.string().regex(/^E\d+$/),
  reason: z.string().min(1),
  at: z.string(),
});
export type Waiver = z.infer<typeof waiverSchema>;

export const waiversFileSchema = z.array(waiverSchema);

/** The default reason of a waiver resolved without guidance. */
export const DEFAULT_WAIVE_REASON = "waived by the arbiter";

/** `<runDir>/reviews/waivers.json`. */
export const waiversPath = (runDir: string): string => path.join(runDir, "reviews", "waivers.json");

/** The run's waivers, oldest first; none when the file is missing. */
export async function loadWaivers(runDir: string): Promise<Waiver[]> {
  let text: string;
  try {
    text = await readFile(waiversPath(runDir), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return waiversFileSchema.parse(JSON.parse(text));
}

/** The waived finding ids. */
export const waivedIds = (waivers: readonly Waiver[]): Set<string> => new Set(waivers.map((w) => w.findingId));

/**
 * Appends `entries` to the run's waivers, atomically (`renameReplacing`). A finding already waived keeps its first
 * waiver. Returns every waiver now saved.
 */
export async function addWaivers(runDir: string, entries: readonly Waiver[]): Promise<Waiver[]> {
  const current = await loadWaivers(runDir);
  const seen = waivedIds(current);
  const next = [...current];
  for (const w of entries) {
    if (seen.has(w.findingId)) continue;
    seen.add(w.findingId);
    next.push(waiverSchema.parse(w));
  }
  const file = waiversPath(runDir);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`);
  await renameReplacing(`${file}.tmp`, file);
  return next;
}
