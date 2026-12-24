import { describe, expect, test } from "bun:test";
import { checkDkim, checkDmarc, checkMx, checkSpf, evaluateDomain, sendingDomains } from "./domainCheck";

const DKIM = "v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAx";

describe("sending domain checks", () => {
  test("MX", () => {
    expect(checkMx(["smtp.google.com"]).status).toBe("ok");
    expect(checkMx([]).status).toBe("fail");
    expect(checkMx(null).status).toBe("warn");
  });

  test("SPF: one record that includes Google", () => {
    expect(checkSpf(["google-site-verification=abc", "v=spf1 include:_spf.google.com ~all"]).status).toBe("ok");
    expect(checkSpf(["v=spf1 include:sendgrid.net -all"]).status).toBe("warn");
    expect(checkSpf(["google-site-verification=abc"]).status).toBe("fail");
    const two = checkSpf(["v=spf1 include:_spf.google.com ~all", "v=spf1 include:mailgun.org ~all"]);
    expect(two.status).toBe("fail");
    expect(two.detail).toContain("2 SPF records");
    expect(checkSpf(["v=spf1 include:_spf.google.com +all"]).status).toBe("fail");
    expect(checkSpf(["v=spf1 include:_spf.google.com all"]).status).toBe("fail");
  });

  test("DKIM: a key at Google's selector", () => {
    expect(checkDkim([DKIM]).status).toBe("ok");
    expect(checkDkim([]).status).toBe("warn");
    expect(checkDkim(["v=DKIM1; p="]).status).toBe("warn");
  });

  test("DMARC: one record with a policy", () => {
    expect(checkDmarc(["v=DMARC1; p=quarantine; rua=mailto:d@acme.test"])).toMatchObject({ status: "ok", detail: "Policy p=quarantine." });
    expect(checkDmarc(["v=DMARC1; p=none"]).status).toBe("ok");
    expect(checkDmarc([]).status).toBe("fail");
    expect(checkDmarc(["v=DMARC1; rua=mailto:d@acme.test"]).status).toBe("fail");
    expect(checkDmarc(["v=DMARC1; p=none", "v=DMARC1; p=reject"]).status).toBe("fail");
  });

  test("a domain is as good as its worst check", () => {
    const good = evaluateDomain("acme.test", { mx: ["smtp.google.com"], txt: ["v=spf1 include:_spf.google.com ~all"], dkimGoogle: [DKIM], dmarc: ["v=DMARC1; p=none"] }, ["a@acme.test"]);
    expect(good.status).toBe("ok");
    const noDmarc = evaluateDomain("acme.test", { mx: ["smtp.google.com"], txt: ["v=spf1 include:_spf.google.com ~all"], dkimGoogle: [DKIM], dmarc: [] }, []);
    expect(noDmarc.status).toBe("fail");
    expect(noDmarc.items.map((item) => item.key)).toEqual(["mx", "spf", "dkim", "dmarc"]);
  });

  test("mailboxes are grouped by domain", () => {
    expect(sendingDomains(["b@Acme.test", "a@acme.test", "x@other.test", "broken"])).toEqual([
      { domain: "acme.test", mailboxes: ["b@Acme.test", "a@acme.test"] },
      { domain: "other.test", mailboxes: ["x@other.test"] },
    ]);
  });
});
