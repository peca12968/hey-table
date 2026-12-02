"use client";

import {useRef,useState} from "react";
import {numberOf} from "../../../lib/menu.mjs";
import {environmentLabel,methods,paymentStates} from "../../../lib/payments.mjs";
import {compareShiftHandoff,handoffChangeLabels,handoffFieldLabels,handoffFileLimit,readShiftHandoff} from "../../../lib/shift-handoff-compare.mjs";

const clock=new Intl.DateTimeFormat("zh-TW",{timeZone:"Asia/Taipei",dateStyle:"short",timeStyle:"short",hourCycle:"h23"});
const issues={date:"兩份快照的交班日期不同。請選擇同一天的檔案。",time:"上一班快照須早於本次擷取。請重新擷取後再比較。"};
const timeFields=new Set(["pickupSlot","dueAt","readyAt","recordedAt","startedAt","followUpAt","createdAt"]);

function fieldValue(key,value){
  if(value===null)return "未記錄";
  if(timeFields.has(key))return clock.format(value);
  return (key==="method"?methods[value]:key==="state"?paymentStates[value]:key==="environment"?environmentLabel(value):null)??String(value);
}

function Changes({group}){
  const {title,before,after,delta,kind,complete,beforeListed,afterListed,changes}=group;
  return <section className="shiftDifferenceGroup">
    <h3>{title}</h3>
    {kind==="missing"?<p>其中一份快照沒有這個分組，無法比對。</p>:<>
      <p><strong>{before} → {after} 筆</strong> · {delta>0?"+":""}{delta} 筆</p>
      {!complete&&<p className="shiftDifferenceLimited">上次列出 {beforeListed}/{before} 筆，這次列出 {afterListed}/{after} 筆。未列出的餐單無法確認是否進出待辦。</p>}
      {changes.length===0?<p>{complete?"餐單及追蹤內容相同。":"可見餐單沒有差異。"}</p>:<details>
        <summary>查看 {changes.length} 筆餐單差異</summary>
        <ul className="shiftHandoffOrders">
          {changes.map(change=><li key={change.id}>
            <strong>餐單 #{numberOf(change.id)}</strong> · {handoffChangeLabels[change.kind]}
            {change.fields?.map(({key,before,after})=><small key={key}>
              {handoffFieldLabels[key]} {fieldValue(key,before)} → {fieldValue(key,after)}
            </small>)}
          </li>)}
        </ul>
      </details>}
    </>}
  </section>;
}

export default function HandoffDifference({snapshot}){
  const [file,setFile]=useState(null);
  const revision=useRef(0);
  let report,invalidCurrent=false;
  if(file?.baseline&&snapshot){
    try{report=compareShiftHandoff(file.baseline,readShiftHandoff(snapshot));}
    catch{invalidCurrent=true;}
  }
  const error=file?.error??issues[report?.kind]??(invalidCurrent?"這次快照無法用於比較。請重新擷取。":null);

  async function readFile(event){
    const input=event.currentTarget,selected=input.files?.[0];
    input.value="";
    if(!selected)return;
    const version=++revision.current;
    if(selected.size>handoffFileLimit){setFile({error:"交班檔案超過 512 KB。"});return;}
    setFile({loading:true});
    try{
      const baseline=readShiftHandoff(JSON.parse(await selected.text()));
      if(revision.current===version)setFile({baseline});
    }catch{
      if(revision.current===version)setFile({error:"無法讀取交班檔案。請選擇從交班待辦下載的有效 JSON。"});
    }
  }

  return <details className="sheet shiftDifference">
    <summary>比較上一班快照</summary>
    <p id="shift-difference-help">選擇同一交班日期的 JSON，核對待辦增減及追蹤時間。檔案在此分頁讀取。</p>
    <div className="actions">
      <label>上一班交班 JSON<input type="file" accept=".json,application/json" aria-describedby="shift-difference-help" onChange={readFile}/></label>
      {file&&<button type="button" className="outline" onClick={()=>{++revision.current;setFile(null);}}>清除上一班快照</button>}
    </div>
    {file?.loading&&<p role="status">正在讀取上一班快照…</p>}
    {error&&<p className="error" role="alert">{error}</p>}
    {file?.baseline&&!snapshot&&<p role="status">上一班快照已讀取，等待目前的擷取結果。</p>}
    {report?.kind==="compared"&&<section aria-label="交班差異結果">
      <p>上次 {clock.format(report.earlierAt)}<br/>本次 {clock.format(report.currentAt)}（台灣）</p>
      <div className="shiftHandoffGrid">{report.groups.map(group=><Changes key={group.key} group={group}/>)}</div>
    </section>}
  </details>;
}
