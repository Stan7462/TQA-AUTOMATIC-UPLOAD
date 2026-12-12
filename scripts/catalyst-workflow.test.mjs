import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { observationTypeAssignments } from '../chrome-extension/core.js';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { createDatabase } from '../lib/database.mjs';

const root=resolve(import.meta.dirname,'..');
const temp=mkdtempSync(join(tmpdir(),'tqa-workflow-tests-'));
const mocks={
 '@/lib/local-env':'export const env=new Proxy({}, {get:(_,key)=>globalThis.workflowTest.env[key]});',
 '@/lib/tech-auth':`export const sameOrigin=()=>!globalThis.workflowTest.foreignOrigin; export const normalizeTechId=x=>x; export const getTechSessionContext=async()=>globalThis.workflowTest.signedOut?null:({tenantId:globalThis.workflowTest.tenant,techId:globalThis.workflowTest.techId??'TECH',isAdmin:!!globalThis.workflowTest.admin,expiresAt:Date.now()+1e12}); export const getCookie=()=> 'a'.repeat(64); export const hashToken=async()=> 'test'; export const TECH_COOKIE='test'; export const TECH_SESSION_LIFETIME_SECONDS=1; export const techCookie=()=>'';`,
 '@/app/chatgpt-auth':'export const getChatGPTUser=async()=>globalThis.workflowTest.viewer==="technician"||globalThis.workflowTest.signedOut?null:({tenantId:globalThis.workflowTest.tenant,techId:"SUP",email:"super@example.test",isSuperAdmin:globalThis.workflowTest.viewer==="super_admin"});',
 '@/app/access':'export const isOwner=user=>!!user;',
 '@/lib/fiscal-month':'export const fiscalMonthKey=()=>"2026-10"; export const fiscalMonthBounds=()=>({start:Date.now()-86400000,end:Date.now()+20*86400000});',
};
// Test production handlers with isolated database, storage, and authentication adapters.
async function handler(file,name){
 const output=join(temp,`${name}.mjs`);
 await build({entryPoints:[join(root,file)],outfile:output,bundle:true,platform:'node',format:'esm',plugins:[{name:'workflow-fixtures',setup(b){
  b.onResolve({filter:/^@\//},args=>args.path in mocks||args.path==='@/lib/trust-api'?{path:args.path,namespace:'fixture'}:{path:join(root,args.path.slice(2)+(args.path.endsWith('.json')?'':'.ts'))});
  b.onLoad({filter:/.*/,namespace:'fixture'},args=>{
   if(args.path in mocks)return{contents:mocks[args.path],loader:'ts'};
   let source=readFileSync(join(root,'lib/trust-api.ts'),'utf8').replace(/^import .*;\n/gm,'');
   const start=source.indexOf('export async function requireTrustKey'); const end=source.indexOf('export async function catalystIncludesScreenshot',start);
   source=source.slice(0,start)+'export async function requireTrustKey(){return {id:null,label:"test",tenantId:globalThis.workflowTest.tenant};}\n'+source.slice(end);
   return{contents:'import {env} from "@/lib/local-env";\n'+source,loader:'ts'};
  });
 }}]});
 return import(output);
}
const submitterFilters=await handler('lib/qc-identity.ts','submitter-filters');
const observationTypes=await handler('lib/qc-observation-type.ts','observation-types');
const routes={
 inspections:await handler('app/api/supervisor-inspections/route.ts','inspections'),
 lookup:await handler('app/api/integrations/trust/qcs/[id]/job-lookup/route.ts','lookup'),
 watches:await handler('app/api/notifications/watch/route.ts','watches'),
 dashboard:await handler('app/api/qc-submissions/route.ts','dashboard'),
 activity:await handler('app/api/catalyst-activity/route.ts','activity'),
 stats:await handler('app/api/qc-stats/route.ts','stats'),
 redo:await handler('app/api/qc-upload/route.ts','redo'),
 review:await handler('app/api/qc-submissions/[id]/route.ts','review'),
 totals:await handler('app/api/integrations/trust/observation-totals/route.ts','totals'),
 list:await handler('app/api/integrations/trust/qcs/route.ts','list'),
 detail:await handler('app/api/integrations/trust/qcs/[id]/route.ts','detail'),
 upload:await handler('app/api/integrations/trust/qcs/[id]/upload/route.ts','upload'),
 link:await handler('app/api/integrations/trust/qcs/[id]/observation/route.ts','link-observation'),
 photo:await handler('app/api/integrations/trust/photos/[id]/route.ts','photo'),
 profile:await handler('app/api/profile/route.ts','profile'),
 acknowledge:await handler('app/api/profile/feedback/[id]/acknowledge/route.ts','acknowledge'),
};
const first='00000000-0000-4000-8000-000000000001';
const second='00000000-0000-4000-8000-000000000002';
const third='00000000-0000-4000-8000-000000000003';
const failure={code:'TQA4',reason:'Unused ports terminated / NAP ports closed'};
const picture='8000000000000-00000000-0000-4000-8000-000000000001.jpg';
function fixture(){
 const db=new DatabaseSync(':memory:');
 const columns=`tenant_id TEXT NOT NULL,root_submission_id TEXT,attempt_number INTEGER DEFAULT 1,tech_id TEXT,job_number TEXT,address TEXT,screenshot_id TEXT,photo_ids TEXT,status TEXT,submitted_at INTEGER,reviewed_at INTEGER,review_note TEXT,trust_upload_status TEXT DEFAULT 'ready',trust_uploaded_at INTEGER,trust_external_reference TEXT,trust_upload_error TEXT,trust_upload_attempts INTEGER DEFAULT 0,trust_last_attempt_at INTEGER,trust_uploaded_by_key_id TEXT,location_status TEXT,location_latitude REAL,location_longitude REAL,location_accuracy REAL,location_captured_at INTEGER,catalyst_failures TEXT,trust_upload_kind TEXT DEFAULT 'observation',catalyst_observation_id TEXT,catalyst_observation_type TEXT,rejection_upload_mode TEXT NOT NULL DEFAULT 'catalyst',feedback_acknowledged_at INTEGER`;
 db.exec(`CREATE TABLE qc_submissions(id TEXT PRIMARY KEY,${columns},correction_pending INTEGER DEFAULT 0,correction_deadline_at INTEGER);
 CREATE TABLE qc_submission_attempts(submission_id TEXT UNIQUE,${columns},UNIQUE(tenant_id,root_submission_id,attempt_number));
 CREATE TABLE tenants(id TEXT PRIMARY KEY,name TEXT,active INTEGER,company_kind TEXT,subscription_status TEXT,catalyst_include_screenshot INTEGER DEFAULT 1);
 INSERT INTO tenants VALUES('a','Demo',1,'customer','active',1),('b','Other',1,'customer','active',1);
 CREATE TABLE technician_removals(tenant_id TEXT,tech_id TEXT,state TEXT);
 CREATE TABLE push_accounts(tenant_id TEXT,tech_id TEXT,enabled INTEGER);
 CREATE TABLE push_company_preferences(tenant_id TEXT PRIMARY KEY,rejected INTEGER DEFAULT 1,deadline INTEGER DEFAULT 1,overdue INTEGER DEFAULT 1,monthly INTEGER DEFAULT 1,watch_upload_enabled INTEGER DEFAULT 0,watch_fixed_enabled INTEGER DEFAULT 0,watch_upload_since INTEGER DEFAULT 0,watch_fixed_since INTEGER DEFAULT 0);
 CREATE TABLE push_watches(tenant_id TEXT,supervisor_id TEXT,tech_id TEXT,enabled_at INTEGER,upload_enabled INTEGER DEFAULT 1,fixed_enabled INTEGER DEFAULT 0,PRIMARY KEY(tenant_id,supervisor_id,tech_id));
 CREATE TABLE qc_upload_photos(tenant_id TEXT,submission_id TEXT,tech_id TEXT,slot INTEGER,image BLOB,created_at INTEGER,PRIMARY KEY(tenant_id,submission_id,tech_id,slot));
 INSERT INTO push_accounts VALUES('a','TECH',1);`);
 db.prepare(`INSERT INTO qc_submissions(id,tenant_id,root_submission_id,tech_id,job_number,screenshot_id,photo_ids,status,submitted_at) VALUES(?,'a',?,'TECH','776499',?,?,'pending',?)`).run(first,first,picture,JSON.stringify([picture,picture]),Date.now());
 db.exec("ALTER TABLE tenants ADD COLUMN monthly_qc_goal INTEGER DEFAULT 5; CREATE TABLE technicians(tenant_id TEXT,tech_id TEXT,active INTEGER,is_admin INTEGER,monthly_qc_goal INTEGER); INSERT INTO technicians VALUES('a','TECH',1,0,NULL);");
 db.exec(readFileSync(join(root,'drizzle/0029_qc_deletion.sql'),'utf8'));
 db.exec(readFileSync(join(root,'drizzle/0030_qc_job_number_changes.sql'),'utf8'));
 db.exec(readFileSync(join(root,'drizzle/0031_supervisor_inspections.sql'),'utf8'));
 db.exec('CREATE TABLE push_outbox(id TEXT PRIMARY KEY,tenant_id TEXT,submission_id TEXT,message TEXT)');
 const database=createDatabase({url:null,sqlite:db});
 const bucket=new Map([[`captures/${picture}`,Buffer.from('original-photo')]]);
 globalThis.workflowTest={tenant:'a',env:{DB:{prepare(sql){const statement=database.prepare(sql);return {bind(...args){const bound=statement.bind(...args);return{first:()=>bound.first(),run:()=>bound.run(),all:async()=>({results:await bound.all()}),sql:bound.sql,values:bound.values};}};},batch:database.batch},BUCKET:{put:async(k,v)=>bucket.set(k,v),delete:async k=>bucket.delete(k),get:async k=>bucket.has(k)?{body:bucket.get(k)}:null}}};
 return db;
}
const extensionVersion=JSON.parse(readFileSync(join(root,'chrome-extension/manifest.json'),'utf8')).version;
function versionedRequest(url,options={}){const headers=new Headers(options.headers);headers.set('X-TQA-Extension-Version',extensionVersion);return new Request(url,{...options,headers});}
function request(body,method='POST'){return versionedRequest('http://localhost/test',{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});}
const context=id=>({params:Promise.resolve({id})});
async function ok(response){assert(response.ok,`${response.status}: ${await response.clone().text()}`);return response.json();}
async function reject(id){return ok(await routes.review.POST(request({status:'rejected',reviewNote:'Missing terminators',failureReasons:[failure]}),context(id)));}
async function approve(id){return ok(await routes.review.POST(request({status:'approved'}),context(id)));}
async function redo(from,to){
 const bytes=Buffer.alloc(500);bytes[0]=255;bytes[1]=216;bytes[498]=255;bytes[499]=217;
 const details={techId:'TECH',jobNumber:'776499',submissionId:to,redoSourceId:from,redoChanged:true};
 for(let slot=0;slot<3;slot++)await ok(await routes.redo.POST(request({...details,action:'photo',slot,image:bytes.toString('base64')})));
 await ok(await routes.redo.POST(request({...details,action:'finalize',photoCount:2})));
}
async function queue(){return (await ok(await routes.list.GET(versionedRequest('http://localhost/qcs')))).qcs;}
async function uploaded(id,reference='12345'){return ok(await routes.upload.PATCH(request({status:'uploaded',externalReference:reference},'PATCH'),context(id)));}
async function uploadedFromToast(id){return ok(await routes.upload.PATCH(request({status:'uploaded'},'PATCH'),context(id)));}
async function rejectedFolder(){return (await ok(await routes.profile.GET(versionedRequest('http://localhost/profile?view=rejected')))).submissions;}

const numberRequest=(next='123456',previous='776499')=>request({jobNumber:next,expectedJobNumber:previous},'PATCH');
test('job number correction preserves approval, feedback and pictures and refreshes the extension queue',async()=>{
 const db=fixture();try{
  await feedbackNote(first,'Remember the house picture');
  db.exec("UPDATE qc_submissions SET trust_upload_status='failed',trust_upload_error='not found',catalyst_observation_id='999'");
  await ok(await routes.review.PATCH(numberRequest('001234'),context(first)));
  const qc=db.prepare('SELECT * FROM qc_submissions WHERE id=?').get(first);
  assert.equal(qc.job_number,'001234');assert.equal(qc.status,'approved');assert.equal(qc.review_note,'Remember the house picture');assert.equal(qc.screenshot_id,picture);assert.equal(qc.trust_upload_status,'ready');assert.equal(qc.catalyst_observation_id,null);assert.equal(qc.trust_upload_error,null);
  assert.equal((await queue())[0].jobNumber,'001234');
  const audit=db.prepare('SELECT * FROM qc_job_number_changes').get();assert.equal(audit.old_job_number,'776499');assert.equal(audit.new_job_number,'001234');assert.equal(audit.changed_by,'supervisor:SUP');
 }finally{db.close();}
});
test('job number correction updates unuploaded correction history but locks every attempt after any confirmed upload',async()=>{
 const db=fixture();try{
  await reject(first);await redo(first,second);await approve(second);
  await ok(await routes.review.PATCH(numberRequest(),context(second)));
  assert.equal(db.prepare('SELECT job_number FROM qc_submission_attempts').get().job_number,'123456');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qc_job_number_changes').get().n,2);
  db.exec("UPDATE qc_submission_attempts SET trust_upload_status='uploaded'");
  assert.equal((await routes.review.PATCH(numberRequest('654321','123456'),context(second))).status,409);
  db.exec("UPDATE qc_submission_attempts SET trust_upload_status='ready';UPDATE qc_submissions SET trust_upload_status='uploaded'");
  assert.equal((await routes.review.PATCH(numberRequest('654321','123456'),context(second))).status,409);
 }finally{db.close();}
});
test('job number editing validates input, stale values, supervisor access and company boundaries',async()=>{
 const db=fixture();try{
  for(const bad of ['','1234567','12a','-123'])assert.equal((await routes.review.PATCH(numberRequest(bad),context(first))).status,400);
  assert.equal((await routes.review.PATCH(numberRequest('123','wrong'),context(first))).status,409);
  globalThis.workflowTest.viewer='technician';assert.equal((await routes.review.PATCH(numberRequest(),context(first))).status,403);
  globalThis.workflowTest.viewer='super_admin';globalThis.workflowTest.tenant='b';assert.equal((await routes.review.PATCH(numberRequest(),context(first))).status,404);
  globalThis.workflowTest.tenant='a';globalThis.workflowTest.foreignOrigin=true;assert.equal((await routes.review.PATCH(numberRequest(),context(first))).status,403);
  globalThis.workflowTest.foreignOrigin=false;await ok(await routes.review.PATCH(numberRequest(),context(first)));
  assert.equal(db.prepare('SELECT changed_by FROM qc_job_number_changes').get().changed_by,'super_admin:super@example.test');
 }finally{db.close();}
});
test('confirmed upload racing with a job number change blocks editing atomically',async()=>{
 const db=fixture();try{
  const batch=globalThis.workflowTest.env.DB.batch;
  globalThis.workflowTest.env.DB.batch=async statements=>{db.exec("UPDATE qc_submissions SET trust_upload_status='uploaded'");return batch(statements);};
  assert.equal((await routes.review.PATCH(numberRequest(),context(first))).status,409);
  assert.equal(db.prepare('SELECT job_number FROM qc_submissions').get().job_number,'776499');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qc_job_number_changes').get().n,0);
 }finally{db.close();}
});

const deleteRequest=(overrides={})=>request({permanent:true,jobNumber:'776499',techId:'TECH',...overrides},'DELETE');
test('permanent QC deletion removes content, staged images and notifications, with an audit and no replay',async()=>{
 const db=fixture();try{
  db.prepare("INSERT INTO qc_upload_photos VALUES('a',?,'TECH',0,?,?)").run(first,Buffer.from('draft'),Date.now());
  db.prepare("INSERT INTO push_outbox VALUES('notification','a',?,'private feedback')").run(first);
  const result=await ok(await routes.review.DELETE(deleteRequest(),context(first)));assert.equal(result.deleted,true);assert.equal(result.photoCleanupPending,false);
  for(const table of ['qc_submissions','qc_submission_attempts','qc_upload_photos','push_outbox','qc_deleted_photos'])assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,0,table);
  const audit=db.prepare('SELECT * FROM qc_deletions').get();assert.equal(audit.deleted_by,'supervisor:SUP');assert.equal(audit.job_number,'776499');assert.equal(audit.tech_id,'TECH');
  assert.equal(await globalThis.workflowTest.env.BUCKET.get(`captures/${picture}`),null);
  assert.equal((await ok(await routes.profile.GET(versionedRequest('http://localhost/profile?view=all')))).submissions.length,0);
  assert.equal((await ok(await routes.review.DELETE(deleteRequest(),context(first)))).alreadyDeleted,true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qc_deletions').get().n,1);
  const replay=await routes.redo.POST(request({action:'photo',techId:'TECH',jobNumber:'776499',submissionId:first,slot:0,image:Buffer.alloc(500).toString('base64')}));assert.equal(replay.status,410);
 }finally{db.close();}
});
test('deleting an unuploaded correction removes all attempts and their extension queue entries',async()=>{
 const db=fixture();try{
  await reject(first);await redo(first,second);await reject(second);await redo(second,third);await approve(third);
  assert.equal((await queue()).length,1);
  await ok(await routes.review.DELETE(deleteRequest(),context(third)));
  assert.deepEqual(await queue(),[]);assert.deepEqual(await rejectedFolder(),[]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qc_submission_attempts').get().n,0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qc_deleted_ids').get().n,3);
  assert.equal((await routes.detail.GET(versionedRequest('http://localhost/detail'),context(first))).status,404);
  assert.equal((await routes.photo.GET(versionedRequest('http://localhost/photo'),context(picture))).status,404);
  const staleRedo=await routes.redo.POST(request({action:'finalize',techId:'TECH',jobNumber:'776499',submissionId:crypto.randomUUID(),redoSourceId:second,redoChanged:true,photoCount:2}));assert.equal(staleRedo.status,410);
 }finally{db.close();}
});
test('confirmed successful and failed Catalyst uploads cannot be deleted or change historical totals',async()=>{
 for(const failed of [false,true]){
  const db=fixture();try{
   if(failed)await reject(first);else await approve(first);
   await uploaded(first);
   const before=await monthlyTotals();
   assert.equal((await routes.review.DELETE(deleteRequest(),context(first))).status,409);
   assert.deepEqual(await monthlyTotals(),before);
   assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qc_deletions').get().n,0);
   assert(await globalThis.workflowTest.env.BUCKET.get(`captures/${picture}`));
   if(failed){
    await redo(first,second);await approve(second);
    assert.equal((await routes.review.DELETE(deleteRequest(),context(second))).status,409,'earlier confirmed Fail protects the whole QC');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qc_submission_attempts').get().n,1);
    assert.deepEqual(await monthlyTotals(),before);
   }
  }finally{db.close();}
 }
});
test('QC deletion is company scoped, requires supervisor access and explicit matching confirmation',async()=>{
 const db=fixture();try{
  globalThis.workflowTest.viewer='technician';assert.equal((await routes.review.DELETE(deleteRequest(),context(first))).status,403);
  globalThis.workflowTest.viewer='super_admin';globalThis.workflowTest.tenant='b';assert.equal((await routes.review.DELETE(deleteRequest(),context(first))).status,404);
  globalThis.workflowTest.tenant='a';globalThis.workflowTest.foreignOrigin=true;assert.equal((await routes.review.DELETE(deleteRequest(),context(first))).status,403);globalThis.workflowTest.foreignOrigin=false;
  assert.equal((await routes.review.DELETE(deleteRequest({permanent:false}),context(first))).status,400);
  assert.equal((await routes.review.DELETE(deleteRequest({jobNumber:'different'}),context(first))).status,409);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qc_submissions').get().n,1);
  await ok(await routes.review.DELETE(deleteRequest(),context(first)));
  assert.equal(db.prepare('SELECT deleted_by FROM qc_deletions').get().deleted_by,'super_admin:super@example.test');
 }finally{db.close();}
});
test('QC deletion retains shared pictures used by another company',async()=>{
 const db=fixture();try{
  db.prepare("INSERT INTO qc_submissions(id,tenant_id,root_submission_id,tech_id,job_number,screenshot_id,photo_ids,status,submitted_at) VALUES(?,'b',?,'OTHER','123456',?,'[]','pending',?)").run(second,second,picture,Date.now());
  await ok(await routes.review.DELETE(deleteRequest(),context(first)));
  assert(await globalThis.workflowTest.env.BUCKET.get(`captures/${picture}`));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM qc_submissions WHERE tenant_id='b'").get().n,1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qc_deleted_photos').get().n,0);
 }finally{db.close();}
});
test('a storage outage queues photo cleanup durably and retry never restores the deleted QC',async()=>{
 const db=fixture();try{
  const bucket=globalThis.workflowTest.env.BUCKET,remove=bucket.delete;bucket.delete=async()=>{throw Error('test storage outage');};
  const response=await routes.review.DELETE(deleteRequest(),context(first));assert.equal(response.status,202);assert.equal((await response.json()).photoCleanupPending,true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qc_submissions').get().n,0);assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qc_deleted_photos').get().n,1);
  bucket.delete=remove;
  assert.equal((await ok(await routes.review.DELETE(deleteRequest(),context(first)))).photoCleanupPending,false);
  assert.equal(await bucket.get(`captures/${picture}`),null);
 }finally{db.close();}
});
test('transaction failure leaves the QC, photos and audit unchanged',async()=>{
 const db=fixture();try{
  db.exec("CREATE TRIGGER prevent_test_delete BEFORE DELETE ON qc_submissions BEGIN SELECT RAISE(ABORT,'test transaction failure'); END");
  assert.equal((await routes.review.DELETE(deleteRequest(),context(first))).status,503);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qc_submissions').get().n,1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qc_deletions').get().n,0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qc_deleted_photos').get().n,0);
  assert(await globalThis.workflowTest.env.BUCKET.get(`captures/${picture}`));
 }finally{db.close();}
});
test('an upload confirmed after the delete precheck is blocked inside the deletion transaction',async()=>{
 const db=fixture();try{
  await approve(first);
  const original=globalThis.workflowTest.env.DB.batch;
  globalThis.workflowTest.env.DB.batch=async statements=>{
   db.prepare("UPDATE qc_submissions SET trust_upload_status='uploaded',trust_uploaded_at=? WHERE id=?").run(Date.now(),first);
   return original(statements);
  };
  assert.equal((await routes.review.DELETE(deleteRequest(),context(first))).status,409);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM qc_deletions').get().n,0);
  assert.equal(db.prepare('SELECT trust_upload_status FROM qc_submissions').get().trust_upload_status,'uploaded');
  assert(await globalThis.workflowTest.env.BUCKET.get(`captures/${picture}`));
 }finally{db.close();}
});

