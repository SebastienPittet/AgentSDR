import "server-only";

/**
 * The campaign-transfers job (docs/campaigns/transfers-plan.md): every run,
 * for each enabled rule, find the source campaign's leads that left it on
 * the rule's outcome (sequence ran out, email bounced, invitation never
 * accepted) and whose wait has passed, claim each in campaign_transfer_runs,
 * and enroll the person in the target campaign through the same entry
 * points an import or a referral uses. The decisions are pure, in
 * transfers.ts; this file only reads, claims and enrolls.
 *
 * Platform-wide job, one organization at a time in runInOrganization.
 * PAUSE_CAMPAIGN_TRANSFERS (or PEOPLE_MIGRATION_MODE) stops it.
 */
import { and, eq, inArray, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { crmPersonContactPolicies, crmRecords } from "@/lib/crm/schema";
import { companies, people } from "@/lib/leads/schema";
import { campaigns as linkedinCampaigns, leads as linkedinLeads } from "@/lib/linkedin/schema";
import { importLeads, IMPORT_FAILURE, type MappedLeadRow } from "@/lib/linkedin/importLeads";
import { isMigrationControlPaused } from "@/lib/migration/controls";
import { importRowsForCampaign, type ParsedRow } from "@/lib/outreach/leadImport";
import { outreachCampaigns, outreachEmails, outreachLeads } from "@/lib/outreach/schema";
import { currentOrganizationId, inOrg, runInOrganization } from "@/lib/tenancy/scope";
import { addPeopleToWhatsappCampaign } from "@/lib/whatsapp/campaigns/campaigns.server";
import { whatsappCampaignLeads, whatsappCampaigns } from "@/lib/whatsapp/schema";
import { campaignTransferRuns, campaignTransfers } from "./schema";
import {
  IN_FLIGHT_TRANSFER_MS,
  TRANSFER_BATCH_SIZE,
  decideTransfer,
  nextTransferAttemptAt,
  type CampaignTransferChannel,
  type CampaignTransferRunStatus,
} from "./transfers";

export type CampaignTransferRunSummary = {
  organizations: number;
  rules: number;
  transferred: number;
  skipped: number;
  failed: number;
};

type Rule = typeof campaignTransfers.$inferSelect;

/** A source enrollment that left on the rule's outcome. `finishedAt` is its last outreach: the wait counts from it. */
type FinishedLead = {
  leadId: string;
  personId: string;
  enrolledAt: Date | null;
  finishedAt: Date | null;
};

type EnrollOutcome = { status: Exclude<CampaignTransferRunStatus, "pending">; reason: string | null };

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

/** A timestamp for a raw SQL fragment: the driver does not serialize Date there. */
function ts(date: Date): SQL {
  return sql`${date.toISOString()}::timestamptz`;
}

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

// ── Reading finished enrollments ─────────────────────────────────────────────

/** Not yet in the ledger. Raw SQL, so the organization filter is written out. */
function notClaimed(channel: CampaignTransferChannel, leadId: SQL): SQL {
  return sql`not exists (
    select 1 from ${campaignTransferRuns}
    where ${campaignTransferRuns.organizationId} = ${currentOrganizationId()}
      and ${campaignTransferRuns.sourceChannel} = ${channel}
      and ${campaignTransferRuns.sourceLeadId} = ${leadId}
  )`;
}

/**
 * The rule's enrollments that left on its outcome: either new ones that are
 * due (left after `applies_from` and at least `delay_hours` ago, not yet
 * claimed), or exactly `leadIds` (a retry, whatever the ledger says).
 */
async function findFinished(rule: Rule, now: Date, leadIds?: string[]): Promise<FinishedLead[]> {
  if (leadIds && !leadIds.length) return [];
  const dueBefore = new Date(now.getTime() - rule.delayHours * 3_600_000);

  if (rule.sourceChannel === "email" && rule.outcome === "bounced") {
    const finishedAt = sql<Date | null>`max(${outreachEmails.sentAt})`;
    const rows = await db
      .select({ leadId: outreachLeads.id, personId: outreachLeads.personId, enrolledAt: outreachLeads.createdAt, finishedAt })
      .from(outreachLeads)
      .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
      .innerJoin(outreachEmails, and(eq(outreachEmails.leadId, outreachLeads.id), eq(outreachEmails.status, "sent")))
      .where(and(
        inOrg(outreachCampaigns),
        eq(outreachCampaigns.id, rule.sourceCampaignId),
        eq(outreachLeads.sequenceStatus, "bounced"),
        leadIds ? inArray(outreachLeads.id, leadIds) : notClaimed("email", sql`${outreachLeads.id}::text`),
      ))
      .groupBy(outreachLeads.id)
      .having(leadIds ? undefined : and(sql`${finishedAt} >= ${ts(rule.appliesFrom)}`, sql`${finishedAt} <= ${ts(dueBefore)}`))
      .limit(TRANSFER_BATCH_SIZE);
    return rows.map((row) => ({ ...row, enrolledAt: toDate(row.enrolledAt), finishedAt: toDate(row.finishedAt) }));
  }

  if (rule.sourceChannel === "linkedin" && rule.outcome === "not_accepted") {
    // An invitation still waiting: nothing but the invitation went out.
    const rows = await db
      .select({ leadId: linkedinLeads.id, personId: linkedinLeads.personId, enrolledAt: linkedinLeads.createdAt, finishedAt: linkedinLeads.requestSentAt })
      .from(linkedinLeads)
      .innerJoin(linkedinCampaigns, eq(linkedinCampaigns.id, linkedinLeads.campaignId))
      .where(and(
        inOrg(linkedinLeads),
        inOrg(linkedinCampaigns),
        eq(linkedinCampaigns.id, rule.sourceCampaignId),
        eq(linkedinLeads.status, "REQUEST_SENT"),
        ...(leadIds
          ? [inArray(linkedinLeads.id, leadIds)]
          : [
              sql`${linkedinLeads.requestSentAt} >= ${ts(rule.appliesFrom)}`,
              sql`${linkedinLeads.requestSentAt} <= ${ts(dueBefore)}`,
              notClaimed("linkedin", sql`${linkedinLeads.id}`),
            ]),
      ))
      .limit(TRANSFER_BATCH_SIZE);
    return rows.map((row) => ({ ...row, enrolledAt: toDate(row.enrolledAt), finishedAt: toDate(row.finishedAt) }));
  }

  if (rule.sourceChannel === "email") {
    const finishedAt = sql<Date | null>`max(${outreachEmails.sentAt})`;
    const rows = await db
      .select({ leadId: outreachLeads.id, personId: outreachLeads.personId, enrolledAt: outreachLeads.createdAt, finishedAt })
      .from(outreachLeads)
      .innerJoin(outreachCampaigns, eq(outreachCampaigns.id, outreachLeads.campaignId))
      .innerJoin(outreachEmails, and(eq(outreachEmails.leadId, outreachLeads.id), eq(outreachEmails.status, "sent")))
      .where(and(
        inOrg(outreachCampaigns),
        eq(outreachCampaigns.id, rule.sourceCampaignId),
        eq(outreachLeads.sequenceStatus, "sequence_completed"),
        // Ran out on its own: a stop or removal sets the same status without moving current_step.
        sql`${outreachLeads.currentStep} >= jsonb_array_length(${outreachCampaigns.sequence})`,
        sql`jsonb_array_length(${outreachCampaigns.sequence}) > 0`,
        leadIds ? inArray(outreachLeads.id, leadIds) : notClaimed("email", sql`${outreachLeads.id}::text`),
      ))
      .groupBy(outreachLeads.id)
      .having(leadIds ? undefined : and(sql`${finishedAt} >= ${ts(rule.appliesFrom)}`, sql`${finishedAt} <= ${ts(dueBefore)}`))
      .limit(TRANSFER_BATCH_SIZE);
    return rows.map((row) => ({ ...row, enrolledAt: toDate(row.enrolledAt), finishedAt: toDate(row.finishedAt) }));
  }

  if (rule.sourceChannel === "whatsapp") {
    const rows = await db
      .select({
        leadId: whatsappCampaignLeads.id,
        personId: whatsappCampaignLeads.personId,
        enrolledAt: whatsappCampaignLeads.createdAt,
        finishedAt: whatsappCampaignLeads.lastSentAt,
      })
      .from(whatsappCampaignLeads)
      .innerJoin(whatsappCampaigns, eq(whatsappCampaigns.id, whatsappCampaignLeads.campaignId))
      .where(and(
        inOrg(whatsappCampaigns),
        eq(whatsappCampaigns.id, rule.sourceCampaignId),
        eq(whatsappCampaignLeads.status, "completed"),
        ...(leadIds
          ? [inArray(whatsappCampaignLeads.id, leadIds)]
          : [
              sql`${whatsappCampaignLeads.lastSentAt} >= ${ts(rule.appliesFrom)}`,
              lte(whatsappCampaignLeads.lastSentAt, dueBefore),
              notClaimed("whatsapp", sql`${whatsappCampaignLeads.id}::text`),
            ]),
      ))
      .limit(TRANSFER_BATCH_SIZE);
    return rows.map((row) => ({ ...row, enrolledAt: toDate(row.enrolledAt), finishedAt: toDate(row.finishedAt) }));
  }

  // LinkedIn: greatest() ignores nulls, so this is the latest message that went out.
  const finishedAt = sql<Date | null>`greatest(${linkedinLeads.acceptMessageSentAt}, ${linkedinLeads.followUp1SentAt}, ${linkedinLeads.followUp2SentAt}, ${linkedinLeads.followUp3SentAt})`;
  const rows = await db
    .select({ leadId: linkedinLeads.id, personId: linkedinLeads.personId, enrolledAt: linkedinLeads.createdAt, finishedAt })
    .from(linkedinLeads)
    .innerJoin(linkedinCampaigns, eq(linkedinCampaigns.id, linkedinLeads.campaignId))
    .where(and(
      inOrg(linkedinLeads),
      inOrg(linkedinCampaigns),
      eq(linkedinCampaigns.id, rule.sourceCampaignId),
      eq(linkedinLeads.status, "COMPLETED"),
      ...(leadIds
        ? [inArray(linkedinLeads.id, leadIds)]
        : [
            sql`${finishedAt} >= ${ts(rule.appliesFrom)}`,
            sql`${finishedAt} <= ${ts(dueBefore)}`,
            notClaimed("linkedin", sql`${linkedinLeads.id}`),
          ]),
    ))
    .limit(TRANSFER_BATCH_SIZE);
  return rows.map((row) => ({ ...row, enrolledAt: toDate(row.enrolledAt), finishedAt: toDate(row.finishedAt) }));
}

/** The target campaign, if it is this organization's and still there. */
export async function loadTransferTarget(channel: CampaignTransferChannel, campaignId: string): Promise<{ id: string; name: string } | null> {
  if (channel === "email") {
    const [row] = await db.select({ id: outreachCampaigns.id, name: outreachCampaigns.name }).from(outreachCampaigns)
      .where(and(inOrg(outreachCampaigns), sql`${outreachCampaigns.id}::text = ${campaignId}`)).limit(1);
    return row ?? null;
  }
  if (channel === "whatsapp") {
    const [row] = await db.select({ id: whatsappCampaigns.id, name: whatsappCampaigns.name }).from(whatsappCampaigns)
      .where(and(inOrg(whatsappCampaigns), sql`${whatsappCampaigns.id}::text = ${campaignId}`, sql`${whatsappCampaigns.archivedAt} is null`)).limit(1);
    return row ?? null;
  }
  const [row] = await db.select({ id: linkedinCampaigns.id, name: linkedinCampaigns.name }).from(linkedinCampaigns)
    .where(and(inOrg(linkedinCampaigns), eq(linkedinCampaigns.id, campaignId))).limit(1);
  return row ?? null;
}

// ── The person ───────────────────────────────────────────────────────────────

async function loadPerson(personId: string) {
  const [row] = await db
    .select({ person: people, company: companies, doNotContact: crmPersonContactPolicies.doNotContact })
    .from(people)
    .leftJoin(companies, eq(companies.id, people.companyId))
    .leftJoin(crmPersonContactPolicies, eq(crmPersonContactPolicies.personId, people.id))
    .where(and(inOrg(people), eq(people.id, personId)))
    .limit(1);
  if (!row) return null;
  const [inbound] = await db
    .select({ lastInboundAt: sql<Date | null>`max(${crmRecords.lastInboundAt})` })
    .from(crmRecords)
    .where(and(inOrg(crmRecords), eq(crmRecords.personId, personId)));
  return { ...row, doNotContact: row.doNotContact ?? false, lastInboundAt: toDate(inbound?.lastInboundAt) };
}

type LoadedPerson = NonNullable<Awaited<ReturnType<typeof loadPerson>>>;

// ── Enrolling ────────────────────────────────────────────────────────────────

/** Adds the person to the target campaign the way an import does; duplicates and suppression are the entry point's own. */
async function enroll(channel: CampaignTransferChannel, campaignId: string, loaded: LoadedPerson): Promise<EnrollOutcome> {
  const { person, company } = loaded;

  if (channel === "email") {
    const row: ParsedRow = {
      email: person.email ?? "",
      linkedinUrl: person.linkedinUrl,
      firstName: person.firstName,
      lastName: person.lastName,
      company: company?.name ?? null,
      domain: company?.domain ?? null,
      companyLinkedinUrl: company?.linkedinUrl ?? null,
      title: person.title,
      customFields: {},
    };
    const outcome = await importRowsForCampaign(campaignId, [row], { source: "api", filename: null, mapping: {}, firstRow: 0 });
    if ("error" in outcome) return { status: "failed", reason: outcome.error };
    if (outcome.imported > 0) return { status: "transferred", reason: null };
    if (outcome.skippedSuppressed > 0) return { status: "skipped", reason: "On the suppression list" };
    if (outcome.skippedDuplicate > 0) return { status: "skipped", reason: "Already in this campaign" };
    return { status: "failed", reason: outcome.failed[0]?.error ?? "Not added" };
  }

  if (channel === "whatsapp") {
    const outcome = await addPeopleToWhatsappCampaign(campaignId, [person.id]);
    if (outcome.added > 0) return { status: "transferred", reason: null };
    if (outcome.skippedDuplicate > 0) return { status: "skipped", reason: "Already in this campaign" };
    return { status: "skipped", reason: "No usable phone number" };
  }

  const row: MappedLeadRow = {
    linkedinUrl: person.linkedinUrl ?? "",
    email: person.email,
    firstName: person.firstName,
    lastName: person.lastName,
    name: person.fullName,
    headline: person.title,
    location: null,
    profilePictureUrl: null,
    companyName: company?.name ?? null,
    companyDomain: company?.domain ?? null,
    companyLinkedinUrl: company?.linkedinUrl ?? null,
    campaignId,
    campaignName: null,
    invitationMessage: null,
    acceptanceMessage: null,
    followUp1Message: null,
    followUp2Message: null,
    followUp3Message: null,
  };
  const outcome = await importLeads([row], { campaignId, attachCampaignToExisting: true });
  if (outcome.created + outcome.attached > 0) return { status: "transferred", reason: null };
  const reason = outcome.errors[0] ?? "Not added";
  return reason === IMPORT_FAILURE.ALREADY_EXISTS
    ? { status: "skipped", reason: "Already in this campaign" }
    : { status: "failed", reason };
}

/**
 * A lead moved on for not accepting leaves its LinkedIn campaign: CANCELLED,
 * so an acceptance that comes later sends no acceptance message (the
 * connection-accepted webhook only advances REQUEST_SENT leads). Only while
 * still REQUEST_SENT, so an acceptance that won the race is left alone.
 */
async function leaveLinkedinCampaign(leadId: string): Promise<void> {
  await db.update(linkedinLeads)
    .set({ status: "CANCELLED", updatedAt: new Date() })
    .where(and(inOrg(linkedinLeads), eq(linkedinLeads.id, leadId), eq(linkedinLeads.status, "REQUEST_SENT")));
}

// ── Claims ───────────────────────────────────────────────────────────────────

/** A new claim, or null when another run holds this lead already. */
async function claim(rule: Rule, lead: FinishedLead, now: Date): Promise<{ id: string; attempts: number } | null> {
  const [row] = await db
    .insert(campaignTransferRuns)
    .values({
      organizationId: currentOrganizationId(),
      transferId: rule.id,
      sourceChannel: rule.sourceChannel,
      sourceLeadId: lead.leadId,
      personId: lead.personId,
      targetChannel: rule.targetChannel,
      targetCampaignId: rule.targetCampaignId,
      status: "pending",
      attempts: 1,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: campaignTransferRuns.id, attempts: campaignTransferRuns.attempts });
  return row ?? null;
}

/** Failed claims whose back-off has passed, and pending claims abandoned by a crash: taken again, one attempt more. */
async function reclaimDue(rule: Rule, now: Date): Promise<Map<string, { id: string; attempts: number }>> {
  const staleBefore = new Date(now.getTime() - IN_FLIGHT_TRANSFER_MS);
  const due = and(
    inOrg(campaignTransferRuns),
    eq(campaignTransferRuns.transferId, rule.id),
    or(
      and(eq(campaignTransferRuns.status, "failed"), lte(campaignTransferRuns.nextAttemptAt, now)),
      and(eq(campaignTransferRuns.status, "pending"), lt(campaignTransferRuns.updatedAt, staleBefore)),
    ),
  );
  const rows = await db
    .update(campaignTransferRuns)
    .set({ status: "pending", attempts: sql`${campaignTransferRuns.attempts} + 1`, nextAttemptAt: null, updatedAt: now })
    .where(and(
      due,
      inArray(
        campaignTransferRuns.id,
        db.select({ id: campaignTransferRuns.id }).from(campaignTransferRuns)
          .where(due)
          .orderBy(campaignTransferRuns.updatedAt)
          .limit(TRANSFER_BATCH_SIZE),
      ),
    ))
    .returning({ id: campaignTransferRuns.id, attempts: campaignTransferRuns.attempts, sourceLeadId: campaignTransferRuns.sourceLeadId });
  return new Map(rows.map((row) => [row.sourceLeadId, { id: row.id, attempts: row.attempts }]));
}

async function settle(claimId: string, outcome: EnrollOutcome, attempts: number, now: Date): Promise<void> {
  await db
    .update(campaignTransferRuns)
    .set({
      status: outcome.status,
      reason: outcome.reason,
      nextAttemptAt: outcome.status === "failed" ? nextTransferAttemptAt(attempts, now) : null,
      updatedAt: now,
    })
    .where(and(inOrg(campaignTransferRuns), eq(campaignTransferRuns.id, claimId)));
}

// ── The run ──────────────────────────────────────────────────────────────────

async function transferOne(
  rule: Rule,
  lead: FinishedLead,
  held: { id: string; attempts: number },
  now: Date,
  summary: CampaignTransferRunSummary,
): Promise<void> {
  let outcome: EnrollOutcome;
  try {
    const loaded = await loadPerson(lead.personId);
    if (!loaded) {
      outcome = { status: "skipped", reason: "The person is no longer in this organization" };
    } else {
      const decision = decideTransfer(
        { targetChannel: rule.targetChannel, delayHours: rule.delayHours, appliesFrom: rule.appliesFrom },
        {
          finishedAt: lead.finishedAt,
          enrolledAt: lead.enrolledAt,
          lastInboundAt: loaded.lastInboundAt,
          doNotContact: loaded.doNotContact,
          email: loaded.person.email,
          linkedinUrl: loaded.person.linkedinUrl,
          phone: loaded.person.phone,
        },
        now,
      );
      outcome = decision.action === "enroll"
        ? await enroll(rule.targetChannel, rule.targetCampaignId, loaded)
        // A retried claim is always past its wait; a new one was selected as due.
        : { status: "skipped", reason: decision.action === "skip" ? decision.reason : "Not due" };
      if (outcome.status === "transferred" && rule.outcome === "not_accepted") await leaveLinkedinCampaign(lead.leadId);
    }
  } catch (error) {
    outcome = { status: "failed", reason: errorMessage(error) };
  }
  await settle(held.id, outcome, held.attempts, now);
  summary[outcome.status] += 1;
}

async function runRule(rule: Rule, now: Date, summary: CampaignTransferRunSummary): Promise<void> {
  if (!(await loadTransferTarget(rule.targetChannel, rule.targetCampaignId))) {
    console.warn(`[campaigns/transfers] Rule ${rule.id}: target ${rule.targetChannel} campaign ${rule.targetCampaignId} not found; skipped.`);
    return;
  }
  summary.rules += 1;

  const retries = await reclaimDue(rule, now);
  for (const lead of await findFinished(rule, now, [...retries.keys()])) {
    await transferOne(rule, lead, retries.get(lead.leadId)!, now, summary);
    retries.delete(lead.leadId);
  }
  // A retried lead that no longer reads as finished (stopped, reset, accepted, deleted) is not moved.
  for (const held of retries.values()) {
    await settle(held.id, { status: "skipped", reason: "No longer finished in the source campaign" }, held.attempts, now);
    summary.skipped += 1;
  }

  for (const lead of await findFinished(rule, now)) {
    const held = await claim(rule, lead, now);
    if (held) await transferOne(rule, lead, held, now, summary);
  }
}

async function runOrganization(now: Date, summary: CampaignTransferRunSummary): Promise<void> {
  const rules = await db.select().from(campaignTransfers)
    .where(and(inOrg(campaignTransfers), eq(campaignTransfers.enabled, true)))
    .orderBy(campaignTransfers.createdAt);
  for (const rule of rules) {
    try {
      await runRule(rule, now, summary);
    } catch (error) {
      console.error(`[campaigns/transfers] Rule ${rule.id} failed:`, errorMessage(error));
    }
  }
}

/** One pass over every organization with an enabled transfer. */
export async function runCampaignTransfers(options: { now?: Date } = {}): Promise<CampaignTransferRunSummary> {
  const summary: CampaignTransferRunSummary = { organizations: 0, rules: 0, transferred: 0, skipped: 0, failed: 0 };
  if (isMigrationControlPaused("campaignTransfers")) return summary;
  const now = options.now ?? new Date();
  // Platform-wide on purpose: this is how the job finds which organizations to visit.
  const organizations = await db
    .selectDistinct({ organizationId: campaignTransfers.organizationId })
    .from(campaignTransfers)
    .where(eq(campaignTransfers.enabled, true));
  for (const { organizationId } of organizations) {
    summary.organizations += 1;
    try {
      await runInOrganization(organizationId, () => runOrganization(now, summary));
    } catch (error) {
      console.error(`[campaigns/transfers] Organization ${organizationId} failed:`, errorMessage(error));
    }
  }
  return summary;
}
