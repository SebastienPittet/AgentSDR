import { NextRequest, NextResponse } from "next/server";
import { authContextErrorResponse, withOrgContext } from "@/lib/auth/context";
import { parseCampaignTransferInput, parseTransferSource } from "@/lib/campaigns/transfers";
import {
  CampaignTransferError,
  deleteCampaignTransfer,
  getCampaignTransfer,
  saveCampaignTransfer,
} from "@/lib/campaigns/transferSettings.server";

/**
 * A campaign's transfer rule: where its leads go when they finish without
 * replying, or bounce, or never accept the invitation
 * (docs/campaigns/transfers-plan.md). The campaign is named in the query
 * string, `?channel=email|linkedin|whatsapp&campaignId=<id>`, because the
 * three channels keep their campaigns in different tables; `&outcome=`
 * picks the rule (finished by default; bounced for email, not_accepted for
 * LinkedIn).
 */

async function handle(request: NextRequest, fn: (ctx: { userName: string }) => Promise<Response>): Promise<Response> {
  try {
    return await withOrgContext(request, async (ctx) => {
      try {
        return await fn(ctx);
      } catch (error) {
        if (error instanceof CampaignTransferError) return NextResponse.json({ error: error.message }, { status: error.status });
        throw error;
      }
    });
  } catch (error) {
    const response = authContextErrorResponse(error);
    if (response) return response;
    throw error;
  }
}

// GET /api/campaigns/transfers?channel=&campaignId=&outcome=
export async function GET(request: NextRequest) {
  return handle(request, async () => {
    const source = parseTransferSource(request.nextUrl.searchParams);
    if (!source.ok) return NextResponse.json({ error: source.error }, { status: 400 });
    return NextResponse.json(await getCampaignTransfer(source.value));
  });
}

// PUT /api/campaigns/transfers?channel=&campaignId=&outcome=: { targetChannel, targetCampaignId, delayHours?, enabled? }
export async function PUT(request: NextRequest) {
  return handle(request, async (ctx) => {
    const source = parseTransferSource(request.nextUrl.searchParams);
    if (!source.ok) return NextResponse.json({ error: source.error }, { status: 400 });
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
    }
    const input = parseCampaignTransferInput(body, source.value);
    if (!input.ok) return NextResponse.json({ error: input.error }, { status: 400 });
    return NextResponse.json(await saveCampaignTransfer(source.value, input.value, ctx.userName));
  });
}

// DELETE /api/campaigns/transfers?channel=&campaignId=&outcome=
export async function DELETE(request: NextRequest) {
  return handle(request, async () => {
    const source = parseTransferSource(request.nextUrl.searchParams);
    if (!source.ok) return NextResponse.json({ error: source.error }, { status: 400 });
    await deleteCampaignTransfer(source.value);
    return NextResponse.json({ ok: true });
  });
}
