/**
 * Workflow tools: one call that runs several existing checks or lookups and returns one answer. They reuse the
 * composite tools' own logic (runComposite), so a rule changes in one place only. Read-only, one marketplace per call.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Marketplace, MarketplaceRegistry } from "../marketplaces.js";
import { type Rec, settle } from "../reports.js";
import { compositeSpecs, registerCompositeTool, runComposite } from "./helpers.js";
import { daysAheadInput } from "./listing.js";

/** Runs another composite tool by name against the same marketplace, with its own arguments. */
async function section(name: string, args: Record<string, unknown>, m: Marketplace): Promise<unknown> {
  const spec = compositeSpecs.get(name);
  if (!spec) throw new Error(`${name} is not registered`);
  return runComposite(spec, args, m);
}

/** Rows shown per list in the digest; each section's summary still counts everything. */
const DIGEST_ROWS = 20;

function provisioningSummary(p: Rec): { failed: number | null; stuckOrOverdue: number | null } {
  const s = (p.summary ?? {}) as Rec;
  const failed = typeof s.failed === "number" ? s.failed : null;
  const waiting = typeof s.stuckRenewals === "number" || typeof s.overdue === "number";
  return { failed, stuckOrOverdue: waiting ? Number(s.stuckRenewals ?? 0) + Number(s.overdue ?? 0) : null };
}

export function registerWorkflowTools(server: McpServer, registry: MarketplaceRegistry): void {
  registerCompositeTool(server, registry, {
    name: "get_daily_digest",
    title: "Daily digest of what needs attention",
    description:
      "Everything the daily checks flag, in one call: failed and stuck provisioning, resellers over their credit limit, " +
      "credit-check orders waiting for approval, NCE trials set to Renew (they will convert to paid), and subscriptions " +
      "ending within daysAhead (default 7). Each section keeps its own summary, and each list shows at most 20 rows. " +
      "The renewals section makes one GetSubscription call per subscription, so it can take a few minutes. " +
      "Write actions (retrying provisioning, switching trials to Terminate, setting credit limits) are not available here.",
    input: { daysAhead: daysAheadInput },
    run: async ({ daysAhead = 7 }, _client, m) => {
      // Sections run independently: one failing check (e.g. a missing permission) doesn't hide the others.
      const { values, errors } = await settle({
        provisioning: section("review_provisioning_requests", { limit: DIGEST_ROWS }, m),
        creditHealth: section("review_credit_health", { limit: DIGEST_ROWS }, m),
        nceTrials: section("review_nce_trials", {}, m),
        renewals: section("review_upcoming_renewals", { withinDays: daysAhead, limit: DIGEST_ROWS }, m),
      });
      const trials = values.nceTrials as Rec | undefined;
      const setToRenew = Array.isArray(trials?.trials) ? (trials!.trials as Rec[]).filter((t) => t.willConvertToPaid) : undefined;
      const provisioning = values.provisioning as Rec | undefined;
      const credit = values.creditHealth as Rec | undefined;
      const renewals = values.renewals as Rec | undefined;

      return {
        window: { daysAhead },
        summary: {
          ...(provisioning ? { failedProvisioning: provisioningSummary(provisioning).failed, stuckOrOverdueProvisioning: provisioningSummary(provisioning).stuckOrOverdue } : {}),
          ...(credit ? { resellersOverCreditLimit: (credit.summary as Rec)?.overCreditLimit ?? null, creditOrdersPending: (credit.summary as Rec)?.pendingCreditOrders ?? null } : {}),
          ...(setToRenew ? { nceTrialsSetToRenew: setToRenew.length } : {}),
          ...(renewals ? { renewalsInWindow: (renewals.summary as Rec)?.endingInWindow ?? null } : {}),
        },
        provisioning: provisioning ?? null,
        creditHealth: credit ?? null,
        nceTrialsSetToRenew: setToRenew
          ? { total: setToRenew.length, shown: Math.min(setToRenew.length, DIGEST_ROWS), trials: setToRenew.slice(0, DIGEST_ROWS) }
          : null,
        renewals: renewals ?? null,
        ...(errors.length ? { errors } : {}),
      };
    },
  });

  registerCompositeTool(server, registry, {
    name: "get_reseller_overview",
    title: "Reseller overview",
    description:
      "One-call summary of a reseller: its credit limit and current usage, how many customers it has, and last closed " +
      "month's invoice totals with its largest lines. Give the reseller's Account ID (use find_account to look one up). " +
      "The first call for a month downloads the marketplace's invoices, which can take about 3 minutes.",
    input: {
      accountId: z.number().int().describe("Reseller Account ID."),
    },
    run: async ({ accountId }, client, m) => {
      const account = await m.accounts.get(accountId);
      const role = await m.accounts.role(account);
      if (role !== "reseller") {
        throw new Error(`Account ${accountId} is a ${role === "root" ? "distributor (marketplace root)" : role}, not a reseller. Use get_customer_overview.`);
      }
      const id = Number(account.AccountId);
      const { values, errors } = await settle({
        "credit limit": client.call("GetCreditLimit", { accountId: id }),
        customers: client.call("GetCompanies", { parentAccountId: id }, "heavy"),
        "last invoice": section("get_customer_invoices", { accountId: id, maxLines: 5 }, m),
      });
      const customers = values.customers;
      return {
        account: { accountId: id, name: account.CompanyName, vatId: account.VATID ?? null },
        creditLimit: values["credit limit"] ?? null,
        customerCount: Array.isArray(customers) ? customers.length : null,
        lastInvoice: values["last invoice"] ?? null,
        ...(errors.length ? { errors } : {}),
      };
    },
  });
}
