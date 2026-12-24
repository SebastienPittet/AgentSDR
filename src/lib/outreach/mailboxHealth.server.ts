import "server-only";
import { and, eq, gte, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { inOrg } from "@/lib/tenancy/scope";
import { authEmail, sendAuthEmail } from "@/lib/auth/email";
import { listOrgMembers } from "@/lib/auth/members";
import { publicAppUrl } from "@/lib/http/publicAppUrl";
import { channelRules } from "@/lib/channels/rules.server";
import { mailboxes, outreachEmails, outreachLeads } from "./schema";
import { MAILBOX_FAILURE_BACKOFF_MS, type SendFailure } from "./sendErrors";
import { bouncePauseMessage, bounceRateVerdict, bounceWindowStart, failedMailboxError, mailboxAlertRecipients, refusalVerdict } from "./mailboxHealth";

/**
 * Google refused to let this mailbox send (sendErrors.ts `mailbox`). Counts
 * the refusal and either rests the mailbox or, after
 * MAILBOX_REFUSALS_BEFORE_FAILED in a row, marks it Failed and alerts the
 * organization's owners and admins (mailboxHealth.ts). Runs in the
 * mailbox's organization scope.
 */
export async function recordMailboxRefusal(mailboxId: string, failure: SendFailure, now: Date): Promise<"rest" | "mark_failed"> {
  const [counted] = await db.update(mailboxes)
    .set({
      consecutiveRefusals: sql`${mailboxes.consecutiveRefusals} + 1`,
      lastError: `send failed: ${failure.message}`,
      nextEmailTime: new Date(now.getTime() + MAILBOX_FAILURE_BACKOFF_MS),
    })
    .where(and(inOrg(mailboxes), eq(mailboxes.id, mailboxId)))
    .returning({ refusals: mailboxes.consecutiveRefusals, emailAddress: mailboxes.emailAddress });
  if (!counted || refusalVerdict(counted.refusals) === "rest") return "rest";

  // Only the refusal that moves it from Connected to Failed alerts, so two
  // senders failing at once still send one email.
  const [marked] = await db.update(mailboxes)
    .set({ status: "failed", lastError: failedMailboxError(counted.refusals, failure.message), updatedAt: now })
    .where(and(inOrg(mailboxes), eq(mailboxes.id, mailboxId), eq(mailboxes.status, "connected")))
    .returning({ id: mailboxes.id });
  if (marked) await alertMailboxFailed(counted.emailAddress, failure.message);
  return "mark_failed";
}

/**
 * A bounce came back to this mailbox: pause it if too many of its recent
 * emails bounced (mailboxHealth.ts). Never throws: bounce handling goes on
 * whatever happens here.
 */
export async function checkMailboxBounceRate(mailboxAddress: string, now: Date = new Date()): Promise<boolean> {
  try {
    const [mailbox] = await db.select().from(mailboxes)
      .where(and(inOrg(mailboxes), eq(mailboxes.emailAddress, mailboxAddress.toLowerCase()))).limit(1);
    if (!mailbox || mailbox.status !== "connected") return false;
    const since = bounceWindowStart(now, mailbox.lastTestedAt);
    // Recipients this mailbox emailed in the window, and those of them whose lead bounced.
    const [counts] = await db.select({
      sent: sql<number>`count(distinct ${outreachEmails.leadId})::int`,
      bounced: sql<number>`count(distinct ${outreachEmails.leadId}) filter (where ${outreachLeads.sequenceStatus} = 'bounced')::int`,
    })
      .from(outreachEmails)
      .innerJoin(outreachLeads, eq(outreachLeads.id, outreachEmails.leadId))
      .where(and(eq(outreachEmails.mailboxId, mailbox.id), eq(outreachEmails.status, "sent"), gte(outreachEmails.sentAt, since)));
    const { bouncePausePercent } = await channelRules("email");
    const verdict = bounceRateVerdict(counts ?? { sent: 0, bounced: 0 }, bouncePausePercent);
    if (!verdict.pause) return false;

    const message = bouncePauseMessage(counts!, verdict.percent, bouncePausePercent);
    const [paused] = await db.update(mailboxes)
      .set({ status: "disabled", lastError: message, updatedAt: now })
      .where(and(inOrg(mailboxes), eq(mailboxes.id, mailbox.id), eq(mailboxes.status, "connected")))
      .returning({ id: mailboxes.id });
    if (!paused) return false;
    console.warn(`[outreach/mailboxHealth] ${mailbox.emailAddress}: ${message}`);
    await alertAdmins({
      subject: `${mailbox.emailAddress} was paused: too many bounces`,
      intro: `AgentSDR paused ${mailbox.emailAddress} because ${counts!.bounced} of the ${counts!.sent} people it emailed in the last days bounced (${verdict.percent.toFixed(1)}%). Sending on to addresses that bounce hurts the domain's reputation, so its emails wait until someone resumes it. Check the lead lists for bad or guessed addresses first.`,
      action: "Open the mailboxes and use Resume",
      mailboxAddress: mailbox.emailAddress,
    });
    return true;
  } catch (error) {
    console.error(`[outreach/mailboxHealth] bounce check for ${mailboxAddress} failed:`, error);
    return false;
  }
}

async function alertMailboxFailed(emailAddress: string, lastMessage: string): Promise<void> {
  await alertAdmins({
    subject: `${emailAddress} stopped sending`,
    intro: `Google refused to let ${emailAddress} send several times in a row, so AgentSDR stopped sending from it. Its campaign emails wait until it is fixed. Usually its domain-wide delegation was removed, the user was suspended, or Gmail was turned off for them. Last error: ${lastMessage}`,
    action: "Open the mailboxes and use Test connection once it is fixed",
    mailboxAddress: emailAddress,
  });
}

/** Emails the organization's owners and admins. Never fails the caller: a lost alert is logged, the mailbox row still says why. */
async function alertAdmins(input: { subject: string; intro: string; action: string; mailboxAddress: string }): Promise<void> {
  try {
    const recipients = mailboxAlertRecipients(await listOrgMembers());
    if (!recipients.length) {
      console.warn(`[outreach/mailboxHealth] ${input.mailboxAddress}: no owner or admin with an email to tell`);
      return;
    }
    const url = `${publicAppUrl() ?? ""}/settings/email-accounts`;
    for (const to of recipients) {
      await sendAuthEmail(authEmail({
        to,
        subject: input.subject,
        intro: input.intro,
        action: input.action,
        url,
        outro: "You receive this because you are an owner or admin of the organization.",
      })).catch((error) => console.error(`[outreach/mailboxHealth] alert to ${to} failed:`, error));
    }
  } catch (error) {
    console.error(`[outreach/mailboxHealth] alert for ${input.mailboxAddress} failed:`, error);
  }
}