test('technician menu separates awaiting-review QCs from All QCs and clears alerts after resubmission',async()=>{
 const db=fixture();try{
  const counts=async()=>ok(await routes.profile.GET(versionedRequest('http://localhost/profile?count=1')));
  assert.equal((await counts()).needsCorrection,0);
  assert.equal((await counts()).captured,1);assert.equal((await counts()).allQcs,1);
  await reject(first);
  assert.equal((await counts()).needsCorrection,1);
  assert.equal((await counts()).captured,0);
  assert.deepEqual((await ok(await routes.profile.GET(versionedRequest('http://localhost/profile?view=captured')))).submissions,[]);
  const captured=await ok(await routes.profile.GET(versionedRequest('http://localhost/profile?view=all')));
  assert.equal(captured.submissions[0].status,'rejected');
  assert.equal(captured.submissions[0].screenshotId,picture);
  assert.deepEqual(captured.submissions[0].photoIds,[picture,picture]);
  await redo(first,second);
  assert.equal((await counts()).captured,1);assert.equal((await counts()).allQcs,1);
  const awaiting=await ok(await routes.profile.GET(versionedRequest('http://localhost/profile?view=captured')));
  assert.deepEqual(awaiting.submissions.map(q=>q.id),[second]);assert.equal(awaiting.submissions[0].correctionPending,1);
  assert.equal((await counts()).needsCorrection,0);
  await reject(second);
  assert.equal((await counts()).needsCorrection,1);
  await redo(second,third);await approve(third);
  const waiting=await counts();
  assert.equal(waiting.needsCorrection,0);assert.equal(waiting.captured,0);assert.equal(waiting.allQcs,1);
  assert.equal(waiting.rejected,1,'approved correction stays in Rejected until Catalyst upload, without a technician alert');
  globalThis.workflowTest.tenant='b';
  assert.equal((await counts()).needsCorrection,0);assert.equal((await counts()).captured,0);assert.equal((await counts()).allQcs,0);
 }finally{db.close();}
});

