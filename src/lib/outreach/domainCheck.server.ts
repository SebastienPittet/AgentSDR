import "server-only";
import { Resolver } from "node:dns/promises";
import { db } from "@/lib/db";
import { inOrg } from "@/lib/tenancy/scope";
import { mailboxes } from "./schema";
import { evaluateDomain, GOOGLE_DKIM_SELECTOR, sendingDomains, type DomainCheckResult, type DomainDnsRecords } from "./domainCheck";

/**
 * A lookup's answer: the records, or why there are none. ENODATA means the
 * name exists without that record type; ENOTFOUND means the name does not
 * exist, which for _dmarc.<domain> or a DKIM selector is the normal way to
 * say "no record". Anything else (timeouts, refused) is a failed lookup.
 */
type Answer<T> = { records: T[] } | { none: "ENODATA" | "ENOTFOUND" } | { failed: true };

async function lookup<T>(fn: () => Promise<T[]>): Promise<Answer<T>> {
  try {
    return { records: await fn() };
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENODATA") return { none: "ENODATA" };
    if (code === "ENOTFOUND" || code === "NXDOMAIN") return { none: "ENOTFOUND" };
    return { failed: true };
  }
}

function recordsOf<T>(answer: Answer<T>): T[] | null {
  if ("records" in answer) return answer.records;
  return "none" in answer ? [] : null;
}

export async function readDomainRecords(domain: string): Promise<DomainDnsRecords> {
  const dns = new Resolver({ timeout: 4_000, tries: 2 });
  const txt = (name: string) => lookup(async () => (await dns.resolveTxt(name)).map((chunks) => chunks.join("")));
  const [mx, rootTxt, dkimGoogle, dmarc] = await Promise.all([
    lookup(async () => (await dns.resolveMx(domain)).sort((a, b) => a.priority - b.priority).map((record) => record.exchange)),
    txt(domain),
    txt(`${GOOGLE_DKIM_SELECTOR}._domainkey.${domain}`),
    txt(`_dmarc.${domain}`),
  ]);
  // A domain that mailboxes send from exists. If the resolver says it does
  // not, the resolver is what is wrong (or unreachable): report every check
  // as not checked rather than as missing.
  const domainMissing = "none" in mx && mx.none === "ENOTFOUND" && "none" in rootTxt && rootTxt.none === "ENOTFOUND";
  if (domainMissing) return { mx: null, txt: null, dkimGoogle: null, dmarc: null };
  return { mx: recordsOf(mx), txt: recordsOf(rootTxt), dkimGoogle: recordsOf(dkimGoogle), dmarc: recordsOf(dmarc) };
}

/** Checks every domain the organization's mailboxes send from. */
export async function checkSendingDomains(): Promise<DomainCheckResult[]> {
  const rows = await db.select({ emailAddress: mailboxes.emailAddress }).from(mailboxes).where(inOrg(mailboxes));
  return Promise.all(
    sendingDomains(rows.map((row) => row.emailAddress)).map(async ({ domain, mailboxes: addresses }) =>
      evaluateDomain(domain, await readDomainRecords(domain), addresses)),
  );
}
