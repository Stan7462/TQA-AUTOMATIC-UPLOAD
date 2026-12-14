import test from 'node:test';
import assert from 'node:assert/strict';
import {recoveryPhotoIndex} from '../chrome-extension/core.js';
const photos=[{id:'a'},{id:'b'},{id:'c'}];
const saved={photoIds:['a','b'],photoKeys:['thumb1','thumb2']};
test('resumes after confirmed photos instead of reuploading them',()=>{
 assert.equal(recoveryPhotoIndex(saved,{photoKeys:['thumb1','thumb2']},photos),2);
 assert.equal(recoveryPhotoIndex({...saved,photoIds:['a','b','c'],photoKeys:['1','2','3']},{photoKeys:['1','2','3']},photos),3);
});
test('unknown, deleted, or changed Catalyst photos block recovery',()=>{
 for(const photoKeys of [['thumb1'],['thumb1','thumb2','extra'],['other','thumb2']]) assert.throws(()=>recoveryPhotoIndex(saved,{photoKeys},photos),/do not match/);
});
test('changed QC files and uncertain completion block recovery',()=>{
 assert.throws(()=>recoveryPhotoIndex(saved,{photoKeys:saved.photoKeys},[{id:'different'},...photos.slice(1)]),/photos changed/);
 assert.throws(()=>recoveryPhotoIndex({...saved,completionStarted:true},{photoKeys:saved.photoKeys},photos),/Completion may already/);
});
test('clean observation can start with no uploaded photos',()=>assert.equal(recoveryPhotoIndex({photoIds:[],photoKeys:[]},{photoKeys:[]},photos),0));

import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {orderedPhotos,exactJobMatches,exactQcMatches,preferredQcMatch,observationTypeAssignments} from '../chrome-extension/core.js';
const background=readFileSync(new URL('../chrome-extension/background.js',import.meta.url),'utf8');
const processSource=background.slice(background.indexOf('async function processOne('),background.indexOf('async function runQueue('));
test('interrupted failed QC reopens saved job and skips all previously confirmed photos',async()=>{
 let checkpoint, run={}, checks=0, uploads=0, searches=0;
 const selectedTypes=[];
 const keys=[]; const paths=[];
 const qc={id:'qc',jobNumber:'839450',techId:'R019',workflow:'observation',reviewStatus:'rejected',uploadStatus:'ready',outcome:'fail',photos:photos.map((p,i)=>({...p,order:i,url:p.id})),failureReasons:[{code:'TQA1',reason:'reason'}],supervisorComment:'fix'};
 const process=runInNewContext(`${processSource};processOne`,{
  MAX_QC_ATTEMPTS:3,stopRequested:false,detail:async()=>qc,
  setRun:async patch=>{run={...run,...patch};},stored:async()=>({run}),
  recovery:async(_id,patch)=>{if(patch===null)checkpoint=undefined;else if(patch)checkpoint={...checkpoint,...patch};return checkpoint;},
  orderedPhotos,exactJobMatches,exactQcMatches,preferredQcMatch,recoveryPhotoIndex,safeError:e=>e.message,
  logEvent:async()=>{},
  navigate:async(_tab,url)=>{paths.push(url);},JOBS_URL:'jobs',OBSERVATIONS_URL:'observations',observationUrl:id=>`job/${id}`,
  photoBase64:async()=>'',waitForSuccess:async()=> 'Observation Saved',
  report:async()=>({uploadStatus:'uploaded'}),
  pageCommand:async(_tab,command,...args)=>{
   if(command==='FIND_JOB'){searches++;return {rows:[{jobId:'166425706',jobNumber:'839450',techId:'R019'}]};}
   if(command==='INSPECT_OBSERVATION')return {photoKeys:[...keys]};
   if(command==='PREPARE'){selectedTypes.push(args[0].observationType);return {technicianName:'Demo'};}
   if(command==='UPLOAD_PHOTO'){uploads++;keys.push(`thumb${uploads}`);return {};}
   if(command==='SET_CHECKS'&&checks++===0)throw new Error('dropdown interrupted');
   if(command==='FIND_COMPLETED_OBSERVATION')return {observationId:'999'};
   return {};
  }
 });
 await assert.rejects(process(qc,1,0,1,1,'Ride Along'),/dropdown interrupted/);
 assert.equal(run.status,'needs_review');assert.equal(uploads,3);assert.equal(checkpoint.jobId,'166425706');
 run.status='stopped';
 assert.equal((await process(qc,2,0,1,1,'Ride Along')).status,'uploaded');
 assert.deepEqual(selectedTypes,['After the Fact','After the Fact']);
 assert.equal(searches,1);assert.equal(uploads,3);assert.equal(paths.filter(p=>p==='job/166425706').length,2);assert.equal(checkpoint,undefined);
});

