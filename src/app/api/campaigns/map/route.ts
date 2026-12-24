import { NextRequest, NextResponse } from "next/server";
import { authContextErrorResponse, withOrgContext } from "@/lib/auth/context";
import { getCampaignMap } from "@/lib/campaigns/journey.server";

/** GET /api/campaigns/map: every transfer rule, both ends named, with its counts (the /campaign-map page). */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async () => NextResponse.json(await getCampaignMap()));
  } catch (error) {
    const response = authContextErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
