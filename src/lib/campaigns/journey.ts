/**
 * A lead's journey across campaigns, and the map of how campaigns hand leads
 * to each other (docs/campaigns/transfers-plan.md, "Journey and map").
 *
 * Client-safe: no database imports. journey.server.ts reads the rows; the
 * shaping, labels and the chain-building are pure here, so the tests cover
 * them.
 */
import {
  CAMPAIGN_TRANSFER_CHANNEL_LABELS,
  type CampaignTransferChannel,
  type CampaignTransferCounts,
  type CampaignTransferOutcome,
  type CampaignTransferRunStatus,
} from "./transfers";

// ── Enrollment states ────────────────────────────────────────────────────────

/** How an enrollment reads on the page, whatever its channel's own status words. */
export type JourneyState = "waiting" | "active" | "finished" | "replied" | "bounced" | "stopped" | "failed";

export const JOURNEY_STATE_LABELS: Record<JourneyState, string> = {
  waiting: "Not started",
  active: "In progress",
  finished: "Finished",
  replied: "Replied",
  bounced: "Bounced",
  stopped: "Stopped",
  failed: "Failed",
};

/**
 * An email lead's state. `sequence_completed` is both "ran out" and "stopped
 * by hand"; only a lead whose current step is past the end ran out.
 */
export function emailJourneyState(sequenceStatus: string, currentStep: number, sequenceLength: number): JourneyState {
  switch (sequenceStatus) {
    case "pending":
      return "waiting";
    case "initial_sent":
    case "in_follow_up":
      return "active";
    case "reply_received":
      return "replied";
    case "bounced":
      return "bounced";
    case "sequence_completed":
      return sequenceLength > 0 && currentStep >= sequenceLength ? "finished" : "stopped";
    case "suppressed":
      return "stopped";
    default:
      return "failed";
  }
}

export function whatsappJourneyState(status: string): JourneyState {
  switch (status) {
    case "queued":
      return "waiting";
    case "in_sequence":
      return "active";
    case "completed":
      return "finished";
    case "replied":
      return "replied";
    case "stopped":
      return "stopped";
    default:
      return "failed";
  }
}

/** LinkedIn's statuses; CANCELLED is also what a lead moved on for not accepting becomes. */
export function linkedinJourneyState(status: string): JourneyState {
  switch (status) {
    case "PENDING":
      return "waiting";
    case "REQUEST_SENT":
    case "CONNECTED":
    case "ACCEPT_MESSAGE_SENT":
    case "FOLLOW_UP_1_SENT":
    case "FOLLOW_UP_2_SENT":
    case "FOLLOW_UP_3_SENT":
      return "active";
    case "COMPLETED":
      return "finished";
    case "REPLIED":
      return "replied";
    case "CANCELLED":
      return "stopped";
    default:
      return "failed";
  }
}

// ── A person's journey ───────────────────────────────────────────────────────

export type JourneyCampaignRef = {
  channel: CampaignTransferChannel;
  campaignId: string;
  /** Null when the campaign was deleted. */
  name: string | null;
};

export type JourneyEnrollment = JourneyCampaignRef & {
  /** The source enrollment id: outreach_leads.id, "Lead".id or whatsapp_campaign_leads.id. */
  leadId: string;
  state: JourneyState;
  /** A channel-specific detail, e.g. "Invitation sent" for a LinkedIn lead waiting on its invitation. */
  detail: string | null;
  enrolledAt: string | null;
  lastMessageAt: string | null;
};

export type JourneyTransfer = {
  sourceChannel: CampaignTransferChannel;
  sourceLeadId: string;
  outcome: CampaignTransferOutcome;
  to: JourneyCampaignRef;
  status: CampaignTransferRunStatus;
  reason: string | null;
  at: string;
};

/** One enrollment and, when it was handed on, what happened to the hand-off. */
export type JourneyStep = { enrollment: JourneyEnrollment; transfer: JourneyTransfer | null };

/** GET /api/campaigns/journey?personId= */
export type PersonJourneyResponse = { steps: JourneyStep[] };