test('a started QC can finish reading photos and report success on the older version',async()=>{
 const db=fixture();try{
  await approve(first);
  const photo=await routes.photo.GET(new Request('http://localhost/photo',{headers:{'X-TQA-Extension-Version':'0.7.19'}}),context(picture));assert.equal(photo.status,200);
  const result=await routes.upload.PATCH(new Request('http://localhost/upload',{method:'PATCH',headers:{'Content-Type':'application/json','X-TQA-Extension-Version':'0.7.19'},body:JSON.stringify({status:'uploaded',externalReference:'12345'})}),context(first));
  assert.equal(result.status,200);assert.equal((await result.json()).qc.uploadStatus,'uploaded');
 }finally{db.close();}
});
test('Catalyst screenshot toggle filters passing queue and detail without changing stored review pictures',async()=>{
 const db=fixture();try{
  await approve(first);
  assert.equal((await queue())[0].photos.length,3);
  assert.equal((await queue())[0].photos[0].kind,'account_screenshot');
  db.prepare('UPDATE tenants SET catalyst_include_screenshot=0').run();
  const qc=(await queue())[0],detail=(await ok(await routes.detail.GET(versionedRequest('http://localhost/qcs/'+first),context(first)))).qc;
  assert.equal(qc.photos.length,2);assert(qc.photos.every(p=>p.kind==='live_photo'));assert.deepEqual(qc.photos.map(p=>p.order),[0,1]);assert.deepEqual(qc.photos,detail.photos);
  const stored=db.prepare('SELECT screenshot_id,photo_ids FROM qc_submissions WHERE id=?').get(first);assert.equal(stored.screenshot_id,picture);assert.equal(JSON.parse(stored.photo_ids).length,2);
  db.prepare('UPDATE tenants SET catalyst_include_screenshot=1').run();assert.equal((await queue())[0].photos.length,3);
 }finally{db.close();}
});
test('screenshot exclusion also applies to archived first failures and approved correction follow-ups',async()=>{
 const db=fixture();try{
  await reject(first);await redo(first,second);await approve(second);
  db.prepare('UPDATE tenants SET catalyst_include_screenshot=0').run();
  const fail=(await queue())[0];assert.equal(fail.outcome,'fail');assert.equal(fail.photos.length,2);assert(fail.photos.every(p=>p.kind==='live_photo'));
  await uploaded(first,'12345');
  const fix=(await queue())[0];assert.equal(fix.workflow,'follow_up');assert.equal(fix.photos.length,2);assert(fix.photos.every(p=>p.kind==='live_photo'));
 }finally{db.close();}
});
test('approval feedback reaches the technician and remains a normal passing QC after upload',async()=>{
 const db=fixture();try{
  const feedback='Secure the cable more neatly next time.';
  await ok(await routes.review.POST(request({status:'approved',reviewNote:`  ${feedback}  `,failureReasons:[failure]}),context(first)));
  const row=db.prepare('SELECT status,review_note,catalyst_failures,correction_deadline_at FROM qc_submissions WHERE id=?').get(first);
  assert.equal(row.status,'approved');assert.equal(row.review_note,feedback);
  assert.equal(row.catalyst_failures,null);assert.equal(row.correction_deadline_at,null);
  const tech=await ok(await routes.profile.GET(versionedRequest('http://localhost/profile?view=all')));
  assert.equal(tech.submissions.find(q=>q.id===first).reviewNote,feedback);
  assert.equal((await rejectedFolder()).length,0);
  const queued=(await queue())[0];assert.equal(queued.outcome,'pass');assert.deepEqual(queued.failureReasons,[]);
  await uploaded(first);
  const after=await ok(await routes.profile.GET(versionedRequest('http://localhost/profile?view=uploaded')));
  assert.equal(after.submissions.find(q=>q.id===first).reviewNote,feedback);
 }finally{db.close();}
});

