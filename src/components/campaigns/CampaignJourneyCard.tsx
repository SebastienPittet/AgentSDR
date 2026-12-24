"use client";
/* eslint-disable react-hooks/set-state-in-effect */

/**
 * "Campaign journey" on a lead's record: every email, LinkedIn and WhatsApp
 * campaign the person was in, oldest first, and how they moved from one to
 * the next (campaign transfers). Loads itself from /api/campaigns/journey.
 * Shapes and labels: src/lib/campaigns/journey.ts.
 */
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { RiArrowRightDownLine, RiRouteLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import { ErrorState } from "@/components/analytics/kit/ErrorState";
import { Frame, FrameFooterLink, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { EmptyState } from "@/components/page/EmptyState";
import { Skeleton } from "@/components/page/Skeletons";
import { useRefreshOnReturn } from "@/components/calling/useRefreshOnReturn";
import { errorMessage, formatDate } from "@/components/crm/crm-utils";
import {
  JOURNEY_STATE_LABELS,
  campaignHref,
  campaignLabel,
  type JourneyState,
  type JourneyStep,
  type JourneyTransfer,
  type PersonJourneyResponse,
} from "@/lib/campaigns/journey";
import { CAMPAIGN_TRANSFER_CHANNEL_LABELS, TRANSFER_OUTCOME_COPY } from "@/lib/campaigns/transfers";

const STATE_COLOR: Record<JourneyState, React.ComponentProps<typeof Badge.Root>["color"]> = {
  waiting: "gray",
  active: "blue",
  finished: "gray",
  replied: "green",
  bounced: "red",
  stopped: "orange",
  failed: "red",
};

export function CampaignJourneyCard({ personId }: { personId: string }) {
  const [steps, setSteps] = useState<JourneyStep[] | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const response = await fetch(`/api/campaigns/journey?${new URLSearchParams({ personId })}`);
      const body = (await response.json().catch(() => ({}))) as PersonJourneyResponse & { error?: string };
      if (!response.ok) throw new Error(body.error ?? "Could not load the campaign journey");
      setSteps(body.steps);
      setError("");
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [personId]);

  useEffect(() => {
    setSteps(null);
    void load();
  }, [load]);
  useRefreshOnReturn(load);

  return (
    <Frame>
      <FrameHeader
        title="Campaign journey"
        description={steps?.length ? "Every campaign this lead was in, oldest first, and how they moved between them." : "The campaigns this lead goes through."}
      />
      <FramePanel className="p-0 sm:p-0">
        {error ? (
          <div className="p-3"><ErrorState message={error} onRetry={() => void load()} /></div>
        ) : steps === null ? (
          <div aria-busy="true" aria-label="Loading the campaign journey" className="divide-y divide-stroke-soft-200">
            {Array.from({ length: 2 }, (_, index) => (
              <div key={index} className="flex items-center gap-3 px-4 py-3.5">
                <Skeleton className="h-3.5 w-40" />
                <Skeleton className="ml-auto h-5 w-20 rounded-full" />
              </div>
            ))}
          </div>
        ) : steps.length ? (
          <ol className="divide-y divide-stroke-soft-200">
            {steps.map((step) => <JourneyRow key={`${step.enrollment.channel}:${step.enrollment.leadId}`} step={step} />)}
          </ol>
        ) : (
          <EmptyState compact icon={RiRouteLine} title="Not in any campaign" description="Email, LinkedIn and WhatsApp campaigns this lead is added to show up here." />
        )}
      </FramePanel>
      <FrameFooterLink href="/campaign-map">See how campaigns hand leads on</FrameFooterLink>
    </Frame>
  );
}

function JourneyRow({ step }: { step: JourneyStep }) {
  const { enrollment, transfer } = step;
  const dates = [
    enrollment.enrolledAt ? `Added ${formatDate(enrollment.enrolledAt)}` : null,
    enrollment.lastMessageAt ? `last message ${formatDate(enrollment.lastMessageAt)}` : null,
  ].filter(Boolean).join(" · ");
  return (
    <li className="space-y-1.5 px-4 py-3.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-label-xs uppercase tracking-wide text-text-soft-400">{CAMPAIGN_TRANSFER_CHANNEL_LABELS[enrollment.channel]}</span>
        {enrollment.name === null
          ? <span className="text-label-sm text-text-sub-600">{campaignLabel(enrollment)}</span>
          : <Link href={campaignHref(enrollment)} className="min-w-0 truncate text-label-sm text-text-strong-950 hover:underline">{enrollment.name}</Link>}
        <Badge.Root size="small" variant="lighter" color={STATE_COLOR[enrollment.state]} className="ml-auto shrink-0">
          {JOURNEY_STATE_LABELS[enrollment.state]}
        </Badge.Root>
      </div>
      {(dates || enrollment.detail) && (
        <p className="text-paragraph-xs text-text-sub-600">{[enrollment.detail, dates].filter(Boolean).join(" · ")}</p>
      )}
      {transfer && <TransferLine transfer={transfer} />}
    </li>
  );
}

function TransferLine({ transfer }: { transfer: JourneyTransfer }) {
  const target = `${CAMPAIGN_TRANSFER_CHANNEL_LABELS[transfer.to.channel]} · ${campaignLabel(transfer.to)}`;
  const why = TRANSFER_OUTCOME_COPY[transfer.outcome].short.toLowerCase();
  const text =
    transfer.status === "transferred" ? `Moved to ${target} (${why}), ${formatDate(transfer.at)}`
    : transfer.status === "pending" ? `Moving to ${target} (${why})`
    : transfer.status === "skipped" ? `Not moved to ${target}: ${transfer.reason ?? "skipped"}`
    : `Could not move to ${target}: ${transfer.reason ?? "failed"}`;
  return (
    <p className={transfer.status === "failed" ? "flex items-start gap-1.5 text-paragraph-xs text-error-dark" : "flex items-start gap-1.5 text-paragraph-xs text-text-sub-600"}>
      <RiArrowRightDownLine className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span>{text}</span>
    </p>
  );
}
