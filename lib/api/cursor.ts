/**
 * Public feed cursors bound to the normalized query (#1057).
 *
 * A cursor issued for one sort/filter selection cannot be replayed against
 * another. Bare positive integers are still accepted as legacy cursors. The
 * binding is integrity, not authorization: a forged cursor can only name a
 * feed position, which a legacy integer cursor can do anyway.
 */
import { apiError, type ApiErrorResult } from "@/lib/api/errors";
import { bindCursor, verifyCursor } from "@/lib/api/schema";

export interface CursorFilters {
  category?: string;
  states?: string[];
  creator?: string;
  sort?: string;
}

function cursorSecret(): string {
  return process.env.CURSOR_HMAC_SECRET?.trim() || "mimir-public-cursor-v1";
}

function cursorQuery(filters: CursorFilters) {
  return {
    sort: filters.sort,
    filters: {
      category: filters.category,
      states: filters.states?.join(","),
      creator: filters.creator,
    },
  };
}

export function encodeCursor(position: { key: string | number; id: string | number }, filters: CursorFilters): string {
  return bindCursor({ key: position.key, id: String(position.id) }, cursorQuery(filters), cursorSecret());
}

export type DecodedCursor = { kind: "ok"; cursor?: number } | { kind: "error"; error: ApiErrorResult };

const invalidPosition = (): DecodedCursor => ({
  kind: "error",
  error: apiError("invalid_cursor", "pagination cursor position is invalid"),
});

export function decodeCursor(cursor: string | null | undefined, filters: CursorFilters): DecodedCursor {
  if (!cursor) return { kind: "ok" };
  if (/^\d+$/.test(cursor)) {
    const value = Number(cursor);
    return Number.isSafeInteger(value) && value > 0 ? { kind: "ok", cursor: value } : invalidPosition();
  }
  const verdict = verifyCursor(cursor, cursorQuery(filters), cursorSecret());
  if (!verdict.ok) {
    return {
      kind: "error",
      error: apiError("invalid_cursor", "pagination cursor is malformed or bound to a different request"),
    };
  }
  const key = verdict.payload.k;
  const value = typeof key === "number" ? key : Number(key);
  return Number.isSafeInteger(value) && value > 0 ? { kind: "ok", cursor: value } : invalidPosition();
}
