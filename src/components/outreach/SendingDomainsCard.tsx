"use client";

import { useCallback, useEffect, useState } from "react";
import { RiRefreshLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import type { DomainCheckResult, DomainCheckStatus } from "@/lib/outreach/domainCheck";

const COLOR: Record<DomainCheckStatus, React.ComponentProps<typeof Badge.Root>["color"]> = { ok: "green", warn: "orange", fail: "red" };
const WORD: Record<DomainCheckStatus, string> = { ok: "Set up", warn: "Check", fail: "Missing" };

/**
 * SPF, DKIM, DMARC and MX for each domain the mailboxes send from
 * (src/lib/outreach/domainCheck.ts). Read from DNS each time it is opened or
 * refreshed; nothing is stored.
 */
async function fetchDomains(): Promise<{ domains: DomainCheckResult[] } | { error: string }> {
  try {
    const response = await fetch("/api/outreach/domains/check");
    const data = (await response.json()) as { domains?: DomainCheckResult[]; error?: string };
    if (!response.ok || !data.domains) return { error: data.error ?? "Could not check the sending domains" };
    return { domains: data.domains };
  } catch {
    return { error: "Could not check the sending domains" };
  }
}

export default function SendingDomainsCard() {
  const [domains, setDomains] = useState<DomainCheckResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const show = useCallback((result: Awaited<ReturnType<typeof fetchDomains>>) => {
    if ("error" in result) setError(result.error);
    else {
      setError(null);
      setDomains(result.domains);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchDomains().then((result) => {
      if (!cancelled) show(result);
    });
    return () => {
      cancelled = true;
    };
  }, [show]);

  function refresh() {
    setLoading(true);
    void fetchDomains().then(show);
  }

  return (
    <Frame className="mt-6">
      <FrameHeader
        title="Sending domains"
        description="Gmail and Yahoo expect SPF, DKIM and DMARC from domains that send cold email. Without them, mail lands in spam."
        actions={
          <Button.Root variant="neutral" mode="stroke" size="xsmall" onClick={refresh} disabled={loading}>
            <Button.Icon as={RiRefreshLine} />
            {loading ? "Checking…" : "Check again"}
          </Button.Root>
        }
      />
      <FramePanel>
        {error && <p className="p-4 text-paragraph-sm text-error-base">{error}</p>}
        {!error && !domains && <p className="p-4 text-paragraph-sm text-text-sub-600">Checking DNS…</p>}
        {domains?.length === 0 && <p className="p-4 text-paragraph-sm text-text-sub-600">Add a mailbox to check its domain.</p>}
        {domains?.map((domain) => (
          <section key={domain.domain} className="border-b border-stroke-soft-200 p-4 last:border-b-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-label-sm text-text-strong-950">{domain.domain}</h3>
              <span className="text-paragraph-xs text-text-sub-600">
                {domain.mailboxes.length} {domain.mailboxes.length === 1 ? "mailbox" : "mailboxes"}
              </span>
            </div>
            <ul className="mt-3 grid gap-3 sm:grid-cols-2">
              {domain.items.map((item) => (
                <li key={item.key} className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Badge.Root size="small" variant="lighter" color={COLOR[item.status]}>
                      <Badge.Dot />
                      {WORD[item.status]}
                    </Badge.Root>
                    <span className="text-label-xs text-text-strong-950">{item.label}</span>
                  </div>
                  <p className="mt-1 break-words text-paragraph-xs text-text-sub-600">{item.detail}</p>
                  {item.fix && <p className="mt-1 break-words text-paragraph-xs text-text-strong-950">{item.fix}</p>}
                </li>
              ))}
            </ul>
          </section>
        ))}
      </FramePanel>
    </Frame>
  );
}
