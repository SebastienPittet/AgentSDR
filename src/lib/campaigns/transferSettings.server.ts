import "server-only";

/**
 * Reading and saving a campaign's transfer rules: "When a lead finishes (or
 * bounces, or never accepts the invitation), move them to <campaign> after
 * <n> hours", one rule per outcome. The routes under
 * src/app/api/campaigns/transfers call these inside the organization's
 * scope. The job that acts on the rules is transfers.server.ts.
 */
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { campaigns as linkedinCampaigns } from "@/lib/linkedin/schema";
import { outreachCampaigns } from "@/lib/outreach/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { whatsappCampaigns } from "@/lib/whatsapp/schema";
import { campaignTransferRuns, campaignTransfers } from "./schema";
import { loadTransferTarget } from "./transfers.server";
import {
  EMPTY_TRANSFER_COUNTS,
  type CampaignTransferInput,
  type CampaignTransferResponse,
  type CampaignTransferRunStatus,
  type CampaignTransferTargetsResponse,
  type TransferSource,
} from "./transfers";

/** A refusal the route answers with its status and message. */
export class CampaignTransferError extends Error {
  constructor(readonly status: 400 | 404, message: string) {
    super(message);
    this.name = "CampaignTransferError";
  }
}

async function requireSource(source: TransferSource): Promise<void> {
  if (!(await loadTransferTarget(source.channel, source.campaignId))) throw new CampaignTransferError(404, "Campaign not found");
}

async function findRule(source: TransferSource) {
  const [row] = await db.select().from(campaignTransfers).where(and(
    inOrg(campaignTransfers),
    eq(campaignTransfers.sourceChannel, source.channel),
    eq(campaignTransfers.sourceCampaignId, source.campaignId),
    eq(campaignTransfers.outcome, source.outcome),
  )).limit(1);
  return row ?? null;
}

/** The campaign's rule, or null, and how many leads it moved, skipped, failed or holds. 404 for a campaign that is not this organization's. */
export async function getCampaignTransfer(source: TransferSource): Promise<CampaignTransferResponse> {
  await requireSource(source);
  const rule = await findRule(source);
  if (!rule) return { transfer: null, counts: { ...EMPTY_TRANSFER_COUNTS } };

  const [target, countRows] = await Promise.all([
    loadTransferTarget(rule.targetChannel, rule.targetCampaignId),
    db.select({ status: campaignTransferRuns.status, count: sql<number>`count(*)::int` })
      .from(campaignTransferRuns)
      .where(and(inOrg(campaignTransferRuns), eq(campaignTransferRuns.transferId, rule.id)))
      .groupBy(campaignTransferRuns.status),
  ]);
  const counts = { ...EMPTY_TRANSFER_COUNTS };
  for (const row of countRows) counts[row.status as CampaignTransferRunStatus] = Number(row.count);

  return {
    transfer: {
      id: rule.id,
      targetChannel: rule.targetChannel,
      targetCampaignId: rule.targetCampaignId,
      targetCampaignName: target?.name ?? null,
      delayHours: rule.delayHours,
      enabled: rule.enabled,
      appliesFrom: rule.appliesFrom.toISOString(),
      updatedAt: rule.updatedAt.toISOString(),
    },
    counts,
  };
}

/**
 * Saves the campaign's rule, replacing any earlier one. The leads it moves
 * are those finishing from the first save on (`applies_from` is kept when
 * the rule is changed), so turning it on never sweeps up old leads.
 */
export async function saveCampaignTransfer(source: TransferSource, input: CampaignTransferInput, actorName: string): Promise<CampaignTransferResponse> {
  await requireSource(source);
  if (!(await loadTransferTarget(input.targetChannel, input.targetCampaignId))) {
    throw new CampaignTransferError(400, "The campaign to move leads to was not found");
  }
  const now = new Date();
  await db
    .insert(campaignTransfers)
    .values({
      organizationId: currentOrganizationId(),
      sourceChannel: source.channel,
      sourceCampaignId: source.campaignId,
      outcome: source.outcome,
      targetChannel: input.targetChannel,
      targetCampaignId: input.targetCampaignId,
      delayHours: input.delayHours,
      enabled: input.enabled,
      appliesFrom: now,
      createdBy: actorName,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [campaignTransfers.organizationId, campaignTransfers.sourceChannel, campaignTransfers.sourceCampaignId, campaignTransfers.outcome],
      set: {
        targetChannel: input.targetChannel,
        targetCampaignId: input.targetCampaignId,
        delayHours: input.delayHours,
        enabled: input.enabled,
        updatedAt: now,
      },
    });
  return getCampaignTransfer(source);
}

/** Removes the campaign's rule for that outcome, and its history. Leads already moved stay where they are. */
export async function deleteCampaignTransfer(source: TransferSource): Promise<void> {
  await requireSource(source);
  await db.delete(campaignTransfers).where(and(
    inOrg(campaignTransfers),
    eq(campaignTransfers.sourceChannel, source.channel),
    eq(campaignTransfers.sourceCampaignId, source.campaignId),
    eq(campaignTransfers.outcome, source.outcome),
  ));
}

/** Every campaign of the organization a rule may point at (archived WhatsApp campaigns left out). */
export async function listTransferTargets(): Promise<CampaignTransferTargetsResponse> {
  const [email, linkedin, whatsapp] = await Promise.all([
    db.select({ id: outreachCampaigns.id, name: outreachCampaigns.name }).from(outreachCampaigns)
      .where(inOrg(outreachCampaigns)).orderBy(asc(outreachCampaigns.name)),
    db.select({ id: linkedinCampaigns.id, name: linkedinCampaigns.name }).from(linkedinCampaigns)
      .where(inOrg(linkedinCampaigns)).orderBy(asc(linkedinCampaigns.name)),
    db.select({ id: whatsappCampaigns.id, name: whatsappCampaigns.name }).from(whatsappCampaigns)
      .where(and(inOrg(whatsappCampaigns), isNull(whatsappCampaigns.archivedAt))).orderBy(asc(whatsappCampaigns.name)),
  ]);
  return { email, linkedin, whatsapp };
}
