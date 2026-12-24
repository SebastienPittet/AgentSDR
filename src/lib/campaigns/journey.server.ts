import "server-only";

/**
 * Reads for the journey card on a lead's record and for the campaign map
 * (src/lib/campaigns/journey.ts shapes them). Called inside the
 * organization's scope by /api/campaigns/journey and the /campaign-map page.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { campaigns as linkedinCampaigns, leads as linkedinLeads } from "@/lib/linkedin/schema";
import { outreachCampaigns, outreachEmails, outreachLeads } from "@/lib/outreach/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { whatsappCampaignLeads, whatsappCampaigns } from "@/lib/whatsapp/schema";
import { campaignTransferRuns, campaignTransfers } from "./schema";
import {
  buildJourney,
  emailJourneyState,
  linkedinJourneyState,
  whatsappJourneyState,
  type CampaignMapResponse,
  type JourneyCampaignRef,
  type JourneyEnrollment,
  type JourneyTransfer,
  type PersonJourneyResponse,
} from "./journey";
import { EMPTY_TRANSFER_COUNTS, type CampaignTransferChannel, type CampaignTransferRunStatus } from "./transfers";

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** The names of the campaigns referenced, by "channel:id"; a missing key means deleted (or archived, for WhatsApp). */
async function campaignNames(refs: { channel: CampaignTransferChannel; campaignId: string }[]): Promise<Map<string, string>> {
  const ids = (channel: CampaignTransferChannel) => [...new Set(refs.filter((r) => r.channel === channel).map((r) => r.campaignId))];
  const [email, linkedin, whatsapp] = [ids("email"), ids("linkedin"), ids("whatsapp")];
  const [emailRows, linkedinRows, whatsappRows] = await Promise.all([
    email.length
      ? db.select({ id: outreachCampaigns.id, name: outreachCampaigns.name }).from(outreachCampaigns)
          .where(and(inOrg(outreachCampaigns), inArray(sql`${outreachCampaigns.id}::text`, email)))
      : [],
    linkedin.length
      ? db.select({ id: linkedinCampaigns.id, name: linkedinCampaigns.name }).from(linkedinCampaigns)
          .where(and(inOrg(linkedinCampaigns), inArray(linkedinCampaigns.id, linkedin)))
      : [],
    whatsapp.length
      ? db.select({ id: whatsappCampaigns.id, name: whatsappCampaigns.name }).from(whatsappCampaigns)
          .where(and(inOrg(whatsappCampaigns), inArray(sql`${whatsappCampaigns.id}::text`, whatsapp), sql`${whatsappCampaigns.archivedAt} is null`))
      : [],
  ]);
  const names = new Map<string, string>();
  for (const row of emailRows) names.set(`email:${row.id}`, row.name);
  for (const row of linkedinRows) names.set(`linkedin:${row.id}`, row.name);
  for (const row of whatsappRows) names.set(`whatsapp:${row.id}`, row.name);
  return names;
}

function ref(names: Map<string, string>, channel: CampaignTransferChannel, campaignId: string): JourneyCampaignRef {
  return { channel, campaignId, name: names.get(`${channel}:${campaignId}`) ?? null };
}

