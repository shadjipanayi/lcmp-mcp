// Run with `npm test`. No network: the API client is replaced by a fake, and Entra tokens are signed locally.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import { createEntraVerifier } from "../src/auth.js";
import type { LcmpPort } from "../src/client.js";
import { MarketplaceRegistry, createMarketplace } from "../src/marketplaces.js";
import { runReport, settle } from "../src/reports.js";
import { seatRow } from "../src/seats.js";
import { createServer } from "../src/server.js";
import { describeSubscription, fetchSubscriptions } from "../src/subscription.js";
import { redactSecrets } from "../src/tools/helpers.js";

describe("redactSecrets", () => {
  it("hides tenant passwords in product fields and plain keys, keeps the rest", () => {
    const out = redactSecrets({
      Fields: [
        { Name: "InitialPassword", Value: "S3cret!" },
        { Name: "AdministratorUserName", Value: "admin@contoso.com" },
        { Name: "Requirepasswordchange", Value: true },
      ],
      fields: { InitialPassword: "S3cret!", Language: "en" },
    }) as { Fields: { Name: string; Value: unknown }[]; fields: Record<string, unknown> };
    assert.equal(out.Fields[0].Value, "[redacted]");
    assert.equal(out.Fields[1].Value, "admin@contoso.com");
    assert.equal(out.Fields[2].Value, true);
    assert.equal(out.fields.InitialPassword, "[redacted]");
    assert.equal(out.fields.Language, "en");
    assert.ok(!JSON.stringify(out).includes("S3cret!"));
  });
});

