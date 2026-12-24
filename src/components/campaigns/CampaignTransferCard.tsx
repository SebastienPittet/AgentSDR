"use client";

/**
 * "When a lead finishes" (and, by channel, "When an email bounces" / "When the
 * invitation is not accepted"): where a campaign's leads go when they leave
 * it that way, and after how long. Shared by the email, LinkedIn and
 * WhatsApp campaign pages through CampaignTransferCards; each card loads and
 * saves its own rule through /api/campaigns/transfers. Rules:
 * src/lib/campaigns/transfers.ts.
 */
import { useEffect, useMemo, useState } from "react";
import * as Button from "@/components/alignui/button";
import * as Select from "@/components/alignui/select";
import { Frame, FrameFooter, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import {
  CAMPAIGN_TRANSFER_CHANNEL_LABELS,
  CAMPAIGN_TRANSFER_CHANNELS,
  TRANSFER_OUTCOME_COPY,
  TRANSFER_OUTCOMES_BY_CHANNEL,
  defaultTransferDelayHours,
  excludedTargetChannel,
  parseTransferTargetKey,
  transferDelayChoices,
  transferDelayLabel,
  transferTargetKey,
  type CampaignTransferChannel,
  type CampaignTransferOutcome,
  type CampaignTransferResponse,
  type CampaignTransferTargetsResponse,
} from "@/lib/campaigns/transfers";

const NOWHERE = "none";

async function readJson<T>(response: Response, fallback: string): Promise<T> {
  const body = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? fallback);
  return body;
}

/** Every hand-off a campaign of this channel offers, one card per outcome. */
export function CampaignTransferCards({
  channel,
  campaignId,
  className,
}: {
  channel: CampaignTransferChannel;
  campaignId: string;
  className?: string;
}) {
  return (
    <div className={className}>
      <div className="space-y-6">
        {TRANSFER_OUTCOMES_BY_CHANNEL[channel].map((outcome) => (
          <CampaignTransferCard key={outcome} channel={channel} campaignId={campaignId} outcome={outcome} />
        ))}
      </div>
    </div>
  );
}