test('unused mismatched saved Job ID is cleared and searched again inside the same attempt',async()=>{
 let checkpoint={jobId:'wrong',jobNumber:'892158',techId:'T0BD',observationType:'After the Fact',photoIds:[],photoKeys:[],completionStarted:false};
 let run={},inspections=0,searches=0;const paths=[];
 const qc={id:'qc',jobNumber:'892158',techId:'T0BD',workflow:'observation',reviewStatus:'approved',uploadStatus:'ready',outcome:'pass',photos:[]};
 const process=runInNewContext(`${processSource};processOne`,{
  MAX_QC_ATTEMPTS:3,stopRequested:false,detail:async()=>qc,setRun:async patch=>{run={...run,...patch};},stored:async()=>({run}),
  recovery:async(_id,patch)=>{if(patch===null)checkpoint=undefined;else if(patch)checkpoint={...checkpoint,...patch};return checkpoint;},
  orderedPhotos,exactJobMatches,exactQcMatches,preferredQcMatch,recoveryPhotoIndex,safeError:e=>e.message,logEvent:async()=>{},
  navigate:async(_tab,url)=>paths.push(url),JOBS_URL:'jobs',observationUrl:id=>`job/${id}`,waitForSuccess:async()=> 'Observation Saved',
  report:async()=>({uploadStatus:'uploaded'}),
  pageCommand:async(_tab,command)=>{
   if(command==='FIND_JOB'){searches++;return {rows:[{jobId:'correct',jobNumber:'892158',techId:'T0BD'}]};}
   if(command==='INSPECT_OBSERVATION'){if(inspections++===0)throw new Error('Timed out waiting for matching recovery job and technician.');return {photoKeys:[]};}
   if(command==='PREPARE')return {technicianName:'Demo Tech'};
   return {};
  }
 });
 const result=await process(qc,1,0,1,1,'After the Fact');
 assert.equal(result.status,'uploaded');assert.equal(searches,1);assert.deepEqual(paths,['job/wrong','jobs','job/correct']);assert.equal(checkpoint,undefined);
});

test('Ride Along applies to passing observations only',()=>{
 const entries=observationTypeAssignments([{outcome:'fail'},{reviewStatus:'rejected'},{outcome:'pass'},{workflow:'follow_up'}],100);
 assert.deepEqual(entries.map(e=>e.observationType),['After the Fact','After the Fact','Ride Along','After the Fact']);
});

test('Ride Along split is calculated separately for each technician, regardless of batch order',()=>{
 const qcs=Array.from({length:10},(_,i)=>({id:String(i),techId:i%2?'R01T':'7462',outcome:'pass'}));
 qcs.push({id:'extra1',techId:'R01T',outcome:'pass'},{id:'extra2',techId:'7462',outcome:'pass'});
 for(const random of [()=>0,()=>0.99]){
  const assigned=observationTypeAssignments(qcs,50,random);
  for(const tech of ['R01T','7462']){
   const group=assigned.filter(e=>e.qc.techId===tech);
   assert.equal(group.length,6);
   assert.equal(group.filter(e=>e.observationType==='Ride Along').length,3);
  }
  assert.deepEqual(assigned.map(e=>e.qc.id),qcs.map(q=>q.id));
 }
});

test('per-technician rounding, endpoints, fails, and follow-ups stay independent',()=>{
 const qcs=[...Array.from({length:3},()=>({techId:'A',outcome:'pass'})),...Array.from({length:8},()=>({techId:'B',outcome:'pass'})),{techId:'A',outcome:'fail'},{techId:'A',reviewStatus:'rejected'},{techId:'A',workflow:'follow_up',outcome:'pass'}];
 for(const percentage of [0,30,50,100]){
  const assigned=observationTypeAssignments(qcs,percentage,()=>0);
  assert.equal(assigned.slice(0,3).filter(e=>e.observationType==='Ride Along').length,Math.round(3*percentage/100));
  assert.equal(assigned.slice(3,11).filter(e=>e.observationType==='Ride Along').length,Math.round(8*percentage/100));
  assert(assigned.slice(11).every(e=>e.observationType==='After the Fact'));
 }
 assert.deepEqual(observationTypeAssignments([],50),[]);
});

