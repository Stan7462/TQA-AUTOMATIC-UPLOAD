"use client";
import {useId,useRef,useState} from "react";
import {ChevronDown,ChevronUp,Search,SlidersHorizontal,X} from "lucide-react";
import {normalizeUploadType,uploadTypeFilterOptions} from "@/lib/qc-observation-type";
import type { QcFilters } from "@/lib/use-qc-filters";
import { fiscalMonthKey } from "@/lib/fiscal-month";
import {normalizeSubmittedBy, submittedByOptions} from "@/lib/qc-identity";

const statusOptions=[["all","All statuses"],["pending","Needs review"],["approved","Approved"],["rejected","Rejected"],["fixed","Fixed"],["uploaded","Uploaded to Catalyst"]] as const;
export default function QcFilterBar({ value, onChange, techIds, currentMonthOnly = false, monthRequired = false }: { value: QcFilters; onChange: (value: QcFilters) => void; techIds: string[]; currentMonthOnly?: boolean; monthRequired?: boolean }) {
  const [expanded,setExpanded]=useState(false);
  const panelId=useId();
  const toggle=useRef<HTMLButtonElement>(null);
  const submittedBy=normalizeSubmittedBy(value.submittedBy);
  const uploadType=normalizeUploadType(value.uploadType);
  const chips:Array<{key:keyof QcFilters;label:string;reset:string}>=[];
  if(!currentMonthOnly&&!monthRequired&&value.month)chips.push({key:'month',label:`Fiscal month: ${value.month}`,reset:''});
  if(value.tech)chips.push({key:'tech',label:`Technician: ${value.tech}`,reset:''});
  if(value.status!=='all')chips.push({key:'status',label:`Status: ${statusOptions.find(([id])=>id===value.status)?.[1]??value.status}`,reset:'all'});
  if(submittedBy!=='all')chips.push({key:'submittedBy',label:`Submitted by: ${submittedByOptions.find(([id])=>id===submittedBy)?.[1]}`,reset:'all'});
  if(uploadType!=='all')chips.push({key:'uploadType',label:`Upload type: ${uploadTypeFilterOptions.find(([id])=>id===uploadType)?.[1]}`,reset:'all'});
  function close(){setExpanded(false);toggle.current?.focus();}
  function clear(){onChange({...value,month:monthRequired?value.month:'',tech:'',status:'all',submittedBy:'all',uploadType:'all'});}
  return <section className="qc-compact-filters" aria-label="QC record filters" onKeyDown={event=>{if(event.key==='Escape'&&expanded){event.preventDefault();close();}}}>
    <div className="qc-filters-toolbar">
      <label className="qc-filters-search"><span className="sr-only">Search QCs</span><Search size={18} aria-hidden="true"/><input type="search" placeholder="Job, account, Tech ID or address" value={value.search} onChange={e=>onChange({...value,search:e.target.value})}/></label>
      <button ref={toggle} type="button" className="qc-filters-toggle" aria-expanded={expanded} aria-controls={panelId} onClick={()=>setExpanded(!expanded)}><SlidersHorizontal size={17} aria-hidden="true"/>Filters{chips.length>0&&<span className="qc-filters-count" aria-label={`${chips.length} active filters`}>{chips.length}</span>}{expanded?<ChevronUp size={16} aria-hidden="true"/>:<ChevronDown size={16} aria-hidden="true"/>}</button>
    </div>
    {(chips.length>0||monthRequired&&value.month)&&<div className="qc-filter-chips" aria-label="Active filters">
      {!currentMonthOnly&&monthRequired&&value.month&&<span className="qc-filter-period">Fiscal month: {value.month}</span>}
      {chips.map(chip=><button key={chip.key} type="button" aria-label={`Remove ${chip.label} filter`} onClick={()=>onChange({...value,[chip.key]:chip.reset})}>{chip.label}<X size={13} aria-hidden="true"/></button>)}
      {chips.length>0&&<button type="button" className="qc-filters-clear" onClick={clear}>Clear filters</button>}
    </div>}
    <div id={panelId} className="qc-filters-expanded" hidden={!expanded}>
      <div className="qc-filters-panel-heading"><strong>Filters</strong><button type="button" aria-label="Close filters" onClick={close}><X size={18}/></button></div>
      <div className="qc-filter-bar qc-filter-fields">
        {!currentMonthOnly && !monthRequired && <label>Period<select value={value.month ? "month" : "all"} onChange={e => onChange({ ...value, month: e.target.value === "all" ? "" : fiscalMonthKey() })}><option value="all">All time</option><option value="month">Fiscal month</option></select></label>}
        {!currentMonthOnly && (monthRequired || value.month) && <label>Month ending on the 21st<input type="month" value={value.month} onChange={e => onChange({ ...value, month: e.target.value })}/></label>}
        <label>Technician<select value={value.tech} onChange={e => onChange({ ...value, tech: e.target.value })}><option value="">All technicians</option>{[...new Set([...techIds, ...(value.tech ? [value.tech] : [])])].sort((a,b) => a.localeCompare(b, undefined, {numeric:true})).map(id => <option key={id} value={id}>Tech {id}</option>)}</select></label>
        <label>Status<select value={value.status} onChange={e => onChange({ ...value, status: e.target.value })}>{statusOptions.map(([id,label]) => <option key={id} value={id}>{label}</option>)}</select></label>
        <label>Submitted by<select value={submittedBy} onChange={e=>onChange({...value,submittedBy:normalizeSubmittedBy(e.target.value)})}>{submittedByOptions.map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label>
        <label>Upload type<select value={uploadType} onChange={e=>onChange({...value,uploadType:e.target.value})}>{uploadTypeFilterOptions.map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label>
      </div>
      <div className="qc-filters-panel-footer"><small>Changes apply immediately.</small><button type="button" className="button light" onClick={close}>Show results</button></div>
    </div>
  </section>;
}
