/**
 * Campaign transfers: when a lead reaches the end of a campaign without
 * answering, move them to another campaign, on any channel. Design:
 * docs/campaigns/transfers-plan.md. Tables: src/lib/campaigns/schema.ts.
 *
 * Client-safe: no database imports. The engine reads, claims and enrolls;
 * every decision it makes is a pure function here, so the tests cover it.
 */

export const CAMPAIGN_TRANSFER_CHANNELS = ["email", "linkedin", "whatsapp"] as const;
export type CampaignTransferChannel = (typeof CAMPAIGN_TRANSFER_CHANNELS)[number];

export const CAMPAIGN_TRANSFER_CHANNEL_LABELS: Record<CampaignTransferChannel, string> = {
  email: "Email",
  linkedin: "LinkedIn",
  whatsapp: "WhatsApp",
};

export const CAMPAIGN_TRANSFER_RUN_STATUSES = ["pending", "transferred", "skipped", "failed"] as const;
export type CampaignTransferRunStatus = (typeof CAMPAIGN_TRANSFER_RUN_STATUSES)[number];

/** Time given to the lead to answer the last message before they are moved on. */
export const DEFAULT_TRANSFER_DELAY_HOURS = 72;
/** 90 days. */
export const MAX_TRANSFER_DELAY_HOURS = 2160;

/** A failed enrollment is tried this many times, then left failed. */
export const MAX_TRANSFER_ATTEMPTS = 3;
/** Back-off after a failed enrollment. */
export const TRANSFER_RETRY_MS = 60 * 60 * 1000;
/** A `pending` claim younger than this is a transfer in flight, not a crash. */
export const IN_FLIGHT_TRANSFER_MS = 10 * 60 * 1000;
/** Enrollments looked at per rule per run. */
export const TRANSFER_BATCH_SIZE = 100;

export function isCampaignTransferChannel(value: unknown): value is CampaignTransferChannel {
  return typeof value === "string" && (CAMPAIGN_TRANSFER_CHANNELS as readonly string[]).includes(value);
}

/** What a person saves on a campaign: where its finished leads go, and when. */
export type CampaignTransferInput = {
  targetChannel: CampaignTransferChannel;
  targetCampaignId: string;
  delayHours: number;
  enabled: boolean;
};

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Validates the body of a save. The source campaign comes from the URL, so a
 * rule that points back at its own campaign is refused here too.
 */
export function parseCampaignTransferInput(
  body: unknown,
  source: { channel: CampaignTransferChannel; campaignId: string },
): ParseResult<CampaignTransferInput> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Expected an object" };
  const input = body as Record<string, unknown>;

  if (!isCampaignTransferChannel(input.targetChannel)) {
    return { ok: false, error: "targetChannel must be email, linkedin or whatsapp" };
  }
  const targetCampaignId = typeof input.targetCampaignId === "string" ? input.targetCampaignId.trim() : "";
  if (!targetCampaignId || targetCampaignId.length > 64) return { ok: false, error: "targetCampaignId is required" };
  if (input.targetChannel === source.channel && targetCampaignId === source.campaignId) {
    return { ok: false, error: "A campaign cannot move its leads into itself" };
  }

  let delayHours = DEFAULT_TRANSFER_DELAY_HOURS;
  if (input.delayHours !== undefined) {
    if (typeof input.delayHours !== "number" || !Number.isInteger(input.delayHours)) {
      return { ok: false, error: "delayHours must be a whole number of hours" };
    }
    if (input.delayHours < 0 || input.delayHours > MAX_TRANSFER_DELAY_HOURS) {
      return { ok: false, error: `delayHours must be between 0 and ${MAX_TRANSFER_DELAY_HOURS}` };
    }
    delayHours = input.delayHours;
  }

  let enabled = true;
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== "boolean") return { ok: false, error: "enabled must be true or false" };
    enabled = input.enabled;
  }

  return { ok: true, value: { targetChannel: input.targetChannel, targetCampaignId, delayHours, enabled } };
}

/** When a lead whose last message went out at `finishedAt` is due to move. */
export function transferDueAt(finishedAt: Date, delayHours: number): Date {
  return new Date(finishedAt.getTime() + Math.max(0, delayHours) * 3_600_000);
}

/**
 * When a LinkedIn lead's last message went out: the latest of the acceptance
 * message and the follow-ups. Null when none went out (an invitation alone
 * never completes a LinkedIn lead).
 */
export function linkedinFinishedAt(lead: {
  acceptMessageSentAt: Date | null;
  followUp1SentAt: Date | null;
  followUp2SentAt: Date | null;
  followUp3SentAt: Date | null;
}): Date | null {
  const times = [lead.acceptMessageSentAt, lead.followUp1SentAt, lead.followUp2SentAt, lead.followUp3SentAt]
    .filter((value): value is Date => value instanceof Date && !Number.isNaN(value.getTime()))
    .map((value) => value.getTime());
  return times.length ? new Date(Math.max(...times)) : null;
}

/**
 * An email lead ran out of steps on its own, as opposed to being stopped or
 * removed by hand: both set `sequence_completed`, but only a send moves
 * `current_step` on, and the last send moves it past the end.
 */
export function emailSequenceRanOut(lead: { sequenceStatus: string; currentStep: number }, sequenceLength: number): boolean {
  return lead.sequenceStatus === "sequence_completed" && sequenceLength > 0 && lead.currentStep >= sequenceLength;
}

