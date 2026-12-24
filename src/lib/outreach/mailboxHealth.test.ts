import { describe, expect, test } from "bun:test";
import { bouncePauseMessage, bounceRateVerdict, bounceWindowStart, failedMailboxError, MAILBOX_REFUSALS_BEFORE_FAILED, MIN_SENT_FOR_BOUNCE_RATE, mailboxAlertRecipients, refusalVerdict } from "./mailboxHealth";

describe("mailbox health", () => {
  test("a refusal rests the mailbox until enough come in a row", () => {
    expect(refusalVerdict(1)).toBe("rest");
    expect(refusalVerdict(MAILBOX_REFUSALS_BEFORE_FAILED - 1)).toBe("rest");
    expect(refusalVerdict(MAILBOX_REFUSALS_BEFORE_FAILED)).toBe("mark_failed");
    expect(refusalVerdict(MAILBOX_REFUSALS_BEFORE_FAILED + 4)).toBe("mark_failed");
  });

  test("the stored error says what happened and what to do", () => {
    const message = failedMailboxError(3, "unauthorized_client");
    expect(message).toContain("3 times in a row");
    expect(message).toContain("Test connection");
    expect(message).toContain("unauthorized_client");
  });

  test("owners and admins are told, each once; members and people without an email are not", () => {
    expect(mailboxAlertRecipients([
      { email: "owner@acme.test", role: "owner" },
      { email: "Owner@acme.test", role: "admin" },
      { email: "admin@acme.test", role: "member,admin" },
      { email: "rep@acme.test", role: "member" },
      { email: null, role: "admin" },
      { email: "  ", role: "owner" },
    ])).toEqual(["owner@acme.test", "admin@acme.test"]);
  });
});

describe("bounce rate", () => {
  test("pauses at the organization's percentage, once enough was sent to judge", () => {
    expect(bounceRateVerdict({ sent: 40, bounced: 2 }, 5)).toEqual({ pause: true, percent: 5 });
    expect(bounceRateVerdict({ sent: 40, bounced: 1 }, 5).pause).toBe(false);
    // 3 of 10 is 30%, but 10 emails say nothing yet.
    expect(bounceRateVerdict({ sent: MIN_SENT_FOR_BOUNCE_RATE - 1, bounced: 6 }, 5).pause).toBe(false);
    expect(bounceRateVerdict({ sent: 0, bounced: 0 }, 5)).toEqual({ pause: false, percent: 0 });
  });

  test("the window is the last 7 days, or since the mailbox was resumed", () => {
    const now = new Date("2026-12-16T12:00:00.000Z");
    expect(bounceWindowStart(now, null).toISOString()).toBe("2026-12-09T12:00:00.000Z");
    expect(bounceWindowStart(now, new Date("2026-11-01T00:00:00.000Z")).toISOString()).toBe("2026-12-09T12:00:00.000Z");
    const resumed = new Date("2026-12-15T08:00:00.000Z");
    expect(bounceWindowStart(now, resumed)).toEqual(resumed);
  });

  test("the paused message gives the numbers and the way back", () => {
    const message = bouncePauseMessage({ sent: 40, bounced: 3 }, 7.5, 5);
    expect(message).toContain("3 of 40");
    expect(message).toContain("7.5%");
    expect(message).toContain("Resume");
  });
});
