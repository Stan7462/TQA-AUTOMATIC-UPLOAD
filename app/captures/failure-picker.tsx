"use client";
import {useMemo,useState} from 'react';
import {Check,X} from 'lucide-react';
import {catalystQcCategories,catalystFailureLabel,type CatalystFailure} from '@/lib/catalyst-qc';
import {matchCatalystFailures,matcherScope,matcherScopeNames,type ReviewedExample} from '@/lib/catalyst-matcher';
export default function FailurePicker({note,value,onChange,busy,reviewedExamples}:{note:string;value:CatalystFailure[];onChange:(next:CatalystFailure[])=>void;busy:boolean;reviewedExamples:ReviewedExample[]}){
 const [contextState,setContextState]=useState<{note:string;values:Record<string,string>}>({note:'',values:{}});
 const contexts=contextState.note===note?contextState.values:{};
 const suggested=useMemo(()=>matchCatalystFailures(note,{contexts,reviewed:reviewedExamples}),[note,contextState,reviewedExamples]);
 const [activeCode,setActiveCode]=useState<CatalystFailure["code"]>(catalystQcCategories[0].code);
 const activeCategory=catalystQcCategories.find(category=>category.code===activeCode)??catalystQcCategories[0];
 const selected=(failure:CatalystFailure)=>value.some(item=>item.code===failure.code&&item.reason===failure.reason);
 const toggle=(failure:CatalystFailure)=>onChange(selected(failure)?value.filter(item=>item.code!==failure.code||item.reason!==failure.reason):[...value,failure]);
 return <section className="qc-failure-picker" aria-label="Catalyst failure reasons">
  <div className="qc-failure-heading"><strong>Catalyst failure reasons</strong><span>{value.length} selected</span></div>
  <p>Type the supervisor comment first. Matching Catalyst reasons appear below.</p>
  {suggested.results.length>0&&<div className="qc-failure-suggestions"><small>{suggested.reviewed?'From your confirmed review':'Suggested from your comment'}</small>{suggested.groups.map(group=><div className="qc-failure-suggestions" key={group.id}>
    <small>{group.comment}</small>
    {group.ambiguous&&<><small>Where is this problem?</small>{[...new Set(group.results.map(reason=>matcherScope(reason.code)))].map(scope=><button type="button" disabled={busy} key={scope} onClick={()=>setContextState({note,values:{...contexts,[group.id]:scope}})}>{matcherScopeNames[scope]}</button>)}</>}
    {!group.ambiguous&&contexts[group.id]&&<button type="button" disabled={busy} onClick={()=>{const next={...contexts};delete next[group.id];setContextState({note,values:next});}}>Change location</button>}
    {group.results.map(failure=><button type="button" className={selected(failure)?'selected':''} disabled={busy} key={failure.id} onClick={()=>toggle(failure)}><b>{failure.code}</b>{catalystFailureLabel(failure)}</button>)}
  </div>)}</div>}
  {note.trim()&&suggested.results.length===0&&<p>No reliable suggestion. Add the location or choose a reason below.</p>}
  {value.length>0&&<div className="qc-failure-selected">{value.map(failure=><button type="button" disabled={busy} key={`${failure.code}-${failure.reason}`} onClick={()=>toggle(failure)} aria-label={`Remove ${failure.code} ${catalystFailureLabel(failure)}`}><b>{failure.code}</b>{catalystFailureLabel(failure)}<X size={14}/></button>)}</div>}
  <div className="qc-failure-topic-tabs" role="tablist" aria-label="Choose a TQA topic">{catalystQcCategories.map(category=>{const hasSelection=value.some(item=>item.code===category.code);return <button type="button" role="tab" aria-selected={activeCategory.code===category.code} className={`${activeCategory.code===category.code?'active':''}${hasSelection?' selected':''}`} disabled={busy} key={category.code} onClick={()=>setActiveCode(category.code)}><b>{category.code}</b><span>{category.title}</span>{hasSelection&&<Check size={14} aria-label="Reason selected"/>}</button>})}</div>
  <div className="qc-failure-topic-panel" role="tabpanel" aria-label={`${activeCategory.code} ${activeCategory.title}`}><div className="qc-failure-topic-heading"><b>{activeCategory.code}</b><span>{activeCategory.title}</span></div><div className="qc-failure-topics">{activeCategory.reasons.map(reason=>{const failure={code:activeCategory.code,reason};return <label key={reason}><input type="checkbox" checked={selected(failure)} disabled={busy} onChange={()=>toggle(failure)}/><span>{catalystFailureLabel(failure)}</span></label>})}</div></div>
 </section>;
}

