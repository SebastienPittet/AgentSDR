/**
 * End-to-end check of campaign transfers (docs/campaigns/transfers-plan.md):
 * runCampaignTransfers moves leads whose sequence ran out to the next
 * campaign, on every channel, and nobody else.
 *
 *   - Email → WhatsApp: a lead whose last step went out more than the wait
 *     ago is enrolled; one stopped by hand, one still inside the wait, one
 *     that finished before the rule existed are left alone; one who replied,
 *     one on Do Not Contact and one without a phone are skipped with the
 *     reason. A second run changes nothing.
 *   - WhatsApp → LinkedIn and LinkedIn → Email: the same move on the other
 *     channels.
 *   - A failed transfer is retried after its back-off.
 *   - A rule never reaches another organization's campaign.
 *
 *   DATABASE_URL=postgres://postgres@127.0.0.1:55432/agentsdr_e2e DATABASE_SSL=disable \
 *     bun run --conditions=react-server scripts/e2e/campaign-transfers.ts
 *
 * Runs the real library code against a disposable database with the live
 * schema (bun run db:setup). Nothing is sent: the job only enrolls. It
 * creates its own organizations and refuses to run unless DATABASE_URL
 * points at localhost.
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
for (const name of ["PAUSE_CAMPAIGN_TRANSFERS", "PEOPLE_MIGRATION_MODE"]) process.env[name] = "false";

const { db } = await import("@/lib/db");
const { organizations } = await import("@/lib/auth/schema");
const { people } = await import("@/lib/leads/schema");
const { outreachCampaigns, outreachLeads, outreachEmails } = await import("@/lib/outreach/schema");
const { whatsappCampaigns, whatsappCampaignLeads } = await import("@/lib/whatsapp/schema");
const { campaigns: linkedinCampaigns, leads: linkedinLeads } = await import("@/lib/linkedin/schema");
const { crmPersonContactPolicies } = await import("@/lib/crm/schema");
const { ensureCrmDefaults } = await import("@/lib/crm/defaults");
const { ingestInboundReply } = await import("@/lib/crm/conversations");
const { campaignTransfers, campaignTransferRuns } = await import("@/lib/campaigns/schema");
const { runCampaignTransfers } = await import("@/lib/campaigns/transfers.server");
const { runInOrganization, currentOrganizationId } = await import("@/lib/tenancy/scope");
const { getPersonJourney, getCampaignMap } = await import("@/lib/campaigns/journey.server");
const { saveCampaignTransfer, getCampaignTransfer, deleteCampaignTransfer, listTransferTargets, CampaignTransferError } = await import("@/lib/campaigns/transferSettings.server");

const token = crypto.randomUUID().slice(0, 8);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (offsetMs: number) => new Date(Date.now() + offsetMs);

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

async function newOrganization(label: string) {
  const [org] = await db.insert(organizations).values({ name: `Transfers e2e ${label} ${token}`, slug: `transfers-e2e-${label}-${token}` }).returning();
  assert(org);
  return org.id;
}

async function person(label: string, extra: Partial<typeof people.$inferInsert> = {}) {
  const suffix = crypto.randomUUID().slice(0, 6);
  const [row] = await db.insert(people).values({
    organizationId: currentOrganizationId(),
    email: `${label}-${suffix}@lead.test`,
    firstName: label,
    fullName: label,
    phone: `+4179${Math.floor(1_000_000 + Math.random() * 8_999_999)}`,
    // Stored as the normalized slug, as upsertPerson does.
    linkedinUrl: `${label}-${suffix}`,
    source: "campaign-transfers-e2e",
    ...extra,
  }).returning();
  assert(row);
  return row;
}

async function rule(values: Partial<typeof campaignTransfers.$inferInsert> & Pick<typeof campaignTransfers.$inferInsert, "sourceChannel" | "sourceCampaignId" | "targetChannel" | "targetCampaignId">) {
  const [row] = await db.insert(campaignTransfers).values({ organizationId: currentOrganizationId(), delayHours: 72, appliesFrom: at(-30 * DAY), ...values }).returning();
  return row!;
}

const runsOf = (transferId: string) => db.select().from(campaignTransferRuns).where(eq(campaignTransferRuns.transferId, transferId));
const SEQUENCE = [
  { stepNumber: 1, subject: "Hello", body: "First", waitDays: 0 },
  { stepNumber: 2, subject: "", body: "Follow-up", waitDays: 2 },
];

// The job is platform-wide: it opens each organization's scope itself, so it
// runs here outside any scope, exactly as the scheduler calls it. Fixtures are
// written inside their organization's scope.

async function emailToWhatsapp() {
  const orgId = await newOrganization("email");
  const inside = <T>(fn: () => Promise<T>) => runInOrganization(orgId, fn);

  /** An email lead whose last step went out `lastSentAgo` ago. */
  const lead = (campaignId: string, label: string, lastSentAgo: number, extra: Partial<typeof outreachLeads.$inferInsert> = {}, personExtra: Partial<typeof people.$inferInsert> = {}) => inside(async () => {
    const p = await person(label, personExtra);
    const [row] = await db.insert(outreachLeads).values({
      personId: p.id, campaignId, sequenceStatus: "sequence_completed", currentStep: SEQUENCE.length, createdAt: at(-20 * DAY), ...extra,
    }).returning();
    await db.insert(outreachEmails).values([
      { leadId: row!.id, stepNumber: 1, subject: "Hello", body: "First", status: "sent", sentAt: at(-lastSentAgo - 2 * DAY) },
      { leadId: row!.id, stepNumber: 2, subject: "", body: "Follow-up", status: "sent", sentAt: at(-lastSentAgo) },
    ] as never);
    return { person: p, lead: row! };
  });

  const { email, whatsapp } = await inside(async () => {
    await ensureCrmDefaults();
    const [email] = await db.insert(outreachCampaigns).values({ organizationId: orgId, name: "Cold email", status: "active", sequence: SEQUENCE }).returning();
    const [whatsapp] = await db.insert(whatsappCampaigns).values({ organizationId: orgId, name: "WhatsApp nudge", status: "paused", steps: [{ body: "Hi {{firstName}}", delayHours: 0 }] as never }).returning();
    assert(email && whatsapp);
    return { email, whatsapp };
  });

  const moved = await lead(email.id, "moved", 4 * DAY);
  const stopped = await lead(email.id, "stopped", 4 * DAY, { currentStep: 1 });
  const waiting = await lead(email.id, "waiting", 1 * DAY);
  const replied = await lead(email.id, "replied", 4 * DAY);
  const dnc = await lead(email.id, "dnc", 4 * DAY);
  const noPhone = await lead(email.id, "no-phone", 4 * DAY, {}, { phone: null });
  const old = await lead(email.id, "old", 40 * DAY);

  const transfer = await inside(async () => {
    // A late reply, after the last email: the CRM has them now.
    await ingestInboundReply({
      personId: replied.person.id, channel: "email", accountRef: `box-${token}@send.test`, providerThreadId: `thread-${token}`, providerContactId: null,
      idempotencyKey: `in-${token}`, providerMessageId: `pm-${token}`, subject: "Re: Hello", bodyText: "Sorry for the late answer, tell me more.", sentAt: at(-2 * DAY),
    });
    await db.insert(crmPersonContactPolicies).values({ personId: dnc.person.id, doNotContact: true, source: "human", setAt: at(-DAY) } as never);
    // Only leads finishing after the rule was saved: "old" finished 40 days ago.
    return rule({ sourceChannel: "email", sourceCampaignId: email.id, targetChannel: "whatsapp", targetCampaignId: whatsapp.id, appliesFrom: at(-10 * DAY) });
  });

  await runCampaignTransfers();
  const enrolled = await db.select({ personId: whatsappCampaignLeads.personId, status: whatsappCampaignLeads.status })
    .from(whatsappCampaignLeads).where(eq(whatsappCampaignLeads.campaignId, whatsapp.id));
  const runs = await runsOf(transfer.id);
  const runFor = (personId: string) => runs.find((run) => run.personId === personId);

  await check("email → WhatsApp: the lead whose sequence ran out past the wait is enrolled, queued", async () => {
    assert.deepEqual(enrolled, [{ personId: moved.person.id, status: "queued" }]);
    assert.equal(runFor(moved.person.id)?.status, "transferred");
    assert.equal(runFor(moved.person.id)?.organizationId, orgId);
  });

  await check("email → WhatsApp: stopped by hand, still inside the wait, or finished before the rule: not touched", async () => {
    for (const untouched of [stopped, waiting, old]) assert.equal(runFor(untouched.person.id), undefined, untouched.person.firstName ?? "");
  });

  await check("email → WhatsApp: replied, Do Not Contact and no phone are skipped, with the reason", async () => {
    assert.deepEqual(
      [replied, dnc, noPhone].map((item) => [runFor(item.person.id)?.status, runFor(item.person.id)?.reason]),
      [["skipped", "They replied"], ["skipped", "Do Not Contact"], ["skipped", "No phone number"]],
    );
  });

  await check("email → WhatsApp: a second run moves nobody twice", async () => {
    const again = await runCampaignTransfers();
    assert.equal(again.transferred + again.skipped + again.failed, 0);
    const rows = await db.select().from(whatsappCampaignLeads).where(eq(whatsappCampaignLeads.campaignId, whatsapp.id));
    assert.equal(rows.length, 1);
  });

  await check("email → WhatsApp: once the wait passes, the waiting lead moves too", async () => {
    await runCampaignTransfers({ now: at(3 * DAY) });
    assert.equal((await runsOf(transfer.id)).find((run) => run.personId === waiting.person.id)?.status, "transferred");
  });

  await check("a failed transfer is retried after its back-off", async () => {
    const retry = await lead(email.id, "retry", 4 * DAY);
    await db.insert(campaignTransferRuns).values({
      organizationId: orgId, transferId: transfer.id, sourceChannel: "email", sourceLeadId: retry.lead.id, personId: retry.person.id,
      targetChannel: "whatsapp", targetCampaignId: whatsapp.id, status: "failed", reason: "Network down", attempts: 1, nextAttemptAt: at(-60_000),
    });
    await runCampaignTransfers();
    const [run] = await db.select().from(campaignTransferRuns).where(eq(campaignTransferRuns.sourceLeadId, retry.lead.id));
    assert.equal(run?.status, "transferred");
    assert.equal(run?.attempts, 2);
    assert.equal(run?.reason, null);
  });

  return { whatsappId: whatsapp.id };
}

