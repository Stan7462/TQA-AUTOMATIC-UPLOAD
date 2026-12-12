import { getChatGPTUser } from "@/app/chatgpt-auth";
import { isOwner } from "@/app/access";
import { env } from "@/lib/local-env";
import { sameOrigin, normalizeTechId } from "@/lib/tech-auth";
import { companySubmissionError } from "@/lib/company-access";
import { normalizeAddress } from "@/lib/address-ocr";
import { normalizeAccountNumber } from "@/lib/qc-identity";
import { normalizeCatalystFailures } from "@/lib/catalyst-qc";
import { normalizeQcLocation } from "@/lib/qc-location";

export const dynamic = "force-dynamic";
const noStore = { "Cache-Control": "private, no-store" };

export async function GET() {
  const user = await getChatGPTUser();
  if (!isOwner(user)) return Response.json({ error: "Forbidden" }, { status: 403 });
  const rows = await env.DB.prepare("SELECT tech_id AS techId FROM technicians WHERE tenant_id=? AND is_admin=0 AND active=1 AND NOT EXISTS (SELECT 1 FROM technician_removals r WHERE r.tenant_id=technicians.tenant_id AND r.tech_id=technicians.tech_id) ORDER BY tech_id").bind(user!.tenantId).all<{techId:string}>();
  return Response.json({ technicians: rows.results }, { headers: noStore });
}