describe("Subscription module", () => {
  const now = new Date("2026-11-09T12:00:00Z");
  const tz = "Europe/Athens";
  // Shapes as GetSubscription returns them on CYMA.
  const legacyMonthly = {
    AccountId: 1,
    AccountState: "Active",
    ServiceName: "156469_LGCMExchangeOnlinePlan1GOV_14349",
    ServiceDisplayName: "Exchange Online Plan 1 (Government Pricing)",
    PriceProtectionEndDate: "2026-11-30T00:00:00",
    Fields: [
      { Name: "BillingType", Value: "Monthly" },
      { Name: "Subscriptionenddate", Value: "2021-05-27T00:00:00Z" },
    ],
  };
  const legacyPrepaid = {
    ...legacyMonthly,
    AdvancePeriodEndAction: "Terminate",
    AdvancePeriodEndDate: "2027-04-04T05:48:46.007",
    Fields: [{ Name: "BillingType", Value: "Annually prepaid" }],
  };

  it("Legacy monthly subscriptions effectively renew, though no action is stored", () => {
    const v = describeSubscription(legacyMonthly, tz, now);
    assert.equal(v.cspModel, "Legacy");
    assert.equal(v.legacyMonthly, true);
    assert.equal(v.storedEndDateAction, null);
    assert.equal(v.effectiveEndDateAction, "Renew");
    assert.match(v.notes.join(" "), /renew every month/);
  });

  it("Legacy prepaid and NCE subscriptions keep their stored end-date action", () => {
    const prepaid = describeSubscription(legacyPrepaid, tz, now);
    assert.equal(prepaid.legacyMonthly, false);
    assert.equal(prepaid.effectiveEndDateAction, "Terminate");
    const nce = describeSubscription(
      { ...legacyPrepaid, ServiceDisplayName: "(NCE) Exchange Online (Plan 1)", Fields: [{ Name: "BillingType", Value: "Monthly (with 1-month commitment) - P1M" }] },
      tz,
      now,
    );
    assert.equal(nce.cspModel, "NCE");
    assert.equal(nce.legacyMonthly, null);
    assert.equal(nce.effectiveEndDateAction, "Terminate");
  });

  it("does not take 'nce' inside a word for NCE, unlike the runbooks' regex", () => {
    const v = describeSubscription({ ...legacyPrepaid, ServiceDisplayName: "Microsoft 365 E5 Compliance" }, tz, now);
    assert.equal(v.cspModel, "Legacy");
  });

  it("gives non-licences no CSP model and falls back to the contract end date", () => {
    const v = describeSubscription(
      {
        ServiceName: "156469_AzurePlan_88587",
        ServiceDisplayName: "Azure Plan",
        Fields: [{ Name: "Subscriptionenddatealignment", Value: "2026-05-31" }],
        ContractEndDate: "2026-12-12T00:00:00",
      },
      tz,
      now,
    );
    assert.equal(v.cspModel, null);
    assert.equal(v.endDate, "2026-12-12");
    assert.equal(v.endDateSource, "ContractEndDate");
  });

  it("prefers the price-protection end date and counts days left in the marketplace's time zone", () => {
    const sub = { ...legacyMonthly, PriceProtectionEndDate: "2026-11-10T00:00:00", ContractEndDate: "2027-12-01T00:00:00" };
    // 23:30 UTC on the 9th is already the 10th in Athens, so the end date is today there.
    const late = new Date("2026-11-09T23:30:00Z");
    assert.equal(describeSubscription(sub, "Europe/Athens", late).daysLeft, 0);
    assert.equal(describeSubscription(sub, "UTC", late).daysLeft, 1);
    assert.equal(describeSubscription(sub, tz, now).endDateSource, "PriceProtectionEndDate");
  });

  it("fetches interactively on the quick lane, 2 at a time, and reviews on the bulk lane", async () => {
    let inFlight = 0;
    let peak = 0;
    const lanes: unknown[] = [];
    const client = {
      async call(_op: string, body: Record<string, unknown> = {}, workload?: unknown) {
        lanes.push(workload);
        peak = Math.max(peak, ++inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        if (body.accountId === 3) throw new Error("timeout");
        return { AccountId: body.accountId };
      },
    };
    const got = await fetchSubscriptions(client, [1, 2, 3, 4, 5], "interactive");
    assert.equal(peak, 2);
    assert.ok(lanes.every((l) => l === "quick"));
    assert.deepEqual(got.map((g) => (g instanceof Error ? "error" : (g as { AccountId: number }).AccountId)), [1, 2, "error", 4, 5]);
    lanes.length = 0;
    await fetchSubscriptions(client, [1, 2], "bulk");
    assert.deepEqual(lanes, ["bulk", "bulk"]);
  });

  it("puts days left into the runbooks' urgency bands", () => {
    const at = (end: string) => describeSubscription({ ...legacyMonthly, PriceProtectionEndDate: end }, tz, now).urgency;
    assert.equal(at("2026-11-08T00:00:00"), "past_end_date");
    assert.equal(at("2026-12-10T00:00:00"), "urgent"); // 31 days
    assert.equal(at("2026-12-11T00:00:00"), "soon"); // 32 days
    assert.equal(at("2027-01-09T00:00:00"), "later"); // 61 days
    assert.equal(describeSubscription({ AccountId: 2 }, tz, now).urgency, null);
  });
});

describe("reports", () => {
  it("reads an MSCSPSeats row with its live column names", () => {
    // Column names and casing as CYMA returns them ("companyname", "productname").
    const row = seatRow({
      accountId: 979775,
      reseller: "PC. SYSTEMS SUPPORT LTD",
      companyname: "Acme SA",
      productname: "156469_ExchanOnlinePlan1_45103",
      seats: "12",
      hasAdvancePayment: false,
      ProductDisplayName: "(NCE) Exchange Online (Plan 1)",
      BillingType: "Monthly (with 1-month commitment) - P1M",
    });
    assert.deepEqual(
      { id: row.accountId, customer: row.customer, seats: row.seats, model: row.cspModel, trial: row.trial, monthly: row.monthlyTerm },
      { id: 979775, customer: "Acme SA", seats: 12, model: "NCE", trial: false, monthly: true },
    );
    const legacyPrepaid = seatRow({ accountId: 1, productname: "156469_X", ProductDisplayName: "Exchange", BillingType: "Annually prepaid", hasAdvancePayment: "True" });
    assert.equal(legacyPrepaid.cspModel, "Legacy");
    assert.equal(legacyPrepaid.monthlyTerm, false);
  });

  it("refuses blocked reports on every path, not just execute_report", async () => {
    let called = false;
    const client = { call: async () => ((called = true), { Columns: [], Rows: [] }) };
    await assert.rejects(runReport(client, "Failed provisioning statistics"), /disabled/);
    assert.equal(called, false);
  });

  it("settle keeps what worked and reports what failed", async () => {
    const some = await settle({ a: Promise.resolve(1), b: Promise.reject(new Error("no permission")), c: undefined });
    assert.deepEqual(some.values, { a: 1 });
    assert.deepEqual(some.errors, ["b: no permission"]);
    assert.equal(some.allFailed, false);
    const none = await settle({ a: Promise.reject(new Error("x")) });
    assert.equal(none.allFailed, true);
  });
});

describe("Entra token check", async () => {
  const tenant = "11111111-1111-1111-1111-111111111111";
  const audience = "api://lcmp-mcp";
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  const verifier = createEntraVerifier({ tenantId: tenant, audiences: [audience], requiredRole: "LCMP.Read" }, createLocalJWKSet({ keys: [jwk] }));
  const sign = (claims: Record<string, unknown>, aud = audience) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(`https://login.microsoftonline.com/${tenant}/v2.0`)
      .setAudience(aud)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);

  it("accepts a user with the LCMP.Read role and records who it is", async () => {
    const info = await verifier.verifyAccessToken(await sign({ roles: ["LCMP.Read"], preferred_username: "jane@logicom.net" }));
    assert.equal(info.extra?.user, "jane@logicom.net");
  });

  it("rejects a signed-in user without the role", async () => {
    await assert.rejects(verifier.verifyAccessToken(await sign({ preferred_username: "bob@logicom.net" })), /LCMP\.Read/);
  });

  it("rejects a token issued for another API", async () => {
    await assert.rejects(verifier.verifyAccessToken(await sign({ roles: ["LCMP.Read"] }, "api://other")), /rejected/);
  });
});