async function whatsappToLinkedinToEmail() {
  const orgId = await newOrganization("chain");
  const setup = await runInOrganization(orgId, async () => {
    const [whatsapp] = await db.insert(whatsappCampaigns).values({ organizationId: orgId, name: "WA", status: "active", steps: [{ body: "Hi", delayHours: 0 }] as never }).returning();
    const [linkedin] = await db.insert(linkedinCampaigns).values({ organizationId: orgId, name: "LI", status: "ACTIVE" }).returning();
    const [email] = await db.insert(outreachCampaigns).values({ organizationId: orgId, name: "Back to email", status: "active", sequence: SEQUENCE }).returning();
    assert(whatsapp && linkedin && email);
    const waToLi = await rule({ sourceChannel: "whatsapp", sourceCampaignId: whatsapp.id, targetChannel: "linkedin", targetCampaignId: linkedin.id, delayHours: 24 });
    const liToEmail = await rule({ sourceChannel: "linkedin", sourceCampaignId: linkedin.id, targetChannel: "email", targetCampaignId: email.id, delayHours: 0 });
    const p = await person("chain");
    await db.insert(whatsappCampaignLeads).values({ campaignId: whatsapp.id, personId: p.id, phone: p.phone!, status: "completed", currentStep: 1, lastSentAt: at(-2 * DAY), createdAt: at(-3 * DAY) });
    return { linkedin, email, waToLi, liToEmail, p };
  });
  const { linkedin, email, waToLi, liToEmail, p } = setup;

  await check("WhatsApp → LinkedIn: the finished lead becomes a pending LinkedIn lead", async () => {
    await runCampaignTransfers();
    const [li] = await db.select().from(linkedinLeads).where(and(eq(linkedinLeads.campaignId, linkedin.id), eq(linkedinLeads.personId, p.id)));
    assert.equal(li?.status, "PENDING");
    assert.equal((await runsOf(waToLi.id))[0]?.status, "transferred");
  });

  await check("LinkedIn → email: once that sequence completes, the lead is back in an email campaign", async () => {
    await db.update(linkedinLeads).set({ status: "COMPLETED", acceptMessageSentAt: at(-3 * HOUR), followUp1SentAt: at(-HOUR) })
      .where(and(eq(linkedinLeads.campaignId, linkedin.id), eq(linkedinLeads.personId, p.id)));
    await runCampaignTransfers();
    const [back] = await db.select().from(outreachLeads).where(and(eq(outreachLeads.campaignId, email.id), eq(outreachLeads.personId, p.id)));
    assert.equal(back?.sequenceStatus, "pending");
    assert.equal((await runsOf(liToEmail.id))[0]?.status, "transferred");
  });
}

