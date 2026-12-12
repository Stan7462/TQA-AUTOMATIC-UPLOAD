import { companySubmissionError } from "@/lib/company-access";
import { normalizeAddress } from "@/lib/address-ocr";
import { env } from "@/lib/local-env";
import { getTechSessionContext, normalizeTechId, sameOrigin } from "@/lib/tech-auth";
import { normalizeQcLocation } from "@/lib/qc-location";
import { fiscalMonthBounds, fiscalMonthKey } from "@/lib/fiscal-month";

export const dynamic = "force-dynamic";

const MAX_SCREENSHOT_BYTES = 250 * 1024;
const MAX_LIVE_PHOTO_BYTES = 200 * 1024;
const MAX_BODY_BYTES = 512 * 1024;
const DRAFT_LIFETIME_MS = 24 * 60 * 60 * 1000;

type UploadBody = {
  action?: unknown;
  techId?: unknown;
  jobNumber?: unknown;
  address?: unknown;
  submissionId?: unknown;
  redoSourceId?: unknown;
  redoChanged?: unknown;
  slot?: unknown;
  image?: unknown;
  photoCount?: unknown;
  location?: unknown;
};

function validJpeg(bytes: Uint8Array, maxBytes: number): boolean {
  return bytes.length >= 500 && bytes.length <= maxBytes && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
}

function photoId(now: number): string {
  return String(9_999_999_999_999 - now).padStart(13, "0") + "-" + crypto.randomUUID() + ".jpg";
}