test('feedback validation preserves pending QCs and comment-only rejection still requires a Catalyst reason',async()=>{
 const db=fixture();try{
  for(const reviewNote of [42,'x'.repeat(1001)]){
   assert.equal((await routes.review.POST(request({status:'approved',reviewNote}),context(first))).status,400);
  }
  assert.equal((await routes.review.POST(request({status:'rejected',reviewNote:'Needs attention'}),context(first))).status,400);
  assert.equal(db.prepare('SELECT status FROM qc_submissions WHERE id=?').get(first).status,'pending');
  await ok(await routes.review.POST(request({status:'approved',reviewNote:'  '}),context(first)));
  assert.equal(db.prepare('SELECT review_note FROM qc_submissions WHERE id=?').get(first).review_note,null);
 }finally{db.close();}
});

test('redo and approve before upload: original Fail first, final Fix second, intermediate retries never queued',async()=>{
 const db=fixture();try{
  await reject(first);const deadline=db.prepare('SELECT correction_deadline_at AS value FROM qc_submissions').get().value;
  await redo(first,second);await reject(second);
  assert.deepEqual((await queue()).map(q=>q.id),[first]);
  await redo(second,third);await approve(third);
  assert.deepEqual((await rejectedFolder()).map(q=>q.id),[third]);
  assert.deepEqual((await queue()).map(q=>[q.id,q.outcome,q.workflow]),[[first,'fail','observation']]);
  const original=await ok(await routes.detail.GET(versionedRequest('http://localhost/qc'),context(first)));
  assert.equal(original.qc.photos[0].id,picture);assert.deepEqual(original.qc.failureReasons,[failure]);
  const photo=await routes.photo.GET(versionedRequest('http://localhost/photo'),context(picture));assert.equal(photo.status,200);
  const result=await uploaded(first);assert.equal(result.qc.catalystObservationId,'12345');
  assert(deadline>0);
  assert.deepEqual((await queue()).map(q=>[q.id,q.outcome,q.workflow,q.catalystObservationId]),[[third,'pass','follow_up','12345']]);
  assert.equal((await uploaded(first)).alreadyUploaded,true);
  await uploaded(third);assert.equal((await queue()).length,0);assert.equal((await rejectedFolder()).length,0);
  const all=await ok(await routes.list.GET(versionedRequest('http://localhost/qcs?uploadStatus=uploaded')));
  assert.deepEqual(all.qcs.map(q=>q.id),[first,third]);
  globalThis.workflowTest.tenant='b';assert.equal((await queue()).length,0);assert.equal((await routes.detail.GET(versionedRequest('http://localhost/qc'),context(first))).status,404);
 }finally{db.close();}
});
test('first Fail uploads before redo; deadline is not restarted; failed corrections remain redoable',async()=>{
 const db=fixture();try{
  await reject(first);const deadline=db.prepare('SELECT correction_deadline_at AS value FROM qc_submissions').get().value;
  await uploaded(first);assert.equal(db.prepare('SELECT correction_deadline_at AS value FROM qc_submissions').get().value,deadline);
  assert.equal((await rejectedFolder()).length,1);
  await redo(first,second);await reject(second);assert.equal((await queue()).length,0);
  await redo(second,third);await approve(third);assert.equal((await queue())[0].id,third);
  await uploaded(third);assert.equal((await rejectedFolder()).length,0);
 }finally{db.close();}
});
test('Observation Saved can confirm a first Fail before its optional Catalyst observation ID is known',async()=>{
 const db=fixture();try{
  await reject(first);
  const result=await uploadedFromToast(first);
  assert.equal(result.qc.uploadStatus,'uploaded');
  assert.equal(result.qc.catalystObservationId,null);
  assert.equal((await queue()).length,0);
  const linked=await uploaded(first,'98765');
  assert.equal(linked.alreadyUploaded,true);
  assert.equal(linked.qc.catalystObservationId,'98765');
 }finally{db.close();}
});
test('an approved correction with a legacy missing observation ID stays visible and can be verified and linked',async()=>{
 const db=fixture();try{
  await reject(first);await redo(first,second);await approve(second);
  await uploadedFromToast(first);
  const blocked=(await queue()).find(q=>q.id===second);
  assert(blocked);assert.equal(blocked.workflow,'follow_up');assert.equal(blocked.observationLinkRequired,true);assert.equal(blocked.catalystObservationId,null);
  const detail=(await ok(await routes.detail.GET(versionedRequest('http://localhost/qcs/'+second),context(second)))).qc;
  assert.equal(detail.observationLinkRequired,true);
  const linked=await ok(await routes.link.PATCH(request({observationId:'98765'},'PATCH'),context(second)));
  assert.equal(linked.qc.catalystObservationId,'98765');assert.equal(linked.qc.observationLinkRequired,false);
  assert.equal(db.prepare('SELECT catalyst_observation_id AS id FROM qc_submissions WHERE id=?').get(second).id,'98765');
  const archived=db.prepare('SELECT catalyst_observation_id AS id,trust_external_reference AS reference FROM qc_submission_attempts WHERE submission_id=?').get(first);
  assert.equal(archived.id,'98765');assert.equal(archived.reference,'98765');
  const ready=(await queue()).find(q=>q.id===second);assert(ready);assert.equal(ready.observationLinkRequired,false);
  assert.equal((await routes.link.PATCH(request({observationId:'11111'},'PATCH'),context(second))).status,409);
 }finally{db.close();}
});
test('a QC approved without rejection uploads only once',async()=>{
 const db=fixture();try{await approve(first);assert.equal((await queue())[0].outcome,'pass');await uploaded(first);assert.equal((await queue()).length,0);assert.equal((await uploaded(first)).alreadyUploaded,true);}finally{db.close();}
});
test('extension uploads Fail then newly unlocked approved Fix in the same run',async()=>{
 const db=fixture();try{
  await reject(first);await redo(first,second);await approve(second);
  const processed=[];let run={};
  const background=readFileSync(join(root,'chrome-extension/background.js'),'utf8');
  const source=background.slice(background.indexOf('async function runQueue('),background.indexOf('chrome.runtime.onMessage.addListener'));
  await runInNewContext(source+';runQueue()',{
   assertCurrentVersion:async()=>{},loadQueue:queue,rideAlongPercentage:async()=>50,observationTypeAssignments,
   setRun:async patch=>{run={...run,...patch};},stored:async()=>({run}),
   chrome:{tabs:{create:async()=>({id:1})}},JOBS_URL:'https://example.test',
   processOne:async qc=>{processed.push(qc.id);await uploaded(qc.id);return{status:'uploaded',jobNumber:qc.jobNumber};},
   stopRequested:false,activeRun:null,MAX_QC_ATTEMPTS:3,waitBeforeNextQc:async()=>{},safeError:String,
  });
  assert.deepEqual(processed,[first,second]);assert.equal(run.status,'done');assert.equal(run.total,2);
  assert.equal(run.index,2);assert.equal(run.jobNumber,null);assert.equal(run.photoIndex,0);assert.equal(run.photoTotal,0);
  assert.equal((await queue()).length,0);
 }finally{db.close();}
});
test.after(()=>{rmSync(temp,{recursive:true,force:true});delete globalThis.workflowTest;});


test('activity drill-down finds an earlier submission uploaded today, including older fiscal submissions', async()=>{
 const db=fixture();
 const now=Date.now();
 const old=now-45*86400000;
 db.prepare("UPDATE qc_submissions SET submitted_at=?, trust_upload_status='uploaded',trust_uploaded_at=?,status='approved' WHERE id=?").run(old,now,first);
 const chart=await (await routes.activity.GET()).json();
 assert.equal(chart.uploads.length,1);
 const url=`http://localhost/api/qc-submissions?status=all&start=${chart.start}&end=${chart.end}`;
 const submitted=await (await routes.dashboard.GET(versionedRequest(url))).json();
 assert.equal(submitted.submissions.length,0);
 const uploaded=await (await routes.dashboard.GET(versionedRequest(url+'&dateBasis=uploaded'))).json();
 assert.equal(uploaded.submissions.length,1);
 assert.equal(uploaded.submissions[0].id,chart.uploads[0].id);
 assert.equal(uploaded.submissions[0].trustUploadedAt,now);
 // Another company and an unuploaded QC must not appear in the selected chart's records.
 db.prepare("INSERT INTO qc_submissions(id,tenant_id,tech_id,job_number,photo_ids,status,submitted_at,trust_upload_status,trust_uploaded_at) VALUES(?,'other','TECH','123','[]','approved',?,'uploaded',?)").run(second,now,now);
 db.prepare("INSERT INTO qc_submissions(id,tenant_id,tech_id,job_number,photo_ids,status,submitted_at,trust_upload_status) VALUES(?,'a','TECH','124','[]','approved',?,'ready')").run(third,now);
 const filtered=await (await routes.dashboard.GET(versionedRequest(url+'&dateBasis=uploaded'))).json();
 assert.deepEqual(filtered.submissions.map(q=>q.id),[first]);
 db.close();
});


