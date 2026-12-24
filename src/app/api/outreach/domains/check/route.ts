import { NextRequest, NextResponse } from "next/server";
import { checkSendingDomains } from "@/lib/outreach/domainCheck.server";
import { withOrgContext, authContextErrorResponse } from "@/lib/auth/context";

// GET /api/outreach/domains/check — SPF, DKIM, DMARC and MX for every domain
// the organization's mailboxes send from (src/lib/outreach/domainCheck.ts).
export async function GET(req: NextRequest) {
  try {
    return await withOrgContext(req, async () => NextResponse.json({ domains: await checkSendingDomains() }));
  } catch (error) {
    const response = authContextErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
