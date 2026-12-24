import { describe, expect, test } from "bun:test";
import { classifySendError, EmailSendError, quotaRestUntil, RATE_LIMIT_BACKOFF_MS } from "./sendErrors";

function systemError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

function httpError(status: number, message: string) {
  return Object.assign(new Error(message), { response: { status } });
}

describe("classifySendError", () => {
  test("a DNS failure signing in to Google never sent anything", () => {
    const err = new EmailSendError(
      "auth",
      systemError("EAI_AGAIN", "request to https://oauth2.googleapis.com/token failed, reason: getaddrinfo EAI_AGAIN oauth2.googleapis.com"),
    );
    expect(classifySendError(err).kind).toBe("not_sent");
  });

  test("the DNS code is found through a wrapped cause too", () => {
    const inner = systemError("EAI_AGAIN", "getaddrinfo EAI_AGAIN gmail.googleapis.com");
    const outer = Object.assign(new Error("request failed"), { cause: inner });
    expect(classifySendError(new EmailSendError("send", outer)).kind).toBe("not_sent");
  });

  test("delegation refused is the mailbox's problem, not the lead's", () => {
    const err = new EmailSendError(
      "auth",
      httpError(401, "unauthorized_client: Client is unauthorized to retrieve access tokens using this method"),
    );
    expect(classifySendError(err).kind).toBe("mailbox");
    expect(classifySendError(new EmailSendError("auth", new Error("invalid_grant: No valid verifier for issuer"))).kind).toBe("mailbox");
  });

  test("Gmail answering with an error means it did not take the message", () => {
    expect(classifySendError(new EmailSendError("send", httpError(500, "Error 500 (Server Error)"))).kind).toBe("not_sent");
    expect(classifySendError(new EmailSendError("send", httpError(400, "Invalid To header"))).kind).toBe("not_sent");
    expect(classifySendError(new EmailSendError("send", httpError(403, "Delegation denied for x@y.com"))).kind).toBe("mailbox");
  });

  test("a connection that dropped mid-send may have reached Gmail", () => {
    expect(classifySendError(new EmailSendError("send", systemError("ECONNRESET", "socket hang up"))).kind).toBe("uncertain");
    expect(classifySendError(new EmailSendError("send", systemError("ETIMEDOUT", "timed out"))).kind).toBe("uncertain");
  });

  test("an error that did not come from sendEmail is never assumed unsent", () => {
    expect(classifySendError(new Error("boom")).kind).toBe("uncertain");
  });

  test("building the message failed before anything was sent", () => {
    expect(classifySendError(new EmailSendError("prepare", new Error("bad address"))).kind).toBe("not_sent");
  });
});

describe("sending limits", () => {
  test("a sending limit is the mailbox's, never the lead's attempt", () => {
    const daily = classifySendError(new EmailSendError("send", httpError(403, "Daily user sending quota exceeded.")));
    expect(daily).toMatchObject({ kind: "quota", limit: "daily" });
    const named = classifySendError(new EmailSendError("send", httpError(429, "User-rate limit exceeded.  Retry after 2026-12-17T08:15:00.000Z")));
    expect(named).toMatchObject({ kind: "quota", limit: "daily" });
    expect(named.retryAt?.toISOString()).toBe("2026-12-17T08:15:00.000Z");
    expect(classifySendError(new EmailSendError("send", httpError(429, "Too many requests"))).limit).toBe("rate");
    expect(classifySendError(new EmailSendError("send", httpError(403, "User-rate limit exceeded"))).limit).toBe("rate");
  });

  test("a limit refusal is still a mailbox problem when access is refused", () => {
    expect(classifySendError(new EmailSendError("send", httpError(403, "Delegation denied for x@y.com"))).kind).toBe("mailbox");
  });

  const now = new Date("2026-12-16T10:00:00.000Z");

  test("rests until the time Gmail names, within sane bounds", () => {
    const at = new Date("2026-12-16T20:00:00.000Z");
    expect(quotaRestUntil({ kind: "quota", message: "", limit: "daily", retryAt: at }, now, "UTC")).toEqual(at);
    const past = new Date("2026-12-15T00:00:00.000Z");
    expect(quotaRestUntil({ kind: "quota", message: "", retryAt: past }, now, "UTC").getTime()).toBe(now.getTime() + 60_000);
    const far = new Date("2027-01-30T00:00:00.000Z");
    expect(quotaRestUntil({ kind: "quota", message: "", retryAt: far }, now, "UTC").getTime()).toBe(now.getTime() + 36 * 3600_000);
  });

  test("a burst limit rests a short while", () => {
    expect(quotaRestUntil({ kind: "quota", message: "", limit: "rate" }, now, "UTC").getTime()).toBe(now.getTime() + RATE_LIMIT_BACKOFF_MS);
  });

  test("the daily allowance rests until the mailbox's next day, and at least 12 hours", () => {
    // 10:00 UTC is 11:00 in Zurich: next local midnight is 23:00 UTC.
    expect(quotaRestUntil({ kind: "quota", message: "", limit: "daily" }, now, "Europe/Zurich").toISOString()).toBe("2026-12-16T23:00:00.000Z");
    // 22:00 in New York: midnight is 2 hours away, so 12 hours wins.
    const late = new Date("2026-12-17T03:00:00.000Z");
    expect(quotaRestUntil({ kind: "quota", message: "", limit: "daily" }, late, "America/New_York").toISOString()).toBe("2026-12-17T15:00:00.000Z");
  });
});