test('review saves and queues multiple exact reasons from the same TQA category',async()=>{
 const db=fixture();
 try {
  const reasons=[{code:'TQA6',reason:'Approved Connector Properly Installed'},{code:'TQA6',reason:'Enclosure installed as required, located properly and clearances maintained'}];
  const response=await routes.review.POST(request({status:'rejected',reviewNote:'No house box and unsuitable fittings',failureReasons:reasons}),{params:Promise.resolve({id:first})});
  assert.equal(response.status,200);
  assert.deepEqual(JSON.parse(db.prepare('SELECT catalyst_failures FROM qc_submissions WHERE id=?').get(first).catalyst_failures),reasons);
  const detail=await (await routes.detail.GET(versionedRequest('http://localhost/test'),{params:Promise.resolve({id:first})})).json();
  assert.deepEqual(detail.qc.failureReasons,reasons);
 }finally{db.close();}
});

async function monthlyTotals(){return (await ok(await routes.totals.GET(versionedRequest('http://localhost/totals')))).technicians;}
test('monthly upload history records confirmed types once, isolates companies, and reports unknown older types',async()=>{
 const db=fixture();try{
  await approve(first);
  await ok(await routes.upload.PATCH(request({status:'uploaded',observationType:'Ride Along'},'PATCH'),context(first)));
  await ok(await routes.upload.PATCH(request({status:'uploaded',observationType:'Ride Along'},'PATCH'),context(first)));
  assert.deepEqual(await monthlyTotals(),[{techId:'TECH',rideAlong:1,afterTheFact:0,unknown:0}]);
  assert.equal((await routes.upload.PATCH(request({status:'uploaded',observationType:'After the Fact'},'PATCH'),context(first))).status,409);
  db.prepare("UPDATE qc_submissions SET catalyst_observation_type=NULL WHERE id=?").run(first);
  assert.equal((await monthlyTotals())[0].unknown,1);
  globalThis.workflowTest.tenant='other';assert.deepEqual(await monthlyTotals(),[]);
  globalThis.workflowTest.tenant='a';
  db.prepare('UPDATE qc_submissions SET trust_uploaded_at=? WHERE id=?').run(Date.now()-40*86400000,first);
  assert.deepEqual(await monthlyTotals(),[]);
 }finally{db.close();}
});
test('original failed observation counts as After the Fact after redo; fixed follow-up does not count twice',async()=>{
 const db=fixture();try{
  await reject(first);
  assert.equal((await routes.upload.PATCH(request({status:'uploaded',observationType:'Ride Along'},'PATCH'),context(first))).status,400);
  await uploaded(first);
  await redo(first,second);await approve(second);await uploaded(second);
  assert.deepEqual(await monthlyTotals(),[{techId:'TECH',rideAlong:0,afterTheFact:1,unknown:0}]);
  assert.equal(db.prepare('SELECT catalyst_observation_type FROM qc_submission_attempts WHERE submission_id=?').get(first).catalyst_observation_type,'After the Fact');
  assert.equal(db.prepare('SELECT catalyst_observation_type FROM qc_submissions WHERE id=?').get(second).catalyst_observation_type,null);
  const details=await ok(await routes.dashboard.GET(versionedRequest(`http://localhost/api/qc-submissions?status=all&qc=${second}`)));
  assert.equal(details.submissions[0].catalystObservationType,'After the Fact');
  assert.equal(details.submissions[0].previousAttempts[0].catalystObservationType,'After the Fact');
  // Do not infer an upload type when a historical failed upload has no record.
  db.prepare('UPDATE qc_submission_attempts SET catalyst_observation_type=NULL WHERE submission_id=?').run(first);
  const older=await ok(await routes.dashboard.GET(versionedRequest(`http://localhost/api/qc-submissions?status=all&qc=${second}`)));
  assert.equal(older.submissions[0].catalystObservationType,null);
  assert.equal(observationTypes.uploadedQcType(older.submissions[0]),'not_recorded');
  db.prepare("UPDATE qc_submission_attempts SET tenant_id='b',catalyst_observation_type='Ride Along' WHERE submission_id=?").run(first);
  const isolated=await ok(await routes.dashboard.GET(versionedRequest(`http://localhost/api/qc-submissions?status=all&qc=${second}`)));
  assert.equal(isolated.submissions[0].catalystObservationType,null);
  assert.equal(isolated.submissions[0].previousAttempts.length,0);
 }finally{db.close();}
});

test('PostgreSQL migrations and monthly counters handle confirmed uploads without double counting',async()=>{
 const {PGlite}=await import('@electric-sql/pglite');
 const {postgresSql}=await import('../lib/database.mjs');
 const pg=new PGlite();
 try{
  for(const name of ['0001_baseline','0002_notification_summaries','0003_single_push_phone','0004_qc_address','0005_catalyst_failure_workflow','0006_catalyst_observation_type','0007_super_admin','0008_catalyst_screenshot','0009_local_rejection','0010_feedback_acknowledgment','0011_team_watch_defaults','0012_qc_deletion','0013_qc_job_number_changes','0014_supervisor_inspections'])await pg.exec(readFileSync(join(root,`postgres/migrations/${name}.sql`),'utf8'));
  const db={prepare(sql){return{bind(...values){return{first:async()=> (await pg.query(postgresSql(sql),values)).rows[0],all:async()=>({results:(await pg.query(postgresSql(sql),values)).rows}),run:async()=>({meta:{changes:(await pg.query(postgresSql(sql),values)).affectedRows}}),sql,values};}};},async batch(statements){await pg.exec('BEGIN');try{const r=[];for(const statement of statements)r.push(await statement.run());await pg.exec('COMMIT');return r;}catch(e){await pg.exec('ROLLBACK');throw e;}}};
  globalThis.workflowTest={tenant:'a',env:{DB:db}};
  await pg.query("INSERT INTO tenants(id,name,created_at) VALUES('a','Demo',1)");
  await pg.query("INSERT INTO qc_submissions(id,tenant_id,root_submission_id,tech_id,job_number,screenshot_id,photo_ids,status,submitted_at) VALUES($1,'a',$1,'TECH','776499',$2,$3,'approved',$4)",[first,picture,JSON.stringify([picture]),Date.now()]);
  for(let i=0;i<2;i++)await ok(await routes.upload.PATCH(request({status:'uploaded',observationType:'Ride Along'},'PATCH'),context(first)));
  const totals=await monthlyTotals();assert.equal(totals.length,1);assert.equal(Number(totals[0].rideAlong),1);assert.equal(Number(totals[0].afterTheFact),0);
  let dashboard=await ok(await routes.dashboard.GET(versionedRequest('http://localhost/api/qc-submissions?status=all')));
  assert.equal(dashboard.submissions[0].catalystObservationType,'Ride Along');
  // A completed follow-up inherits its original observation type in PostgreSQL too.
  await pg.query("UPDATE qc_submissions SET trust_upload_kind='follow_up',root_submission_id=$1,catalyst_observation_type=NULL WHERE id=$2",[second,first]);
  await pg.query("INSERT INTO qc_submission_attempts(submission_id,tenant_id,root_submission_id,attempt_number,tech_id,job_number,screenshot_id,photo_ids,status,submitted_at,catalyst_observation_type,trust_upload_status) VALUES($1,'a',$1,1,'TECH','776499',$2,'[]','rejected',$3,'After the Fact','uploaded')",[second,picture,Date.now()]);
  dashboard=await ok(await routes.dashboard.GET(versionedRequest(`http://localhost/api/qc-submissions?status=all&qc=${first}`)));
  assert.equal(dashboard.submissions[0].catalystObservationType,'After the Fact');
  assert.equal(dashboard.submissions[0].previousAttempts[0].catalystObservationType,'After the Fact');
  await pg.query("INSERT INTO qc_submissions(id,tenant_id,root_submission_id,tech_id,job_number,screenshot_id,photo_ids,status,submitted_at) VALUES($1,'a',$1,'TECH','776499',$2,'[]','pending',$3)",[third,picture,Date.now()]);
  await rejectLocally(third);
  const local=await pg.query('SELECT rejection_upload_mode,review_note,catalyst_failures FROM qc_submissions WHERE id=$1',[third]);
  assert.deepEqual(local.rows[0],{rejection_upload_mode:'local',review_note:null,catalyst_failures:null});
  assert.deepEqual(await queue(),[]);
  await ok(await routes.stats.GET(versionedRequest(`http://localhost/stats?start=${Date.now()-86400000}&end=${Date.now()+86400000}`)));
  const feedbackId='00000000-0000-4000-8000-000000000004';
  await pg.query("INSERT INTO qc_submissions(id,tenant_id,root_submission_id,tech_id,job_number,screenshot_id,photo_ids,status,submitted_at) VALUES($1,'a',$1,'TECH','776499',$2,'[]','pending',$3)",[feedbackId,picture,Date.now()]);
  const feedback=await feedbackNote(feedbackId,'A PostgreSQL feedback note');
  assert.equal(await unreadFeedback(),1);
  const acknowledged=await ok(await acknowledge(feedbackId,feedback.reviewedAt,'A PostgreSQL feedback note'));
  assert.equal(typeof acknowledged.feedbackAcknowledgedAt,'number');assert.equal(await unreadFeedback(),0);
  await pg.query("INSERT INTO technicians(tenant_id,tech_id,pin_salt,pin_hash,is_admin,created_at) VALUES('a','TECH','salt','hash',0,1)");
  globalThis.workflowTest.admin=true;await ok(await routes.watches.PUT(request({scope:'team',event:'upload',enabled:true},'PUT')));const teamPrefs=await ok(await routes.watches.GET(request(null)));assert.equal(teamPrefs.team.uploadEnabled,true);assert.ok(teamPrefs.techIds.includes('TECH'));

  await ok(await routes.review.PATCH(numberRequest('654321'),context(third)));
  assert.equal((await pg.query('SELECT job_number FROM qc_submissions WHERE id=$1',[third])).rows[0].job_number,'654321');

  // Execute deletion and shared-photo cleanup against PostgreSQL, not only SQLite.
  const removed=[];globalThis.workflowTest.env.BUCKET={delete:async key=>removed.push(key)};
  const blocked=await routes.review.DELETE(request({permanent:true,jobNumber:'776499',techId:'TECH'},'DELETE'),context(first));
  assert.equal(blocked.status,409);
  const deleted=await ok(await routes.review.DELETE(request({permanent:true,jobNumber:'654321',techId:'TECH'},'DELETE'),context(third)));
  assert.equal(deleted.deleted,true);assert.equal(deleted.photoCleanupPending,false);
  assert.equal((await pg.query('SELECT id FROM qc_submissions WHERE id=$1',[third])).rows.length,0);
  assert.equal((await pg.query('SELECT submission_id FROM qc_deleted_ids WHERE submission_id=$1',[third])).rows.length,1);
  assert.deepEqual(removed,[]); // Other QCs still reference the same picture.

 }finally{await pg.close();}
});