test('Catalyst save followed by reporting failure resumes without completing or uploading again',async()=>{
 let checkpoint,run={},uploads=0,completions=0,reports=0,lookups=0;const keys=[];
 const qc={id:'qc',jobNumber:'839450',techId:'R019',workflow:'observation',reviewStatus:'rejected',uploadStatus:'failed',outcome:'fail',photos:photos.map((p,i)=>({...p,order:i,url:p.id})),failureReasons:[],supervisorComment:'fix'};
 const process=runInNewContext(`${processSource};processOne`,{
 MAX_QC_ATTEMPTS:3,stopRequested:false,detail:async()=>qc,setRun:async patch=>{run={...run,...patch};},stored:async()=>({run}),
 recovery:async(_id,patch)=>{if(patch===null)checkpoint=undefined;else if(patch)checkpoint={...checkpoint,...patch};return checkpoint;},
 orderedPhotos,exactJobMatches,exactQcMatches,preferredQcMatch,recoveryPhotoIndex,safeError:e=>e.message,navigate:async()=>{},JOBS_URL:'jobs',OBSERVATIONS_URL:'observations',observationUrl:id=>`job/${id}`,photoBase64:async()=>'',waitForSuccess:async()=> 'Observation Saved',
 logEvent:async()=>{},
 report:async(_id,status,reference)=>{assert.equal(status,'uploaded');assert.equal(reference,'8432353');if(reports++===0)throw new Error('TQA temporarily unavailable');return {uploadStatus:'uploaded'};},
 pageCommand:async(_tab,command)=>{
 if(command==='FIND_JOB')return {rows:[{jobId:'166425706',jobNumber:'839450',techId:'R019'}]};
 if(command==='INSPECT_OBSERVATION')return {photoKeys:[...keys]};
 if(command==='PREPARE')return {technicianName:'Dmytro Maleiko'};
 if(command==='UPLOAD_PHOTO'){uploads++;keys.push(`thumb${uploads}`);}
 if(command==='COMPLETE')completions++;
 if(command==='FIND_COMPLETED_OBSERVATION'){lookups++;return {observationId:'8432353'};}
 return {};
 }
 });
 await assert.rejects(process(qc,1,0,1,1,'After the Fact'),/TQA temporarily unavailable/);
 assert.equal(checkpoint.completionConfirmed,true);assert.equal(checkpoint.externalReference,'8432353');
 run.status='running';await process(qc,1,0,1,2,'After the Fact');
 assert.equal(uploads,3);assert.equal(completions,1);assert.equal(lookups,1);assert.equal(reports,2);assert.equal(checkpoint,undefined);
});

test('Observation Saved reports a failed QC and continues when observation ID lookup fails',async()=>{
 let checkpoint,run={},reported=false,reportedReference='not-called';const keys=[];const events=[];
 const qc={id:'failed',jobNumber:'849473',techId:'R02K',workflow:'observation',reviewStatus:'rejected',uploadStatus:'ready',outcome:'fail',photos:photos.map((p,i)=>({...p,order:i,url:p.id})),failureReasons:[],supervisorComment:'fix'};
 const process=runInNewContext(`${processSource};processOne`,{
  MAX_QC_ATTEMPTS:3,stopRequested:false,detail:async()=>qc,setRun:async patch=>{run={...run,...patch};},stored:async()=>({run}),
  recovery:async(_id,patch)=>{if(patch===null)checkpoint=undefined;else if(patch)checkpoint={...checkpoint,...patch};return checkpoint;},
  orderedPhotos,exactJobMatches,exactQcMatches,preferredQcMatch,recoveryPhotoIndex,safeError:e=>e.message,JOBS_URL:'jobs',OBSERVATIONS_URL:'observations',observationUrl:id=>`job/${id}`,
  navigate:async()=>{},photoBase64:async()=>'',waitForSuccess:async()=> 'Observation Saved',logEvent:async(...args)=>events.push(args),
  report:async(_id,status,reference,observationType)=>{reported=true;reportedReference=reference;assert.equal(status,'uploaded');assert.equal(observationType,'After the Fact');return {uploadStatus:'uploaded'};},
  pageCommand:async(_tab,command)=>{
   if(command==='FIND_JOB')return {rows:[{jobId:'166425706',jobNumber:'849473',techId:'R02K'}]};
   if(command==='INSPECT_OBSERVATION')return {photoKeys:[...keys]};
   if(command==='PREPARE')return {technicianName:'Viktor Shcherbakov'};
   if(command==='UPLOAD_PHOTO'){keys.push(`thumb${keys.length+1}`);return {};}
   if(command==='FIND_COMPLETED_OBSERVATION')throw new Error('Catalyst could not find technician Viktor Shcherbakov.');
   return {};
  }
 });
 const result=await process(qc,1,0,1,1,'After the Fact');
 assert.equal(result.status,'uploaded');assert.equal(reported,true);assert.equal(reportedReference,undefined);
 assert.equal(checkpoint,undefined);assert.notEqual(run.status,'needs_review');
 assert.match(run.message,/correction will need the completed Catalyst observation ID/i);
 assert.equal(events.length,1);assert.match(events[0][2],/Continuing the queue/i);
});