async function otherOrganization(foreignWhatsappId: string) {
  const orgId = await newOrganization("other");
  const { p, transfer } = await runInOrganization(orgId, async () => {
    const [email] = await db.insert(outreachCampaigns).values({ organizationId: orgId, name: "Other org email", status: "active", sequence: SEQUENCE }).returning();
    const p = await person("foreign");
    const [lead] = await db.insert(outreachLeads).values({ personId: p.id, campaignId: email!.id, sequenceStatus: "sequence_completed", currentStep: 2, createdAt: at(-20 * DAY) }).returning();
    await db.insert(outreachEmails).values({ leadId: lead!.id, stepNumber: 2, subject: "", body: "x", status: "sent", sentAt: at(-5 * DAY) } as never);
    const transfer = await rule({ sourceChannel: "email", sourceCampaignId: email!.id, targetChannel: "whatsapp", targetCampaignId: foreignWhatsappId });
    return { p, transfer };
  });

  await check("tenancy: a rule pointing at another organization's campaign moves nobody", async () => {
    await runCampaignTransfers();
    assert.deepEqual(await runsOf(transfer.id), []);
    const leaked = await db.select().from(whatsappCampaignLeads).where(and(eq(whatsappCampaignLeads.campaignId, foreignWhatsappId), eq(whatsappCampaignLeads.personId, p.id)));
    assert.deepEqual(leaked, []);
  });
}