function time(value: string | null): number {
  if (!value) return Number.POSITIVE_INFINITY;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

/**
 * The journey, oldest enrollment first, each with the hand-off that left it
 * (matched on the source enrollment; one at most, the ledger is unique on it).
 */
export function buildJourney(enrollments: JourneyEnrollment[], transfers: JourneyTransfer[]): JourneyStep[] {
  const byLead = new Map(transfers.map((transfer) => [`${transfer.sourceChannel}:${transfer.sourceLeadId}`, transfer]));
  return [...enrollments]
    .sort((a, b) => time(a.enrolledAt) - time(b.enrolledAt) || a.leadId.localeCompare(b.leadId))
    .map((enrollment) => ({ enrollment, transfer: byLead.get(`${enrollment.channel}:${enrollment.leadId}`) ?? null }));
}

export function campaignHref(ref: Pick<JourneyCampaignRef, "channel" | "campaignId">): string {
  const id = encodeURIComponent(ref.campaignId);
  if (ref.channel === "email") return `/outreach/campaigns/${id}`;
  if (ref.channel === "linkedin") return `/linkedin/campaigns/${id}`;
  return `/whatsapp/campaigns/${id}`;
}

export function campaignLabel(ref: JourneyCampaignRef): string {
  return ref.name ?? `Deleted ${CAMPAIGN_TRANSFER_CHANNEL_LABELS[ref.channel].toLowerCase()} campaign`;
}

// ── The campaign map ─────────────────────────────────────────────────────────

/** One rule, as the map reads it. */
export type CampaignMapRule = {
  id: string;
  from: JourneyCampaignRef;
  to: JourneyCampaignRef;
  outcome: CampaignTransferOutcome;
  delayHours: number;
  enabled: boolean;
  counts: CampaignTransferCounts;
};

/** GET /api/campaigns/map, and the /campaign-map page. */
export type CampaignMapResponse = { rules: CampaignMapRule[] };

export type CampaignMapEdge = Omit<CampaignMapRule, "from" | "to"> & {
  to: CampaignMapNode;
  /** The target is already drawn higher up this chain (a loop back): its own hand-offs are not repeated. */
  loop: boolean;
};

export type CampaignMapNode = JourneyCampaignRef & { edges: CampaignMapEdge[] };

function key(ref: Pick<JourneyCampaignRef, "channel" | "campaignId">): string {
  return `${ref.channel}:${ref.campaignId}`;
}

const OUTCOME_ORDER: Record<CampaignTransferOutcome, number> = { finished: 0, bounced: 1, not_accepted: 2 };

/**
 * The rules as chains, one tree per starting campaign. A chain starts at a
 * campaign no rule moves leads into; a loop (A → B → A) with no such start is
 * drawn from its first campaign by name. Each campaign's hand-offs are drawn
 * once per chain: a second visit is marked as a loop instead of repeating.
 */
export function buildCampaignChains(rules: CampaignMapRule[]): CampaignMapNode[] {
  const out = new Map<string, CampaignMapRule[]>();
  const refs = new Map<string, JourneyCampaignRef>();
  const targeted = new Set<string>();
  for (const rule of rules) {
    out.set(key(rule.from), [...(out.get(key(rule.from)) ?? []), rule]);
    refs.set(key(rule.from), rule.from);
    if (!refs.has(key(rule.to))) refs.set(key(rule.to), rule.to);
    targeted.add(key(rule.to));
  }
  for (const list of out.values()) list.sort((a, b) => OUTCOME_ORDER[a.outcome] - OUTCOME_ORDER[b.outcome]);

  const byName = (a: string, b: string) => campaignLabel(refs.get(a)!).localeCompare(campaignLabel(refs.get(b)!)) || a.localeCompare(b);
  const drawn = new Set<string>();

  function node(at: string, path: Set<string>): CampaignMapNode {
    drawn.add(at);
    const nextPath = new Set(path).add(at);
    const edges = (out.get(at) ?? []).map((rule): CampaignMapEdge => {
      const target = key(rule.to);
      const loop = nextPath.has(target);
      return {
        id: rule.id,
        outcome: rule.outcome,
        delayHours: rule.delayHours,
        enabled: rule.enabled,
        counts: rule.counts,
        loop,
        to: loop ? { ...refs.get(target)!, edges: [] } : node(target, nextPath),
      };
    });
    return { ...refs.get(at)!, edges };
  }

  const chains: CampaignMapNode[] = [];
  for (const start of [...out.keys()].filter((k) => !targeted.has(k)).sort(byName)) chains.push(node(start, new Set()));
  // Loops nobody enters from outside.
  for (const start of [...out.keys()].sort(byName)) if (!drawn.has(start)) chains.push(node(start, new Set()));
  return chains;
}
