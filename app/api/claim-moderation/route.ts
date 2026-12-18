import { NextResponse } from "next/server";

import { clientIpFrom } from "@/lib/api/origin";
import { authorizeRequest } from "@/lib/api/policy";
import { LLM_PUBLIC_RULES } from "@/lib/api/rate-limit";
import { moderateClaim } from "@/lib/server/claim-moderation";
import { handleClaimModerationPost } from "@/lib/server/claim-moderation-route-handler";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const gate = await authorizeRequest(
    "public_read",
    { route: "/api/claim-moderation", ip: clientIpFrom(request.headers) },
    LLM_PUBLIC_RULES,
  );
  if (!gate.allowed && gate.error) {
    return NextResponse.json(gate.error.body, { status: gate.error.status, headers: gate.error.headers });
  }

  return handleClaimModerationPost({ request, moderateClaim });
}