export async function POST(request: Request) {
  if (!sameOrigin(request)) return Response.json({error:"Invalid request origin."},{status:403});
  const user = await getChatGPTUser();
  if (!isOwner(user)) return Response.json({error:"Forbidden"},{status:403});
  const paused = await companySubmissionError(user!.tenantId);
  if (paused) return paused;
  if (Number(request.headers.get("content-length") || 0) > 2_500_000) return Response.json({error:"Pictures are too large."},{status:413});
  if (!request.headers.get("content-type")?.startsWith("multipart/form-data;")) return Response.json({error:"Invalid submission."},{status:415});
  const form = await request.formData().catch(()=>null);
  if (!form) return Response.json({error:"Could not read the inspection."},{status:400});
  const techId = normalizeTechId(form.get("techId"));
  const id = String(form.get("submissionId") || "");
  const accountNumber = normalizeAccountNumber(form.get("accountNumber"));
  const address = normalizeAddress(form.get("address"));
  const jobNumber = String(form.get("jobNumber") || "").trim();
  const status = form.get("status");
  const mode = form.get("rejectionUploadMode");
  const note = String(form.get("reviewNote") || "").trim();
  if (!techId || !/^[0-9a-f-]{36}$/.test(id)) return Response.json({error:"Choose a technician and start a new inspection."},{status:400});
  if (String(form.get("accountNumber") || "").trim() && !accountNumber) return Response.json({error:"Enter an account number containing 4–30 digits."},{status:400});
  if (!accountNumber && !address) return Response.json({error:"Enter an account number or address."},{status:400});
  if (jobNumber && !/^\d{1,6}$/.test(jobNumber)) return Response.json({error:"Job number must contain 1–6 digits."},{status:400});
  if (status !== "approved" && status !== "rejected" || mode !== "catalyst" && mode !== "local" || note.length > 1000) return Response.json({error:"Choose an outcome and keep feedback within 1,000 characters."},{status:400});
  const localRejection = status === "rejected" && mode === "local";
  let rawFailures: unknown;
  try { rawFailures = JSON.parse(String(form.get("failureReasons") || "[]")); } catch { return Response.json({error:"Invalid failure reasons."},{status:400}); }
  const failures = status === "rejected" && !localRejection ? normalizeCatalystFailures(rawFailures) : [];
  if (status === "rejected" && !localRejection && (!note || !failures)) return Response.json({error:"Add feedback and at least one Catalyst failure reason, or choose Reject Without Catalyst Upload."},{status:400});
  const tech = await env.DB.prepare("SELECT tech_id FROM technicians WHERE tenant_id=? AND tech_id=? AND active=1 AND is_admin=0 AND NOT EXISTS (SELECT 1 FROM technician_removals WHERE tenant_id=? AND tech_id=?)").bind(user!.tenantId,techId,user!.tenantId,techId).first();
  if (!tech) return Response.json({error:"Choose an active technician in your company."},{status:404});
  const deleted = await env.DB.prepare("SELECT submission_id FROM qc_deleted_ids WHERE tenant_id=? AND submission_id=?").bind(user!.tenantId,id).first();
  if (deleted) return Response.json({error:"This inspection was deleted. Start a new inspection."},{status:410});
  const prior = await env.DB.prepare("SELECT tech_id AS techId, inspected_by AS inspectedBy FROM qc_submissions WHERE tenant_id=? AND id=?").bind(user!.tenantId,id).first<{techId:string;inspectedBy:string|null}>();
  const actor = user!.isSuperAdmin ? `super_admin:${user!.email}` : `supervisor:${user!.techId}`;
  if (prior) return prior.techId===techId && prior.inspectedBy===actor ? Response.json({id},{headers:noStore}) : Response.json({error:"Submission ID already used."},{status:409});
  const files = form.getAll("photos");
  if (files.length < 1 || files.length > 10 || !files.every(f=>f instanceof File && f.type==="image/jpeg" && f.size>=500 && f.size<=200*1024)) return Response.json({error:"Add 1–10 photos. Each prepared JPEG must be 200 KB or smaller."},{status:400});
  const bytes = await Promise.all((files as File[]).map(async f=>new Uint8Array(await f.arrayBuffer())));
  if (!bytes.every(b=>b[0]===255 && b[1]===216 && b.at(-2)===255 && b.at(-1)===217)) return Response.json({error:"One of the photos could not be read."},{status:400});
  const now = Date.now();
  let rawLocation:unknown;try{rawLocation=JSON.parse(String(form.get('location')||'null'));}catch{rawLocation=null;}
  const location = normalizeQcLocation(rawLocation) || {status:"unavailable" as const,capturedAt:now};
  const ids = bytes.map(()=>`${String(9_999_999_999_999-now).padStart(13,'0')}-${crypto.randomUUID()}.jpg`);
  const stored:string[]=[];
  try {
    for (let i=0;i<bytes.length;i++) { const key=`captures/${ids[i]}`;await env.BUCKET.put(key,bytes[i],{httpMetadata:{contentType:'image/jpeg'},customMetadata:{tenantId:user!.tenantId,techId,submissionId:id,kind:'supervisor-inspection',submittedAt:new Date(now).toISOString()}});stored.push(key); }
    // Recheck the technician inside the insert so a concurrent disable/removal cannot create an orphan inspection.
    const result=await env.DB.prepare("INSERT INTO qc_submissions (id,tenant_id,root_submission_id,tech_id,job_number,account_number,address,inspected_by,screenshot_id,photo_ids,status,submitted_at,reviewed_at,review_note,correction_deadline_at,rejection_upload_mode,catalyst_failures,location_status,location_latitude,location_longitude,location_accuracy,location_captured_at) SELECT ?,?,?,?,?,?,?,?,'',?,?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM technicians WHERE tenant_id=? AND tech_id=? AND active=1 AND is_admin=0) AND NOT EXISTS (SELECT 1 FROM technician_removals WHERE tenant_id=? AND tech_id=?) AND NOT EXISTS (SELECT 1 FROM qc_deleted_ids WHERE tenant_id=? AND submission_id=?)")
      .bind(id,user!.tenantId,id,techId,jobNumber,accountNumber,address,actor,JSON.stringify(ids),status,now,now,note||null,status==='rejected'?now+72*3600000:null,localRejection?'local':'catalyst',status==='rejected'&&!localRejection?JSON.stringify(failures):null,location.status,location.status==='verified'?location.latitude:null,location.status==='verified'?location.longitude:null,location.status==='verified'?location.accuracy:null,location.capturedAt,user!.tenantId,techId,user!.tenantId,techId,user!.tenantId,id).run();
    if (!result.meta.changes) throw Error('technician-unavailable');
    return Response.json({id,status},{status:201,headers:noStore});
  } catch (error) {
    await Promise.allSettled(stored.map(key=>env.BUCKET.delete(key)));
    console.error('Supervisor inspection failed',error);
    return Response.json({error:'Could not save the inspection. Your photos are still here; retry or refresh the technician list.'},{status:503});
  }
}
