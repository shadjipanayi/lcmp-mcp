// Filters, limits and the workflow tools, against a fake API client (no live calls).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { LcmpPort } from "../src/client.js";
import { MarketplaceRegistry, createMarketplace } from "../src/marketplaces.js";
import { createServer } from "../src/server.js";
import { type ListKeys, listPage, matchRows } from "../src/tools/listing.js";

type Rec = Record<string, unknown>;

/** A report table as ExecuteReport returns it: Columns plus Rows of cells, in the order of the record keys. */
function table(records: Rec[]) {
  const names = Object.keys(records[0] ?? {});
  return {
    Columns: names.map((Name, CellIndex) => ({ Name, CellIndex })),
    Rows: records.map((r) => ({ Cells: names.map((n) => r[n]) })),
  };
}

/** Starts the real MCP server over an in-memory link. Reports are answered from `reports` by name. */
async function connect(handlers: Record<string, (body: Rec) => unknown>, reports: Record<string, Rec[]> = {}) {
  const fake: LcmpPort = {
    async call(op: string, body: Rec = {}) {
      if (op === "ExecuteReport") {
        const name = String(body.reportName);
        if (!(name in reports)) throw new Error(`ExecuteReport failed (HTTP 500): unknown report ${name}`);
        return table(reports[name]);
      }
      const h = handlers[op];
      if (!h) throw new Error(`${op} failed (HTTP 500): not stubbed`);
      return h(body);
    },
  };
  const registry = new MarketplaceRegistry([createMarketplace({ code: "GR", name: "Greece", timeZone: "Europe/Athens", client: fake })]);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createServer(registry).connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  return async (name: string, args: Rec) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: !!r.isError, text: r.content[0].text, json: r.isError ? undefined : JSON.parse(r.content[0].text).data };
  };
}

describe("list filters", () => {
  const rows = [
    { reseller: "Alpha Tech", customer: "Acme", days: 5 },
    { reseller: "Beta Cloud", customer: "Acme", days: 40 },
    { reseller: "Alpha Tech", customer: "Zenith", days: null },
    { reseller: "Gamma", customer: "Other", days: -3 },
  ];
  const keys: ListKeys<(typeof rows)[number]> = {
    reseller: (r) => r.reseller,
    customer: (r) => r.customer,
    days: (r) => r.days,
  };

  it("matches reseller and customer names case-insensitively, as substrings", () => {
    assert.equal(matchRows(rows, { reseller: "alpha" }, keys).length, 2);
    assert.equal(matchRows(rows, { customer: "ACM" }, keys).length, 2);
    assert.equal(matchRows(rows, { reseller: "alpha", customer: "zen" }, keys).length, 1);
  });

  it("daysAhead keeps rows ending within the window, including those already past their end, and drops rows without a date", () => {
    const within = matchRows(rows, { daysAhead: 30 }, keys).map((r) => r.days);
    assert.deepEqual(within, [5, -3]);
  });

  it("returns every match when no limit is given, and caps the rows while still counting all matches", () => {
    assert.equal(listPage(rows, {}, keys).rows.length, 4);
    const capped = listPage(rows, { limit: 2 }, keys);
    assert.equal(capped.rows.length, 2);
    assert.equal(capped.total, 4);
  });

  it("ignores a filter the tool has no field for", () => {
    assert.equal(matchRows(rows, { reseller: "nomatch" }, {}).length, 4);
  });
});

