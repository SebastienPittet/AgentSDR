/**
 * Campaign transfers: when a lead reaches the end of a campaign without
 * answering, move them to another campaign, on any channel
 * (docs/campaigns/transfers-plan.md; src/lib/campaigns/transfers.ts).
 *
 * Run with:  bun run scripts/create-campaign-transfers.ts
 *
 * - campaign_transfers: the rule, at most one per source campaign. Campaign
 *   ids are text (LinkedIn's are cuids) and polymorphic across three tables,
 *   so there is no foreign key: a rule whose campaign is gone is ignored.
 * - campaign_transfer_runs: the ledger, one row per source enrollment. The
 *   row is the claim that keeps a lead from being moved twice.
 *
 * Both are scoped by organization_id. Additive and idempotent: re-running
 * changes nothing. Run it before the code that reads the tables is deployed.
 */
import { Client } from "pg";

const DDL = `
CREATE TABLE IF NOT EXISTS campaign_transfers (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source_channel text NOT NULL,
  source_campaign_id text NOT NULL,
  target_channel text NOT NULL,
  target_campaign_id text NOT NULL,
  delay_hours integer NOT NULL DEFAULT 72,
  enabled boolean NOT NULL DEFAULT true,
  applies_from timestamptz NOT NULL DEFAULT now(),
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT campaign_transfers_source_channel_chk CHECK (source_channel IN ('email', 'linkedin', 'whatsapp')),
  CONSTRAINT campaign_transfers_target_channel_chk CHECK (target_channel IN ('email', 'linkedin', 'whatsapp')),
  CONSTRAINT campaign_transfers_delay_chk CHECK (delay_hours BETWEEN 0 AND 2160),
  CONSTRAINT campaign_transfers_not_self_chk CHECK (NOT (source_channel = target_channel AND source_campaign_id = target_campaign_id))
);
CREATE UNIQUE INDEX IF NOT EXISTS campaign_transfers_source_uq
  ON campaign_transfers (organization_id, source_channel, source_campaign_id);

CREATE TABLE IF NOT EXISTS campaign_transfer_runs (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id uuid NOT NULL REFERENCES campaign_transfers(id) ON DELETE CASCADE,
  source_channel text NOT NULL,
  source_lead_id text NOT NULL,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  target_channel text NOT NULL,
  target_campaign_id text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  reason text,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT campaign_transfer_runs_status_chk CHECK (status IN ('pending', 'transferred', 'skipped', 'failed')),
  CONSTRAINT campaign_transfer_runs_source_channel_chk CHECK (source_channel IN ('email', 'linkedin', 'whatsapp')),
  CONSTRAINT campaign_transfer_runs_target_channel_chk CHECK (target_channel IN ('email', 'linkedin', 'whatsapp'))
);
CREATE UNIQUE INDEX IF NOT EXISTS campaign_transfer_runs_source_lead_uq
  ON campaign_transfer_runs (organization_id, source_channel, source_lead_id);
CREATE INDEX IF NOT EXISTS campaign_transfer_runs_transfer_status_idx
  ON campaign_transfer_runs (transfer_id, status);
`;

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set — check .env.local");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query("SET lock_timeout = '5s'");
    await client.query("SET statement_timeout = '2min'");
    await client.query("BEGIN");
    await client.query(DDL);
    await client.query("COMMIT");
    console.log("campaign_transfers and campaign_transfer_runs are in place.");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
