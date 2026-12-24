import { describe, expect, test } from "bun:test";
import {
  MIN_NOT_ACCEPTED_DELAY_HOURS,
  TRANSFER_OUTCOMES_BY_CHANNEL,
  defaultTransferDelayHours,
  excludedTargetChannel,
  transferDelayChoices,
  DEFAULT_TRANSFER_DELAY_HOURS,
  MAX_TRANSFER_ATTEMPTS,
  MAX_TRANSFER_DELAY_HOURS,
  TRANSFER_RETRY_MS,
  decideTransfer,
  emailSequenceRanOut,
  linkedinFinishedAt,
  missingAddressReason,
  nextTransferAttemptAt,
  parseCampaignTransferInput,
  parseTransferSource,
  parseTransferTargetKey,
  TRANSFER_DELAY_CHOICES,
  transferDelayLabel,
  transferTargetKey,
  transferDueAt,
  type TransferCandidate,
  type TransferRule,
} from "./transfers";

const SOURCE = { channel: "email" as const, campaignId: "11111111-1111-4111-8111-111111111111" };
const HOUR = 3_600_000;

describe("parseCampaignTransferInput", () => {
  test("accepts a target and fills the defaults", () => {
    expect(parseCampaignTransferInput({ targetChannel: "whatsapp", targetCampaignId: " wa-1 " }, SOURCE)).toEqual({
      ok: true,
      value: { targetChannel: "whatsapp", targetCampaignId: "wa-1", delayHours: DEFAULT_TRANSFER_DELAY_HOURS, enabled: true },
    });
  });

  test("keeps a given delay and enabled flag", () => {
    const parsed = parseCampaignTransferInput({ targetChannel: "linkedin", targetCampaignId: "cuid1", delayHours: 0, enabled: false }, SOURCE);
    expect(parsed).toEqual({ ok: true, value: { targetChannel: "linkedin", targetCampaignId: "cuid1", delayHours: 0, enabled: false } });
  });

  test("refuses anything that is not an object", () => {
    expect(parseCampaignTransferInput(null, SOURCE).ok).toBe(false);
    expect(parseCampaignTransferInput([], SOURCE).ok).toBe(false);
    expect(parseCampaignTransferInput("email", SOURCE).ok).toBe(false);
  });

  test("refuses an unknown channel or a missing campaign", () => {
    expect(parseCampaignTransferInput({ targetChannel: "sms", targetCampaignId: "x" }, SOURCE).ok).toBe(false);
    expect(parseCampaignTransferInput({ targetChannel: "email", targetCampaignId: "  " }, SOURCE).ok).toBe(false);
    expect(parseCampaignTransferInput({ targetChannel: "email" }, SOURCE).ok).toBe(false);
  });

  test("refuses moving a campaign's leads into itself, but not into a same-id campaign of another channel", () => {
    expect(parseCampaignTransferInput({ targetChannel: "email", targetCampaignId: SOURCE.campaignId }, SOURCE)).toEqual({
      ok: false,
      error: "A campaign cannot move its leads into itself",
    });
    expect(parseCampaignTransferInput({ targetChannel: "whatsapp", targetCampaignId: SOURCE.campaignId }, SOURCE).ok).toBe(true);
  });

  test("refuses a delay out of range or not whole", () => {
    for (const delayHours of [-1, MAX_TRANSFER_DELAY_HOURS + 1, 1.5, "24", Number.NaN]) {
      expect(parseCampaignTransferInput({ targetChannel: "email", targetCampaignId: "x", delayHours }, SOURCE).ok).toBe(false);
    }
    expect(parseCampaignTransferInput({ targetChannel: "email", targetCampaignId: "x", delayHours: MAX_TRANSFER_DELAY_HOURS }, SOURCE).ok).toBe(true);
  });

  test("refuses an enabled flag that is not a boolean", () => {
    expect(parseCampaignTransferInput({ targetChannel: "email", targetCampaignId: "x", enabled: "yes" }, SOURCE).ok).toBe(false);
  });
});

describe("transferDueAt", () => {
  test("adds the delay to the last message", () => {
    const finished = new Date("2026-12-01T10:00:00Z");
    expect(transferDueAt(finished, 72).toISOString()).toBe("2026-12-04T10:00:00.000Z");
    expect(transferDueAt(finished, 0).toISOString()).toBe(finished.toISOString());
    expect(transferDueAt(finished, -5).toISOString()).toBe(finished.toISOString());
  });
});

describe("linkedinFinishedAt", () => {
  test("takes the latest message", () => {
    expect(
      linkedinFinishedAt({
        acceptMessageSentAt: new Date("2026-11-01T00:00:00Z"),
        followUp1SentAt: new Date("2026-11-05T00:00:00Z"),
        followUp2SentAt: null,
        followUp3SentAt: new Date("2026-11-03T00:00:00Z"),
      })?.toISOString(),
    ).toBe("2026-11-05T00:00:00.000Z");
  });

  test("is null when nothing went out after the invitation", () => {
    expect(linkedinFinishedAt({ acceptMessageSentAt: null, followUp1SentAt: null, followUp2SentAt: null, followUp3SentAt: null })).toBeNull();
  });
});

