/**
 * Optional `history` param for /api/council/vote: prior jurors' reports for
 * sequential (self-resolving) voting. URL-encoded JSON array of strings;
 * anything malformed or oversized degrades to an empty history rather than
 * failing the vote.
 */

const MAX_ENTRIES = 8;
const MAX_ENTRY_CHARS = 300;
/** Raw length cap checked before JSON.parse, so a huge query never gets parsed. */
export const MAX_HISTORY_RAW_CHARS = 4_096;

export function parseHistory(raw: string | null): string[] {
  if (!raw || raw.length > MAX_HISTORY_RAW_CHARS) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is string => typeof entry === "string")
      .slice(0, MAX_ENTRIES)
      .map((entry) => entry.slice(0, MAX_ENTRY_CHARS));
  } catch {
    return [];
  }
}
