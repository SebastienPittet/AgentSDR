/**
 * Whether a sending domain is set up the way Gmail, Yahoo and Microsoft
 * expect from a domain that sends cold email: mail can come back to it (MX),
 * it says who may send for it (SPF), it signs its mail (DKIM) and it has a
 * policy for mail that fails both (DMARC). Since 2024 Gmail and Yahoo
 * require SPF, DKIM and DMARC from bulk senders; without them mail lands in
 * spam or is refused.
 *
 * Pure: the DNS lookups are in domainCheck.server.ts. Client-safe.
 */

export type DomainCheckStatus = "ok" | "warn" | "fail";
export type DomainCheckKey = "mx" | "spf" | "dkim" | "dmarc";

export type DomainCheckItem = {
  key: DomainCheckKey;
  label: string;
  status: DomainCheckStatus;
  /** What was found, in plain words. */
  detail: string;
  /** What to do about it; null when nothing needs doing. */
  fix: string | null;
};

export type DomainCheckResult = {
  domain: string;
  /** The worst of the items. */
  status: DomainCheckStatus;
  items: DomainCheckItem[];
  /** The mailboxes on this domain. */
  mailboxes: string[];
};

/** What the server read from DNS. A lookup that failed (not "no record", an error) is null. */
export type DomainDnsRecords = {
  mx: string[] | null;
  /** Each TXT record at the domain, its chunks joined. */
  txt: string[] | null;
  /** TXT records at google._domainkey.<domain>. */
  dkimGoogle: string[] | null;
  /** TXT records at _dmarc.<domain>. */
  dmarc: string[] | null;
};

/** Google Workspace's default DKIM selector. */
export const GOOGLE_DKIM_SELECTOR = "google";

const RANK: Record<DomainCheckStatus, number> = { ok: 0, warn: 1, fail: 2 };

export function worstStatus(statuses: DomainCheckStatus[]): DomainCheckStatus {
  return statuses.reduce<DomainCheckStatus>((worst, status) => (RANK[status] > RANK[worst] ? status : worst), "ok");
}

const LOOKUP_FAILED = "The DNS lookup failed, so this could not be checked. Try again in a moment.";

export function checkMx(mx: string[] | null): DomainCheckItem {
  const base = { key: "mx" as const, label: "MX (receives mail)" };
  if (mx === null) return { ...base, status: "warn", detail: LOOKUP_FAILED, fix: null };
  if (!mx.length) {
    return {
      ...base,
      status: "fail",
      detail: "The domain has no MX record, so replies and bounces cannot reach it.",
      fix: "Add Google Workspace's MX record (smtp.google.com) at your DNS provider.",
    };
  }
  return { ...base, status: "ok", detail: `Mail is received by ${mx.slice(0, 2).join(", ")}${mx.length > 2 ? "…" : ""}.`, fix: null };
}

export function checkSpf(txt: string[] | null): DomainCheckItem {
  const base = { key: "spf" as const, label: "SPF (who may send)" };
  if (txt === null) return { ...base, status: "warn", detail: LOOKUP_FAILED, fix: null };
  const spf = txt.filter((record) => /^v=spf1(\s|$)/i.test(record.trim()));
  const addGoogle = "Add a TXT record at the domain: v=spf1 include:_spf.google.com ~all";
  if (!spf.length) return { ...base, status: "fail", detail: "No SPF record.", fix: addGoogle };
  if (spf.length > 1) {
    return {
      ...base,
      status: "fail",
      detail: `${spf.length} SPF records. Receivers treat more than one as no SPF at all.`,
      fix: "Merge them into a single v=spf1 record that includes every service that sends for the domain.",
    };
  }
  const record = spf[0]!.trim();
  if (/(^|\s)\+?all(\s|$)/i.test(record) && !/[-~?]all/i.test(record)) {
    return { ...base, status: "fail", detail: `"${record}" lets anyone send as the domain.`, fix: "End the record with ~all or -all instead of +all." };
  }
  if (!/include:_spf\.google\.com/i.test(record)) {
    return {
      ...base,
      status: "warn",
      detail: `"${record}" does not include Google, which sends for your mailboxes.`,
      fix: "Add include:_spf.google.com to the record, before its all.",
    };
  }
  return { ...base, status: "ok", detail: "Google may send for the domain.", fix: null };
}

export function checkDkim(records: string[] | null): DomainCheckItem {
  const base = { key: "dkim" as const, label: "DKIM (signs mail)" };
  if (records === null) return { ...base, status: "warn", detail: LOOKUP_FAILED, fix: null };
  const key = records.find((record) => /(^|;)\s*p=[A-Za-z0-9+/=]{20,}/.test(record.replace(/\s+/g, " ")));
  if (!key) {
    return {
      ...base,
      status: "warn",
      detail: `No DKIM key at ${GOOGLE_DKIM_SELECTOR}._domainkey (Google Workspace's default selector).`,
      fix: "In the Google Admin console, open Apps, Google Workspace, Gmail, Authenticate email, generate a key and add the TXT record it shows, then Start authentication. If you chose another selector, check it there.",
    };
  }
  return { ...base, status: "ok", detail: "Google Workspace signs mail for the domain.", fix: null };
}

export function checkDmarc(records: string[] | null): DomainCheckItem {
  const base = { key: "dmarc" as const, label: "DMARC (policy)" };
  if (records === null) return { ...base, status: "warn", detail: LOOKUP_FAILED, fix: null };
  const dmarc = records.filter((record) => /^v=DMARC1(\s|;|$)/i.test(record.trim()));
  const add = "Add a TXT record at _dmarc.<domain>: v=DMARC1; p=none; rua=mailto:<an address you read>, and tighten p= once reports look clean.";
  if (!dmarc.length) return { ...base, status: "fail", detail: "No DMARC record. Gmail and Yahoo require one from bulk senders.", fix: add };
  if (dmarc.length > 1) return { ...base, status: "fail", detail: "More than one DMARC record, so receivers ignore them.", fix: "Keep a single v=DMARC1 record." };
  const policy = /(^|;)\s*p\s*=\s*(none|quarantine|reject)/i.exec(dmarc[0]!)?.[2]?.toLowerCase();
  if (!policy) return { ...base, status: "fail", detail: "The DMARC record has no valid p= policy.", fix: add };
  if (policy === "none") {
    return { ...base, status: "ok", detail: "Policy p=none: enough for Gmail and Yahoo; reports only.", fix: null };
  }
  return { ...base, status: "ok", detail: `Policy p=${policy}.`, fix: null };
}

export function evaluateDomain(domain: string, records: DomainDnsRecords, mailboxes: string[]): DomainCheckResult {
  const items = [checkMx(records.mx), checkSpf(records.txt), checkDkim(records.dkimGoogle), checkDmarc(records.dmarc)];
  return { domain, status: worstStatus(items.map((item) => item.status)), items, mailboxes };
}

/** The sending domains of these addresses, each with its mailboxes, sorted. */
export function sendingDomains(addresses: string[]): Array<{ domain: string; mailboxes: string[] }> {
  const byDomain = new Map<string, string[]>();
  for (const address of addresses) {
    const at = address.lastIndexOf("@");
    if (at < 0) continue;
    const domain = address.slice(at + 1).trim().toLowerCase();
    if (!domain) continue;
    byDomain.set(domain, [...(byDomain.get(domain) ?? []), address]);
  }
  return [...byDomain.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([domain, mailboxes]) => ({ domain, mailboxes }));
}
