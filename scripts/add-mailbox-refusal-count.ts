/**
 * A mailbox that Google keeps refusing (domain-wide delegation revoked, the
 * user suspended, Gmail turned off) is marked Failed after a few refusals in
 * a row, and the organization's owners and admins are told once
 * (src/lib/outreach/mailboxHealth.server.ts).
 *
 * Run with:  bun run scripts/add-mailbox-refusal-count.ts
 *
 * - outreach_mailboxes.consecutive_refusals — refusals since the last send
 *   that went through or the last successful connection test.
 *
 * Additive and idempotent: re-running changes nothing. Run it before the
 * code that reads this column is deployed.
 */
import { Client } from "pg";

const DDL = `
ALTER TABLE outreach_mailboxes ADD COLUMN IF NOT EXISTS consecutive_refusals integer NOT NULL DEFAULT 0;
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
    console.log("outreach_mailboxes.consecutive_refusals is in place.");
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
