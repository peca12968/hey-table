import {businessDayRange} from "./business-day.mjs";

export const handoffComparisonLimit=250;
export const handoffFileLimit=512*1024;
export const handoffGroups=[
  {key:"unreported",title:"逾時未回報到店",fields:["pickupSlot","dueAt"]},
  {key:"arrived",title:"已到店等候過久",fields:["pickupSlot","dueAt"]},
  {key:"delays",title:"自取延誤待確認",fields:["revision","readyAt","recordedAt"]},
  {key:"payments",title:"線上付款待核對",fields:["method","environment","state","attemptId","startedAt","followUpAt"]},
  {key:"cash",title:"已交餐、現金缺登",fields:["createdAt"]},
];

const integer=value=>Number.isSafeInteger(value)&&value>=0;
const object=value=>value!==null&&typeof value==="object"&&!Array.isArray(value);

function groupSource(snapshot,key){
  return key==="unreported"||key==="arrived"?snapshot.pickup?.[key]:snapshot[key];
}

function readOrder(row,fields){
  if(!object(row)||!integer(row.id)||row.id===0)throw new TypeError("Invalid handoff order");
  const result={id:row.id};
  for(const field of fields){
    const value=row[field]??null;
    const text=["method","environment","state"].includes(field);
    if(value!==null&&(text?(typeof value!=="string"||value.length>64):(!integer(value)||value>8.64e15))){
      throw new TypeError("Invalid handoff field");
    }
    result[field]=value;
  }
  return result;
}

function readOrders(orders,fields,limit){
  if(!Array.isArray(orders)||orders.length>limit)throw new TypeError("Invalid handoff coverage");
  const rows=orders.map(row=>readOrder(row,fields));
  if(new Set(rows.map(row=>row.id)).size!==rows.length)throw new TypeError("Duplicate handoff order");
  return rows;
}

export function readShiftHandoff(snapshot){
  if(!object(snapshot)||snapshot.format!=="hey-table.shift-handoff.v1"||
    !businessDayRange(snapshot.date)||!integer(snapshot.capturedAt)||snapshot.capturedAt>8.64e15){
    throw new TypeError("Invalid shift handoff file");
  }
  const detailed=snapshot.comparison;
  if(detailed!==undefined&&(!object(detailed)||detailed.limit!==handoffComparisonLimit||!object(detailed.groups))){
    throw new TypeError("Invalid handoff comparison version");
  }
  const groups={};
  for(const {key,fields} of handoffGroups){
    const source=groupSource(snapshot,key);
    if(source===undefined&&key==="delays"&&detailed===undefined){groups[key]=null;continue;}
    if(!object(source)||!integer(source.total))throw new TypeError("Invalid handoff group");
    const brief=readOrders(source.orders,fields,10);
    const orders=detailed===undefined?brief:readOrders(detailed.groups[key],fields,handoffComparisonLimit);
    if(brief.length>orders.length||orders.length>source.total||
      brief.some((row,index)=>JSON.stringify(row)!==JSON.stringify(orders[index]))){
      throw new TypeError("Handoff coverage does not match the preview");
    }
    groups[key]={total:source.total,orders,complete:orders.length===source.total};
  }
  return {date:snapshot.date,capturedAt:snapshot.capturedAt,groups};
}

function compareGroup(before,after,fields){
  if(before===null||after===null)return {kind:"missing",before:before?.total??null,after:after?.total??null};
  const old=new Map(before.orders.map(row=>[row.id,row]));
  const recent=new Map(after.orders.map(row=>[row.id,row]));
  const changes=[];
  for(const id of [...new Set([...old.keys(),...recent.keys()])].sort((a,b)=>a-b)){
    const previous=old.get(id),current=recent.get(id);
    if(!previous){changes.push({id,kind:before.complete?"added":"visible_now"});continue;}
    if(!current){changes.push({id,kind:after.complete?"removed":"not_visible"});continue;}
    const fieldsChanged=fields.filter(field=>previous[field]!==current[field]);
    if(fieldsChanged.length)changes.push({id,kind:"updated",fields:fieldsChanged.map(key=>({key,before:previous[key],after:current[key]}))});
  }
  return {kind:"compared",before:before.total,after:after.total,delta:after.total-before.total,
    beforeListed:before.orders.length,afterListed:after.orders.length,complete:before.complete&&after.complete,changes};
}

export function compareShiftHandoff(baseline,current){
  if(baseline.date!==current.date)return {kind:"date"};
  if(baseline.capturedAt>=current.capturedAt)return {kind:"time"};
  return {kind:"compared",earlierAt:baseline.capturedAt,currentAt:current.capturedAt,
    groups:handoffGroups.map(({key,title,fields})=>({key,title,...compareGroup(baseline.groups[key],current.groups[key],fields)}))};
}

export const handoffChangeLabels={added:"新增待辦",removed:"已離開待辦",updated:"仍在待辦，內容不同",
  visible_now:"這次可見，先前是否在清單待確認",not_visible:"這次未見，是否離開待確認"};
export const handoffFieldLabels={pickupSlot:"預約時段",dueAt:"追蹤起點",revision:"延誤版本",readyAt:"預計備妥時間",
  recordedAt:"通知時間",method:"付款方式",environment:"金流環境",state:"付款狀態",
  attemptId:"付款嘗試",startedAt:"付款開始時間",followUpAt:"下次追蹤時間",createdAt:"成立時間"};