describe("emailSequenceRanOut", () => {
  test("only a lead that sent its last step", () => {
    expect(emailSequenceRanOut({ sequenceStatus: "sequence_completed", currentStep: 3 }, 3)).toBe(true);
    expect(emailSequenceRanOut({ sequenceStatus: "sequence_completed", currentStep: 4 }, 3)).toBe(true);
  });

  test("not a lead stopped or removed by hand before the end", () => {
    expect(emailSequenceRanOut({ sequenceStatus: "sequence_completed", currentStep: 1 }, 3)).toBe(false);
  });

  test("not a lead in any other state", () => {
    for (const sequenceStatus of ["pending", "in_follow_up", "replied", "bounced", "suppressed", "failed"]) {
      expect(emailSequenceRanOut({ sequenceStatus, currentStep: 3 }, 3)).toBe(false);
    }
  });

  test("not a campaign without steps", () => {
    expect(emailSequenceRanOut({ sequenceStatus: "sequence_completed", currentStep: 0 }, 0)).toBe(false);
  });
});

describe("missingAddressReason", () => {
  const nobody = { email: null, linkedinUrl: null, phone: " " };
  test("names what the channel needs", () => {
    expect(missingAddressReason("email", nobody)).toBe("No email address");
    expect(missingAddressReason("linkedin", nobody)).toBe("No LinkedIn profile");
    expect(missingAddressReason("whatsapp", nobody)).toBe("No phone number");
    expect(missingAddressReason("whatsapp", { ...nobody, phone: "+41790000000" })).toBeNull();
  });
});

describe("decideTransfer", () => {
  const appliesFrom = new Date("2026-12-01T00:00:00Z");
  const rule: TransferRule = { targetChannel: "whatsapp", delayHours: 72, appliesFrom };
  const finishedAt = new Date("2026-12-02T09:00:00Z");
  const candidate: TransferCandidate = {
    finishedAt,
    enrolledAt: new Date("2026-11-20T00:00:00Z"),
    lastInboundAt: null,
    doNotContact: false,
    email: "lead@example.com",
    linkedinUrl: null,
    phone: "+41790000000",
  };
  const due = new Date(finishedAt.getTime() + 72 * HOUR);

  test("enrolls once the wait has passed", () => {
    expect(decideTransfer(rule, candidate, due)).toEqual({ action: "enroll" });
  });

  test("waits until the delay after the last message", () => {
    expect(decideTransfer(rule, candidate, new Date(due.getTime() - 1))).toEqual({ action: "wait", until: due });
  });

  test("skips a lead that finished before the rule was saved", () => {
    expect(decideTransfer({ ...rule, appliesFrom: new Date(finishedAt.getTime() + 1) }, candidate, due)).toEqual({
      action: "skip",
      reason: "Finished before the transfer was set up",
    });
  });

  test("skips a lead with no message sent", () => {
    expect(decideTransfer(rule, { ...candidate, finishedAt: null }, due).action).toBe("skip");
  });

  test("skips Do Not Contact", () => {
    expect(decideTransfer(rule, { ...candidate, doNotContact: true }, due)).toEqual({ action: "skip", reason: "Do Not Contact" });
  });

  test("skips a lead who replied after being enrolled, even after the last message", () => {
    const late = new Date(finishedAt.getTime() + HOUR);
    expect(decideTransfer(rule, { ...candidate, lastInboundAt: late }, due)).toEqual({ action: "skip", reason: "They replied" });
    expect(decideTransfer(rule, { ...candidate, lastInboundAt: candidate.enrolledAt }, due).action).toBe("skip");
  });

  test("still moves a lead whose only reply predates this enrollment", () => {
    expect(decideTransfer(rule, { ...candidate, lastInboundAt: new Date("2026-01-01T00:00:00Z") }, due)).toEqual({ action: "enroll" });
  });

  test("uses the last message when the enrollment date is unknown", () => {
    const before = new Date(finishedAt.getTime() - HOUR);
    expect(decideTransfer(rule, { ...candidate, enrolledAt: null, lastInboundAt: before }, due)).toEqual({ action: "enroll" });
  });

  test("skips a person who cannot be reached on the target channel", () => {
    expect(decideTransfer(rule, { ...candidate, phone: null }, due)).toEqual({ action: "skip", reason: "No phone number" });
    expect(decideTransfer({ ...rule, targetChannel: "linkedin" }, candidate, due)).toEqual({ action: "skip", reason: "No LinkedIn profile" });
  });

  test("an immediate rule moves the lead at the last message", () => {
    expect(decideTransfer({ ...rule, delayHours: 0 }, candidate, finishedAt)).toEqual({ action: "enroll" });
  });
});

