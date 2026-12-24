/**
 * The campaign map: how campaigns hand leads to each other, as chains that
 * start at a campaign nothing moves leads into. Each arrow is a transfer rule
 * (when, after how long) with what it has done so far. Rendered on the server
 * from getCampaignMap(); shaping in src/lib/campaigns/journey.ts.
 */
import Link from "next/link";
import { RiArrowRightDownLine, RiCornerDownLeftLine, RiGitBranchLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import { Frame, FramePanel } from "@/components/analytics/kit/Frame";
import { EmptyState } from "@/components/page/EmptyState";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import {
  buildCampaignChains,
  campaignHref,
  campaignLabel,
  type CampaignMapEdge,
  type CampaignMapNode,
  type CampaignMapRule,
} from "@/lib/campaigns/journey";
import { CAMPAIGN_TRANSFER_CHANNEL_LABELS, TRANSFER_OUTCOME_COPY, transferDelayLabel } from "@/lib/campaigns/transfers";

const CHANNEL_COLOR = { email: "orange", linkedin: "blue", whatsapp: "green" } as const;

export function CampaignMap({ rules }: { rules: CampaignMapRule[] }) {
  const chains = buildCampaignChains(rules);
  const moved = rules.reduce((sum, rule) => sum + rule.counts.transferred, 0);
  return (
    <PageContainer>
      <PageHeader
        title="Campaign map"
        description={chains.length
          ? `How your campaigns hand leads on to each other. ${rules.length} hand-off${rules.length === 1 ? "" : "s"}, ${moved.toLocaleString("en-US")} lead${moved === 1 ? "" : "s"} moved so far.`
          : "How your campaigns hand leads on to each other."}
      />
      <div className="mt-6 space-y-6">
        {chains.length ? chains.map((chain) => (
          <Frame key={`${chain.channel}:${chain.campaignId}`}>
            <FramePanel>
              <Node node={chain} />
            </FramePanel>
          </Frame>
        )) : (
          <EmptyState
            icon={RiGitBranchLine}
            title="No campaign hands leads on yet"
            description="Open an email, LinkedIn or WhatsApp campaign, go to its Sequence tab, and choose where its leads go when they finish."
          />
        )}
      </div>
    </PageContainer>
  );
}

function CampaignName({ node }: { node: CampaignMapNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Badge.Root size="small" variant="lighter" color={CHANNEL_COLOR[node.channel]} className="shrink-0">
        {CAMPAIGN_TRANSFER_CHANNEL_LABELS[node.channel]}
      </Badge.Root>
      {node.name === null
        ? <span className="truncate text-label-sm text-text-sub-600">{campaignLabel(node)}</span>
        : <Link href={campaignHref(node)} className="truncate text-label-sm text-text-strong-950 hover:underline">{node.name}</Link>}
    </div>
  );
}

function Node({ node }: { node: CampaignMapNode }) {
  return (
    <div className="space-y-3">
      <CampaignName node={node} />
      {node.edges.length > 0 && (
        <ul className="ml-2 space-y-3 border-l border-stroke-soft-200 pl-4">
          {node.edges.map((edge) => <Edge key={edge.id} edge={edge} />)}
        </ul>
      )}
    </div>
  );
}

function Edge({ edge }: { edge: CampaignMapEdge }) {
  const { counts } = edge;
  const done = [
    `${counts.transferred.toLocaleString("en-US")} moved`,
    `${counts.skipped.toLocaleString("en-US")} not moved`,
    counts.pending ? `${counts.pending.toLocaleString("en-US")} moving` : null,
    counts.failed ? `${counts.failed.toLocaleString("en-US")} failed` : null,
  ].filter(Boolean).join(" · ");
  const short = TRANSFER_OUTCOME_COPY[edge.outcome].short;
  const when = edge.delayHours > 0 ? `${short}, then ${transferDelayLabel(edge.delayHours)} later` : `${short}, right away`;
  return (
    <li className="space-y-2">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-paragraph-xs text-text-sub-600">
        <RiArrowRightDownLine className="size-3.5 shrink-0 text-text-soft-400" aria-hidden="true" />
        <span className="text-label-xs text-text-strong-950">{when}</span>
        <span>{done}</span>
        {!edge.enabled && <Badge.Root size="small" variant="lighter" color="gray">Off</Badge.Root>}
      </p>
      {edge.loop ? (
        <div className="flex items-center gap-2">
          <CampaignName node={edge.to} />
          <span className="flex items-center gap-1 text-paragraph-xs text-text-soft-400">
            <RiCornerDownLeftLine className="size-3.5" aria-hidden="true" /> back to an earlier campaign
          </span>
        </div>
      ) : (
        <Node node={edge.to} />
      )}
    </li>
  );
}
