/**
 * What a failed Gmail send means for the lead. Pure (no Gmail, no database) so
 * the rules are tested on their own.
 *
 * The unique (lead, step) row in outreach_emails is the claim that keeps a
 * step from going out twice, so a failure has to say whether Gmail may have
 * the message:
 *
 * - `not_sent`: it certainly never reached Gmail (the sign-in to Google failed,
 *   DNS failed, or Gmail answered with an error). Safe to try again; the lead
 *   fails after MAX_SEND_ATTEMPTS.
 * - `mailbox`: the mailbox cannot send at all (domain-wide delegation revoked,
 *   credentials refused). Not the lead's fault, so the attempt does not count;
 *   the mailbox rests instead.
 * - `quota`: Gmail refused because the mailbox is over a sending limit. Not the
 *   lead's fault, so the attempt does not count; the mailbox rests until the
 *   limit lifts (quotaRestUntil). Sending into a limit again and again is
 *   what gets a mailbox suspended.
 * - `uncertain`: the request may have reached Gmail (connection reset or timed
 *   out mid-send). Never re-sent blind: the reconciler (sendReconcile.ts) looks
 *   for it in the mailbox's Sent folder first.
 */

import { fromZonedTime, toZonedTime } from "date-fns-tz";

export const MAX_SEND_ATTEMPTS = 3;

/** How long a mailbox rests after Google refuses to let it send. */
export const MAILBOX_FAILURE_BACKOFF_MS = 30 * 60 * 1000;

/** How long a mailbox rests after a short-term rate limit (too many requests per second or minute). */
export const RATE_LIMIT_BACKOFF_MS = 15 * 60 * 1000;

export type SendPhase = "prepare" | "auth" | "send";

/** Thrown by sendEmail: which step failed, with the original error as its cause. */
export class EmailSendError extends Error {
  readonly phase: SendPhase;
  readonly original: unknown;

  constructor(phase: SendPhase, original: unknown) {
    super(errorMessage(original));
    this.name = "EmailSendError";
    this.phase = phase;
    this.original = original;
  }
}

export type SendFailureKind = "not_sent" | "mailbox" | "quota" | "uncertain";
/**
 * `limit` (quota only): `daily` for the mailbox's sending allowance (rolling
 * 24 hours at Google), `rate` for a short burst limit. `retryAt` is the time
 * Gmail named, when it named one.
 */
export type SendFailure = { kind: SendFailureKind; message: string; limit?: "daily" | "rate"; retryAt?: Date };

/** Network errors raised before a single byte of the request left this machine. */
const NEVER_CONNECTED = new Set(["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH"]);

/** Google's answers that mean this mailbox may not send (or sign in) at all. */
const MAILBOX_REFUSED = /unauthorized_client|invalid_grant|access_denied|delegation denied|mail service not enabled/i;

/** Gmail's answers that mean the mailbox's sending allowance is used up. */
const DAILY_LIMIT = /daily\s*(user\s*)?sending\s*quota|daily\s*limit|dailyLimitExceeded|sending limit exceeded|mail sending limit|quota exceeded|5\.4\.5/i;
/** Gmail's answers that mean "too many requests right now". */
const RATE_LIMIT = /rate\s*limit|rateLimitExceeded|too many requests/i;
/** "Retry after 2026-12-16T18:04:05.123Z", which Gmail adds to a sending-limit refusal. */
const RETRY_AFTER = /retry after (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/i;

function retryAfter(message: string): Date | undefined {
  const match = RETRY_AFTER.exec(message);
  if (!match) return undefined;
  const at = new Date(match[1]);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

/** A sending-limit refusal, or null. Only for an answer Gmail gave (401/403/429). */
function quotaFailure(status: number | null, message: string): SendFailure | null {
  if (status !== 403 && status !== 429) return null;
  const at = retryAfter(message);
  if (DAILY_LIMIT.test(message)) return { kind: "quota", message, limit: "daily", retryAt: at };
  if (RATE_LIMIT.test(message) || status === 429 || /quota|limit/i.test(message)) {
    // Gmail answers a sending-limit breach as a 429 "User-rate limit exceeded.
    // Retry after <time>"; a far-off time means the daily allowance, not a burst.
    return { kind: "quota", message, limit: at ? "daily" : "rate", retryAt: at };
  }
  return null;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Every error in the cause chain (gaxios wraps the fetch error, which wraps the system error). */
function causeChain(err: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = err;
  while (current && typeof current === "object" && chain.length < 5 && !chain.includes(current)) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

function httpStatus(err: unknown): number | null {
  for (const e of causeChain(err)) {
    const candidate = e as { status?: unknown; response?: { status?: unknown } };
    const status = candidate.response?.status ?? candidate.status;
    if (typeof status === "number" && status >= 100 && status < 600) return status;
  }
  return null;
}

function neverConnected(err: unknown): boolean {
  for (const e of causeChain(err)) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && NEVER_CONNECTED.has(code)) return true;
  }
  return /\b(EAI_AGAIN|ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)\b/.test(errorMessage(err));
}

export function classifySendError(err: unknown): SendFailure {
  const message = errorMessage(err);
  if (!(err instanceof EmailSendError)) {
    // Not from sendEmail's phases: nothing says Gmail never saw it.
    return { kind: "uncertain", message };
  }
  if (err.phase === "prepare") return { kind: "not_sent", message };

  const original = err.original;
  const status = httpStatus(original);
  const refused = MAILBOX_REFUSED.test(message);

  if (err.phase === "auth") {
    // Signing in to Google happens before the send request, so nothing went out.
    if (refused || status === 401 || status === 403) return { kind: "mailbox", message };
    return { kind: "not_sent", message };
  }

  // The send request itself.
  if (status !== null) {
    // Gmail answered, so it decided: an error answer means it did not accept the message.
    const quota = quotaFailure(status, message);
    if (quota) return quota;
    if (status === 401 || status === 403 || refused) {
      return { kind: "mailbox", message };
    }
    return { kind: "not_sent", message };
  }
  if (neverConnected(original)) return { kind: "not_sent", message };
  return { kind: "uncertain", message };
}

/**
 * When a mailbox that hit a sending limit may try again.
 *
 * - Gmail named a time: that time (never in the past, never more than a day
 *   and a half away, in case it is garbled).
 * - The daily allowance, no time named: the start of the mailbox's next day in
 *   its own time zone, and at least 12 hours, because Google counts a rolling
 *   24 hours and a limit hit late in the evening is still in force at midnight.
 * - A short burst limit: RATE_LIMIT_BACKOFF_MS.
 */
export function quotaRestUntil(failure: SendFailure, now: Date, timezone: string): Date {
  const maxRest = 36 * 60 * 60 * 1000;
  if (failure.retryAt) {
    const at = failure.retryAt.getTime();
    return new Date(Math.min(Math.max(at, now.getTime() + 60_000), now.getTime() + maxRest));
  }
  if (failure.limit === "rate") return new Date(now.getTime() + RATE_LIMIT_BACKOFF_MS);
  return new Date(Math.max(startOfNextLocalDay(now, timezone).getTime(), now.getTime() + 12 * 60 * 60 * 1000));
}

function startOfNextLocalDay(now: Date, timezone: string): Date {
  try {
    const local = toZonedTime(now, timezone);
    const next = new Date(local.getFullYear(), local.getMonth(), local.getDate() + 1, 0, 0, 0, 0);
    return fromZonedTime(next, timezone);
  } catch {
    return new Date(now.getTime() + 24 * 60 * 60 * 1000);
  }
}