test('saved follow-up reports success without reuploading, and retries only reporting after an API failure',async()=>{
 let checkpoint,run={},reports=0,opens=0;
 const qc={id:'fixed',jobNumber:'839450',techId:'R019',workflow:'follow_up',reviewStatus:'approved',uploadStatus:'failed',outcome:'pass',catalystObservationId:'8432353',photos:photos.map((p,i)=>({...p,order:i,url:p.id,kind:'live_photo'}))};
 const process=runInNewContext(`${processSource};processOne`,{
 MAX_QC_ATTEMPTS:3,stopRequested:false,detail:async()=>qc,setRun:async patch=>{run={...run,...patch};},stored:async()=>({run}),
 recovery:async(_id,patch)=>{if(patch===null)checkpoint=undefined;else if(patch)checkpoint={...checkpoint,...patch};return checkpoint;},
 orderedPhotos,safeError:e=>e.message,navigate:async()=>{opens++;},completedObservationUrl:id=>`observation?id=${id}`,
 report:async(_id,status,reference)=>{assert.equal(status,'uploaded');assert.equal(reference,'8432353');if(reports++===0)throw new Error('TQA unavailable');return {uploadStatus:'uploaded'};},
 pageCommand:async(_tab,command,data)=>{assert.equal(command,'PREPARE_FOLLOW_UP');assert.equal(data.photoCount,3);return {completed:true};}
 });
 await assert.rejects(process(qc,1,0,1,1,'After the Fact'),/TQA unavailable/);
 assert.equal(checkpoint.completionConfirmed,true);assert.equal(run.status,'needs_review');
 run.status='running';await process(qc,1,0,1,2,'After the Fact');
 assert.equal(opens,1);assert.equal(reports,2);assert.equal(checkpoint,undefined);
});

test('new correction is verified from persisted Catalyst state before reporting',async()=>{
 let checkpoint,run={},uploads=0,saves=0,verified=false,reports=0;
 const qc={id:'fixed',jobNumber:'839450',techId:'R019',workflow:'follow_up',reviewStatus:'approved',uploadStatus:'ready',outcome:'pass',catalystObservationId:'8432353',photos:photos.map((p,i)=>({...p,order:i,url:p.id,kind:'live_photo'}))};
 const process=runInNewContext(`${processSource};processOne`,{
 MAX_QC_ATTEMPTS:3,stopRequested:false,detail:async()=>qc,setRun:async patch=>{run={...run,...patch};},stored:async()=>({run}),
 recovery:async(_id,patch)=>{if(patch===null)checkpoint=undefined;else if(patch)checkpoint={...checkpoint,...patch};return checkpoint;},
 orderedPhotos,safeError:e=>e.message,navigate:async()=>{},completedObservationUrl:id=>`observation?id=${id}`,photoBase64:async()=>'',
 report:async()=>{assert.equal(verified,true);reports++;return {uploadStatus:'uploaded'};},
 pageCommand:async(_tab,command)=>{
  if(command==='PREPARE_FOLLOW_UP')return {prepared:true};
  if(command==='UPLOAD_FOLLOW_UP_PHOTO'){uploads++;return {};}
  if(command==='SAVE_FOLLOW_UP'){saves++;return {clicked:true};}
  if(command==='VERIFY_SAVED_FOLLOW_UP'){verified=true;return {completed:true};}
  assert.fail(command);
 }
 });
 await process(qc,1,0,1,1,'After the Fact');assert.equal(uploads,3);assert.equal(saves,1);assert.equal(reports,1);
});

test('new batches use each technician monthly history, including failed observations',()=>{
 const qc={id:'next',techId:'A',outcome:'pass'};
 const history=[{techId:'A',rideAlong:0,afterTheFact:2},{techId:'B',rideAlong:3,afterTheFact:0}];
 assert.equal(observationTypeAssignments([qc],50,()=>0.99,history)[0].observationType,'Ride Along');
 history[0].rideAlong++;
 assert.equal(observationTypeAssignments([qc],50,()=>0.99,history)[0].observationType,'Ride Along');
 assert.equal(observationTypeAssignments([{...qc,techId:'B'}],50,()=>0,history)[0].observationType,'After the Fact');
 assert.equal(observationTypeAssignments([{...qc,outcome:'fail'}],100,()=>0,history)[0].observationType,'After the Fact');
 // Failed uploads do not advance server history: the next run makes the same choice.
 assert.equal(observationTypeAssignments([qc],50,()=>0.99,history)[0].observationType,'Ride Along');
});