async function otherOutcomes() {
  const orgId = await newOrganization("outcomes");
  const inside = <T>(fn: () => Promise<T>) => runInOrganization(orgId, fn);
  const setup = await inside(async () => {
    const [email] = await db.insert(outreachCampaigns).values({ organizationId: orgId, name: "Cold email", status: "active", sequence: SEQUENCE }).returning();
    const [linkedin] = await db.insert(linkedinCampaigns).values({ organizationId: orgId, name: "LinkedIn invites", status: "ACTIVE" }).returning();
    const [followUp] = await db.insert(outreachCampaigns).values({ organizationId: orgId, name: "Email after LinkedIn", status: "active", sequence: SEQUENCE }).returning();
    assert(email && linkedin && followUp);

    // Bounced on the first email, two days ago.
    const bounced = await person("bounced");
    const [bouncedLead] = await db.insert(outreachLeads).values({ personId: bounced.id, campaignId: email.id, sequenceStatus: "bounced", currentStep: 1, createdAt: at(-5 * DAY) }).returning();
    await db.insert(outreachEmails).values({ leadId: bouncedLead!.id, stepNumber: 1, subject: "Hello", body: "First", status: "sent", sentAt: at(-2 * DAY) } as never);
    // Finished normally: not a bounce.
    const finished = await person("finished");
    const [finishedLead] = await db.insert(outreachLeads).values({ personId: finished.id, campaignId: email.id, sequenceStatus: "sequence_completed", currentStep: SEQUENCE.length, createdAt: at(-5 * DAY) }).returning();
    await db.insert(outreachEmails).values({ leadId: finishedLead!.id, stepNumber: 2, subject: "", body: "x", status: "sent", sentAt: at(-2 * DAY) } as never);

    // Invitations: one 20 days old, one 3 days old.
    const stale = await person("stale-invite");
    const [staleLead] = await db.insert(linkedinLeads).values({ organizationId: orgId, campaignId: linkedin.id, personId: stale.id, status: "REQUEST_SENT", requestSentAt: at(-20 * DAY), createdAt: at(-21 * DAY), updatedAt: at(-20 * DAY) } as never).returning();
    const fresh = await person("fresh-invite");
    await db.insert(linkedinLeads).values({ organizationId: orgId, campaignId: linkedin.id, personId: fresh.id, status: "REQUEST_SENT", requestSentAt: at(-3 * DAY), createdAt: at(-4 * DAY), updatedAt: at(-3 * DAY) } as never);

    const onBounce = await rule({ sourceChannel: "email", sourceCampaignId: email.id, outcome: "bounced", targetChannel: "linkedin", targetCampaignId: linkedin.id, delayHours: 0 });
    const onNotAccepted = await rule({ sourceChannel: "linkedin", sourceCampaignId: linkedin.id, outcome: "not_accepted", targetChannel: "email", targetCampaignId: followUp.id, delayHours: 336 });
    return { email, linkedin, followUp, bounced, finished, stale, staleLead: staleLead!, fresh, onBounce, onNotAccepted };
  });
  const { linkedin, followUp, bounced, finished, stale, staleLead, fresh, onBounce, onNotAccepted } = setup;

  await runCampaignTransfers();

  await check("bounced: the lead whose email bounced moves to LinkedIn; one who finished does not", async () => {
    const runs = await runsOf(onBounce.id);
    assert.deepEqual(runs.map((run) => [run.personId, run.status]), [[bounced.id, "transferred"]]);
    const inLinkedin = await db.select({ personId: linkedinLeads.personId }).from(linkedinLeads).where(eq(linkedinLeads.campaignId, linkedin.id));
    assert.ok(inLinkedin.some((row) => row.personId === bounced.id));
    assert.ok(!runs.some((run) => run.personId === finished.id));
  });

  await check("not accepted: an invitation past its wait moves to email and leaves LinkedIn; a recent one waits", async () => {
    const runs = await runsOf(onNotAccepted.id);
    assert.deepEqual(runs.map((run) => [run.personId, run.status]), [[stale.id, "transferred"]]);
    const [moved] = await db.select().from(outreachLeads).where(and(eq(outreachLeads.campaignId, followUp.id), eq(outreachLeads.personId, stale.id)));
    assert.equal(moved?.sequenceStatus, "pending");
    const [left] = await db.select({ status: linkedinLeads.status }).from(linkedinLeads).where(eq(linkedinLeads.id, staleLead.id));
    assert.equal(left?.status, "CANCELLED");
    assert.ok(!runs.some((run) => run.personId === fresh.id));
  });

  await check("journey: the lead's campaigns in order, with the hand-off between them", async () => {
    const journey = await inside(() => getPersonJourney(stale.id));
    assert.deepEqual(
      journey.steps.map((step) => [step.enrollment.channel, step.enrollment.name, step.enrollment.state, step.transfer?.status ?? null, step.transfer?.outcome ?? null]),
      [["linkedin", "LinkedIn invites", "stopped", "transferred", "not_accepted"], ["email", "Email after LinkedIn", "waiting", null, null]],
    );
    assert.equal(journey.steps[0]!.transfer?.to.name, "Email after LinkedIn");
  });

  await check("map: every rule with both ends named and its counts", async () => {
    const map = await inside(() => getCampaignMap());
    const byOutcome = Object.fromEntries(map.rules.map((r) => [r.outcome, r]));
    assert.equal(byOutcome.bounced?.from.name, "Cold email");
    assert.equal(byOutcome.bounced?.to.name, "LinkedIn invites");
    assert.equal(byOutcome.bounced?.counts.transferred, 1);
    assert.equal(byOutcome.not_accepted?.counts.transferred, 1);
    assert.equal(map.rules.length, 2);
  });

  return { personId: stale.id };
}