test('upload type filters distinguish confirmed types, older unknowns, and QCs awaiting upload',()=>{
 const uploaded=type=>({trustUploadStatus:'uploaded',catalystObservationType:type});
 assert.equal(observationTypes.matchesQcUploadType(uploaded('Ride Along'),'ride_along'),true);
 assert.equal(observationTypes.matchesQcUploadType(uploaded('After the Fact'),'ride_along'),false);
 assert.equal(observationTypes.matchesQcUploadType(uploaded('After the Fact'),'after_the_fact'),true);
 for(const missing of [null,undefined,'unexpected'])assert.equal(observationTypes.matchesQcUploadType(uploaded(missing),'not_recorded'),true);
 for(const state of ['ready','failed']){
  const qc={trustUploadStatus:state,catalystObservationType:null};
  assert.equal(observationTypes.uploadedQcType(qc),null);
  assert.equal(observationTypes.matchesQcUploadType(qc,'not_recorded'),false);
  assert.equal(observationTypes.matchesQcUploadType(qc,'all'),true);
 }
});

test('awaiting acknowledgment filter includes unread approved feedback before and after upload',()=>{
 const selection='awaiting_acknowledgment';
 assert.equal(observationTypes.normalizeUploadType(selection),selection);
 for(const trustUploadStatus of ['ready','failed','uploaded']){
  const qc={status:'approved',trustUploadStatus,reviewNote:'Remember the house photo.',feedbackAcknowledgedAt:null};
  assert.equal(observationTypes.matchesQcUploadType(qc,selection),true);
  assert.equal(observationTypes.matchesQcUploadType({...qc,feedbackAcknowledgedAt:Date.now()},selection),false);
  for(const reviewNote of [null,undefined,'','  '])assert.equal(observationTypes.matchesQcUploadType({...qc,reviewNote},selection),false);
  for(const status of ['pending','rejected'])assert.equal(observationTypes.matchesQcUploadType({...qc,status},selection),false);
 }
});


async function rejectLocally(id,note=''){
 return ok(await routes.review.POST(request({status:'rejected',rejectionUploadMode:'local',reviewNote:note,failureReasons:[failure]}),context(id)));
}
test('local rejection allows optional notes, returns to the technician, and blocks queue, detail, and upload reporting',async()=>{
 const db=fixture();try{
  await rejectLocally(first);
  let rejected=await rejectedFolder();assert.equal(rejected.length,1);assert.equal(rejected[0].reviewNote,null);assert.equal(rejected[0].rejectionUploadMode,'local');
  assert.deepEqual(await queue(),[]);
  assert.equal((await routes.detail.GET(versionedRequest('http://localhost/test'),context(first))).status,404);
  assert.equal((await routes.upload.PATCH(request({status:'uploaded'},'PATCH'),context(first))).status,409);
  await redo(first,second);
  assert.equal(db.prepare('SELECT rejection_upload_mode FROM qc_submission_attempts WHERE submission_id=?').get(first).rejection_upload_mode,'local');
  await approve(second);
  const queued=await queue();assert.deepEqual(queued.map(q=>[q.id,q.workflow,q.outcome]),[[second,'observation','pass']]);
  await uploaded(second);assert.deepEqual(await rejectedFolder(),[]);
  assert.deepEqual(await queue(),[]);
  assert.equal(db.prepare('SELECT trust_upload_status FROM qc_submission_attempts WHERE submission_id=?').get(first).trust_upload_status,'ready');
 }finally{db.close();}
});
test('repeated local rejections preserve notes and upload only the final approved pictures',async()=>{
 const db=fixture();try{
  await rejectLocally(first,'Please retake a clear photo.');
  assert.equal((await rejectedFolder())[0].reviewNote,'Please retake a clear photo.');
  await redo(first,second);await rejectLocally(second);await redo(second,third);await approve(third);
  const q=await queue();assert.deepEqual(q.map(q=>q.id),[third]);assert.equal(q[0].workflow,'observation');
  assert.equal(q[0].photos[1].id,JSON.parse(db.prepare('SELECT photo_ids FROM qc_submissions WHERE id=?').get(third).photo_ids)[0]);
  const old=await routes.detail.GET(versionedRequest('http://localhost/test'),context(first));assert.equal(old.status,404);
 }finally{db.close();}
});
test('a regular rejection after a local rejection creates the first Catalyst fail, then an approved follow-up',async()=>{
 const db=fixture();try{
  await rejectLocally(first);await redo(first,second);await reject(second);
  let q=await queue();assert.deepEqual(q.map(q=>[q.id,q.outcome]),[[second,'fail']]);
  await redo(second,third);await approve(third);
  q=await queue();assert.deepEqual(q.map(q=>q.id),[second]);
  await uploaded(second,'77777');q=await queue();assert.deepEqual(q.map(q=>[q.id,q.workflow]),[[third,'follow_up']]);
  await uploaded(third);
  const details=await ok(await routes.dashboard.GET(versionedRequest(`http://localhost/api/qc-submissions?status=all&qc=${third}`)));
  assert.equal(details.submissions[0].catalystObservationType,'After the Fact');
  assert.deepEqual(await monthlyTotals(),[{techId:'TECH',rideAlong:0,afterTheFact:1,unknown:0}]);
 }finally{db.close();}
});
test('a local rejection of a correction retains the original Catalyst failure for the final follow-up',async()=>{
 const db=fixture();try{
  await reject(first);await redo(first,second);await rejectLocally(second,'Still needs a better picture.');
  assert.deepEqual((await queue()).map(q=>q.id),[first]);
  await uploaded(first,'77777');assert.deepEqual(await queue(),[]);
  await redo(second,third);await approve(third);
  assert.deepEqual((await queue()).map(q=>[q.id,q.workflow,q.catalystObservationId]),[[third,'follow_up','77777']]);
 }finally{db.close();}
});