test('corrected job numbers clear unused checkpoints, but retain partial uploads for review',async()=>{
 for(const partial of [false,true]){
  let checkpoint={jobId:'old',jobNumber:'111111',techId:'TECH',photoIds:partial?['a']:[],photoKeys:partial?['thumb1']:[]},run={},searches=0;
  const paths=[];
  const qc={id:'qc',jobNumber:'222222',techId:'TECH',workflow:'observation',reviewStatus:'approved',uploadStatus:'failed',outcome:'pass',photos:[]};
  const process=runInNewContext(`${processSource};processOne`,{
   MAX_QC_ATTEMPTS:3,stopRequested:false,detail:async()=>qc,setRun:async patch=>{run={...run,...patch};},stored:async()=>({run}),
   recovery:async(_id,patch)=>{if(patch===null)checkpoint=undefined;else if(patch)checkpoint={...checkpoint,...patch};return checkpoint;},
   orderedPhotos,exactJobMatches,exactQcMatches,preferredQcMatch,recoveryPhotoIndex,safeError:e=>e.message,logEvent:async()=>{},monthlyObservationType:async()=> 'Ride Along',
   navigate:async(_tab,url)=>paths.push(url),JOBS_URL:'jobs',observationUrl:id=>`job/${id}`,waitForSuccess:async()=> 'Observation Saved',report:async()=>({uploadStatus:'uploaded'}),
   pageCommand:async(_tab,command,payload)=>{
    if(command==='FIND_JOB'){searches++;assert.equal(payload.jobNumber,'222222');return {rows:[{jobId:'correct',jobNumber:'222222',techId:'TECH'}]};}
    if(command==='INSPECT_OBSERVATION')return {photoKeys:[]};
    if(command==='PREPARE')return {technicianName:'Demo Tech'};
    return {};
   }
  });
  if(partial){await assert.rejects(process(qc,1,0,1,1,'Ride Along'),/Job number changed/);assert.equal(searches,0);assert.equal(checkpoint.jobId,'old');assert.equal(run.status,'needs_review');}
  else{assert.equal((await process(qc,1,0,1,1,'Ride Along')).status,'uploaded');assert.equal(searches,1);assert.deepEqual(paths,['jobs','job/correct']);assert.equal(checkpoint,undefined);}
 }
});

test('account lookup requires an exact account and technician and prefers the largest matching job number',()=>{
 const rows=[{jobId:'1',jobNumber:'123456',accountNumber:'0012-3456',techId:'TECH'},{jobId:'2',jobNumber:'123457',accountNumber:'00123456',techId:'OTHER'},{jobId:'3',jobNumber:'123458',accountNumber:'99999999',techId:'TECH'}];
 assert.equal(exactQcMatches(rows,{accountNumber:'00123456',techId:'TECH'}).length,1);
 assert.equal(exactQcMatches(rows,{accountNumber:'123456',techId:'TECH'}).length,0);
 assert.equal(exactQcMatches(rows,{accountNumber:'00123456',techId:'TECH',jobNumber:'999999'}).length,0);
 rows.push({...rows[0],jobId:'4',jobNumber:'222222'});assert.equal(exactQcMatches(rows,{accountNumber:'00123456',techId:'TECH'}).length,2);
 assert.equal(preferredQcMatch(rows,{accountNumber:'00123456',techId:'TECH'}).match.jobNumber,'222222');
 assert.equal(exactQcMatches([{jobId:'1',jobNumber:'123456',techId:'TECH'}],{accountNumber:'00123456',techId:'TECH'}).length,0);
});

test('duplicate job and technician rows choose one deterministically instead of blocking upload',()=>{
 const rows=[
  {jobId:'168453516',jobNumber:'127138',techId:'7470'},
  {jobId:'168453517',jobNumber:'127138',techId:'7470'},
  {jobId:'168041133',jobNumber:'127138',techId:'I0TD'},
 ];
 const selected=preferredQcMatch(rows,{jobNumber:'127138',techId:'7470'});
 assert.equal(selected.matches.length,2);
 assert.equal(selected.match.jobId,'168453517');
});