describe("limits and filters on the tools", () => {
  const changes = [
    { Reseller: "Alpha Tech", CompanyName: "Acme", ProductDisplayName: "Microsoft 365 (NCE)", BillingType: "Annual", AccountID: 1, SeatDelta: 10, SeatsAtStart: 0, SeatsAtEnd: 10, Country: "GR" },
    { Reseller: "Beta Cloud", CompanyName: "Zenith", ProductDisplayName: "Microsoft 365 (NCE)", BillingType: "Annual", AccountID: 2, SeatDelta: -4, SeatsAtStart: 4, SeatsAtEnd: 0, Country: "GR" },
    { Reseller: "Alpha Tech", CompanyName: "Other", ProductDisplayName: "Microsoft 365 (NCE)", BillingType: "Annual", AccountID: 3, SeatDelta: 2, SeatsAtStart: 1, SeatsAtEnd: 3, Country: "GR" },
  ];

  it("review_seat_changes: reseller filter narrows the changes and the totals; limit caps the list", async () => {
    const call = await connect({}, { MSCSPSeatDelta: changes });
    const all = await call("review_seat_changes", {});
    assert.equal(all.json.changes.length, 3);
    assert.deepEqual(all.json.changesPage, { total: 3, shown: 3, truncated: false });
    const alpha = await call("review_seat_changes", { reseller: "alpha" });
    assert.equal(alpha.json.changes.length, 2);
    assert.equal(alpha.json.summary.seatsAdded, 12);
    const capped = await call("review_seat_changes", { limit: 1 });
    assert.equal(capped.json.changes.length, 1);
    assert.deepEqual(capped.json.changesPage, { total: 3, shown: 1, truncated: true });
  });

  it("get_subscriptions: limit caps the rows and total counts all of them", async () => {
    const subs = [1, 2, 3].map((n) => ({ AccountId: n, ServiceName: "svc", AccountState: "Active" }));
    const call = await connect({ GetSubscriptions: () => subs });
    const r = await call("get_subscriptions", { parentAccountId: 9, limit: 2 });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.json.subscriptions.length, 2);
    assert.equal(r.json.total, 3);
    assert.equal(r.json.truncated, true);
  });

  it("review_provisioning_requests: limit caps the waiting list and keeps the summary count", async () => {
    const waiting = [1, 2, 3].map((n) => ({ AccountID: n, Action: "NEW", status: "WAITING", createdate: "2026-01-01" }));
    const call = await connect({}, { "Waiting provisioning requests": waiting, "Failed provisioning details": [] });
    const r = await call("review_provisioning_requests", { limit: 1 });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.json.waiting.length, 1);
    assert.equal(r.json.summary.waiting, 3);
    assert.deepEqual(r.json.waitingPage, { total: 3, shown: 1, truncated: true });
  });

  it("review_upcoming_renewals: fromDate and toDate list only that period, so earlier rows don't use up the limit", async () => {
    const iso = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
    // Subscriptions 1-3 end within 10 days; 4 and 5 end 40 and 45 days ahead.
    const ends: Record<number, number> = { 1: 2, 2: 5, 3: 10, 4: 40, 5: 45 };
    const ids = Object.keys(ends).map(Number);
    const call = await connect(
      {
        GetSubscription: (b) => ({
          AccountId: b.accountId,
          ServiceDisplayName: "(NCE) Microsoft 365 Business Premium",
          AdvancePeriodEndAction: "Renew",
          AdvancePeriodEndDate: `${iso(ends[Number(b.accountId)])}T00:00:00`,
        }),
      },
      {
        "Price Protected Services": ids.map((id) => ({ AccountId: id, EndDate: `${iso(ends[id])}T00:00:00` })),
        MSCSPSeats: ids.map((id) => ({
          accountId: id,
          reseller: "Alpha Tech",
          companyname: `Customer ${id}`,
          productname: "156469_M365BP_1",
          seats: 1,
          hasAdvancePayment: true,
          ProductDisplayName: "(NCE) Microsoft 365 Business Premium",
          BillingType: "Prepaid (with 1-year commitment) - P1Y",
        })),
        "Scheduled Terminations": [{ "Subscription account Id": 0 }],
      },
    );
    const later = await call("review_upcoming_renewals", { fromDate: iso(30), toDate: iso(50), limit: 2 });
    assert.equal(later.isError, false, later.text);
    assert.deepEqual(later.json.renewals.map((x: Rec) => x.accountId), [4, 5]);
    assert.equal(later.json.summary.endingInWindow, 2);
    assert.equal(later.json.summary.withinDays, null);
    const soon = await call("review_upcoming_renewals", { withinDays: 20, limit: 2 });
    assert.deepEqual(soon.json.renewals.map((x: Rec) => x.accountId), [1, 2]);
    assert.equal(soon.json.summary.endingInWindow, 3);
    const backwards = await call("review_upcoming_renewals", { fromDate: iso(50), toDate: iso(30) });
    assert.equal(backwards.isError, true);
    const tooFar = await call("review_upcoming_renewals", { toDate: iso(400) });
    assert.equal(tooFar.isError, true);
  });

  it("rejects a limit above the maximum", async () => {
    const call = await connect({}, { MSCSPSeatDelta: changes });
    const r = await call("review_seat_changes", { limit: 51 });
    assert.equal(r.isError, true);
  });
});

describe("workflow tools", () => {
  it("get_reseller_overview refuses an account that is not a reseller", async () => {
    const call = await connect({
      GetCompany: () => ({ AccountId: 42, CompanyName: "Acme SA", AccountType: "Customer" }),
      GetCompanies: () => [],
    });
    const r = await call("get_reseller_overview", { accountId: 42 });
    assert.equal(r.isError, true);
    assert.match(r.text, /not a reseller/);
  });

  it("get_daily_digest keeps going when every section fails, and reports each failure", async () => {
    const call = await connect({});
    const digest = await call("get_daily_digest", { daysAhead: 7 });
    assert.equal(digest.isError, false, digest.text);
    assert.equal(digest.json.errors.length, 4);
    assert.equal(digest.json.nceTrialsSetToRenew, null);
  });
});