describe("nextTransferAttemptAt", () => {
  const now = new Date("2026-12-10T00:00:00Z");
  test("backs off, then gives up", () => {
    expect(nextTransferAttemptAt(1, now)?.getTime()).toBe(now.getTime() + TRANSFER_RETRY_MS);
    expect(nextTransferAttemptAt(2, now)?.getTime()).toBe(now.getTime() + 2 * TRANSFER_RETRY_MS);
    expect(nextTransferAttemptAt(MAX_TRANSFER_ATTEMPTS, now)).toBeNull();
  });
});

describe("parseTransferSource", () => {
  const params = (values: Record<string, string>) => new URLSearchParams(values);
  test("reads the channel and campaign; the outcome defaults to finished", () => {
    expect(parseTransferSource(params({ channel: "linkedin", campaignId: " abc " }))).toEqual({ ok: true, value: { channel: "linkedin", campaignId: "abc", outcome: "finished" } });
  });
  test("an outcome must be one the channel offers", () => {
    expect(parseTransferSource(params({ channel: "email", campaignId: "a", outcome: "bounced" }))).toEqual({ ok: true, value: { channel: "email", campaignId: "a", outcome: "bounced" } });
    expect(parseTransferSource(params({ channel: "linkedin", campaignId: "a", outcome: "not_accepted" })).ok).toBe(true);
    expect(parseTransferSource(params({ channel: "linkedin", campaignId: "a", outcome: "bounced" })).ok).toBe(false);
    expect(parseTransferSource(params({ channel: "whatsapp", campaignId: "a", outcome: "not_accepted" })).ok).toBe(false);
    expect(parseTransferSource(params({ channel: "email", campaignId: "a", outcome: "later" })).ok).toBe(false);
  });
  test("refuses a missing or unknown channel, or no campaign", () => {
    expect(parseTransferSource(params({ campaignId: "abc" })).ok).toBe(false);
    expect(parseTransferSource(params({ channel: "calls", campaignId: "abc" })).ok).toBe(false);
    expect(parseTransferSource(params({ channel: "email" })).ok).toBe(false);
    expect(parseTransferSource(params({ channel: "email", campaignId: "x".repeat(65) })).ok).toBe(false);
  });
});

describe("card helpers", () => {
  test("labels the wait in days, else hours", () => {
    expect(TRANSFER_DELAY_CHOICES.map(transferDelayLabel)).toEqual(["Right away", "1 day", "2 days", "3 days", "5 days", "7 days", "14 days", "30 days"]);
    expect(transferDelayLabel(36)).toBe("36 hours");
    expect(transferDelayLabel(1)).toBe("1 hour");
  });

  test("a target key round-trips, LinkedIn cuids and uuids alike", () => {
    for (const [channel, id] of [["email", "11111111-1111-4111-8111-111111111111"], ["linkedin", "ckx9z0abc"]] as const) {
      expect(parseTransferTargetKey(transferTargetKey(channel, id))).toEqual({ channel, campaignId: id });
    }
    expect(parseTransferTargetKey("none")).toBeNull();
    expect(parseTransferTargetKey("sms:1")).toBeNull();
    expect(parseTransferTargetKey("email:")).toBeNull();
  });
});

describe("outcomes other than finished", () => {
  const email = { channel: "email" as const, campaignId: "e1", outcome: "bounced" as const };
  const linkedin = { channel: "linkedin" as const, campaignId: "l1", outcome: "not_accepted" as const };

  test("each channel offers its own outcomes", () => {
    expect(TRANSFER_OUTCOMES_BY_CHANNEL).toEqual({ email: ["finished", "bounced"], linkedin: ["finished", "not_accepted"], whatsapp: ["finished"] });
  });
  test("a bounced lead cannot go to another email campaign", () => {
    expect(parseCampaignTransferInput({ targetChannel: "email", targetCampaignId: "e2" }, email).ok).toBe(false);
    expect(parseCampaignTransferInput({ targetChannel: "linkedin", targetCampaignId: "l1" }, email)).toEqual({
      ok: true,
      value: { targetChannel: "linkedin", targetCampaignId: "l1", delayHours: 0, enabled: true },
    });
  });
  test("a pending invitation cannot go to another LinkedIn campaign, and waits at least a week", () => {
    expect(parseCampaignTransferInput({ targetChannel: "linkedin", targetCampaignId: "l2" }, linkedin).ok).toBe(false);
    expect(parseCampaignTransferInput({ targetChannel: "email", targetCampaignId: "e1", delayHours: 72 }, linkedin).ok).toBe(false);
    const ok = parseCampaignTransferInput({ targetChannel: "email", targetCampaignId: "e1" }, linkedin);
    expect(ok.ok && ok.value.delayHours).toBe(336);
  });
  test("the card offers waits of a week or more for invitations", () => {
    expect(transferDelayChoices("not_accepted").every((hours) => hours >= MIN_NOT_ACCEPTED_DELAY_HOURS)).toBe(true);
    expect(transferDelayChoices("finished")).toContain(0);
    expect(excludedTargetChannel("finished")).toBeNull();
    expect(defaultTransferDelayHours("finished")).toBe(DEFAULT_TRANSFER_DELAY_HOURS);
  });
});
