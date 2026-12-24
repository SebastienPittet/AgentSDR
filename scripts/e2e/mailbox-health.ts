/**
 * End-to-end check that a mailbox protects its reputation on its own:
 *
 *   - Gmail sending limit: a mailbox Gmail refuses for being over its sending
 *     limit rests until the limit lifts; the lead keeps its place and the
 *     refusal does not count as one of its attempts.
 *   - Google refusing the mailbox: each refusal rests it; a few in a row mark
 *     it Failed (it stops being used), and a send that goes through starts
 *     the count again.
 *   - Bounces: a bounce notice that pushes a mailbox's bounces past the
 *     organization's limit (5% by default, over at least 20 emails) pauses
 *     it; one below the limit does not.
 *   - Pausing by hand stops a mailbox sending; a soft bounce (mailbox full)
 *     stops the lead without listing the address; an "unsubscribe" email
 *     from a lead unsubscribes them.
 *
 *   DATABASE_URL=postgres://postgres@127.0.0.1:55432/agentsdr_e2e DATABASE_SSL=disable \
 *     bun run --conditions=react-server scripts/e2e/mailbox-health.ts
 *
 * Runs the real scheduler against a disposable database with the live schema
 * (bun run db:setup). Gmail is a fake: nothing is sent anywhere. It creates
 * its own organization and refuses to run unless DATABASE_URL points at
 * localhost.
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
process.env.PAUSE_EMAIL_OUTBOUND = "false";

const { db } = await import("@/lib/db");
const { organizations } = await import("@/lib/auth/schema");
const { people } = await import("@/lib/leads/schema");
const { mailboxes, outreachCampaigns, outreachLeads, outreachMailboxQueue, outreachEmails } = await import("@/lib/outreach/schema");
const { runSchedulerTick } = await import("@/lib/outreach/scheduler");
const { ingestGmailReply } = await import("@/lib/outreach/replyBridge");
const { createStepLogger } = await import("@/lib/debugLog");
const { pauseMailbox } = await import("@/lib/outreach/mailboxes");
const { suppressionList } = await import("@/lib/outreach/schema");
const { EmailSendError } = await import("@/lib/outreach/sendErrors");
const { runInOrganization, currentOrganizationId } = await import("@/lib/tenancy/scope");
type SendEmail = typeof import("@/lib/outreach/gmail").sendEmail;

const token = crypto.randomUUID().slice(0, 8);
const ALWAYS = {
  timezone: "UTC",
  days: Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((day) => [day, { enabled: true, from: "00:00", to: "23:59" }])),
};
const SEQUENCE = [{ stepNumber: 1, subject: "Hello {{firstName}}", body: "First email for {{firstName}}", waitDays: 0 }];

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

/** Gmail's own refusal, as the googleapis client raises it. */
function gmailRefusal(status: number, message: string) {
  return new EmailSendError("send", Object.assign(new Error(message), { response: { status } }));
}

let orgId = "";

/** A connected mailbox with one lead queued on it, in this run's organization. */
async function mailboxWithQueuedLead(label: string) {
  return runInOrganization(orgId, () => seedMailbox(label));
}

async function seedMailbox(label: string) {
  const [mailbox] = await db.insert(mailboxes).values({
    organizationId: currentOrganizationId(), emailAddress: `${label}-${token}@send.test`, status: "connected", dailySendLimit: 30, workingHours: ALWAYS as never,
  }).returning();
  const [campaign] = await db.insert(outreachCampaigns).values({ organizationId: currentOrganizationId(), name: `${label} ${token}`, status: "active", sequence: SEQUENCE }).returning();
  const [person] = await db.insert(people).values({
    organizationId: currentOrganizationId(), email: `${label}-${crypto.randomUUID().slice(0, 6)}@lead.test`, firstName: label, fullName: label, source: "mailbox-health-e2e",
  }).returning();
  const [lead] = await db.insert(outreachLeads).values({ personId: person!.id, campaignId: campaign!.id, sequenceStatus: "pending" }).returning();
  await db.insert(outreachMailboxQueue).values({ mailboxId: mailbox!.id, leadId: lead!.id, position: 0 });
  return { mailbox: mailbox!, lead: lead! };
}