async function journeyIsolation(foreignPersonId: string) {
  const orgId = await newOrganization("journey-iso");
  await check("tenancy: another organization's lead has no journey here, and its rules are not on this map", async () => {
    const journey = await runInOrganization(orgId, () => getPersonJourney(foreignPersonId));
    assert.deepEqual(journey.steps, []);
    const map = await runInOrganization(orgId, () => getCampaignMap());
    assert.deepEqual(map.rules, []);
  });
}

async function settings(foreignWhatsappId: string) {
  const orgId = await newOrganization("settings");
  await runInOrganization(orgId, async () => {
    const [email] = await db.insert(outreachCampaigns).values({ organizationId: orgId, name: "Settings email", status: "active", sequence: SEQUENCE }).returning();
    const [linkedin] = await db.insert(linkedinCampaigns).values({ organizationId: orgId, name: "Settings LI", status: "ACTIVE" }).returning();
    const source = { channel: "email" as const, campaignId: email!.id, outcome: "finished" as const };

    await check("settings: a campaign starts with no rule; the picker lists the organization's own campaigns only", async () => {
      assert.deepEqual(await getCampaignTransfer(source), { transfer: null, counts: { pending: 0, transferred: 0, skipped: 0, failed: 0 } });
      const targets = await listTransferTargets();
      assert.deepEqual(targets.linkedin.map((row) => row.id), [linkedin!.id]);
      assert.ok(!targets.whatsapp.some((row) => row.id === foreignWhatsappId));
    });

    await check("settings: saving creates the rule; saving again changes it but keeps when it started applying", async () => {
      const first = await saveCampaignTransfer(source, { targetChannel: "linkedin", targetCampaignId: linkedin!.id, delayHours: 48, enabled: true }, "e2e");
      assert.equal(first.transfer?.targetCampaignName, "Settings LI");
      const second = await saveCampaignTransfer(source, { targetChannel: "linkedin", targetCampaignId: linkedin!.id, delayHours: 24, enabled: false }, "e2e");
      assert.equal(second.transfer?.delayHours, 24);
      assert.equal(second.transfer?.enabled, false);
      assert.equal(second.transfer?.appliesFrom, first.transfer?.appliesFrom);
    });

    await check("settings: another organization's campaign is not found, as a source (404) or a target (400)", async () => {
      await assert.rejects(
        saveCampaignTransfer(source, { targetChannel: "whatsapp", targetCampaignId: foreignWhatsappId, delayHours: 0, enabled: true }, "e2e"),
        (error) => error instanceof CampaignTransferError && error.status === 400,
      );
      await assert.rejects(getCampaignTransfer({ channel: "whatsapp", campaignId: foreignWhatsappId, outcome: "finished" }), (error) => error instanceof CampaignTransferError && error.status === 404);
    });

    await check("settings: deleting removes the rule", async () => {
      await deleteCampaignTransfer(source);
      assert.equal((await getCampaignTransfer(source)).transfer, null);
    });
  });
}

console.log("Email → WhatsApp");
const { whatsappId } = await emailToWhatsapp();
console.log("WhatsApp → LinkedIn → Email");
await whatsappToLinkedinToEmail();
console.log("Another organization");
await otherOrganization(whatsappId);
console.log("Bounced and not accepted");
const { personId: outcomePerson } = await otherOutcomes();
await journeyIsolation(outcomePerson);
console.log("Settings");
await settings(whatsappId);
console.log(`\n${passed} checks passed. Nothing was sent: transfers only enroll.`);
process.exit(0);