export async function POST(request: Request) {
  if (!sameOrigin(request)) return Response.json({ error: "Invalid request origin." }, { status: 403 });
  if (!env.DB || !env.BUCKET) return Response.json({ error: "QC uploads are unavailable. Try again later." }, { status: 503 });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return Response.json({ error: "The picture is too large." }, { status: 413 });
  if (!request.headers.get("content-type")?.startsWith("application/json")) return Response.json({ error: "Invalid upload." }, { status: 415 });

  const body = await request.json().catch(() => null) as UploadBody | null;
  const techId = normalizeTechId(body?.techId);
  let jobNumber = typeof body?.jobNumber === "string" ? body.jobNumber.trim() : "";
  const requestedAddress = normalizeAddress(body?.address);
  const submissionId = body?.submissionId;
  const redoSourceId = body?.redoSourceId == null ? null : body.redoSourceId;
  if (!techId || (jobNumber !== "" && !/^\d{1,6}$/.test(jobNumber)) || typeof submissionId !== "string" || !/^[0-9a-f-]{36}$/.test(submissionId)) {
    return Response.json({ error: "Enter a job number using 1 to 6 digits." }, { status: 400 });
  }
  if (redoSourceId !== null && (typeof redoSourceId !== "string" || !/^[0-9a-f-]{36}$/.test(redoSourceId) || redoSourceId === submissionId)) return Response.json({ error: "This rejected QC cannot be redone." }, { status: 400 });
  if (redoSourceId && body?.action === "finalize" && body.redoChanged !== true) return Response.json({ error: "Change the job number or at least one picture before resubmitting this QC." }, { status: 409 });
  const session = await getTechSessionContext(request, env.DB);
  if (session?.techId !== techId) return Response.json({ error: "Sign in with this Tech ID and PIN before submitting." }, { status: 401 });
  const subscriptionError = await companySubmissionError(session.tenantId);
  if (subscriptionError) return subscriptionError;
  const deleted = await env.DB.prepare("SELECT submission_id FROM qc_deleted_ids WHERE tenant_id=? AND submission_id IN (?,?) LIMIT 1").bind(session.tenantId,submissionId,redoSourceId).first();
  if (deleted) return Response.json({error:"This QC was permanently deleted by your supervisor. Refresh your QC list."},{status:410});
  const removal = await env.DB.prepare("SELECT state FROM technician_removals WHERE tenant_id = ? AND tech_id = ?").bind(session.tenantId, techId).first();
  if (removal) return Response.json({ error: "This Tech ID is no longer available. Contact your supervisor." }, { status: 403 });
  const prior = await env.DB.prepare("SELECT tech_id AS techId, job_number AS jobNumber FROM qc_submissions WHERE tenant_id = ? AND id = ?").bind(session.tenantId, submissionId).first<{ techId: string; jobNumber: string }>();
  if (prior) return prior.techId === techId && prior.jobNumber === jobNumber
    ? Response.json({ complete: true }, { headers: { "Cache-Control": "no-store" } })
    : Response.json({ error: "Submission ID already used." }, { status: 409 });

  const currentMonth = fiscalMonthBounds(fiscalMonthKey());
  const redoSource = redoSourceId ? await env.DB.prepare("SELECT id, COALESCE(root_submission_id, id) AS rootSubmissionId, attempt_number AS attemptNumber, catalyst_observation_id AS catalystObservationId, job_number AS sourceJobNumber, inspected_by AS inspectedBy, account_number AS accountNumber, address FROM qc_submissions WHERE tenant_id = ? AND id = ? AND tech_id = ? AND status = 'rejected' AND correction_pending = 0 AND submitted_at >= ? AND submitted_at < ?").bind(session.tenantId, redoSourceId, techId, currentMonth.start, currentMonth.end).first<{ id: string; rootSubmissionId: string; attemptNumber: number;catalystObservationId:string|null;inspectedBy:string|null;accountNumber:string|null;address:string|null;sourceJobNumber:string }>() : null;
  if (redoSourceId && !redoSource) return Response.json({ error: "This rejected QC is no longer available to redo. Refresh your rejected QCs and try again." }, { status: 409 });
  const inspectionRedo = Boolean(redoSource?.inspectedBy);
  if (inspectionRedo && !jobNumber && redoSource?.sourceJobNumber) jobNumber = redoSource.sourceJobNumber;
  if (!jobNumber && !inspectionRedo) return Response.json({error:"Enter a job number using 1 to 6 digits."},{status:400});
  const address = inspectionRedo ? redoSource!.address : requestedAddress;

  if (body?.action === "photo") {
    if (!Number.isInteger(body.slot) || (body.slot as number) < 0 || (body.slot as number) > 10 || typeof body.image !== "string" || body.image.length > 350_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.image)) {
      return Response.json({ error: "The picture could not be read. Retake it and try again." }, { status: 400 });
    }
    const bytes = Buffer.from(body.image, "base64");
    const maxBytes = body.slot === 0 ? MAX_SCREENSHOT_BYTES : MAX_LIVE_PHOTO_BYTES;
    if (!validJpeg(bytes, maxBytes)) return Response.json({ error: `The picture must be a valid JPEG no larger than ${body.slot === 0 ? 250 : 200} KB.` }, { status: 400 });
    try {
      const now = Date.now();
      await env.DB.prepare("DELETE FROM qc_upload_photos WHERE tenant_id = ? AND created_at < ?").bind(session.tenantId, now - DRAFT_LIFETIME_MS).run();
      await env.DB.prepare("INSERT INTO qc_upload_photos (tenant_id, submission_id, tech_id, slot, image, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id, submission_id, tech_id, slot) DO UPDATE SET image = excluded.image, created_at = excluded.created_at")
        .bind(session.tenantId, submissionId, techId, body.slot as number, bytes, now).run();
      return Response.json({ slot: body.slot }, { headers: { "Cache-Control": "no-store" } });
    } catch (error) {
      console.error("QC picture upload failed", error);
      return Response.json({ error: "Could not save this picture on the laptop. Try again." }, { status: 503 });
    }
  }

  const minPhotos = redoSourceId ? 1 : 2;
  const maxPhotos = redoSourceId ? 10 : 7;
  if (body?.action !== "finalize" || !Number.isInteger(body.photoCount) || (body.photoCount as number) < minPhotos || (body.photoCount as number) > maxPhotos) {
    return Response.json({ error: redoSourceId ? "Add between 1 and 10 corrected QC photos." : "Take at least 2 live QC photos. Check the QC requirements for your job." }, { status: 400 });
  }
  const photoCount = body.photoCount as number;
  const location = normalizeQcLocation(body.location) ?? { status: "unavailable" as const, capturedAt: Date.now() };
  const rows = await env.DB.prepare("SELECT slot, image FROM qc_upload_photos WHERE tenant_id = ? AND submission_id = ? AND tech_id = ? ORDER BY slot")
    .bind(session.tenantId, submissionId, techId).all<{ slot: number; image: Uint8Array }>();
  const images = Array.from({ length: photoCount + (inspectionRedo ? 0 : 1) }, (_, index) => rows.results.find((row) => row.slot === index + (inspectionRedo ? 1 : 0))?.image);
  if (images.some((image, index) => !image || !validJpeg(image, index === 0 && !inspectionRedo ? MAX_SCREENSHOT_BYTES : MAX_LIVE_PHOTO_BYTES))) return Response.json({ error: "One or more pictures did not reach the server. Tap Submit again to resume." }, { status: 409 });

  const now = Date.now();
  const ids = images.map(() => photoId(now));
  const uploaded: string[] = [];
  try {
    for (let index = 0; index < images.length; index++) {
      const key = "captures/" + ids[index];
      await env.BUCKET.put(key, images[index]!, {
        httpMetadata: { contentType: "image/jpeg" },
        customMetadata: { tenantId: session.tenantId, techId, submissionId, kind: index === 0 && !inspectionRedo ? "account-screenshot" : "live-photo", submittedAt: new Date(now).toISOString() },
      });
      uploaded.push(key);
    }
    const savedId = submissionId;
    if (redoSource) {
      const results = await env.DB.batch([
        // Serialize corrections with permanent deletion before archiving history.
        env.DB.prepare("UPDATE qc_submissions SET id=id WHERE tenant_id=? AND id=?").bind(session.tenantId,redoSource.id),
        env.DB.prepare("INSERT INTO qc_submission_attempts (tenant_id, root_submission_id, submission_id, attempt_number, tech_id, job_number, account_number, inspected_by, address, screenshot_id, photo_ids, status, submitted_at, reviewed_at, review_note, trust_upload_status, trust_uploaded_at, trust_external_reference, trust_upload_error, trust_upload_attempts, trust_last_attempt_at, trust_uploaded_by_key_id, location_status, location_latitude, location_longitude, location_accuracy, location_captured_at, catalyst_failures, trust_upload_kind, catalyst_observation_id, catalyst_observation_type, rejection_upload_mode, feedback_acknowledged_at) SELECT tenant_id, COALESCE(root_submission_id, id), id, attempt_number, tech_id, job_number, account_number, inspected_by, address, screenshot_id, photo_ids, status, submitted_at, reviewed_at, review_note, trust_upload_status, trust_uploaded_at, trust_external_reference, trust_upload_error, trust_upload_attempts, trust_last_attempt_at, trust_uploaded_by_key_id, location_status, location_latitude, location_longitude, location_accuracy, location_captured_at, catalyst_failures, trust_upload_kind, catalyst_observation_id, catalyst_observation_type, rejection_upload_mode, feedback_acknowledged_at FROM qc_submissions WHERE tenant_id = ? AND id = ? AND tech_id = ? AND status = 'rejected' AND correction_pending = 0 AND submitted_at >= ? AND submitted_at < ?")
          .bind(session.tenantId, redoSource.id, techId, currentMonth.start, currentMonth.end),
        env.DB.prepare("UPDATE qc_submissions SET id = ?, root_submission_id = ?, attempt_number = ?, correction_pending = 1, correction_deadline_at = NULL, job_number = ?, address = ?, screenshot_id = ?, photo_ids = ?, status = 'rejected', submitted_at = ?, reviewed_at = NULL, review_note = NULL, feedback_acknowledged_at = NULL, rejection_upload_mode = 'catalyst', catalyst_failures = NULL, catalyst_observation_type = NULL, trust_upload_kind = 'follow_up', trust_upload_status = 'ready', trust_uploaded_at = NULL, trust_external_reference = NULL, trust_upload_error = NULL, trust_upload_attempts = 0, trust_last_attempt_at = NULL, trust_uploaded_by_key_id = NULL, catalyst_observation_id = COALESCE(?, catalyst_observation_id), location_status = ?, location_latitude = ?, location_longitude = ?, location_accuracy = ?, location_captured_at = ? WHERE tenant_id = ? AND id = ? AND tech_id = ? AND status = 'rejected' AND correction_pending = 0 AND submitted_at >= ? AND submitted_at < ?")
          .bind(submissionId, redoSource.rootSubmissionId, redoSource.attemptNumber + 1, jobNumber, address, inspectionRedo ? "" : ids[0], JSON.stringify(inspectionRedo ? ids : ids.slice(1)), now, redoSource.catalystObservationId, location.status, location.status === "verified" ? location.latitude : null, location.status === "verified" ? location.longitude : null, location.status === "verified" ? location.accuracy : null, location.capturedAt, session.tenantId, redoSource.id, techId, currentMonth.start, currentMonth.end),
      ]);
      if (!results[1].meta.changes || !results[2].meta.changes) throw new Error("redo-source-unavailable");
    } else {
      const inserted = await env.DB.prepare("INSERT INTO qc_submissions (id, tenant_id, root_submission_id, attempt_number, correction_pending, tech_id, job_number, address, screenshot_id, photo_ids, status, submitted_at, location_status, location_latitude, location_longitude, location_accuracy, location_captured_at) SELECT ?, ?, ?, 1, 0, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM technician_removals WHERE tenant_id = ? AND tech_id = ?)")
        .bind(submissionId, session.tenantId, submissionId, techId, jobNumber, address, ids[0], JSON.stringify(ids.slice(1)), now, location.status, location.status === "verified" ? location.latitude : null, location.status === "verified" ? location.longitude : null, location.status === "verified" ? location.accuracy : null, location.capturedAt, session.tenantId, techId).run();
      if (!inserted.meta.changes) throw new Error("removed-technician");
    }
    try { await env.DB.prepare("DELETE FROM qc_upload_photos WHERE tenant_id = ? AND submission_id = ? AND tech_id = ?").bind(session.tenantId, submissionId, techId).run(); }
    catch (error) { console.error("QC staging cleanup failed", error); }
    return Response.json({ id: savedId, status: redoSource ? "rejected" : "pending", correctionPending: Boolean(redoSource) }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("QC finalization failed", error);
    await Promise.allSettled(uploaded.map((key) => env.BUCKET.delete(key)));
    return Response.json({ error: error instanceof Error && error.message === "removed-technician" ? "This Tech ID is no longer available. Contact your supervisor." : error instanceof Error && error.message === "redo-source-unavailable" ? "This rejected QC is no longer available to redo. Return to Rejected QCs and refresh the list." : "Could not finish saving this QC. Tap Submit again to retry." }, { status: error instanceof Error && error.message === "removed-technician" ? 403 : error instanceof Error && error.message === "redo-source-unavailable" ? 409 : 503 });
  }
}
