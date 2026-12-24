import { NextRequest, NextResponse } from "next/server";
import { getMailbox, pauseMailbox } from "@/lib/outreach/mailboxes";
import { withOrgContext, authContextErrorResponse } from "@/lib/auth/context";

// POST /api/outreach/mailboxes/[id]/pause — stop a connected mailbox sending
// until someone resumes it (POST /api/outreach/mailboxes/[id], the connection test).
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    return await withOrgContext(req, async (ctx) => {
      const { id } = await params;
      if (await pauseMailbox(id, ctx.userName || ctx.userEmail)) return NextResponse.json({ ok: true });
      const mailbox = await getMailbox(id);
      if (!mailbox) return NextResponse.json({ error: "not found" }, { status: 404 });
      return NextResponse.json({ error: "Only a connected mailbox can be paused" }, { status: 409 });
    });
  } catch (error) {
    const response = authContextErrorResponse(error);
    if (response) return response;
    throw error;
  }
}