/** What the person on the source enrollment looks like when it is their turn. */
export type TransferCandidate = {
  /** When their last message of the source campaign went out; null when unknown. */
  finishedAt: Date | null;
  /** When they were enrolled in the source campaign. */
  enrolledAt: Date | null;
  /** The latest inbound message from them on any channel, from their CRM record(s). */
  lastInboundAt: Date | null;
  doNotContact: boolean;
  email: string | null;
  linkedinUrl: string | null;
  phone: string | null;
};

export type TransferRule = {
  targetChannel: CampaignTransferChannel;
  delayHours: number;
  appliesFrom: Date;
};

export type TransferDecision =
  | { action: "wait"; until: Date | null }
  | { action: "skip"; reason: string }
  | { action: "enroll" };

/** Why a person cannot be reached on a channel, or null when they can. */
export function missingAddressReason(
  channel: CampaignTransferChannel,
  person: Pick<TransferCandidate, "email" | "linkedinUrl" | "phone">,
): string | null {
  if (channel === "email") return person.email?.trim() ? null : "No email address";
  if (channel === "linkedin") return person.linkedinUrl?.trim() ? null : "No LinkedIn profile";
  return person.phone?.trim() ? null : "No phone number";
}

/**
 * Whether a finished enrollment moves now, later, or never. `wait` writes
 * nothing (the engine looks again next run); `skip` is final.
 */
export function decideTransfer(rule: TransferRule, candidate: TransferCandidate, now: Date): TransferDecision {
  if (!candidate.finishedAt) return { action: "skip", reason: "No message was sent in this campaign" };
  if (candidate.finishedAt.getTime() < rule.appliesFrom.getTime()) {
    return { action: "skip", reason: "Finished before the transfer was set up" };
  }
  const dueAt = transferDueAt(candidate.finishedAt, rule.delayHours);
  if (now.getTime() < dueAt.getTime()) return { action: "wait", until: dueAt };

  if (candidate.doNotContact) return { action: "skip", reason: "Do Not Contact" };
  const since = candidate.enrolledAt ?? candidate.finishedAt;
  if (candidate.lastInboundAt && candidate.lastInboundAt.getTime() >= since.getTime()) {
    return { action: "skip", reason: "They replied" };
  }
  const missing = missingAddressReason(rule.targetChannel, candidate);
  if (missing) return { action: "skip", reason: missing };
  return { action: "enroll" };
}

/** When a failed enrollment is tried again, or null when it has had its attempts. */
export function nextTransferAttemptAt(attempts: number, now: Date): Date | null {
  if (attempts >= MAX_TRANSFER_ATTEMPTS) return null;
  return new Date(now.getTime() + TRANSFER_RETRY_MS * Math.max(1, attempts));
}

// ── API contract (src/app/api/campaigns/transfers) ───────────────────────────

/** The campaign a rule hangs off: from the query string, `?channel=&campaignId=`. */
export type TransferSource = { channel: CampaignTransferChannel; campaignId: string };

export function parseTransferSource(params: { get(name: string): string | null }): ParseResult<TransferSource> {
  const channel = params.get("channel");
  if (!isCampaignTransferChannel(channel)) return { ok: false, error: "channel must be email, linkedin or whatsapp" };
  const campaignId = params.get("campaignId")?.trim() ?? "";
  if (!campaignId || campaignId.length > 64) return { ok: false, error: "campaignId is required" };
  return { ok: true, value: { channel, campaignId } };
}

export type CampaignTransferView = {
  id: string;
  targetChannel: CampaignTransferChannel;
  targetCampaignId: string;
  /** Null when the target campaign was deleted or archived: the rule then moves nobody. */
  targetCampaignName: string | null;
  delayHours: number;
  enabled: boolean;
  appliesFrom: string;
  updatedAt: string;
};

export type CampaignTransferCounts = Record<CampaignTransferRunStatus, number>;

/** GET and PUT /api/campaigns/transfers. */
export type CampaignTransferResponse = {
  transfer: CampaignTransferView | null;
  counts: CampaignTransferCounts;
};

export type TransferTargetCampaign = { id: string; name: string };

/** GET /api/campaigns/transfers/targets: every campaign a rule may point at, per channel. */
export type CampaignTransferTargetsResponse = Record<CampaignTransferChannel, TransferTargetCampaign[]>;

export const EMPTY_TRANSFER_COUNTS: CampaignTransferCounts = { pending: 0, transferred: 0, skipped: 0, failed: 0 };

// ── UI helpers (src/components/campaigns/CampaignTransferCard.tsx) ───────────

/** The waits the card offers, in hours. A rule saved through the API with another value still shows. */
export const TRANSFER_DELAY_CHOICES = [0, 24, 48, 72, 120, 168, 336, 720] as const;

export function transferDelayLabel(hours: number): string {
  if (hours <= 0) return "Right away";
  if (hours % 24 === 0) return hours === 24 ? "1 day" : `${hours / 24} days`;
  return hours === 1 ? "1 hour" : `${hours} hours`;
}

/** The picker's value for a target campaign: one select across three channels. */
export function transferTargetKey(channel: CampaignTransferChannel, campaignId: string): string {
  return `${channel}:${campaignId}`;
}

export function parseTransferTargetKey(key: string): { channel: CampaignTransferChannel; campaignId: string } | null {
  const at = key.indexOf(":");
  if (at < 0) return null;
  const channel = key.slice(0, at);
  const campaignId = key.slice(at + 1);
  return isCampaignTransferChannel(channel) && campaignId ? { channel, campaignId } : null;
}
