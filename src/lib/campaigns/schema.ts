/**
 * Campaign transfers (docs/campaigns/transfers-plan.md): where a campaign's
 * finished leads go next, and the ledger of each lead moved.
 * scripts/create-campaign-transfers.ts. Rules: src/lib/campaigns/transfers.ts.
 */
import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organizations } from "@/lib/auth/schema";
import { people } from "@/lib/leads/schema";
import type { CampaignTransferChannel, CampaignTransferOutcome, CampaignTransferRunStatus } from "./transfers";

/**
 * At most one per source campaign and outcome (finished, bounced, not
 * accepted; scripts/add-campaign-transfer-outcome.ts). Campaign ids are text (LinkedIn's are
 * cuids) and point at one of three tables, so they have no foreign key: a
 * rule whose campaign is gone is ignored.
 */
export const campaignTransfers = pgTable(
  "campaign_transfers",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    sourceChannel: text("source_channel").notNull().$type<CampaignTransferChannel>(),
    sourceCampaignId: text("source_campaign_id").notNull(),
    /** How the lead left the source campaign; see CAMPAIGN_TRANSFER_OUTCOMES. */
    outcome: text("outcome").notNull().default("finished").$type<CampaignTransferOutcome>(),
    targetChannel: text("target_channel").notNull().$type<CampaignTransferChannel>(),
    targetCampaignId: text("target_campaign_id").notNull(),
    /** How long after the last message a lead is moved on. */
    delayHours: integer("delay_hours").notNull().default(72),
    enabled: boolean("enabled").notNull().default(true),
    /** Only leads that finish after this are moved, so a new rule does not sweep up old ones. */
    appliesFrom: timestamp("applies_from", { withTimezone: true }).notNull().defaultNow(),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("campaign_transfers_source_outcome_uq").on(table.organizationId, table.sourceChannel, table.sourceCampaignId, table.outcome),
    check(
      "campaign_transfers_outcome_chk",
      sql`${table.outcome} = 'finished' OR (${table.outcome} = 'bounced' AND ${table.sourceChannel} = 'email') OR (${table.outcome} = 'not_accepted' AND ${table.sourceChannel} = 'linkedin')`,
    ),
    check("campaign_transfers_source_channel_chk", sql`${table.sourceChannel} IN ('email', 'linkedin', 'whatsapp')`),
    check("campaign_transfers_target_channel_chk", sql`${table.targetChannel} IN ('email', 'linkedin', 'whatsapp')`),
    check("campaign_transfers_delay_chk", sql`${table.delayHours} BETWEEN 0 AND 2160`),
    check(
      "campaign_transfers_not_self_chk",
      sql`NOT (${table.sourceChannel} = ${table.targetChannel} AND ${table.sourceCampaignId} = ${table.targetCampaignId})`,
    ),
  ],
);

/** One row per source enrollment considered: the claim that keeps a lead from being moved twice. */
export const campaignTransferRuns = pgTable(
  "campaign_transfer_runs",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    transferId: uuid("transfer_id")
      .notNull()
      .references(() => campaignTransfers.id, { onDelete: "cascade" }),
    sourceChannel: text("source_channel").notNull().$type<CampaignTransferChannel>(),
    /** outreach_leads.id, "Lead".id or whatsapp_campaign_leads.id. */
    sourceLeadId: text("source_lead_id").notNull(),
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    targetChannel: text("target_channel").notNull().$type<CampaignTransferChannel>(),
    targetCampaignId: text("target_campaign_id").notNull(),
    status: text("status").notNull().default("pending").$type<CampaignTransferRunStatus>(),
    reason: text("reason"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("campaign_transfer_runs_source_lead_uq").on(table.organizationId, table.sourceChannel, table.sourceLeadId),
    index("campaign_transfer_runs_transfer_status_idx").on(table.transferId, table.status),
    check("campaign_transfer_runs_status_chk", sql`${table.status} IN ('pending', 'transferred', 'skipped', 'failed')`),
    check("campaign_transfer_runs_source_channel_chk", sql`${table.sourceChannel} IN ('email', 'linkedin', 'whatsapp')`),
    check("campaign_transfer_runs_target_channel_chk", sql`${table.targetChannel} IN ('email', 'linkedin', 'whatsapp')`),
  ],
);
