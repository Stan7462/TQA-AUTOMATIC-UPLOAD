export type QcIdentity = { jobNumber?: string | null; accountNumber?: string | null; address?: string | null; inspectedBy?: string | null };

export const submittedByOptions = [["all", "Everyone"], ["technician", "Technician"], ["supervisor", "Supervisor"]] as const;
export type SubmittedByFilter = typeof submittedByOptions[number][0];
export function normalizeSubmittedBy(value: unknown): SubmittedByFilter {
  return value === "technician" || value === "supervisor" ? value : "all";
}
export function matchesQcSubmittedBy(qc: Pick<QcIdentity, "inspectedBy">, value: unknown): boolean {
  const selected = normalizeSubmittedBy(value);
  // inspectedBy is kept across corrections: this is the original submitter,
  // not the supervisor who approved it or the technician who corrected it.
  return selected === "all" || (selected === "supervisor" ? Boolean(qc.inspectedBy) : !qc.inspectedBy);
}

export function qcIdentityLabel(qc: QcIdentity): string {
  return qc.jobNumber ? `Job ${qc.jobNumber}` : qc.accountNumber ? `Account ${qc.accountNumber}` : qc.address || "Field inspection";
}

export function normalizeAccountNumber(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const normalized = value.trim().replace(/[\s-]/g, "");
  return /^\d{4,30}$/.test(normalized) ? normalized : null;
}
