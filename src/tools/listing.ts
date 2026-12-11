/**
 * Shared filters for list and review tools: narrow the rows by reseller, customer or days left, and cap how many come
 * back. Filters run on rows the tool already has, so a filter that drops a row also saves the tool a GetSubscription
 * call for it where the tool fetches details. Every capped result reports `total`, the matches before the cap.
 */
import { z } from "zod";

export const MAX_LIST_LIMIT = 50;

export const resellerInput = z.string().optional().describe("Only rows whose reseller name contains this text (case-insensitive).");
export const customerInput = z.string().optional().describe("Only rows whose customer name contains this text (case-insensitive).");
export const daysAheadInput = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe("Only rows ending within this many days (rows already past their end date are included).");
export const limitInput = z
  .number()
  .int()
  .min(1)
  .max(MAX_LIST_LIMIT)
  .optional()
  .describe(`Most rows to return (max ${MAX_LIST_LIMIT}). Without it every matching row is returned. \`total\` always counts all matches.`);

export interface ListFilters {
  reseller?: string;
  customer?: string;
  daysAhead?: number;
  limit?: number;
}

/** How a tool's rows expose the fields the filters look at. Omitted keys mean the tool's rows can't be filtered that way. */
export interface ListKeys<T> {
  reseller?: (row: T) => unknown;
  customer?: (row: T) => unknown;
  days?: (row: T) => number | null | undefined;
}

function contains(value: unknown, text: string): boolean {
  return typeof value === "string" && value.toLowerCase().includes(text.toLowerCase());
}

/** Rows that match the filters, before any cap. */
export function matchRows<T>(rows: T[], f: ListFilters, keys: ListKeys<T>): T[] {
  return rows.filter((row) => {
    if (f.reseller !== undefined && keys.reseller && !contains(keys.reseller(row), f.reseller)) return false;
    if (f.customer !== undefined && keys.customer && !contains(keys.customer(row), f.customer)) return false;
    if (f.daysAhead !== undefined && keys.days) {
      const days = keys.days(row);
      if (days === null || days === undefined || days > f.daysAhead) return false;
    }
    return true;
  });
}

/** The matching rows, capped at `limit` when one is given, with the count of all matches. */
export function listPage<T>(rows: T[], f: ListFilters, keys: ListKeys<T>): { rows: T[]; total: number } {
  const matched = matchRows(rows, f, keys);
  return { rows: f.limit === undefined ? matched : matched.slice(0, f.limit), total: matched.length };
}

/** Fields to add to a result so the caller can tell a cap applied. */
export function pageInfo(total: number, shown: number): { total: number; shown: number; truncated: boolean } {
  return { total, shown, truncated: shown < total };
}