async function quotaScenario() {
  await check("a sending limit rests the mailbox until Gmail's time; the lead keeps its place and its attempts", async () => {
    const { mailbox, lead } = await mailboxWithQueuedLead("quota");
    const retryAt = new Date(Date.now() + 6 * 3600_000);
    let calls = 0;
    const refuse: SendEmail = async () => {
      calls += 1;
      throw gmailRefusal(429, `User-rate limit exceeded.  Retry after ${retryAt.toISOString()}`);
    };
    const first = await runSchedulerTick({ send: refuse, now: new Date() });
    assert.equal(calls, 1, JSON.stringify(first));

    const [after] = await db.select().from(mailboxes).where(eq(mailboxes.id, mailbox.id));
    assert.equal(after!.nextEmailTime?.toISOString(), retryAt.toISOString());
    assert.match(after!.lastError ?? "", /sending limit/i);
    assert.equal(after!.status, "connected");

    const queued = await db.select().from(outreachMailboxQueue).where(eq(outreachMailboxQueue.leadId, lead.id));
    assert.equal(queued.length, 1, "the lead is still queued");
    const [email] = await db.select().from(outreachEmails).where(eq(outreachEmails.leadId, lead.id));
    assert.equal(email!.attempts, 0, "the refusal is not one of the lead's attempts");
    const [leadAfter] = await db.select().from(outreachLeads).where(eq(outreachLeads.id, lead.id));
    assert.equal(leadAfter!.sequenceStatus, "pending");

    // Resting: the next tick does not knock on the limit again.
    await runSchedulerTick({ send: refuse, now: new Date() });
    assert.equal(calls, 1);
  });
}

async function refusalScenario() {
  const refusal = gmailRefusal(401, "unauthorized_client: Client is unauthorized to retrieve access tokens using this method");
  const tickAfterRest = async (send: SendEmail, mailboxId: string) => {
    await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, mailboxId));
    return runSchedulerTick({ send, now: new Date() });
  };
  const refuse: SendEmail = async () => { throw refusal; };
  const accept: SendEmail = async () =>
    ({ id: `gmail-${crypto.randomUUID()}`, messageId: `<${crypto.randomUUID()}@e2e.test>`, threadId: `thread-${crypto.randomUUID()}` }) as Awaited<ReturnType<SendEmail>>;

  await check("a refusal rests the mailbox; a send that goes through starts the count again", async () => {
    const { mailbox, lead } = await mailboxWithQueuedLead("refused-once");
    await tickAfterRest(refuse, mailbox.id);
    let [row] = await db.select().from(mailboxes).where(eq(mailboxes.id, mailbox.id));
    assert.equal(row!.status, "connected");
    assert.equal(row!.consecutiveRefusals, 1);
    assert(row!.nextEmailTime && row!.nextEmailTime > new Date(), "resting");

    // The refused lead went back to waiting for the next queue build; queue it again and let it through.
    await db.insert(outreachMailboxQueue).values({ mailboxId: mailbox.id, leadId: lead.id, position: 0 });
    await tickAfterRest(accept, mailbox.id);
    [row] = await db.select().from(mailboxes).where(eq(mailboxes.id, mailbox.id));
    assert.equal(row!.consecutiveRefusals, 0);
  });

  await check("refused three times in a row, the mailbox is marked Failed and stops trying", async () => {
    const { mailbox, lead } = await mailboxWithQueuedLead("refused-thrice");
    let calls = 0;
    const counting: SendEmail = async (input) => { calls += 1; return refuse(input); };
    for (let i = 0; i < 3; i++) {
      await db.insert(outreachMailboxQueue).values({ mailboxId: mailbox.id, leadId: lead.id, position: 0 }).onConflictDoNothing();
      await tickAfterRest(counting, mailbox.id);
    }
    const [row] = await db.select().from(mailboxes).where(eq(mailboxes.id, mailbox.id));
    assert.equal(row!.status, "failed");
    assert.equal(row!.consecutiveRefusals, 3);
    assert.match(row!.lastError ?? "", /3 times in a row/);
    assert.equal(calls, 3);

    await db.insert(outreachMailboxQueue).values({ mailboxId: mailbox.id, leadId: lead.id, position: 0 }).onConflictDoNothing();
    await tickAfterRest(counting, mailbox.id);
    assert.equal(calls, 3, "a Failed mailbox is not tried again");
    const [email] = await db.select().from(outreachEmails).where(eq(outreachEmails.leadId, lead.id));
    assert.equal(email!.attempts, 0, "no refusal counted against the lead");
  });
}

