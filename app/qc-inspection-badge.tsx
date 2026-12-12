import { ClipboardCheck } from "lucide-react";
export default function QcInspectionBadge({ inspectedBy, attemptNumber }: { inspectedBy?: string | null; attemptNumber?: number }) {
  return inspectedBy ? <span className="qc-inspection-badge"><ClipboardCheck size={14} aria-hidden="true"/>{Number(attemptNumber) > 1 ? "Supervisor inspection · corrected by technician" : "Inspected by supervisor"}</span> : null;
}
