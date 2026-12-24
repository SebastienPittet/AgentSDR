import { NextRequest, NextResponse } from "next/server";
import { authContextErrorResponse, withOrgContext } from "@/lib/auth/context";
import { getPersonJourney } from "@/lib/campaigns/journey.server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/campaigns/journey?personId=<uuid>: every campaign the person was
 * in, on every channel, and how they moved between them
 * (src/lib/campaigns/journey.ts). Another organization's person reads as an
 * empty journey: every query is scoped.
 */
export async function GET(request: NextRequest) {
  const personId = request.nextUrl.searchParams.get("personId")?.trim() ?? "";
  if (!UUID.test(personId)) return NextResponse.json({ error: "personId must be a person's id" }, { status: 400 });
  try {
    return await withOrgContext(request, async () => NextResponse.json(await getPersonJourney(personId)));
  } catch (error) {
    const response = authContextErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
