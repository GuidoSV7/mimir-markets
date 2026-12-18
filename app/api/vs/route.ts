import { NextResponse } from "next/server";

import { apiError, type ApiErrorResult } from "@/lib/api/errors";
import { CATEGORIES } from "@/lib/constants";
import { getVsFeedSnapshot, type VsFeedOptions, type VsSort } from "@/lib/server/vs-index";
import { VS_CACHE_HEADERS } from "@/lib/server/vs-cache";
import { decodeCursor, encodeCursor, type CursorFilters } from "@/lib/api/cursor";

export const dynamic = "force-dynamic";

const MAX_CATEGORY_COUNT = 10;
const MAX_STATE_COUNT = 10;
const MAX_FILTER_ARRAY_BYTES = 512;

export function computeVsEtag(updatedAt: string | number | null | undefined, count: number): string {
  const maxUpdatedAt = updatedAt == null ? "0" : String(updatedAt);
  return `W/"${maxUpdatedAt}-${count}"`;
}

export function isEtagMatch(ifNoneMatch: string | null, ifNoneMatchWeak: string | null, etag: string): boolean {
  const header = ifNoneMatch ?? ifNoneMatchWeak;
  if (!header) return false;
  const tokens = header.split(",").map((t) => t.trim());
  if (tokens.includes("*")) return true;
  const normalize = (value: string) => value.replace(/^W\//, "");
  const target = normalize(etag);
  return tokens.some((t) => normalize(t) === target);
}

/**
 * Validates the size of filter arrays (categories, states) before any
 * read-index query is constructed. Returns an error body on violation.
 */
export function validateFilterArrayBounds(
  categories: string[],
  states: string[],
): { ok: true } | { ok: false; error: ReturnType<typeof apiError> } {
  if (categories.length > MAX_CATEGORY_COUNT) {
    return {
      ok: false,
      error: apiError("invalid_request", `category filter accepts at most ${MAX_CATEGORY_COUNT} values`),
    };
  }
  if (states.length > MAX_STATE_COUNT) {
    return {
      ok: false,
      error: apiError("invalid_request", `states filter accepts at most ${MAX_STATE_COUNT} values`),
    };
  }
  const categoryBytes = categories.reduce((sum, v) => sum + Buffer.byteLength(v, "utf8"), 0);
  if (categoryBytes > MAX_FILTER_ARRAY_BYTES) {
    return {
      ok: false,
      error: apiError("invalid_request", `category filter exceeds ${MAX_FILTER_ARRAY_BYTES} bytes`),
    };
  }
  const stateBytes = states.reduce((sum, v) => sum + Buffer.byteLength(v, "utf8"), 0);
  if (stateBytes > MAX_FILTER_ARRAY_BYTES) {
    return {
      ok: false,
      error: apiError("invalid_request", `states filter exceeds ${MAX_FILTER_ARRAY_BYTES} bytes`),
    };
  }
  return { ok: true };
}

function resolveMaxUpdatedAt(items: Array<Record<string, unknown>>): string | number | null {
  let max: string | number | null = null;
  for (const item of items) {
    const value = item.updated_at as string | number | null | undefined;
    if (value == null) continue;
    if (max === null || value > max) max = value;
  }
  return max;
}

const VALID_STATES = ["open", "active", "resolved", "cancelled"] as const;
type VsState = (typeof VALID_STATES)[number];
const VALID_CATEGORY_IDS: ReadonlySet<string> = new Set(CATEGORIES.map((c) => c.id));

interface ParsedVsParams extends Omit<VsFeedOptions, "cursor"> {
  forceRefresh: boolean;
  /** Raw cursor: a legacy positive integer or a filter-bound token (decoded in GET). */
  cursor?: string;
}

export function parseVsListParams(searchParams: URLSearchParams): 
  | { kind: "ok"; params: ParsedVsParams }
  | { kind: "error"; status: number; body: ApiErrorResult["body"]; headers: Record<string, string> } {
  const refreshValue = searchParams.get("refresh");
  if (refreshValue && refreshValue !== "1") {
    return { kind: "error", ...apiError("invalid_request", "refresh must be 1 when provided", { field: "refresh" }) };
  }
  const forceRefresh = refreshValue === "1";

  const cursorValue = searchParams.get("cursor");
  const limitValue = searchParams.get("limit");
  const cursor = cursorValue ? cursorValue.trim() : undefined;
  const limit = limitValue ? Number(limitValue) : undefined;
  // Numeric cursors keep their historical validation; anything else must be a
  // bound token, verified against the filters in GET.
  if (cursor !== undefined && /^-?[\d.]+$/.test(cursor) && !(Number.isSafeInteger(Number(cursor)) && Number(cursor) > 0)) {
    return { kind: "error", ...apiError("invalid_request", "cursor must be a positive integer", { field: "cursor" }) };
  }
  if (limit !== undefined && (isNaN(limit) || limit <= 0 || limit > 100)) {
    return { kind: "error", ...apiError("invalid_request", "limit must be between 1 and 100", { field: "limit" }) };
  }

  const categoryRaw = searchParams.get("category");
  const category = categoryRaw ? categoryRaw.trim() : undefined;
  if (category !== undefined && !VALID_CATEGORY_IDS.has(category)) {
    return { kind: "error", ...apiError("invalid_request", "invalid category", { field: "category" }) };
  }

  const stateValues = searchParams.getAll("state");
  const states = stateValues.length > 0 ? stateValues : undefined;
  if (states !== undefined && states.some((s) => !VALID_STATES.includes(s as VsState))) {
    return { kind: "error", ...apiError("invalid_request", "invalid state", { field: "state" }) };
  }

  const creatorRaw = searchParams.get("creator");
  const creator = creatorRaw === null ? undefined : creatorRaw.trim();
  if (creator !== undefined && creator.length === 0) {
    return { kind: "error", ...apiError("invalid_request", "creator must be a non-empty address", { field: "creator" }) };
  }

  const providedSort = searchParams.get("sort");
  const sortRaw = (providedSort ?? "newest").toLowerCase();
  let sort: VsSort;
  if (!["newest", "expiring", "updated"].includes(sortRaw)) {
    if (providedSort !== null && providedSort !== "") {
      return { kind: "error", ...apiError("invalid_request", "invalid sort", { field: "sort" }) };
    }
    sort = "newest";
  } else {
    sort = sortRaw as VsSort;
  }

  return { kind: "ok", params: { forceRefresh, cursor, limit, category, states, creator, sort } };
}

export async function GET(request: Request) {
  try {
    const { authorizeRequest } = await import("@/lib/api/policy");
    const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || undefined;
    const gate = await authorizeRequest("public_read", { route: "/api/vs", ip });
    if (!gate.allowed && gate.error) {
      return NextResponse.json(gate.error.body, { status: gate.error.status, headers: gate.error.headers });
    }
    const { searchParams } = new URL(request.url);
    const parsed = parseVsListParams(searchParams);
    if (parsed.kind === "error") {
      return NextResponse.json(parsed.body, { status: parsed.status, headers: parsed.headers });
    }
    const { forceRefresh, cursor, limit, category, states, creator, sort } = parsed.params;

    const bounds = validateFilterArrayBounds(
      Array.isArray(category) ? category : category ? [category] : [],
      Array.isArray(states) ? states : states ? [states] : [],
    );
    if (!bounds.ok) {
      return NextResponse.json(bounds.error.body, { status: bounds.error.status, headers: bounds.error.headers });
    }
    // Bind the cursor to the normalized filter selection: a cursor issued for one
    // sort or filter set cannot be replayed against another.
    const filters: CursorFilters = { category, states, creator, sort };
    const decoded = decodeCursor(cursor, filters);
    if (decoded.kind === "error") {
      return NextResponse.json(decoded.error.body, { status: decoded.error.status, headers: decoded.error.headers });
    }

    const { items, cache, nextCursor } = await getVsFeedSnapshot({
      forceRefresh,
      cursor: decoded.cursor,
      limit,
      category,
      states,
      creator,
      sort,
    });

    const maxUpdatedAt = resolveMaxUpdatedAt(items as unknown as Array<Record<string, unknown>>);
    const etag = computeVsEtag(maxUpdatedAt, items.length);
    const ifNoneMatch = request.headers.get("if-none-match");

    if (isEtagMatch(ifNoneMatch, null, etag)) {
      return new NextResponse(null, {
        status: 304,
        headers: { ...VS_CACHE_HEADERS, ETag: etag },
      });
    }

    const boundNextCursor =
      nextCursor && items.length > 0
        ? encodeCursor(
            {
              key: (items[items.length - 1] as { id: number }).id,
              id: (items[items.length - 1] as { id: number }).id,
            },
            filters,
          )
        : nextCursor;

    return NextResponse.json(
      {
        items,
        count: items.length,
        cache,
        nextCursor: boundNextCursor,
      },
      {
        headers: { ...VS_CACHE_HEADERS, ETag: etag },
      }
    );
  } catch {
    const err = apiError("internal_error", "Unable to load VS feed");
    return NextResponse.json(err.body, { status: err.status, headers: err.headers });
  }
}