/** Every campaign the person was enrolled in, on every channel, and every hand-off between them. */
export async function getPersonJourney(personId: string): Promise<PersonJourneyResponse> {
  const lastEmailAt = sql<Date | null>`(select max(${outreachEmails.sentAt}) from ${outreachEmails} where ${outreachEmails.leadId} = ${outreachLeads.id} and ${outreachEmails.status} = 'sent')`;
  const lastLinkedinAt = sql<Date | null>`greatest(${linkedinLeads.requestSentAt}, ${linkedinLeads.acceptMessageSentAt}, ${linkedinLeads.followUp1SentAt}, ${linkedinLeads.followUp2SentAt}, ${linkedinLeads.followUp3SentAt})`;

  const [emailRows, whatsappRows, linkedinRows, runRows] = await Promise.all([
    db.select({
      leadId: outreachLeads.id,
      campaignId: outreachCampaigns.id,
      name: outreachCampaigns.name,
      steps: sql<number>`jsonb_array_length(${outreachCampaigns.sequence})`,
      status: outreachLeads.sequenceStatus,
      currentStep: outreachLeads.currentStep,
      enrolledAt: outreachLeads.createdAt,
      lastMessageAt: lastEmailAt,
    })
      .from(outreachLeads)
      .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
      .where(and(inOrg(outreachCampaigns), eq(outreachLeads.personId, personId))),
    db.select({
      leadId: whatsappCampaignLeads.id,
      campaignId: whatsappCampaigns.id,
      name: whatsappCampaigns.name,
      status: whatsappCampaignLeads.status,
      enrolledAt: whatsappCampaignLeads.createdAt,
      lastMessageAt: whatsappCampaignLeads.lastSentAt,
    })
      .from(whatsappCampaignLeads)
      .innerJoin(whatsappCampaigns, eq(whatsappCampaigns.id, whatsappCampaignLeads.campaignId))
      .where(and(inOrg(whatsappCampaigns), eq(whatsappCampaignLeads.personId, personId))),
    db.select({
      leadId: linkedinLeads.id,
      campaignId: linkedinCampaigns.id,
      name: linkedinCampaigns.name,
      status: linkedinLeads.status,
      enrolledAt: linkedinLeads.createdAt,
      lastMessageAt: lastLinkedinAt,
    })
      .from(linkedinLeads)
      .innerJoin(linkedinCampaigns, eq(linkedinCampaigns.id, linkedinLeads.campaignId))
      .where(and(inOrg(linkedinLeads), inOrg(linkedinCampaigns), eq(linkedinLeads.personId, personId))),
    db.select({
      sourceChannel: campaignTransferRuns.sourceChannel,
      sourceLeadId: campaignTransferRuns.sourceLeadId,
      targetChannel: campaignTransferRuns.targetChannel,
      targetCampaignId: campaignTransferRuns.targetCampaignId,
      status: campaignTransferRuns.status,
      reason: campaignTransferRuns.reason,
      updatedAt: campaignTransferRuns.updatedAt,
      outcome: campaignTransfers.outcome,
    })
      .from(campaignTransferRuns)
      .innerJoin(campaignTransfers, eq(campaignTransfers.id, campaignTransferRuns.transferId))
      .where(and(inOrg(campaignTransferRuns), eq(campaignTransferRuns.personId, personId))),
  ]);

  const enrollments: JourneyEnrollment[] = [
    ...emailRows.map((row) => ({
      channel: "email" as const,
      campaignId: row.campaignId,
      name: row.name,
      leadId: row.leadId,
      state: emailJourneyState(row.status, row.currentStep, Number(row.steps)),
      detail: null,
      enrolledAt: iso(row.enrolledAt),
      lastMessageAt: iso(row.lastMessageAt),
    })),
    ...whatsappRows.map((row) => ({
      channel: "whatsapp" as const,
      campaignId: row.campaignId,
      name: row.name,
      leadId: row.leadId,
      state: whatsappJourneyState(row.status),
      detail: null,
      enrolledAt: iso(row.enrolledAt),
      lastMessageAt: iso(row.lastMessageAt),
    })),
    ...linkedinRows.map((row) => ({
      channel: "linkedin" as const,
      campaignId: row.campaignId,
      name: row.name,
      leadId: row.leadId,
      state: linkedinJourneyState(row.status),
      detail: row.status === "REQUEST_SENT" ? "Invitation sent, not accepted yet" : null,
      enrolledAt: iso(row.enrolledAt),
      lastMessageAt: iso(row.lastMessageAt),
    })),
  ];

  const names = await campaignNames(runRows.map((row) => ({ channel: row.targetChannel, campaignId: row.targetCampaignId })));
  const transfers: JourneyTransfer[] = runRows.map((row) => ({
    sourceChannel: row.sourceChannel,
    sourceLeadId: row.sourceLeadId,
    outcome: row.outcome,
    to: ref(names, row.targetChannel, row.targetCampaignId),
    status: row.status,
    reason: row.reason,
    at: iso(row.updatedAt) ?? new Date(0).toISOString(),
  }));

  return { steps: buildJourney(enrollments, transfers) };
}

/** Every transfer rule of the organization, with both ends named and its ledger counted. */
export async function getCampaignMap(): Promise<CampaignMapResponse> {
  const [rules, countRows] = await Promise.all([
    db.select().from(campaignTransfers).where(inOrg(campaignTransfers)),
    db.select({ transferId: campaignTransferRuns.transferId, status: campaignTransferRuns.status, count: sql<number>`count(*)::int` })
      .from(campaignTransferRuns)
      .where(inOrg(campaignTransferRuns))
      .groupBy(campaignTransferRuns.transferId, campaignTransferRuns.status),
  ]);
  const names = await campaignNames(rules.flatMap((rule) => [
    { channel: rule.sourceChannel, campaignId: rule.sourceCampaignId },
    { channel: rule.targetChannel, campaignId: rule.targetCampaignId },
  ]));
  const counts = new Map<string, Record<CampaignTransferRunStatus, number>>();
  for (const row of countRows) {
    const current = counts.get(row.transferId) ?? { ...EMPTY_TRANSFER_COUNTS };
    current[row.status] = Number(row.count);
    counts.set(row.transferId, current);
  }
  return {
    rules: rules
      // A rule whose source campaign is gone moves nobody and has nowhere to be drawn from.
      .filter((rule) => names.has(`${rule.sourceChannel}:${rule.sourceCampaignId}`))
      .map((rule) => ({
        id: rule.id,
        from: ref(names, rule.sourceChannel, rule.sourceCampaignId),
        to: ref(names, rule.targetChannel, rule.targetCampaignId),
        outcome: rule.outcome,
        delayHours: rule.delayHours,
        enabled: rule.enabled,
        counts: counts.get(rule.id) ?? { ...EMPTY_TRANSFER_COUNTS },
      })),
  };
}
