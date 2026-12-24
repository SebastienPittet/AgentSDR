/**
 * When a mailbox that Google keeps refusing stops being treated as connected.
 * Pure: the server half is mailboxHealth.server.ts.
 *
 * A single refusal (`mailbox` in sendErrors.ts: delegation revoked, the user
 * suspended, Gmail turned off) only rests the mailbox for
 * MAILBOX_FAILURE_BACKOFF_MS, since Google sometimes refuses for a moment.
 * MAILBOX_REFUSALS_BEFORE_FAILED in a row mean it will not fix itself: the
 * mailbox is marked Failed, so nothing is queued on it and it stops trying,
 * and the organization's owners and admins are told once. A send that goes
 * through, or a passing connection test, starts the count again.
 *
 * Bounces (bounceRateVerdict): a mailbox whose emails bounce past the
 * organization's bouncePausePercent Sending rule, over BOUNCE_WINDOW_DAYS and
 * at least MIN_SENT_FOR_BOUNCE_RATE emails, is paused (status `disabled`)
 * until someone resumes it, and the owners and admins are told once.
 */

export const MAILBOX_REFUSALS_BEFORE_FAILED = 3;

/** What one more refusal does, given the count it brings the mailbox to. */
export function refusalVerdict(refusalsInARow: number): "rest" | "mark_failed" {
  return refusalsInARow >= MAILBOX_REFUSALS_BEFORE_FAILED ? "mark_failed" : "rest";
}

/** The message stored on the mailbox and shown in its row. */
export function failedMailboxError(refusalsInARow: number, lastMessage: string): string {
  return `Google refused this mailbox ${refusalsInARow} times in a row, so it stopped sending. Fix its access in Google Workspace, then use Test connection. Last error: ${lastMessage}`;
}

export type MailboxAlertMember = { email: string | null; role: string | null };

/** Owners and admins with an email, each once. */
export function mailboxAlertRecipients(members: readonly MailboxAlertMember[]): string[] {
  const seen = new Set<string>();
  const emails: string[] = [];
  for (const member of members) {
    const roles = (member.role ?? "").split(",").map((role) => role.trim());
    if (!roles.includes("owner") && !roles.includes("admin")) continue;
    const email = member.email?.trim();
    if (!email || seen.has(email.toLowerCase())) continue;
    seen.add(email.toLowerCase());
    emails.push(email);
  }
  return emails;
}

/** Bounces are counted over this many days, never before the mailbox was last connected or resumed. */
export const BOUNCE_WINDOW_DAYS = 7;
/** Below this many emails sent in the window, a few bounces say nothing yet. */
export const MIN_SENT_FOR_BOUNCE_RATE = 20;

/** Whether a mailbox's bounces over the window pass the organization's limit (the bouncePausePercent Sending rule). */
export function bounceRateVerdict(counts: { sent: number; bounced: number }, pausePercent: number): { pause: boolean; percent: number } {
  const percent = counts.sent > 0 ? (counts.bounced / counts.sent) * 100 : 0;
  return { pause: counts.sent >= MIN_SENT_FOR_BOUNCE_RATE && percent >= pausePercent, percent };
}

/** The message stored on a paused mailbox and shown in its row. */
export function bouncePauseMessage(counts: { sent: number; bounced: number }, percent: number, pausePercent: number): string {
  return `Paused: ${counts.bounced} of ${counts.sent} emails bounced in the last ${BOUNCE_WINDOW_DAYS} days (${percent.toFixed(1)}%, the limit is ${pausePercent}%). Check the lead lists for bad addresses, then use Resume.`;
}

/** Where the bounce window starts: 7 days back, or when the mailbox was last connected or resumed if later. */
export function bounceWindowStart(now: Date, lastTestedAt: Date | null): Date {
  const weekAgo = new Date(now.getTime() - BOUNCE_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  return lastTestedAt && lastTestedAt > weekAgo ? lastTestedAt : weekAgo;
}
