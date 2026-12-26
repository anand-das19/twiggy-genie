import { z } from "zod";

export const searchDiagnosticsKey = "twiggy/search-diagnostics";

const count = z.number().int().nonnegative();
const reason = z.enum([
  "RESTAURANT_CLOSED", "BUDGET_EXCEEDED", "ETA_EXCEEDED",
  "DIET_BLOCKED", "ALLERGEN_BLOCKED", "UNKNOWN_FOOD_DATA",
]);

const schema = z.strictObject({
  candidate_count: count,
  eligible_count: count,
  rejected_count: count,
  multiple_restriction_count: count,
  rejected_counts: z.partialRecord(reason, count),
}).refine((value) =>
  value.eligible_count + value.rejected_count === value.candidate_count &&
  value.multiple_restriction_count <= value.rejected_count &&
  Object.values(value.rejected_counts).every((count) => count <= value.rejected_count),
);

export type SearchDiagnostics = z.infer<typeof schema>;

export function readSearchDiagnostics(value: unknown): SearchDiagnostics | undefined {
  const result = schema.safeParse(value);
  return result.success ? result.data : undefined;
}