async function bounceScenario() {
  const { mailbox, lead: queuedLead } = await mailboxWithQueuedLead("bounces");
  // 40 people this mailbox emailed in the last days.
  const recipients = await runInOrganization(orgId, async () => {
    const [campaign] = await db.select().from(outreachCampaigns).where(eq(outreachCampaigns.id, queuedLead.campaignId));
    const list: string[] = [];
    for (let i = 0; i < 40; i++) {
      const email = `bounce-${i}-${crypto.randomUUID().slice(0, 6)}@lead.test`;
      const [person] = await db.insert(people).values({ organizationId: currentOrganizationId(), email, firstName: `B${i}`, source: "mailbox-health-e2e" }).returning();
      const [lead] = await db.insert(outreachLeads).values({ personId: person!.id, campaignId: campaign!.id, sequenceStatus: "initial_sent", currentStep: 1, mailboxId: mailbox.id }).returning();
      await db.insert(outreachEmails).values({ leadId: lead!.id, mailboxId: mailbox.id, stepNumber: 1, status: "sent", sentAt: new Date(Date.now() - 2 * 3600_000), attempts: 1 });
      list.push(email);
    }
    return list;
  });
  const bounceNotice = (recipient: string) => runInOrganization(orgId, () => ingestGmailReply(mailbox.emailAddress, {
    gmailMessageId: `ndr-${crypto.randomUUID()}`,
    threadId: `ndr-thread-${crypto.randomUUID()}`,
    fromEmail: "mailer-daemon@googlemail.com",
    fromName: "Mail Delivery Subsystem",
    toEmail: mailbox.emailAddress,
    to: [], cc: [], replyTo: [], ccEmails: [],
    subject: "Delivery Status Notification (Failure)",
    bodyText: `Address not found\n\nYour message wasn't delivered to ${recipient} because the address couldn't be found.`,
    messageId: `<ndr-${crypto.randomUUID()}@googlemail.com>`,
    inReplyTo: null,
    internalDate: new Date(),
  } as never, createStepLogger()));
  const status = async () => (await db.select().from(mailboxes).where(eq(mailboxes.id, mailbox.id)))[0]!;

  await check("one bounce in 40 (2.5%) leaves the mailbox sending", async () => {
    const result = await bounceNotice(recipients[0]!);
    assert.deepEqual(result, { leadId: null, skipped: false });
    assert.equal((await status()).status, "connected");
  });

  await check("a second (5%, the default limit) pauses it with the numbers, and it stops sending", async () => {
    await bounceNotice(recipients[1]!);
    const row = await status();
    assert.equal(row.status, "disabled");
    assert.match(row.lastError ?? "", /2 of 40/);
    let calls = 0;
    await db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, mailbox.id));
    await runSchedulerTick({ send: async () => { calls += 1; throw new Error("a paused mailbox must not send"); }, now: new Date() });
    assert.equal(calls, 0);
  });
}