test('snapshot type counts use confirmed upload dates, exclude correction duplicates and disabled technicians, and preserve unknowns',async()=>{
 const db=fixture();try{
  await reject(first);await uploaded(first);await redo(first,second);await approve(second);await uploaded(second);
  const now=Date.now(),old=now-40*86400000,start=now-86400000,end=now+86400000;
  const insert=db.prepare("INSERT INTO qc_submissions(id,tenant_id,root_submission_id,attempt_number,tech_id,job_number,screenshot_id,photo_ids,status,submitted_at,trust_upload_kind,trust_upload_status,trust_uploaded_at,catalyst_observation_type) VALUES(?,?,?,1,?,'123456',?,'[]','approved',?,'observation',?,?,?)");
  insert.run(third,'a',third,'TECH',picture,old,'uploaded',now,'Ride Along');
  insert.run('legacy','a','legacy','TECH',picture,now,'uploaded',now,null);
  insert.run('outside','a','outside','TECH',picture,now,'uploaded',old,'Ride Along');
  insert.run('pending-upload','a','pending-upload','TECH',picture,now,'ready',null,'Ride Along');
  insert.run('other','b','other','TECH',picture,now,'uploaded',now,'Ride Along');
  insert.run('disabled','a','disabled','DISABLED',picture,now,'uploaded',now,'Ride Along');
  insert.run('admin','a','admin','ADMIN',picture,now,'uploaded',now,'Ride Along');
  db.exec("INSERT INTO technicians VALUES('a','ZERO',1,0,NULL),('a','DISABLED',0,0,NULL),('a','ADMIN',1,1,NULL),('b','TECH',1,0,NULL)");
  // Even an archived/current duplicate of the same first failure counts once.
  db.prepare("INSERT INTO qc_submissions(id,tenant_id,root_submission_id,attempt_number,tech_id,status,submitted_at,trust_upload_kind,trust_upload_status,trust_uploaded_at,catalyst_observation_type) SELECT submission_id,tenant_id,root_submission_id,attempt_number,tech_id,status,submitted_at,trust_upload_kind,trust_upload_status,trust_uploaded_at,catalyst_observation_type FROM qc_submission_attempts WHERE submission_id=?").run(first);
  const url=`http://localhost/stats?start=${start}&end=${end}`;
  let stats=(await ok(await routes.stats.GET(versionedRequest(url)))).technicians;
  assert.deepEqual(stats.map(q=>[q.techId,q.rideAlong,q.afterTheFact,q.notRecorded]),[['TECH',1,1,1],['ZERO',0,0,0]]);
  globalThis.workflowTest.tenant='b';stats=(await ok(await routes.stats.GET(versionedRequest(url)))).technicians;
  assert.deepEqual(stats.map(q=>[q.techId,q.rideAlong,q.afterTheFact,q.notRecorded]),[['TECH',1,0,0]]);
 }finally{db.close();}
});


async function feedbackNote(id,note='Please include a house photo on future QCs.'){
 return ok(await routes.review.POST(request({status:'approved',reviewNote:note}),context(id)));
}
async function acknowledge(id,reviewedAt,reviewNote){return routes.acknowledge.POST(request({reviewedAt,reviewNote}),context(id));}
async function unreadFeedback(){return (await ok(await routes.profile.GET(versionedRequest('http://localhost/profile?count=1')))).unreadFeedback;}
test('approval feedback stays unread until explicit technician acknowledgment; approval and Catalyst upload remain unchanged',async()=>{
 const db=fixture();try{
  const note='Please include a house photo on future QCs.';
  const review=await feedbackNote(first,note);assert.equal(await unreadFeedback(),1);
  const list=await ok(await routes.profile.GET(versionedRequest('http://localhost/profile?view=notes')));
  assert.equal(list.submissions[0].reviewNote,note);assert.equal(list.submissions[0].feedbackAcknowledgedAt,null);
  // Merely opening the note does not acknowledge it.
  assert.equal(await unreadFeedback(),1);assert.deepEqual((await queue()).map(q=>q.id),[first]);
  const saved=await ok(await acknowledge(first,review.reviewedAt,note));assert.equal(await unreadFeedback(),0);assert(saved.feedbackAcknowledgedAt>0);
  const repeated=await ok(await acknowledge(first,review.reviewedAt,note));assert.equal(repeated.feedbackAcknowledgedAt,saved.feedbackAcknowledgedAt);
  await uploaded(first);
  const actual=db.prepare('SELECT status,trust_upload_status,feedback_acknowledged_at FROM qc_submissions WHERE id=?').get(first);
  assert.equal(actual.status,'approved');assert.equal(actual.trust_upload_status,'uploaded');assert.equal(actual.feedback_acknowledged_at,saved.feedbackAcknowledgedAt);
  const details=await ok(await routes.dashboard.GET(versionedRequest(`http://localhost/qcs?status=all&qc=${first}`)));
  assert.equal(details.submissions[0].feedbackAcknowledgedAt,saved.feedbackAcknowledgedAt);
 }finally{db.close();}
});
test('unread approved notes remain available across fiscal periods and after upload; blank or rejected notes do not count',async()=>{
 const db=fixture();try{
  const note='Please use clearer pictures next time.';const review=await feedbackNote(first,note);await uploaded(first);
  db.prepare('UPDATE qc_submissions SET submitted_at=? WHERE id=?').run(Date.now()-90*86400000,first);
  assert.equal(await unreadFeedback(),1);
  const notes=await ok(await routes.profile.GET(versionedRequest('http://localhost/profile?view=notes')));assert.equal(notes.submissions.length,1);
  await ok(await acknowledge(first,review.reviewedAt,note));assert.equal(await unreadFeedback(),0);
  const recent=await ok(await routes.profile.GET(versionedRequest('http://localhost/profile?view=captured')));assert.equal(recent.submissions.length,0);
  db.prepare("UPDATE qc_submissions SET status='rejected',feedback_acknowledged_at=NULL WHERE id=?").run(first);assert.equal(await unreadFeedback(),0);
  db.prepare("UPDATE qc_submissions SET status='approved',review_note='   ' WHERE id=?").run(first);assert.equal(await unreadFeedback(),0);
 }finally{db.close();}
});
test('only the assigned signed-in technician can acknowledge the exact note revision',async()=>{
 const db=fixture();try{
  const note='Remember the house picture.';const review=await feedbackNote(first,note);
  globalThis.workflowTest.signedOut=true;assert.equal((await acknowledge(first,review.reviewedAt,note)).status,401);globalThis.workflowTest.signedOut=false;
  globalThis.workflowTest.admin=true;assert.equal((await acknowledge(first,review.reviewedAt,note)).status,403);globalThis.workflowTest.admin=false;
  globalThis.workflowTest.foreignOrigin=true;assert.equal((await acknowledge(first,review.reviewedAt,note)).status,403);globalThis.workflowTest.foreignOrigin=false;
  globalThis.workflowTest.techId='ANOTHER';assert.equal((await acknowledge(first,review.reviewedAt,note)).status,409);globalThis.workflowTest.techId='TECH';
  globalThis.workflowTest.tenant='b';assert.equal((await acknowledge(first,review.reviewedAt,note)).status,409);assert.equal(await unreadFeedback(),0);globalThis.workflowTest.tenant='a';
  assert.equal((await acknowledge(first,review.reviewedAt-1,note)).status,409);
  db.prepare('UPDATE qc_submissions SET review_note=?,reviewed_at=? WHERE id=?').run('New supervisor feedback',review.reviewedAt+1,first);
  assert.equal((await acknowledge(first,review.reviewedAt,note)).status,409);assert.equal(await unreadFeedback(),1);
  await ok(await acknowledge(first,review.reviewedAt+1,'New supervisor feedback'));
  // Saving another review resets acknowledgment for the new feedback.
  db.prepare("UPDATE qc_submissions SET status='pending' WHERE id=?").run(first);
  await feedbackNote(first,'A newer note');assert.equal(await unreadFeedback(),1);
 }finally{db.close();}
});

test('team submission alert settings overwrite all supervisors, preserve the other alert and company policy, and cover future accounts',async()=>{
 const db=fixture();
 db.exec("INSERT INTO technicians VALUES('a','SUP1',1,1,NULL),('a','SUP2',1,1,NULL),('a','OTHER',1,0,NULL),('b','TECH',1,0,NULL); INSERT INTO push_company_preferences(tenant_id,rejected) VALUES('a',0); INSERT INTO push_watches VALUES('a','SUP1','TECH',1,0,1),('a','SUP2','TECH',1,0,0),('b','SUP1','TECH',1,0,0)");
 const team=(event,enabled)=>routes.watches.PUT(request({scope:'team',event,enabled},'PUT'));
 assert.equal((await team('upload',true)).status,403);
 globalThis.workflowTest.admin=true;globalThis.workflowTest.techId='SUP1';
 globalThis.workflowTest.foreignOrigin=true;assert.equal((await team('upload',true)).status,403);globalThis.workflowTest.foreignOrigin=false;
 assert.equal((await team('bad',true)).status,400);assert.equal((await team('upload','yes')).status,400);
 await ok(await team('upload',true));
 assert.equal(db.prepare("SELECT COUNT(*) AS n FROM push_watches WHERE tenant_id='a' AND upload_enabled=0").get().n,0);
 assert.equal(db.prepare("SELECT fixed_enabled FROM push_watches WHERE tenant_id='a' AND supervisor_id='SUP1'").get().fixed_enabled,1);
 assert.equal(db.prepare("SELECT upload_enabled FROM push_watches WHERE tenant_id='b'").get().upload_enabled,0);
 assert.equal(db.prepare("SELECT rejected FROM push_company_preferences WHERE tenant_id='a'").get().rejected,0);
 let prefs=await ok(await routes.watches.GET(request(null,'POST')));assert.equal(prefs.team.uploadMixed,false);assert.deepEqual(new Set(prefs.techIds),new Set(['TECH','OTHER']));
 db.exec("INSERT INTO technicians VALUES('a','NEWTECH',1,0,NULL),('a','NEWSUP',1,1,NULL)");
 globalThis.workflowTest.techId='NEWSUP';prefs=await ok(await routes.watches.GET(request(null,'POST')));assert.ok(prefs.techIds.includes('NEWTECH'));
 await ok(await routes.watches.PUT(request({techId:'NEWTECH',enabled:false,fixedEnabled:false},'PUT')));
 prefs=await ok(await routes.watches.GET(request(null,'POST')));assert.equal(prefs.techIds.includes('NEWTECH'),false);assert.equal(prefs.team.uploadMixed,true);
 await ok(await team('fixed',true));prefs=await ok(await routes.watches.GET(request(null,'POST')));assert.equal(prefs.techIds.includes('NEWTECH'),false);assert.ok(prefs.fixedIds.includes('NEWTECH'));assert.equal(prefs.team.fixedMixed,false);
 await ok(await team('upload',true));prefs=await ok(await routes.watches.GET(request(null,'POST')));assert.ok(prefs.techIds.includes('NEWTECH'));assert.equal(prefs.team.uploadMixed,false);
 await ok(await team('fixed',false));prefs=await ok(await routes.watches.GET(request(null,'POST')));assert.ok(prefs.techIds.includes('NEWTECH'));assert.equal(prefs.fixedIds.length,0);
 globalThis.workflowTest.tenant='b';prefs=await ok(await routes.watches.GET(request(null,'POST')));assert.equal(prefs.team.uploadEnabled,false);assert.equal(prefs.team.fixedEnabled,false);
 db.close();
});

