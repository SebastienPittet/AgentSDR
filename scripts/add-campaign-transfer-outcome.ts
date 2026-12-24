/**
 * Campaign transfers on more outcomes than "finished": an email campaign can
 * hand off a lead whose email bounced, a LinkedIn campaign one whose
 * invitation was never accepted (docs/campaigns/transfers-plan.md,
 * src/lib/campaigns/transfers.ts).
 *
 * Run with:  bun run scripts/add-campaign-transfer-outcome.ts
 *
 * - campaign_transfers.outcome: 'finished' (every existing rule), 'bounced'
 *   (email sources only) or 'not_accepted' (LinkedIn sources only).
 * - The unique key becomes (organization, source campaign, outcome): one
 *   rule per outcome. The ledger is unchanged: one enrollment ends in one
 *   outcome, so it is still moved at most once.
 *
 * Additive and idempotent: re-running changes nothing. Run it after
 * scripts/create-campaign-transfers.ts and before the code is deployed.
 */
import { Client } from "pg";

const DDL = `
ALTER TABLE campaign_transfers ADD COLUMN IF NOT EXISTS outcome text NOT NULL DEFAULT 'finished';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'campaign_transfers_outcome_chk') THEN
    ALTER TABLE campaign_transfers ADD CONSTRAINT campaign_transfers_outcome_chk CHECK (
      outcome = 'finished'
      OR (outcome = 'bounced' AND source_channel = 'email')
      OR (outcome = 'not_accepted' AND source_channel = 'linkedin')
    );
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS campaign_transfers_source_outcome_uq
  ON campaign_transfers (organization_id, source_channel, source_campaign_id, outcome);
DROP INDEX IF EXISTS campaign_transfers_source_uq;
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
    console.log("campaign_transfers.outcome is in place.");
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