async function smallItemsScenario() {
  await check("a mailbox paused by hand stops sending; only a connected one can be paused", async () => {
    const { mailbox } = await mailboxWithQueuedLead("paused-by-hand");
    assert.equal(await runInOrganization(orgId, () => pauseMailbox(mailbox.id, "Alex")), true);
    assert.equal(await runInOrganization(orgId, () => pauseMailbox(mailbox.id, "Alex")), false);
    const [row] = await db.select().from(mailboxes).where(eq(mailboxes.id, mailbox.id));
    assert.equal(row!.status, "disabled");
    assert.match(row!.lastError ?? "", /Paused by Alex/);
    let calls = 0;
    await runSchedulerTick({ send: async () => { calls += 1; throw new Error("paused"); }, now: new Date() });
    assert.equal(calls, 0);
  });

  const report = (mailboxAddress: string, recipient: string, body: string) => runInOrganization(orgId, () => ingestGmailReply(mailboxAddress, {
    gmailMessageId: `ndr-${crypto.randomUUID()}`, threadId: null,
    fromEmail: "mailer-daemon@googlemail.com", fromName: "Mail Delivery Subsystem", toEmail: mailboxAddress,
    to: [], cc: [], replyTo: [], ccEmails: [],
    subject: "Delivery Status Notification (Failure)",
    bodyText: body.replace("{to}", recipient),
    messageId: `<ndr-${crypto.randomUUID()}@googlemail.com>`, inReplyTo: null, internalDate: new Date(),
  } as never, createStepLogger()));
  const leadStatus = async (leadId: string) => (await db.select().from(outreachLeads).where(eq(outreachLeads.id, leadId)))[0]!.sequenceStatus;
  const listed = async (email: string) => (await db.select().from(suppressionList)
    .where(and(eq(suppressionList.organizationId, orgId), eq(suppressionList.email, email)))).length > 0;

  await check("a full mailbox stops the lead but leaves the address off the suppression list; a missing one is listed", async () => {
    const { mailbox, lead } = await mailboxWithQueuedLead("soft");
    const [person] = await db.select().from(people).where(eq(people.id, lead.personId));
    await report(mailbox.emailAddress, person!.email!, "Your message wasn't delivered to {to} because the recipient's inbox is out of storage space. 552 5.2.2");
    assert.equal(await leadStatus(lead.id), "bounced");
    assert.equal(await listed(person!.email!), false);

    const { lead: other } = await mailboxWithQueuedLead("hard");
    const [ghost] = await db.select().from(people).where(eq(people.id, other.personId));
    await report(mailbox.emailAddress, ghost!.email!, "Your message wasn't delivered to {to} because the address couldn't be found. 550 5.1.1");
    assert.equal(await leadStatus(other.id), "bounced");
    assert.equal(await listed(ghost!.email!), true);
  });

  await check("an \"unsubscribe\" email from a lead puts them on the suppression list", async () => {
    const { mailbox, lead } = await mailboxWithQueuedLead("unsub");
    const [person] = await db.select().from(people).where(eq(people.id, lead.personId));
    const result = await runInOrganization(orgId, () => ingestGmailReply(mailbox.emailAddress, {
      gmailMessageId: `unsub-${crypto.randomUUID()}`, threadId: null,
      fromEmail: person!.email!, fromName: null, toEmail: mailbox.emailAddress,
      to: [], cc: [], replyTo: [], ccEmails: [],
      subject: "unsubscribe", bodyText: "",
      messageId: `<unsub-${crypto.randomUUID()}@lead.test>`, inReplyTo: null, internalDate: new Date(),
    } as never, createStepLogger()));
    assert.deepEqual(result, { leadId: null, skipped: false });
    assert.equal(await listed(person!.email!), true);
    assert.equal(await leadStatus(lead.id), "suppressed");
  });
}

// The scheduler opens each organization's scope itself, so the scenarios run outside one.
const [org] = await db.insert(organizations).values({ name: `Mailbox health e2e ${token}`, slug: `mailbox-health-e2e-${token}` }).returning();
orgId = org!.id;
await quotaScenario();
await refusalScenario();
await bounceScenario();
await smallItemsScenario();
console.log(`\n${passed} checks passed.`);
process.exit(0);