function inspectionRequest(id,values={}) {
 const form=new FormData();const bytes=Buffer.alloc(500);bytes[0]=255;bytes[1]=216;bytes[498]=255;bytes[499]=217;
 for(const [k,v] of Object.entries({submissionId:id,techId:'TECH',accountNumber:'123456789012',address:'',jobNumber:'',status:'approved',rejectionUploadMode:'catalyst',reviewNote:'Remember the enclosure photo',failureReasons:'[]',...values}))form.set(k,String(v));
 form.append('photos',new Blob([bytes],{type:'image/jpeg'}),'photo.jpg');
 return versionedRequest('http://localhost/api/supervisor-inspections',{method:'POST',body:form});
}
test('supervisor inspections approve immediately without screenshots and reach the assigned technician and confirmed totals',async()=>{
 const db=fixture();try{
  await ok(await routes.inspections.POST(inspectionRequest(second)));
  const row=db.prepare('SELECT * FROM qc_submissions WHERE id=?').get(second);
  assert.equal(row.status,'approved');assert.equal(row.screenshot_id,'');assert.equal(row.inspected_by,'supervisor:SUP');assert.equal(row.account_number,'123456789012');
  const q=(await queue()).find(q=>q.id===second);assert.equal(q.photos.length,1);assert.equal(q.photos[0].kind,'live_photo');assert.equal(q.accountNumber,'123456789012');assert.equal(q.jobNumber,'');
  const notes=await ok(await routes.profile.GET(versionedRequest('http://localhost/profile?view=notes')));assert.equal(notes.submissions[0].id,second);assert.equal(notes.submissions[0].inspectedBy,'supervisor:SUP');
  await ok(await routes.inspections.POST(inspectionRequest(second)));assert.equal(db.prepare('SELECT COUNT(*) n FROM qc_submissions WHERE id=?').get(second).n,1);
  await ok(await routes.lookup.POST(request({accountNumber:'123456789012',jobNumber:'123456'}),context(second)));
  assert.equal(db.prepare('SELECT job_number FROM qc_submissions WHERE id=?').get(second).job_number,'123456');
  await uploaded(second);const progress=await ok(await routes.stats.GET(versionedRequest(`http://localhost/stats?start=${Date.now()-86400000}&end=${Date.now()+86400000}`)));assert.equal(progress.technicians.find(t=>t.techId==='TECH').uploaded,1);
 }finally{db.close();}
});
test('supervisor selection and creation reject foreign, disabled, admin technicians, foreign origins, and paused subscriptions',async()=>{
 const db=fixture();try{
  db.exec("INSERT INTO technicians VALUES('b','OTHER',1,0,NULL),('a','DISABLED',0,0,NULL),('a','SUPERVISOR',1,1,NULL)");
  const options=await ok(await routes.inspections.GET());assert.deepEqual(options.technicians,[{techId:'TECH'}]);
  for(const techId of ['OTHER','DISABLED','SUPERVISOR'])assert.equal((await routes.inspections.POST(inspectionRequest(second,{techId}))).status,404);
  globalThis.workflowTest.viewer='technician';assert.equal((await routes.inspections.POST(inspectionRequest(second))).status,403);
  globalThis.workflowTest.viewer='super_admin';globalThis.workflowTest.foreignOrigin=true;assert.equal((await routes.inspections.POST(inspectionRequest(second))).status,403);
  globalThis.workflowTest.foreignOrigin=false;db.exec("UPDATE tenants SET subscription_status='suspended' WHERE id='a'");assert.equal((await routes.inspections.POST(inspectionRequest(second))).status,403);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM qc_submissions').get().n,1);
 }finally{db.close();}
});
test('address-only inspections save normally but wait outside Catalyst queue; either account or address is required',async()=>{
 const db=fixture();try{
  assert.equal((await routes.inspections.POST(inspectionRequest(second,{accountNumber:'',address:'',jobNumber:'123456'}))).status,400);
  assert.equal((await routes.inspections.POST(inspectionRequest(second,{accountNumber:'bad'}))).status,400);
  await ok(await routes.inspections.POST(inspectionRequest(second,{accountNumber:'',address:'123 Oak St, Chicago IL'})));
  assert.ok(!(await queue()).some(q=>q.id===second));
  const rows=await ok(await routes.dashboard.GET(versionedRequest('http://localhost/qcs?status=all')));assert.equal(rows.submissions.find(q=>q.id===second).address,'123 Oak St, Chicago IL');
  await ok(await routes.review.PATCH(request({jobNumber:'123456',expectedJobNumber:''},'PATCH'),context(second)));
  assert.ok((await queue()).some(q=>q.id===second));
 }finally{db.close();}
});
test('supervisor rejection without Catalyst upload supports a screenshot-free correction and uploads only the approved corrected attempt',async()=>{
 const db=fixture();try{
  await ok(await routes.inspections.POST(inspectionRequest(second,{status:'rejected',rejectionUploadMode:'local',reviewNote:''})));
  assert.ok(!(await queue()).some(q=>q.id===second));assert.ok((await rejectedFolder()).some(q=>q.id===second));
  const bytes=Buffer.alloc(500);bytes[0]=255;bytes[1]=216;bytes[498]=255;bytes[499]=217;
  const details={techId:'TECH',jobNumber:'',submissionId:third,redoSourceId:second,redoChanged:true};
  await ok(await routes.redo.POST(request({...details,action:'photo',slot:1,image:bytes.toString('base64')})));
  await ok(await routes.redo.POST(request({...details,action:'finalize',photoCount:1})));
  const corrected=db.prepare('SELECT * FROM qc_submissions WHERE id=?').get(third);assert.equal(corrected.account_number,'123456789012');assert.equal(corrected.inspected_by,'supervisor:SUP');assert.equal(corrected.correction_pending,1);assert.equal(corrected.screenshot_id,'');
  const original=db.prepare('SELECT * FROM qc_submission_attempts WHERE submission_id=?').get(second);assert.equal(original.inspected_by,'supervisor:SUP');assert.equal(original.account_number,'123456789012');
  assert.equal(submitterFilters.matchesQcSubmittedBy({inspectedBy:corrected.inspected_by},'supervisor'),true);
  assert.equal(submitterFilters.matchesQcSubmittedBy({inspectedBy:corrected.inspected_by},'technician'),false);
  await approve(third);const queued=await queue();assert.ok(!queued.some(q=>q.id===second));assert.equal(queued.find(q=>q.id===third).workflow,'observation');assert.equal(queued.find(q=>q.id===third).photos.length,1);
 }finally{db.close();}
});
test('regular supervisor rejection requires feedback and exact reasons and stays a failed observation',async()=>{
 const db=fixture();try{
  assert.equal((await routes.inspections.POST(inspectionRequest(second,{status:'rejected'}))).status,400);
  await ok(await routes.inspections.POST(inspectionRequest(second,{status:'rejected',reviewNote:'Missing terminators',failureReasons:JSON.stringify([failure])})));
  const q=(await queue()).find(q=>q.id===second);assert.equal(q.outcome,'fail');assert.deepEqual(q.failureReasons,[failure]);
  assert.equal((await routes.lookup.POST(request({accountNumber:'999999999999',jobNumber:'123456'}),context(second))).status,409);
  globalThis.workflowTest.tenant='b';assert.equal((await routes.lookup.POST(request({accountNumber:'123456789012',jobNumber:'123456'}),context(second))).status,404);
 }finally{db.close();}
});


test('Submitted by distinguishes original supervisor inspections from technician QCs, independently of review status',async()=>{
 const db=fixture();try{
  await approve(first);
  await ok(await routes.inspections.POST(inspectionRequest(second,{status:'rejected',rejectionUploadMode:'local'})));
  const rows=(await ok(await routes.dashboard.GET(versionedRequest('http://localhost/qcs?status=all')))).submissions;
  const {matchesQcSubmittedBy,normalizeSubmittedBy}=submitterFilters;
  assert.deepEqual(rows.filter(q=>matchesQcSubmittedBy(q,'supervisor')).map(q=>q.id),[second]);
  assert.deepEqual(rows.filter(q=>matchesQcSubmittedBy(q,'technician')).map(q=>q.id),[first]);
  assert.equal(rows.filter(q=>matchesQcSubmittedBy(q,'all')).length,2);
  assert.equal(rows.filter(q=>matchesQcSubmittedBy(q,'supervisor')&&q.status==='rejected').length,1);
  assert.equal(normalizeSubmittedBy('invalid'),'all');
 }finally{db.close();}
});