export function CampaignTransferCard({
  channel,
  campaignId,
  outcome = "finished",
  className,
}: {
  channel: CampaignTransferChannel;
  campaignId: string;
  outcome?: CampaignTransferOutcome;
  className?: string;
}) {
  const defaultDelay = defaultTransferDelayHours(outcome);
  const copy = TRANSFER_OUTCOME_COPY[outcome];
  const excluded = excludedTargetChannel(outcome);
  const url = `/api/campaigns/transfers?${new URLSearchParams({ channel, campaignId, outcome })}`;
  const [current, setCurrent] = useState<CampaignTransferResponse | null>(null);
  const [targets, setTargets] = useState<CampaignTransferTargetsResponse | null>(null);
  const [target, setTarget] = useState(NOWHERE);
  const [delayHours, setDelayHours] = useState<number>(defaultDelay);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function show(response: CampaignTransferResponse) {
    setCurrent(response);
    setTarget(response.transfer ? transferTargetKey(response.transfer.targetChannel, response.transfer.targetCampaignId) : NOWHERE);
    setDelayHours(response.transfer?.delayHours ?? defaultDelay);
  }

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch(url).then((r) => readJson<CampaignTransferResponse>(r, "Could not load where leads go next")),
      fetch("/api/campaigns/transfers/targets").then((r) => readJson<CampaignTransferTargetsResponse>(r, "Could not load the campaigns")),
    ])
      .then(([rule, list]) => {
        if (cancelled) return;
        setCurrent(rule);
        setTarget(rule.transfer ? transferTargetKey(rule.transfer.targetChannel, rule.transfer.targetCampaignId) : NOWHERE);
        setDelayHours(rule.transfer?.delayHours ?? defaultDelay);
        setTargets(list);
      })
      .catch((e: unknown) => !cancelled && setError(e instanceof Error ? e.message : "Could not load where leads go next"));
    return () => {
      cancelled = true;
    };
  }, [url, defaultDelay]);

  const savedTarget = current?.transfer ? transferTargetKey(current.transfer.targetChannel, current.transfer.targetCampaignId) : NOWHERE;
  const savedDelay = current?.transfer?.delayHours ?? defaultDelay;
  const changed = target !== savedTarget || (target !== NOWHERE && delayHours !== savedDelay);
  const delayChoices = useMemo(
    () => [...new Set<number>([...transferDelayChoices(outcome), delayHours])].sort((a, b) => a - b),
    [delayHours, outcome],
  );

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const parsed = parseTransferTargetKey(target);
      if (!parsed) {
        await readJson(await fetch(url, { method: "DELETE" }), "Could not turn this off");
        show({ transfer: null, counts: { pending: 0, transferred: 0, skipped: 0, failed: 0 } });
        return;
      }
      const response = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetChannel: parsed.channel, targetCampaignId: parsed.campaignId, delayHours, enabled: true }),
      });
      show(await readJson<CampaignTransferResponse>(response, "Could not save"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save");
    } finally {
      setSaving(false);
    }
  }

  const transfer = current?.transfer;
  const counts = current?.counts;
  const loading = !current || !targets;

  return (
    <Frame className={className}>
      <FrameHeader title={copy.title} description={copy.description} />
      <FramePanel>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_auto] sm:items-end">
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`transfer-target-${outcome}-${campaignId}`} className="text-label-sm text-text-strong-950">Move them to</label>
            <Select.Root size="small" value={target} onValueChange={setTarget} disabled={loading || saving}>
              <Select.Trigger id={`transfer-target-${outcome}-${campaignId}`} aria-label="Move them to">
                <Select.Value placeholder={loading ? "Loading…" : "Nowhere"} />
              </Select.Trigger>
              <Select.Content>
                <Select.Item value={NOWHERE}>Nowhere: they stop here</Select.Item>
                {targets && CAMPAIGN_TRANSFER_CHANNELS.filter((group) => group !== excluded).map((group) => {
                  const options = targets[group].filter((c) => !(group === channel && c.id === campaignId));
                  if (!options.length) return null;
                  return (
                    <Select.Group key={group}>
                      <Select.GroupLabel>{CAMPAIGN_TRANSFER_CHANNEL_LABELS[group]}</Select.GroupLabel>
                      {options.map((c) => (
                        <Select.Item key={c.id} value={transferTargetKey(group, c.id)}>{c.name}</Select.Item>
                      ))}
                    </Select.Group>
                  );
                })}
              </Select.Content>
            </Select.Root>
          </div>

          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={`transfer-delay-${outcome}-${campaignId}`} className="text-label-sm text-text-strong-950">{copy.delayLabel}</label>
            <Select.Root
              size="small"
              value={String(delayHours)}
              onValueChange={(value) => setDelayHours(Number(value))}
              disabled={loading || saving || target === NOWHERE}
            >
              <Select.Trigger id={`transfer-delay-${outcome}-${campaignId}`} aria-label={copy.delayLabel}>
                <Select.Value />
              </Select.Trigger>
              <Select.Content>
                {delayChoices.map((hours) => (
                  <Select.Item key={hours} value={String(hours)}>{transferDelayLabel(hours)}</Select.Item>
                ))}
              </Select.Content>
            </Select.Root>
          </div>

          <Button.Root variant="primary" mode="filled" size="small" onClick={() => void save()} disabled={loading || saving || !changed}>
            {saving ? "Saving…" : "Save"}
          </Button.Root>
        </div>

        {transfer && transfer.targetCampaignName === null && (
          <p role="alert" className="mt-3 text-paragraph-sm text-error-base">
            The campaign leads were moving to no longer exists. Choose another one, or Nowhere.
          </p>
        )}
        {error && <p role="alert" className="mt-3 text-paragraph-sm text-error-base">{error}</p>}
      </FramePanel>
      {transfer && counts && (
        <FrameFooter>
          {`Moved ${counts.transferred.toLocaleString("en-US")} · Not moved ${counts.skipped.toLocaleString("en-US")} (replied, Do Not Contact, no address, or already there)`}
          {counts.failed > 0 ? ` · Failed ${counts.failed.toLocaleString("en-US")}` : ""}
          {` · Applies to leads ${outcome === "finished" ? "finishing" : "leaving this way"} since ${new Date(transfer.appliesFrom).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}.`}
        </FrameFooter>
      )}
    </Frame>
  );
}
