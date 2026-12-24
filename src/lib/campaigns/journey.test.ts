import { describe, expect, test } from "bun:test";
import {
  buildCampaignChains,
  buildJourney,
  campaignHref,
  campaignLabel,
  emailJourneyState,
  linkedinJourneyState,
  whatsappJourneyState,
  type CampaignMapRule,
  type JourneyEnrollment,
  type JourneyTransfer,
} from "./journey";
import { EMPTY_TRANSFER_COUNTS } from "./transfers";

describe("enrollment states", () => {
  test("an email lead that ran out of steps finished; one stopped by hand did not", () => {
    expect(emailJourneyState("sequence_completed", 3, 3)).toBe("finished");
    expect(emailJourneyState("sequence_completed", 1, 3)).toBe("stopped");
    expect(emailJourneyState("in_follow_up", 2, 3)).toBe("active");
    expect(emailJourneyState("reply_received", 1, 3)).toBe("replied");
    expect(emailJourneyState("bounced", 1, 3)).toBe("bounced");
    expect(emailJourneyState("pending", 0, 3)).toBe("waiting");
    expect(emailJourneyState("something new", 0, 3)).toBe("failed");
  });
  test("WhatsApp and LinkedIn statuses", () => {
    expect(whatsappJourneyState("completed")).toBe("finished");
    expect(whatsappJourneyState("queued")).toBe("waiting");
    expect(linkedinJourneyState("REQUEST_SENT")).toBe("active");
    expect(linkedinJourneyState("COMPLETED")).toBe("finished");
    expect(linkedinJourneyState("CANCELLED")).toBe("stopped");
    expect(linkedinJourneyState("REPLIED")).toBe("replied");
  });
});

const enrollment = (channel: JourneyEnrollment["channel"], leadId: string, enrolledAt: string | null): JourneyEnrollment => ({
  channel, campaignId: `c-${leadId}`, name: `Campaign ${leadId}`, leadId, state: "finished", detail: null, enrolledAt, lastMessageAt: null,
});

describe("buildJourney", () => {
  test("oldest enrollment first, each with the hand-off that left it", () => {
    const transfer: JourneyTransfer = {
      sourceChannel: "email", sourceLeadId: "a", outcome: "finished",
      to: { channel: "whatsapp", campaignId: "c-b", name: "Campaign b" },
      status: "transferred", reason: null, at: "2026-12-05T00:00:00.000Z",
    };
    const steps = buildJourney(
      [enrollment("whatsapp", "b", "2026-12-05T00:00:00.000Z"), enrollment("email", "a", "2026-12-01T00:00:00.000Z"), enrollment("linkedin", "c", null)],
      [transfer],
    );
    expect(steps.map((s) => s.enrollment.leadId)).toEqual(["a", "b", "c"]);
    expect(steps[0]!.transfer).toBe(transfer);
    expect(steps[1]!.transfer).toBeNull();
  });
  test("a hand-off is matched on channel and lead, not lead id alone", () => {
    const steps = buildJourney([enrollment("linkedin", "x", null)], [{
      sourceChannel: "email", sourceLeadId: "x", outcome: "finished",
      to: { channel: "email", campaignId: "z", name: null }, status: "pending", reason: null, at: "2026-12-01T00:00:00.000Z",
    }]);
    expect(steps[0]!.transfer).toBeNull();
  });
});

describe("links and names", () => {
  test("each channel's campaign page", () => {
    expect(campaignHref({ channel: "email", campaignId: "1" })).toBe("/outreach/campaigns/1");
    expect(campaignHref({ channel: "linkedin", campaignId: "a b" })).toBe("/linkedin/campaigns/a%20b");
    expect(campaignHref({ channel: "whatsapp", campaignId: "2" })).toBe("/whatsapp/campaigns/2");
  });
  test("a deleted campaign still reads", () => {
    expect(campaignLabel({ channel: "whatsapp", campaignId: "x", name: null })).toBe("Deleted whatsapp campaign");
  });
});

function rule(id: string, from: string, to: string, outcome: CampaignMapRule["outcome"] = "finished"): CampaignMapRule {
  const ref = (k: string) => {
    const [channel, campaignId] = k.split(":") as [CampaignMapRule["from"]["channel"], string];
    return { channel, campaignId, name: campaignId };
  };
  return { id, from: ref(from), to: ref(to), outcome, delayHours: 72, enabled: true, counts: { ...EMPTY_TRANSFER_COUNTS } };
}

describe("buildCampaignChains", () => {
  test("a chain starts where nothing moves leads in, and follows every hand-off", () => {
    const chains = buildCampaignChains([
      rule("2", "whatsapp:B", "linkedin:C"),
      rule("1", "email:A", "whatsapp:B"),
      rule("3", "email:A", "linkedin:D", "bounced"),
    ]);
    expect(chains).toHaveLength(1);
    const [a] = chains;
    expect(a!.campaignId).toBe("A");
    expect(a!.edges.map((e) => [e.outcome, e.to.campaignId])).toEqual([["finished", "B"], ["bounced", "D"]]);
    expect(a!.edges[0]!.to.edges[0]!.to.campaignId).toBe("C");
  });
  test("a loop back is marked, not drawn again", () => {
    const [a] = buildCampaignChains([rule("1", "email:A", "whatsapp:B"), rule("2", "whatsapp:B", "email:A")]);
    expect(a!.campaignId).toBe("A");
    const back = a!.edges[0]!.to.edges[0]!;
    expect(back.loop).toBe(true);
    expect(back.to.campaignId).toBe("A");
    expect(back.to.edges).toEqual([]);
  });
  test("separate chains each get their own tree, by name", () => {
    const chains = buildCampaignChains([rule("1", "email:Z", "email:Y"), rule("2", "linkedin:M", "email:N")]);
    expect(chains.map((c) => c.campaignId)).toEqual(["M", "Z"]);
  });
  test("nothing to draw", () => {
    expect(buildCampaignChains([])).toEqual([]);
  });
});