/** Starts the real MCP server over an in-memory link, with a fake API client that answers from `handlers`. */
async function connect(handlers: Record<string, (body: Record<string, unknown>) => unknown>) {
  const fake: LcmpPort = {
    async call(op: string, body: Record<string, unknown> = {}) {
      const h = handlers[op];
      if (!h) throw new Error(`${op} failed (HTTP 500): Invalid account id`);
      return h(body);
    },
  };
  const registry = new MarketplaceRegistry([createMarketplace({ code: "GR", name: "Greece", timeZone: "Europe/Athens", client: fake })]);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(registry).connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: !!r.isError, text: r.content[0].text };
  };
}

describe("support tools", () => {
  it("find_account searches an all-digit query as a VAT ID when it is not an account ID", async () => {
    const call = await connect({
      GetCompany: (b) => {
        if (b.accountId === undefined) return [{ AccountId: 1, CompanyName: "Logicom Greece" }];
        throw new Error("GetCompany failed (HTTP 500): Invalid account id");
      },
      GetCompanyByVatId: (b) => (b.vatId === "094014201" ? [{ AccountId: 5, CompanyName: "Acme SA", VATID: "094014201" }] : []),
      GetCompanies: () => [],
    });
    const r = await call("find_account", { query: "094014201", includeCustomers: false });
    assert.equal(r.isError, false, r.text);
    assert.equal(JSON.parse(r.text).data.matches[0].accountId, 5);
  });

  it("get_customer_overview refuses to guess when several accounts share a VAT ID", async () => {
    const call = await connect({
      GetCompanyByVatId: () => [
        { AccountId: 5, CompanyName: "Acme SA" },
        { AccountId: 6, CompanyName: "Other Ltd" },
      ],
    });
    const r = await call("get_customer_overview", { vatId: "000" });
    assert.equal(r.isError, true);
    assert.match(r.text, /2 accounts have VAT ID/);
  });

  it("a not-found answer includes the API's message, which can reveal a missing permission", async () => {
    const call = await connect({
      GetSubscription: () => {
        throw new Error("GetSubscription failed (HTTP 500): Not enough permissions to execute 0 for the AccountId:42. GetSubscription/PRODUCT_ACCOUNT required!");
      },
    });
    const r = await call("get_subscription_status", { accountId: 42 });
    assert.equal(r.isError, true);
    assert.match(r.text, /Not found in marketplace GR/);
    assert.match(r.text, /PRODUCT_ACCOUNT required/);
  });

  it("execute_report refuses blocked heavy reports without calling the API, and runs the others", async () => {
    const asked: string[] = [];
    const call = await connect({
      ExecuteReport: (b) => {
        asked.push(String(b.reportName));
        return { Columns: [{ Name: "id", CellIndex: 0 }], Rows: [{ Cells: [1] }] };
      },
    });
    const blocked = await call("execute_report", { reportName: "failed provisioning STATISTICS", parameters: {} });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /disabled/);
    const allowed = await call("execute_report", { reportName: "MSCSPSeats", parameters: {} });
    assert.equal(JSON.parse(allowed.text).data.rowCount, 1);
    assert.deepEqual(asked, ["MSCSPSeats"]);
  });

  it("execute_report runs a report without parameters", async () => {
    let sent: unknown;
    const call = await connect({
      ExecuteReport: (b) => {
        sent = b.parameters;
        return { Columns: [{ Name: "id", CellIndex: 0 }], Rows: [{ Cells: [1] }] };
      },
    });
    const r = await call("execute_report", { reportName: "Credit Limits" });
    assert.notEqual(r.isError, true, r.text);
    assert.deepEqual(sent, {});
  });

  it("get_customer_overview and get_subscription_status give a Legacy monthly subscription the same effective action", async () => {
    const sub = {
      AccountId: 42,
      AccountState: "Active",
      ServiceName: "156469_LGCMExchangeOnlinePlan1GOV_14349",
      ServiceDisplayName: "Exchange Online Plan 1 (Government Pricing)",
      PriceProtectionEndDate: "2027-05-27T00:00:00",
      Fields: [{ Name: "BillingType", Value: "Monthly" }],
    };
    const call = await connect({
      GetCompany: (b) => [{ AccountId: b.accountId ?? 1, CompanyName: "Acme SA", AccountType: "Company" }],
      GetSubscriptions: () => [{ AccountId: 42, AccountState: "Active", ServiceName: sub.ServiceName }],
      GetSubscription: () => sub,
      GetCreditLimit: () => null,
      GetUsers: () => [],
    });
    const overview = await call("get_customer_overview", { accountId: 7 });
    assert.equal(overview.isError, false, overview.text);
    const row = JSON.parse(overview.text).data.subscriptions[0];
    const status = await call("get_subscription_status", { accountId: 42 });
    assert.equal(status.isError, false, status.text);
    const detail = JSON.parse(status.text).data;
    for (const v of [row, detail]) {
      assert.equal(v.cspModel, "Legacy");
      assert.equal(v.effectiveEndDateAction, "Renew");
      assert.equal(v.endDate, "2027-05-27");
    }
  });

  it("tells the marketplace root from resellers by its ID, though both are labelled Reseller", async () => {
    const call = await connect({
      GetCompany: (b) => {
        if (b.accountId === undefined || b.accountId === 1) return [{ AccountId: 1, CompanyName: "Logicom Greece", AccountType: "Reseller" }];
        throw new Error("GetCompany failed (HTTP 500): Invalid account id");
      },
      GetReseller: (b) => [{ AccountId: b.accountId, CompanyName: "PC Systems", AccountType: "Reseller", ParentAccountId: 1 }],
      GetCompanies: (b) => (b.parentAccountId === 1 ? [{ AccountId: 20, CompanyName: "PC Systems" }] : [{ AccountId: 30, CompanyName: "Acme SA" }]),
      GetCreditLimit: () => null,
      GetUsers: () => [],
    });
    const root = JSON.parse((await call("get_customer_overview", { accountId: 1 })).text).data;
    assert.equal(root.account.role, "root");
    assert.equal(root.resellers[0].name, "PC Systems");
    const reseller = JSON.parse((await call("get_customer_overview", { accountId: 20 })).text).data;
    assert.equal(reseller.account.role, "reseller");
    assert.equal(reseller.customers[0].name, "Acme SA");
  });

  it("each marketplace keeps its own name-search directory", async () => {
    const directory = (name: string) => ({
      GetCompany: () => [{ AccountId: 1, CompanyName: "Root" }],
      GetCompanyByVatId: () => [],
      GetResellerByVatId: () => [],
      GetCompanies: (b: Record<string, unknown>) => (b.parentAccountId === 1 ? [{ AccountId: 2, CompanyName: "Reseller" }] : [{ AccountId: 3, CompanyName: name }]),
    });
    const first = await connect(directory("Alpha Ltd"));
    assert.equal(JSON.parse((await first("find_account", { query: "alpha" })).text).data.matches[0].name, "Alpha Ltd");
    // Same marketplace code, different (fresh) marketplace: it must not see the first one's cached customers.
    const second = await connect(directory("Beta Ltd"));
    assert.equal((await second("find_account", { query: "alpha" })).isError, true);
    assert.equal(JSON.parse((await second("find_account", { query: "beta" })).text).data.matches[0].name, "Beta Ltd");
  });

  it("a failed VAT lookup is reported, not shown as no match", async () => {
    const handlers = {
      GetCompany: (b: Record<string, unknown>) => {
        if (b.accountId === undefined) return [{ AccountId: 1, CompanyName: "Root" }];
        throw new Error("GetCompany failed (HTTP 500): Invalid account id");
      },
      GetCompanyByVatId: () => {
        throw new Error("The operation was aborted due to timeout");
      },
      GetResellerByVatId: () => [],
      GetCompanies: () => [{ AccountId: 2, CompanyName: "Acme Reseller" }],
    };
    const call = await connect(handlers);
    const none = await call("find_account", { query: "094014201", includeCustomers: false });
    assert.equal(none.isError, true);
    assert.match(none.text, /timeout/);
    const some = JSON.parse((await call("find_account", { query: "acme", includeCustomers: false })).text).data;
    assert.equal(some.matches[0].name, "Acme Reseller");
    assert.match(some.warnings[0], /VAT ID lookup failed/);
  });

  it("review_nce_trials flags NCE trials still set to renew", async () => {
    const columns = ["accountId", "reseller", "companyname", "productname", "seats", "hasAdvancePayment", "ProductDisplayName", "BillingType"];
    const rows = [
      [10, "R", "Acme", "156469_M365BP_1", 5, false, "(NCE) Microsoft 365 Business Premium", "Trial"],
      [11, "R", "Beta", "156469_M365BP_1", 3, false, "(NCE) Microsoft 365 Business Premium", "TRIAL"],
      [12, "R", "Gamma", "156469_M365BP_1", 9, true, "(NCE) Microsoft 365 Business Premium", "Prepaid (with 1-year commitment) - P1Y"],
    ];
    const call = await connect({
      ExecuteReport: () => ({ Columns: columns.map((Name, CellIndex) => ({ Name, CellIndex })), Rows: rows.map((Cells) => ({ Cells })) }),
      GetSubscription: (b) => ({
        AccountId: b.accountId,
        ServiceDisplayName: "(NCE) Microsoft 365 Business Premium",
        AdvancePeriodEndAction: b.accountId === 10 ? "Renew" : "Terminate",
        AdvancePeriodEndDate: "2026-12-01T00:00:00",
      }),
    });
    const r = await call("review_nce_trials", {});
    assert.equal(r.isError, false, r.text);
    const data = JSON.parse(r.text).data;
    assert.deepEqual(data.summary, { nceTrials: 2, checked: 2, setToRenew: 1 });
    assert.equal(data.trials[0].accountId, 10);
    assert.equal(data.trials[0].customer, "Acme");
    assert.equal(data.trials[0].trialEndDate, "2026-12-01");
  });

  it("a timeout is reported as a timeout, not as not found", async () => {
    const call = await connect({
      GetCompany: () => {
        throw new Error("The operation was aborted due to timeout");
      },
    });
    const r = await call("get_customer_overview", { accountId: 7 });
    assert.equal(r.isError, true);
    assert.match(r.text, /timeout/);
    assert.doesNotMatch(r.text, /Not found/);
  });
});
