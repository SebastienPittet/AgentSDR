import { NextRequest, NextResponse } from "next/server";
import { authContextErrorResponse, withOrgContext } from "@/lib/auth/context";
import { listTransferTargets } from "@/lib/campaigns/transferSettings.server";

// GET /api/campaigns/transfers/targets: the organization's campaigns per channel, for the "Move them to" picker.
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async () => NextResponse.json(await listTransferTargets()));
  } catch (error) {
    const response = authContextErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
