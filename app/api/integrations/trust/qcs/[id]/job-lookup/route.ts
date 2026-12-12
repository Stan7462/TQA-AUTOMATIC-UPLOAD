import {env} from '@/lib/local-env';
import {requireTrustKey,trustError,trustNoStore,qcIdPattern} from '@/lib/trust-api';
import {requireCurrentExtension} from '@/lib/extension-version';
export const dynamic='force-dynamic';

// Persist the job number discovered by the extension's exact account/Tech ID
// match before any Catalyst photos are written. Follow-ups use this same number.
export async function POST(request:Request,context:{params:Promise<{id:string}>}){
 const key=await requireTrustKey(request);if(key instanceof Response)return key;
 const outdated=requireCurrentExtension(request);if(outdated)return outdated;
 const {id}=await context.params;if(!qcIdPattern.test(id))return trustError(404,'NOT_FOUND','QC not found.');
 const body=await request.json().catch(()=>null) as {accountNumber?:unknown;jobNumber?:unknown}|null;
 if(typeof body?.accountNumber!=='string'||typeof body.jobNumber!=='string'||!/^\d{1,6}$/.test(body.jobNumber))return trustError(400,'INVALID_JOB','The matched job number is invalid.');
 const row=await env.DB.prepare("SELECT job_number AS jobNumber,account_number AS accountNumber,COALESCE(root_submission_id,id) AS rootId,trust_upload_status AS uploadStatus FROM qc_submissions WHERE tenant_id=? AND id=? UNION ALL SELECT job_number AS jobNumber,account_number AS accountNumber,root_submission_id AS rootId,trust_upload_status AS uploadStatus FROM qc_submission_attempts WHERE tenant_id=? AND submission_id=? LIMIT 1").bind(key.tenantId,id,key.tenantId,id).first<{jobNumber:string;accountNumber:string;rootId:string;uploadStatus:string}>();
 if(!row)return trustError(404,'NOT_FOUND','QC not found.');
 if(row.accountNumber!==body.accountNumber||row.jobNumber&&row.jobNumber!==body.jobNumber)return trustError(409,'IDENTITY_CHANGED','QC identifiers changed. Refresh the queue before uploading.');
 if(row.uploadStatus==='uploaded')return trustError(409,'ALREADY_UPLOADED','This QC is already uploaded.');
 const statements=['qc_submissions','qc_submission_attempts'].map(table=>env.DB.prepare(`UPDATE ${table} SET job_number=? WHERE tenant_id=? AND COALESCE(root_submission_id,${table==='qc_submissions'?'id':'submission_id'})=? AND account_number=? AND job_number='' AND trust_upload_status<>'uploaded'`).bind(body.jobNumber as string,key.tenantId,row.rootId,body.accountNumber as string));
 await env.DB.batch(statements);
 return Response.json({jobNumber:body.jobNumber},{headers:trustNoStore});
}
