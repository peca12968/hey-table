import {test,expect} from "@playwright/test";
import {execFileSync,spawn} from "node:child_process";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {once} from "node:events";

const modulePath=fileURLToPath(new URL("../modules/stockroom-reservations/",import.meta.url));
const python=process.env.QA_STOCKROOM_PYTHON??"python";
let directory,service,origin;

test.beforeAll(async()=>{
  directory=await mkdtemp(join(tmpdir(),"stockroom-workbench-"));
  const database=join(directory,"stockroom.sqlite");
  service=spawn(python,
    ["-m","uvicorn","stockroom.api:app","--host","127.0.0.1","--port","0"],
    {cwd:modulePath,env:{...process.env,STOCKROOM_DB:database,STOCKROOM_TTL_SECONDS:"5"},
      stdio:["ignore","ignore","pipe"],windowsHide:true});
  origin=await new Promise((resolve,reject)=>{
    let logs="";
    function failed(code){finish(new Error("Stockroom stopped during startup ("+code+")\n"+logs));}
    function data(chunk){
      logs=(logs+chunk).slice(-3000);
      const listener=logs.match(/http:\/\/127\.0\.0\.1:\d+/);
      if(listener)finish(null,listener[0]);
    }
    function finish(error,address){
      clearTimeout(timer);
      service.off("exit",failed);
      service.off("error",finish);
      service.stderr.off("data",data);
      if(error)reject(error);
      else resolve(address);
    }
    const timer=setTimeout(()=>finish(new Error("Stockroom startup timed out\n"+logs)),10000);
    service.once("error",finish);
    service.once("exit",failed);
    service.stderr.on("data",data);
  });
  execFileSync(python,["-c",`import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("INSERT INTO products VALUES ('WRAP-01', 2, 2)")
`,database],{windowsHide:true});
});

test.afterAll(async()=>{
  if(service?.pid&&service.exitCode===null&&service.signalCode===null){
    const stopped=once(service,"exit");
    service.kill();
    await stopped;
  }
  if(directory)await rm(directory,{recursive:true,force:true,maxRetries:4});
});

test("quarantine workbench refreshes a stale batch and recovers the original receipt after a lost reply",async({page,request})=>{
  const path="/return-inspections/dock",endpoint=path+"/dispositions";
  const post=(path,key,data)=>request.post(origin+path,{headers:{"Idempotency-Key":key},data});
  const boxes=[];
  for(const reservation of ["east","west"]){
    expect((await post("/reservations",reservation,{sku:"KIT-01",quantity:2})).status()).toBe(201);
    expect((await post("/reservations/"+reservation+"/fulfillments","box-"+reservation,{quantity:2})).status()).toBe(201);
    boxes.push({reservation_id:reservation,shipment_id:"box-"+reservation,sellable:0,quarantined:2});
  }
  expect((await post("/return-inspections","dock",{boxes})).status()).toBe(201);
  const stock=async()=>((await (await request.get(origin+"/inventory")).json())[0].available);
  expect(await stock()).toBe(16);
  await page.setViewportSize({width:360,height:780});
  const front=await page.goto(origin+"/workbench/quarantine");
  expect(front.status()).toBe(200);
  expect(front.headers()["cache-control"]).toBe("no-store");
  const script=await request.get(origin+"/workbench/assets/quarantine.mjs");
  expect(script.headers()["content-type"]).toMatch(/^text\/javascript\b/);
  await expect(page.getByRole("heading",{name:"隔離品複驗"})).toBeVisible();
  await page.getByLabel("驗收批號",{exact:true}).fill("dock");
  await page.getByRole("button",{name:"查詢隔離品"}).click();
  await expect(page.getByText("dock · 尚待處理 4 件")).toBeVisible();
  const east=page.getByRole("group",{name:"east 單／box-east 箱"}),west=page.getByRole("group",{name:"west 單／box-west 箱"});
  async function enterDecisions(){
    await east.getByLabel("回庫件數").fill("1");
    await east.getByLabel("複驗原因").fill("重新檢查後合格");
    await west.getByLabel("報廢件數").fill("1");
    await west.getByLabel("複驗原因").fill("包裝破損");
    await page.getByRole("button",{name:"核對複驗內容"}).click();
  }
  await enterDecisions();
  const review=page.getByRole("region",{name:"確認複驗內容"});
  await expect(review).toContainText("box-east 箱 · 回庫 1 件");
  await expect(review).toContainText("box-west 箱 · 回庫 0 件 · 報廢 1 件");
  expect(await stock()).toBe(16);
  expect((await post(endpoint,"other-operator",{boxes:[{reservation_id:"west",shipment_id:"box-west",
    restock:0,discard:1,expected_remaining:2,reason:"Concurrent review"}]})).status()).toBe(201);
  await review.getByRole("button",{name:"確認登記"}).click();
  await expect(page.getByRole("alert")).toHaveText("隔離餘額有變，整批未登記。請重新核對。");
  await expect(page.getByText("dock · 尚待處理 3 件")).toBeVisible();
  expect(await stock()).toBe(16);
  await expect(review).toBeHidden();

  await enterDecisions();
  let committed,operation,posts=0;
  await page.route(url=>url.pathname===endpoint,async route=>{
    if(route.request().method()!=="POST")return route.continue();
    posts++;
    operation=route.request().headers()["idempotency-key"];
    const sent=route.request().postDataJSON();
    expect(sent.boxes.map(box=>box.expected_remaining)).toEqual([2,1]);
    const response=await route.fetch();
    expect(response.status()).toBe(201);
    committed=await response.json();
    return route.abort("connectionreset");
  });
  await review.getByRole("button",{name:"確認登記"}).click();
  await expect(page.getByRole("alert")).toContainText("尚未收到複驗結果");
  await page.reload();
  await expect(review).toContainText(operation);
  await expect(page.getByLabel("驗收批號",{exact:true})).toBeDisabled();
  await review.getByRole("button",{name:"重試原複驗單"}).click();
  const receipt=page.getByRole("region",{name:"複驗收據"});
  await expect(receipt).toContainText(operation);
  await expect(receipt).toContainText("重新檢查後合格");
  await expect(receipt).toContainText("包裝破損");
  await expect(page.getByRole("status")).toHaveText("已取回原複驗收據。");
  await expect(page.getByText("dock · 尚待處理 1 件")).toBeVisible();
  expect(posts).toBe(1);
  expect(await stock()).toBe(17);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(360);
  const [file]=await Promise.all([page.waitForEvent("download"),receipt.getByRole("button",{name:"下載複驗收據 JSON"}).click()]);
  expect(file.suggestedFilename()).toBe("dock-"+operation+".json");
  expect(JSON.parse(await readFile(await file.path(),"utf8"))).toEqual(committed);
  await page.reload();
  await page.getByLabel("收據驗收批號").fill("dock");
  await page.getByLabel("複驗單號").fill(operation);
  await page.getByRole("button",{name:"查詢收據"}).click();
  await expect(receipt).toContainText(operation);
});

test("replacement workbench refreshes shortages and retries the original batch after a lost reply",async({page,request})=>{
  const original="expired-checkout",root="/reservation-batches/"+original,endpoint=root+"/replacement";
  const post=(path,key,data)=>request.post(origin+path,{headers:{"Idempotency-Key":key},data});
  const inventory=async()=>(await (await request.get(origin+"/inventory")).json());
  const batch=await post("/reservation-batches",original,{items:[{sku:"KIT-01",quantity:2},{sku:"WRAP-01",quantity:2}]});
  expect(batch.status()).toBe(201);
  await page.setViewportSize({width:360,height:780});
  const response=await page.goto(origin+"/workbench/replacement?batch="+original);
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toBe("no-store");
  await expect(page.getByRole("heading",{name:"到期訂單重新保留"})).toBeVisible();
  const preview=page.getByRole("region",{name:"庫存與到期餘量"});
  const confirm=page.getByRole("region",{name:"確認重新保留"});
  const receipt=page.getByRole("region",{name:"重新保留收據"});
  await expect(preview).toContainText("原批次仍有有效保留");
  await expect(confirm).toBeHidden();

  await expect.poll(async()=>{
    const response=await request.get(origin+endpoint+"-preview");
    return (await response.json()).status;
  },{timeout:10_000}).toBe("ready");
  await page.getByRole("button",{name:"查詢批次"}).click();
  await expect(confirm).toContainText("接續 4 件到期餘量");
  expect((await request.get(origin+endpoint)).status()).toBe(404);

  const competitor=await post("/reservations","second-cart",{sku:"WRAP-01",quantity:2});
  expect(competitor.status()).toBe(201);
  const deadline=(await competitor.json()).expires_at_ms;
  expect((await post("/reservations/second-cart/renewals","hold-open",{expected_expires_at_ms:deadline,extend_seconds:60})).status()).toBe(201);
  const occupied=await inventory();
  await confirm.getByRole("button",{name:"整批重新保留"}).click();
  await expect(page.getByRole("alert")).toHaveText("整批未建立，請按最新結果核對。");
  await expect(preview).toContainText("WRAP-01 · 到期餘量 2 件 · 可用 0 件 · 缺 2 件");
  await expect(confirm).toBeHidden();
  expect(await inventory()).toEqual(occupied);
  expect((await request.get(origin+endpoint)).status()).toBe(404);

  expect((await request.delete(origin+"/reservations/second-cart")).status()).toBe(200);
  await page.getByRole("button",{name:"查詢批次"}).click();
  await expect(confirm).toBeVisible();
  const before=await inventory(),operations=[];
  let committed;
  await page.route(url=>url.pathname===endpoint,async route=>{
    if(route.request().method()!=="POST")return route.continue();
    operations.push(route.request().headers()["idempotency-key"]);
    const reply=await route.fetch();
    if(operations.length===1){
      expect(reply.status()).toBe(201);
      committed=await reply.json();
      await route.abort("connectionreset");
    }else{
      expect(reply.status()).toBe(200);
      expect(await reply.json()).toEqual(committed);
      await route.fulfill({response:reply});
    }
  });
  await confirm.getByRole("button",{name:"整批重新保留"}).click();
  await expect(page.getByRole("alert")).toContainText("尚未確認重新保留結果");
  await page.reload();
  await expect(confirm).toContainText(operations[0]);
  await expect(page.getByLabel("原批號")).toBeDisabled();
  await confirm.getByRole("button",{name:"重試原重新保留請求"}).click();
  await expect(receipt).toContainText(committed.batch_id);
  await expect(receipt).toContainText("WRAP-01 · 新保留 2 件");
  await expect(page.getByRole("status")).toHaveText("已確認原請求並取回收據。");
  expect(operations).toEqual([operations[0],operations[0]]);
  expect((await inventory()).map(product=>product.available)).toEqual(before.map(product=>product.available-2));
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(360);
  const [file]=await Promise.all([page.waitForEvent("download"),receipt.getByRole("button",{name:"下載收據 JSON"}).click()]);
  expect(file.suggestedFilename()).toBe(original+"-replacement.json");
  expect(JSON.parse(await readFile(await file.path(),"utf8"))).toEqual(committed);
  await page.reload();
  await expect(receipt).toContainText(committed.batch_id);
  expect(operations).toHaveLength(2);
});

test("dispatch workbench rechecks the entire truck, then recovers the committed batch after a lost reply",async({page,request})=>{
  const endpoint="/dispatch-batches",batch="packed-van";
  const post=(path,key,data)=>request.post(origin+path,{headers:{"Idempotency-Key":key},data});
  for(const [reservation,quantity] of [["north",4],["south",2]]){
    const reply=await post("/reservations",reservation,{sku:"KIT-01",quantity});
    expect(reply.status()).toBe(201);
    const deadline=(await reply.json()).expires_at_ms;
    expect((await post("/reservations/"+reservation+"/renewals","loading",{
      expected_expires_at_ms:deadline,extend_seconds:600,
    })).status()).toBe(201);
  }
  const inventory=async()=>(await (await request.get(origin+"/inventory")).json()).find(row=>row.sku==="KIT-01");
  const lookup=()=>request.get(origin+endpoint+"/"+batch);
  await page.setViewportSize({width:360,height:780});
  expect((await page.goto(origin+"/workbench/dispatch")).status()).toBe(200);
  await page.getByLabel("交運批號").fill(batch);
  for(const [index,[reservation,box,count]] of [["north","A",2],["north","B",3],["south","A",2]].entries()){
    if(index)await page.getByRole("button",{name:"新增箱件"}).click();
    const row=page.getByRole("group",{name:"箱件 "+(index+1),exact:true});
    await row.getByLabel("保留單號").fill(reservation);
    await row.getByLabel("箱號").fill(box);
    await row.getByLabel("件數").fill(String(count));
  }
  const review=page.getByRole("region",{name:"核對交運"});
  const receipt=page.getByRole("region",{name:"交運收據",exact:true});
  const preview=page.getByRole("button",{name:"預覽交運"});
  const confirm=review.getByRole("button",{name:"確認整車交運"});
  await preview.click();
  await expect(review).toContainText("north/B · KIT-01 · 3 件 · 保留量 2 · 缺 1 件");
  await expect(confirm).toBeHidden();
  expect((await lookup()).status()).toBe(404);

  await page.getByRole("group",{name:"箱件 2",exact:true}).getByLabel("件數").fill("1");
  await expect(review).toBeHidden();
  await preview.click();
  await expect(confirm).toBeVisible();
  expect((await post(endpoint,"earlier-truck",{boxes:[{reservation_id:"south",shipment_id:"previous",quantity:1}]})).status()).toBe(201);
  const before=await inventory();
  await confirm.click();
  await expect(page.getByRole("alert")).toContainText("未登記這份箱單");
  await expect(review).toContainText("south/A · KIT-01 · 2 件 · 保留量 1 · 缺 1 件");
  expect(await inventory()).toEqual(before);
  expect((await lookup()).status()).toBe(404);
  expect((await request.get(origin+"/reservations/north/fulfillments/A")).status()).toBe(404);

  await page.getByRole("group",{name:"箱件 3",exact:true}).getByLabel("件數").fill("1");
  await preview.click();
  let attempts=0,writes=0,committed;
  await page.route(url=>url.pathname===endpoint,async route=>{
    expect(route.request().headers()["idempotency-key"]).toBe(batch);
    if(++attempts===1)return route.abort("connectionreset");
    writes++;
    const response=await route.fetch();
    expect(response.status()).toBe(201);
    committed=await response.json();
    await route.abort("connectionreset");
  });
  await confirm.click();
  await expect(page.getByRole("alert")).toContainText("尚未確認交運結果");
  expect((await lookup()).status()).toBe(404);
  await page.reload();
  await expect(page.getByLabel("交運批號")).toBeDisabled();
  await review.getByRole("button",{name:"重試原交運批次"}).click();
  await expect(page.getByRole("alert")).toContainText("尚未確認交運結果");
  await page.reload();
  await expect(page.getByLabel("交運批號")).toBeDisabled();
  await review.getByRole("button",{name:"重試原交運批次"}).click();
  await expect(receipt).toContainText("south/A · 已交運 1 件");
  await expect(page.getByRole("status")).toHaveText("已確認原交運批次。");
  expect(attempts).toBe(2);
  expect(writes).toBe(1);
  expect((await inventory()).capacity).toBe(before.capacity-4);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(360);
  const [file]=await Promise.all([page.waitForEvent("download"),receipt.getByRole("button",{name:"下載交運收據 JSON"}).click()]);
  expect(file.suggestedFilename()).toBe(batch+"-dispatch.json");
  expect(JSON.parse(await readFile(await file.path(),"utf8"))).toEqual(committed);
  await page.reload();
  await page.getByLabel("收據批號").fill(batch);
  await page.getByRole("button",{name:"取回交運收據"}).click();
  await expect(receipt).toContainText(batch);
  expect(writes).toBe(1);
});

test("the workbench imports a real scan export, enforces its window and shares one receipt with the CLI",async({page,request})=>{
  const cli=fileURLToPath(new URL("../modules/dispatch-window/execute.py",import.meta.url));
  const endpoint="/dispatch-batches",now=Date.now();
  const plan={start_ms:now-120_000,cutoff_ms:now+600_000,ship_units:3,scheduled:[]};
  const codes=[];
  for(const [id,opens,closes] of [["import-late",-90_000,-60_000],["import-ready",-30_000,120_000],["import-wait",300_000,480_000]]){
    const created=await request.post(origin+"/reservations",{headers:{"Idempotency-Key":id},data:{sku:"KIT-01",quantity:1}});
    expect(created.status()).toBe(201);
    const original=(await created.json()).expires_at_ms;
    const renewed=await request.post(origin+"/reservations/"+id+"/renewals",{headers:{"Idempotency-Key":"loading"},
      data:{expected_expires_at_ms:original,extend_seconds:600}});
    expect(renewed.status()).toBe(201);
    plan.scheduled.push({reservation_id:id,units:1,pack_start_ms:now+opens-1000,dispatch_ms:now+opens,deadline_ms:now+closes,
      dispatch:{boxes:[{reservation_id:id,shipment_id:"A",quantity:1}]}});
    codes.push("DW1/"+id+"/A/1");
  }
  const planPath=join(directory,"planned.json"),scanPath=join(directory,"packed.txt");
  await writeFile(planPath,JSON.stringify(plan));
  await writeFile(scanPath,codes.join("\n"));
  const exported=execFileSync(python,["-B",cli,planPath,"--scan-log",scanPath,"--export-workbench"],{windowsHide:true});
  const manifest=JSON.parse(exported);
  const target=manifest.jobs.find(job=>job.reservation_id==="import-ready");
  await page.setViewportSize({width:360,height:780});
  await page.goto(origin+"/workbench/dispatch");
  const file=page.getByLabel("掃碼核對檔");
  const upload=buffer=>file.setInputFiles({name:"ready-load.json",mimeType:"application/json",buffer});
  const invalid=structuredClone(manifest);
  invalid.load_check.verified_units++;
  await upload(Buffer.from(JSON.stringify(invalid)));
  await expect(page.getByRole("alert")).toContainText("無法匯入");
  await expect(page.getByLabel("排程訂單")).toBeHidden();
  await upload(exported);
  const options=page.getByLabel("排程訂單");
  const preview=page.getByRole("button",{name:"預覽交運"});
  const review=page.getByRole("region",{name:"核對交運"});
  const confirm=page.getByRole("button",{name:"確認整車交運"});
  const receipt=page.getByRole("region",{name:"交運收據",exact:true});
  async function choose(id){
    await options.selectOption({label:id+" · 1 箱"});
    await page.getByRole("button",{name:"載入選定箱單"}).click();
  }
  for(const [id,text] of [["import-wait","尚未到交運時間"],["import-late","交運已截止"]]){
    await choose(id);
    await preview.click();
    await expect(review).toContainText(text);
    await expect(confirm).toBeHidden();
  }
  await choose("import-ready");
  await expect(page.getByLabel("交運批號")).toHaveValue(target.batch_id);
  await expect(page.getByLabel("交運批號")).toBeDisabled();
  await expect(page.getByLabel("件數")).toBeDisabled();
  await preview.click();
  await expect(review).toContainText("目前在交運時窗內");
  let attempts=0;
  await page.route(url=>url.pathname===endpoint,async route=>{
    expect(route.request().headers()["idempotency-key"]).toBe(target.batch_id);
    expect(route.request().postDataJSON()).toEqual({boxes:target.boxes,window:target.window});
    if(++attempts===1)return route.abort("connectionreset");
    const response=await route.fetch();
    expect(response.status()).toBe(201);
    await route.fulfill({response});
  });
  await confirm.click();
  await expect(page.getByRole("alert")).toContainText("尚未確認交運結果");
  await page.reload();
  await expect(review).toContainText("交運時窗");
  await page.getByRole("button",{name:"重試原交運批次"}).click();
  await expect(receipt).toContainText(target.batch_id);
  await expect(receipt).toContainText("import-ready/A · 已交運 1 件");
  expect(attempts).toBe(2);

  await writeFile(scanPath,codes[1]+"\n");
  const result=JSON.parse(execFileSync(python,["-B",cli,planPath,"--scan-log",scanPath,"--reservation","import-ready",
    "--stockroom",origin,"--confirm"],{windowsHide:true}));
  expect(result.results[0].state).toBe("recovered");
  expect(result.results[0].receipt).toEqual(await (await request.get(origin+endpoint+"/"+target.batch_id)).json());
  await upload(exported);
  await choose("import-ready");
  await preview.click();
  await expect(page.getByRole("status")).toHaveText("已取回同一份掃碼箱單的原交運收據。");
  await expect(receipt).toContainText(target.batch_id);
  expect(attempts).toBe(2);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(360);
});

test("return workbench checks scanned labels, refreshes a stale batch and hands a recovered receipt to quarantine",async({page,request})=>{
  execFileSync(python,["-c",`import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("INSERT INTO products VALUES ('RTN-01', 8, 8)")
`,join(directory,"stockroom.sqlite")],{windowsHide:true});
  const endpoint="/return-inspections",batch="scanned-dock";
  const post=(path,key,data)=>request.post(origin+path,{headers:{"Idempotency-Key":key},data});
  for(const [order,quantity] of [["rtn-a",2],["rtn-b",3],["rtn-c",2]]){
    expect((await post("/reservations",order,{sku:"RTN-01",quantity})).status()).toBe(201);
    expect((await post("/reservations/"+order+"/fulfillments","box",{quantity})).status()).toBe(201);
  }
  const stock=async()=>((await (await request.get(origin+"/inventory")).json()).find(row=>row.sku==="RTN-01").available);
  expect(await stock()).toBe(1);

  await page.setViewportSize({width:360,height:780});
  const front=await page.goto(origin+"/workbench/returns");
  expect(front.headers()["cache-control"]).toBe("no-store");
  const batchInput=page.getByLabel("驗收批號",{exact:true});
  await batchInput.fill(batch);
  const first=page.getByRole("group",{name:"箱件 1"}),second=page.getByRole("group",{name:"箱件 2"});
  const preview=page.getByRole("button",{name:"預覽退貨驗收"});
  const confirm=page.getByRole("button",{name:"確認整批驗收"});
  await first.getByLabel("原出貨條碼").fill("DW1/rtn-a/box/3");
  await first.getByLabel("原出貨條碼").press("Enter");
  await expect(first.getByLabel("合格件數")).toBeFocused();
  await first.getByLabel("合格件數").fill("1");
  await first.getByLabel("隔離件數").fill("1");
  await page.getByRole("button",{name:"新增箱件"}).click();
  await second.getByLabel("原出貨條碼").fill("DW1/rtn-a/box/2");
  await second.getByLabel("合格件數").fill("1");
  await preview.click();
  await expect(page.getByRole("alert")).toContainText("已掃描");
  await second.getByLabel("原出貨條碼").fill("DW1/rtn-b/box/3");
  await preview.click();
  await expect(page.getByText("條碼標示 3 件，原出貨紀錄為 2 件",{exact:false})).toBeVisible();
  await expect(confirm).toBeDisabled();
  await first.getByLabel("原出貨條碼").fill("DW1/rtn-a/box/2");
  await preview.click();
  await expect(confirm).toBeEnabled();
  expect(await stock()).toBe(1);

  expect((await post(endpoint,"other-dock",{boxes:[
    {reservation_id:"rtn-b",shipment_id:"box",sellable:0,quarantined:3},
  ]})).status()).toBe(201);
  await confirm.click();
  await expect(page.getByRole("alert")).toContainText("整批未登記");
  await expect(page.getByText("本次件數超過尚可驗收件數",{exact:false})).toBeVisible();
  expect((await request.get(origin+endpoint+"/"+batch)).status()).toBe(404);
  expect(await stock()).toBe(1);
  expect((await (await request.get(origin+"/reservations/rtn-a/fulfillments/box")).json()).returnable).toBe(2);

  await second.getByLabel("原出貨條碼").fill("DW1/rtn-c/box/2");
  await preview.click();
  await expect(confirm).toBeEnabled();
  let sends=0;
  await page.route(origin+endpoint,async route=>{
    sends++;
    expect((await route.fetch()).status()).toBe(201);
    await route.abort("failed");
  });
  await confirm.click();
  await expect(page.getByRole("alert")).toContainText("尚未收到驗收結果");
  await page.reload();
  await expect(batchInput).toHaveValue(batch);
  await expect(batchInput).toBeDisabled();
  await page.getByRole("button",{name:"重試原驗收批次"}).click();
  await expect(page.getByRole("status")).toHaveText("已取回原驗收收據。");
  await expect(batchInput).toBeEnabled();
  expect(sends).toBe(1);
  expect(await stock()).toBe(3);
  await page.getByRole("button",{name:"取回驗收收據"}).click();
  await expect(page.getByRole("heading",{name:"退貨驗收收據"})).toBeVisible();
  const downloadPromise=page.waitForEvent("download");
  await page.getByRole("button",{name:"下載驗收收據 JSON"}).click();
  const download=await downloadPromise;
  expect(download.suggestedFilename()).toBe(batch+".json");
  const saved=JSON.parse(await readFile(await download.path(),"utf8"));
  expect(saved).toEqual({batch_id:batch,boxes:[
    {reservation_id:"rtn-a",shipment_id:"box",sellable:1,quarantined:1,returnable_after:0},
    {reservation_id:"rtn-c",shipment_id:"box",sellable:1,quarantined:0,returnable_after:1},
  ]});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(360);
  await page.getByRole("link",{name:"開啟隔離品複驗"}).click();
  await expect(page.getByText(batch+" · 尚待處理 1 件")).toBeVisible();
});

test("the mobile stock count workbench recounts a changed SKU and recovers a committed batch after reload",async({page,request})=>{
  execFileSync(python,["-c",`import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.executemany("INSERT INTO products VALUES (?,6,6)", [("SCAN-01",),("SCAN-02",)])
`,join(directory,"stockroom.sqlite")],{windowsHide:true});
  const stock="/stock-count-batches",batch="aisle-count";
  const post=(path,key,data)=>request.post(origin+path,{headers:{"Idempotency-Key":key},data});
  const bases=async()=> (await (await request.post(origin+"/stock-count-basis",{data:{skus:["SCAN-01","SCAN-02"]}})).json()).products;
  const hold=await post("/reservations","count-hold",{sku:"SCAN-02",quantity:2});
  expect(hold.status()).toBe(201);
  expect((await post("/reservations/count-hold/renewals","count-hold-extend",{
    expected_expires_at_ms:(await hold.json()).expires_at_ms,extend_seconds:120,
  })).status()).toBe(201);
  await page.setViewportSize({width:360,height:780});
  const front=await page.goto(origin+"/workbench/stock-count");
  expect(front.headers()["cache-control"]).toBe("no-store");
  await page.getByRole("textbox",{name:"商品 SKU（每行一個）"}).fill("SCAN-02\nSCAN-01");
  await page.getByRole("button",{name:"擷取庫存基準"}).click();
  const first=page.getByRole("group",{name:"SCAN-01"}),second=page.getByRole("group",{name:"SCAN-02"});
  await expect(second).toContainText("已保留 2 件");
  await page.getByLabel("盤點批號",{exact:true}).fill(batch);
  await page.getByLabel("盤點場次").fill("早班");
  await page.getByLabel("盤點理由").fill("現場複點");
  await first.getByLabel("實點件數").fill("4");
  await second.getByLabel("實點件數").fill("1");
  const preview=page.getByRole("button",{name:"預覽盤點差異"});
  const confirm=page.getByRole("button",{name:"確認整批入帳"});
  await preview.click();
  await expect(page.getByText(/低於保留量 2 件/)).toBeVisible();
  await expect(confirm).toBeDisabled();
  await second.getByLabel("實點件數").fill("3");
  await preview.click();
  await expect(confirm).toBeEnabled();
  const initial=await bases();
  const competitor=await post("/inventory/SCAN-02/count-adjustments","shared-count",{
    expected_revision:initial[1].revision,counted:5,count_session:"另一位人員",reason:"盤點校正",
  });
  expect(competitor.status()).toBe(201);
  await confirm.click();
  await expect(page.getByRole("alert")).toHaveText("整批未入帳，基準已更新。請複點 SCAN-02。");
  await expect(first.getByLabel("實點件數")).toHaveValue("4");
  await expect(second.getByLabel("實點件數")).toHaveValue("");
  expect((await bases()).map(row=>row.capacity)).toEqual([6,5]);
  expect((await request.get(origin+stock+"/"+batch)).status()).toBe(404);
  await second.getByLabel("實點件數").fill("3");
  await preview.click();
  await expect(confirm).toBeEnabled();
  let writes=0;
  await page.route(url=>url.pathname===stock,async route=>{
    writes++;
    expect((await route.fetch()).status()).toBe(201);
    await route.abort("connectionreset");
  });
  await confirm.click();
  await expect(page.getByRole("alert")).toContainText("尚未收到盤點結果");
  await page.reload();
  await expect(page.getByRole("heading",{name:"待確認盤點批次 "+batch})).toBeVisible();
  await page.getByRole("button",{name:"查詢或重試原盤點批次"}).click();
  await expect(page.getByRole("status")).toHaveText("已取回原盤點收據。");
  expect(writes).toBe(1);
  expect((await bases()).map(row=>[row.capacity,row.available])).toEqual([[4,4],[3,1]]);
  const file=page.waitForEvent("download");
  await page.getByRole("button",{name:"下載盤點收據 JSON"}).click();
  const exported=JSON.parse(await readFile(await (await file).path(),"utf8"));
  const authoritative=await (await request.get(origin+stock+"/"+batch)).json();
  expect(exported).toEqual(authoritative);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(360);
});

test("the mobile quarantine queue can page past a finished batch and open the remaining work",async({page,request})=>{
  execFileSync(python,["-c",`import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("INSERT INTO products VALUES ('QUEUE-01', 6, 6)")
`,join(directory,"stockroom.sqlite")],{windowsHide:true});
  const post=(path,key,data)=>request.post(origin+path,{headers:{"Idempotency-Key":key},data});
  for(const [order,batch,quantity] of [["queue-east","east-dock",2],["queue-west","west-dock",3]]){
    expect((await post("/reservations",order,{sku:"QUEUE-01",quantity})).status()).toBe(201);
    expect((await post("/reservations/"+order+"/fulfillments","box",{quantity})).status()).toBe(201);
    expect((await post("/return-inspections",batch,{boxes:[
      {reservation_id:order,shipment_id:"box",sellable:0,quarantined:quantity},
    ]})).status()).toBe(201);
  }
  await page.route(url=>url.pathname==="/quarantine-queue",async route=>{
    const url=new URL(route.request().url());
    url.searchParams.set("limit","1");
    await route.fulfill({response:await route.fetch({url:url.href})});
  });
  await page.setViewportSize({width:360,height:780});
  await page.goto(origin+"/workbench/returns");
  await page.getByRole("link",{name:"查看待複驗清單"}).click();
  const summary=page.getByRole("status");
  await expect(summary).toContainText("批、");
  await page.getByRole("textbox",{name:"商品 SKU"}).fill("QUEUE-01");
  await page.getByRole("button",{name:"更新清單"}).click();
  await expect(summary).toHaveText("QUEUE-01 · 2 批、2 箱、5 件");
  await expect(page.getByRole("link",{name:"east-dock"})).toBeVisible();
  const next=page.getByRole("button",{name:"下一頁"});
  await expect(next).toBeEnabled();

  expect((await post("/return-inspections/east-dock/dispositions","cleared",{boxes:[
    {reservation_id:"queue-east",shipment_id:"box",restock:1,discard:1,expected_remaining:2,reason:"人工複驗"},
  ]})).status()).toBe(201);
  await next.click();
  await expect(summary).toHaveText("QUEUE-01 · 1 批、1 箱、3 件");
  await expect(page.getByRole("link",{name:"east-dock"})).toHaveCount(0);
  const downloadPromise=page.waitForEvent("download");
  await page.getByRole("button",{name:"下載本頁 JSON"}).click();
  const download=await downloadPromise;
  const snapshot=JSON.parse(await readFile(await download.path(),"utf8"));
  expect(snapshot.sku).toBe("QUEUE-01");
  expect(snapshot.summary).toEqual({batches:1,boxes:1,units:3});
  expect(snapshot.batches).toEqual([{batch_id:"west-dock",pending_boxes:1,pending_units:3,received_at_ms:expect.any(Number)}]);
  expect(snapshot.next).toBeNull();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(360);
  await page.getByRole("link",{name:"west-dock"}).click();
  await expect(page.getByText("west-dock · 尚待處理 3 件")).toBeVisible();
});

test("the mobile return history joins original inspection and disposition pages, with a shareable box filter",async({page,request})=>{
  execFileSync(python,["-c",`import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("INSERT INTO products VALUES ('HISTORY-01', 5, 5)")
`,join(directory,"stockroom.sqlite")],{windowsHide:true});
  const post=(path,key,data)=>request.post(origin+path,{headers:{"Idempotency-Key":key},data});
  const batch="history-dock",root="/return-inspections/"+batch;
  const orders=["history-east","history-west"];
  for(const order of orders){
    expect((await post("/reservations",order,{sku:"HISTORY-01",quantity:2})).status()).toBe(201);
    expect((await post("/reservations/"+order+"/fulfillments","box",{quantity:2})).status()).toBe(201);
  }
  expect((await post("/return-inspections",batch,{boxes:orders.map(order=>({
    reservation_id:order,shipment_id:"box",sellable:0,quarantined:2,
  }))})).status()).toBe(201);
  const decision=(order,restock,discard,expected_remaining,reason)=>({
    reservation_id:order,shipment_id:"box",restock,discard,expected_remaining,reason,
  });
  expect((await post(root+"/dispositions","first-review",{boxes:[
    decision(orders[0],0,1,2,"外箱受損"),decision(orders[1],0,1,2,"商品破損"),
  ]})).status()).toBe(201);
  expect((await post(root+"/dispositions","second-review",{boxes:[
    decision(orders[0],1,0,1,"重新封裝"),
  ]})).status()).toBe(201);
  await page.route(url=>url.pathname===root+"/history",async route=>{
    const url=new URL(route.request().url());
    url.searchParams.set("limit","1");
    await route.fulfill({response:await route.fetch({url:url.href})});
  });
  await page.setViewportSize({width:360,height:780});
  await page.goto(origin+"/workbench/returns");
  await page.getByRole("textbox",{name:"收據批號"}).fill(batch);
  await page.getByRole("button",{name:"取回驗收收據"}).click();
  await page.getByRole("link",{name:"查看這批的驗收歷程"}).click();
  await expect(page.getByRole("heading",{name:"退貨驗收歷程"})).toBeVisible();
  await expect(page.getByText(/全批合計 · .*複驗回庫 1 件，報廢 2 件，仍待複驗 1 件/)).toBeVisible();
  const events=page.getByRole("list",{name:"複驗單"});
  await expect(events).toContainText("second-review");
  await expect(events).toContainText("重新封裝");
  await page.getByRole("button",{name:"下一頁"}).click();
  await expect(events).toContainText("first-review");
  await expect(events).toContainText("外箱受損");
  await expect(events).toContainText("商品破損");
  const filter=page.getByRole("combobox",{name:"複驗箱件"});
  await filter.selectOption("history-west/box");
  await expect(events).not.toContainText("外箱受損");
  await expect(events).toContainText("商品破損");
  await page.reload();
  await expect(filter).toHaveValue("history-west/box");
  const downloadPromise=page.waitForEvent("download");
  await page.getByRole("button",{name:"下載本頁 JSON"}).click();
  const download=await downloadPromise;
  const snapshot=JSON.parse(await readFile(await download.path(),"utf8"));
  expect(snapshot.box_filter).toEqual({reservation_id:"history-west",shipment_id:"box"});
  expect(snapshot.boxes).toHaveLength(2);
  expect(snapshot.dispositions[0].boxes.map(box=>box.reason)).toEqual(["商品破損"]);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(360);
  await page.getByRole("link",{name:"開啟這批的隔離品複驗"}).click();
  await expect(page.getByText(batch+" · 尚待處理 1 件")).toBeVisible();
});

test("mobile stock count history filters, pages and opens both receipts from one snapshot",async({page,request})=>{
  const sku="COUNT-HISTORY-01";
  execFileSync(python,["-c",`import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("INSERT INTO products VALUES (?, 5, 5)", (sys.argv[2],))
`,join(directory,"stockroom.sqlite"),sku],{windowsHide:true});
  const date=new Date(Date.now()+28_800_000).toISOString().slice(0,10);
  const create=batch=>request.post(origin+"/stock-count-batches",{
    headers:{"Idempotency-Key":batch},data:{count_session:"晚班複點",reason:"核對盤點",items:[
      {sku,expected_revision:0,counted:5},
    ]},
  });
  const oldest="history-00-opening";
  expect((await create(oldest)).status()).toBe(201);
  for(let index=1;index<=25;index++)expect((await create("history-"+String(index).padStart(2,"0"))).status()).toBe(201);
  const reversed=await request.post(origin+"/stock-count-batches/"+oldest+"/reversal",{
    headers:{"Idempotency-Key":"history-correction"},data:{reason:"交班撤銷"},
  });
  expect(reversed.status()).toBe(201);
  const correction=(await reversed.json()).batch_id;
  await page.setViewportSize({width:360,height:780});
  await page.goto(origin+"/workbench/stock-count");
  await page.getByRole("link",{name:"查看盤點紀錄"}).click();
  await page.getByLabel("入帳日期（台灣）").fill(date);
  await page.getByLabel("商品 SKU").fill(sku);
  await page.getByRole("button",{name:"查詢盤點紀錄"}).click();
  await expect(page.getByRole("status")).toHaveText(date+" · "+sku+" · 27 批 · 沖回單 1 批 · 已沖回 1 批");
  await expect(page.getByRole("link",{name:"原盤點 "+oldest})).toBeVisible();
  const capture=page.waitForResponse(response=>new URL(response.url()).pathname==="/stock-count-batches"&&
    new URL(response.url()).searchParams.has("before_batch_id")&&response.ok());
  await page.getByRole("button",{name:"下一頁"}).click();
  const snapshot=await (await capture).json();
  await expect(page).toHaveURL(/before_batch_id=/);
  const pageUrl=page.url();
  const original=page.getByRole("listitem").filter({has:page.getByRole("link",{name:oldest,exact:true})});
  await expect(original).toContainText("盤點入帳 · 已沖回");
  expect(snapshot.batches).toHaveLength(2);
  const downloading=page.waitForEvent("download");
  await page.getByRole("button",{name:"下載本頁 JSON"}).click();
  const download=await downloading;
  expect(JSON.parse(await readFile(await download.path(),"utf8"))).toEqual(snapshot);
  await original.getByRole("link",{name:"沖回單 "+correction}).click();
  const receipt=page.getByRole("region",{name:"盤點收據",exact:true});
  await expect(receipt).toContainText(correction);
  await expect(receipt).toContainText(sku);
  await page.getByRole("link",{name:"查看盤點紀錄"}).click();
  await expect(page).toHaveURL(pageUrl);
  await original.getByRole("link",{name:oldest,exact:true}).click();
  await expect(receipt).toContainText(oldest);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(360);
});

test("mobile stock count reversal refreshes changed reservations and retries the original operation after reload",async({page,request})=>{
  const py = `import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.executemany("INSERT INTO products VALUES (?, ?, ?)", [("REV-KIT", 9, 9), ("REV-WRAP", 5, 5)])
`;
  execFileSync(python,["-c",py,join(directory,"stockroom.sqlite")],{windowsHide:true});
  const batch="reversal-original",endpoint="/stock-count-batches/"+batch+"/reversal";
  const posted=await request.post(origin+"/stock-count-batches",{
    headers:{"Idempotency-Key":batch},data:{count_session:"交班盤點",reason:"覆盤",items:[
      {sku:"REV-KIT",expected_revision:0,counted:10},{sku:"REV-WRAP",expected_revision:0,counted:8},
    ]},
  });
  expect(posted.status()).toBe(201);
  await page.setViewportSize({width:360,height:780});
  const source=origin+"/workbench/stock-count?batch="+batch;
  await page.goto(source);
  await page.getByRole("link",{name:"預覽或查詢沖回"}).click();
  const review=page.getByRole("region",{name:"核對沖回內容"});
  const confirm=review.getByRole("button",{name:"確認整批沖回"});
  await expect(review).toContainText("REV-WRAP · 目前 8 → 恢復 5 件 · 已保留 0 件 · 恢復後可用 5 件");
  await review.getByLabel("沖回原因").fill("盤點區域選錯");
  expect((await request.post(origin+"/reservations",{
    headers:{"Idempotency-Key":"reversal-new-hold"},data:{sku:"REV-WRAP",quantity:6},
  })).status()).toBe(201);
  await confirm.click();
  await expect(page.getByRole("alert")).toHaveText("這次操作未入帳，請核對最新資料。");
  await expect(review).toContainText("恢復後低於保留量");
  await expect(confirm).toBeDisabled();
  expect((await request.get(origin+endpoint)).status()).toBe(404);
  expect((await request.delete(origin+"/reservations/reversal-new-hold")).ok()).toBe(true);
  await page.getByRole("button",{name:"擷取沖回預覽"}).click();
  await expect(confirm).toBeEnabled();
  const writes=[],results=[];
  await page.route(origin+endpoint,async route=>{
    if(route.request().method()!=="POST")return route.continue();
    writes.push([route.request().headers()["idempotency-key"],route.request().postDataJSON()]);
    const response=await route.fetch();
    results.push([response.status(),await response.json()]);
    if(writes.length===1)return route.abort();
    await route.fulfill({response});
  });
  try{
    await confirm.click();
    await expect(page.getByRole("alert")).toContainText("尚未收到沖回結果");
    await page.reload();
    await expect(page.getByRole("region",{name:"待確認沖回"})).toContainText(batch);
    await page.getByRole("button",{name:"重試原沖回操作"}).click();
    await expect(page.getByRole("status")).toHaveText("已確認原沖回操作。");
    expect(writes).toEqual([writes[0],writes[0]]);
    expect(results).toEqual([[201,results[0][1]],[200,results[0][1]]]);
    const downloading=page.waitForEvent("download");
    await page.getByRole("button",{name:"下載沖回收據 JSON"}).click();
    const download=await downloading;
    expect(JSON.parse(await readFile(await download.path(),"utf8"))).toEqual(results[0][1]);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(360);
    await page.getByRole("link",{name:"返回庫存盤點"}).click();
    await expect(page).toHaveURL(source);
    await expect(page.getByRole("region",{name:"盤點收據",exact:true})).toContainText(batch);
  }finally{await page.unrouteAll({behavior:"wait"});}
});

test("mobile batch intake previews shortages, rolls back a competing hold and recovers a lost receipt",async({page,request})=>{
  const path="/reservation-batches",key="checkout-301";
  const rows=[{sku:"SALE-KIT",quantity:4},{sku:"SALE-WRAP",quantity:2}];
  execFileSync(python,["-c",`import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.executemany("INSERT INTO products VALUES (?,?,?)", [("SALE-KIT", 8, 8), ("SALE-WRAP", 3, 3)])
`,join(directory,"stockroom.sqlite")],{windowsHide:true});
  const stock=async()=>Object.fromEntries((await (await request.get(origin+"/inventory")).json()).map(row=>[row.sku,row.available]));
  const form=page.getByRole("group",{name:"保留批次"}),textarea=form.getByLabel("SKU 與件數");
  const preview=page.getByRole("region",{name:"庫存預覽"}),confirm=preview.getByRole("button",{name:"確認整批保留"});
  const previewButton=form.getByRole("button",{name:"核對可用庫存"});
  const recovery=page.getByRole("region",{name:"待確認的保留批次"}),retry=recovery.getByRole("button",{name:"重送原批次"});
  const receipt=page.getByRole("region",{name:"保留批次收據"});
  await page.setViewportSize({width:360,height:780});
  const frontend=await page.goto(origin+"/workbench/reservation-batch");
  expect(frontend.status()).toBe(200);
  expect(frontend.headers()["content-security-policy"]).toContain("default-src 'self'");
  await form.getByLabel("訂單批號").fill(key);
  await textarea.fill("SALE-WRAP\t2\nUNKNOWN,1\nSALE-KIT,4");
  await previewButton.click();
  await expect(preview).toContainText("UNKNOWN · 申請 1 件 · 找不到 SKU");
  await expect(confirm).toBeDisabled();
  await textarea.fill("SALE-KIT,4\nSALE-WRAP,2");
  await expect(preview).toBeHidden();
  await previewButton.click();
  await expect(confirm).toBeEnabled();
  expect((await request.get(origin+path+"/"+key)).status()).toBe(404);
  expect(await stock()).toMatchObject({"SALE-KIT":8,"SALE-WRAP":3});
  const competing=await request.post(origin+"/reservations",{headers:{"Idempotency-Key":"competing-cart"},
    data:{sku:"SALE-WRAP",quantity:2}});
  expect(competing.status()).toBe(201);
  await confirm.click();
  await expect(page.getByRole("alert")).toHaveText("整批未保留。已擷取最新庫存，請重新核對。");
  await expect(preview).toContainText("SALE-WRAP · 申請 2 件 · 可用 1 件 · 缺 1 件");
  await expect(confirm).toBeDisabled();
  expect(await stock()).toMatchObject({"SALE-KIT":8,"SALE-WRAP":1});
  expect((await request.get(origin+path+"/"+key)).status()).toBe(404);
  expect((await request.delete(origin+"/reservations/competing-cart")).status()).toBe(200);
  await previewButton.click();
  await expect(confirm).toBeEnabled();
  let lost="commit",submitted=[],lookups=0,saved;
  await page.route(url=>url.pathname===path||url.pathname.startsWith(path+"/"),async route=>{
    const req=route.request(),pathname=new URL(req.url()).pathname;
    if(req.method()==="GET"&&pathname!==path+"/preview"){lookups++;return route.continue();}
    if(pathname!==path)return route.continue();
    submitted.push({key:req.headers()["idempotency-key"],items:req.postDataJSON().items});
    if(lost==="pass")return route.continue();
    if(lost==="commit"){
      const committed=await route.fetch();
      expect(committed.status()).toBe(201);
      saved=await committed.json();
    }
    return route.abort("connectionreset");
  });
  try{
    await confirm.click();
    await expect(page.getByRole("alert")).toContainText("尚未收到保留結果");
    await page.reload();
    await expect(recovery).toContainText(key);
    await expect(textarea).toBeDisabled();
    await expect(retry).toBeHidden();
    expect(submitted).toEqual([{key,items:rows}]);
    await recovery.getByRole("button",{name:"查回原批次"}).click();
    await expect(receipt).toContainText("SALE-KIT · 已保留 4 件 · 保留單號 "+saved.items[0].id);
    await expect(recovery).toBeHidden();
    expect([submitted.length,lookups]).toEqual([1,1]);
    const downloading=page.waitForEvent("download");
    await receipt.getByRole("button",{name:"下載收據 JSON"}).click();
    const file=await downloading;
    expect(file.suggestedFilename()).toBe(key+"-reservation.json");
    expect(JSON.parse(await readFile(await file.path(),"utf8"))).toEqual(saved);
    await expect(receipt.getByRole("link",{name:"前往交運工作台"})).toHaveAttribute("href","/workbench/dispatch");

    lost="before";
    await form.getByLabel("訂單批號").fill("checkout-302");
    await textarea.fill("SALE-KIT,1");
    await previewButton.click();
    await confirm.click();
    await expect(page.getByRole("alert")).toContainText("尚未收到保留結果");
    await page.reload();
    await recovery.getByRole("button",{name:"查回原批次"}).click();
    await expect(retry).toBeVisible();
    expect((await request.get(origin+path+"/checkout-302")).status()).toBe(404);
    lost="pass";
    await retry.click();
    await expect(receipt).toContainText("訂單批號 checkout-302");
    expect(submitted.slice(1)).toEqual(Array.from({length:2},()=>({key:"checkout-302",items:[{sku:"SALE-KIT",quantity:1}]})));
    expect(lookups).toBe(2);
    await expect(recovery).toBeHidden();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(360);
  }finally{
    await page.unrouteAll({behavior:"wait"});
    for(const id of [key,"checkout-302"])await request.delete(origin+path+"/"+id);
  }
});

test("mobile reservation receipt compares a downloaded shift snapshot and preserves verified results",async({page,request})=>{
  const key="receipt-status",batch=origin+"/reservation-batches/"+key;
  const database=join(directory,"stockroom.sqlite");
  execFileSync(python,["-c",`import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.executemany("INSERT INTO products VALUES (?,?,?)", [("STATUS-KIT", 8, 8), ("STATUS-WRAP", 3, 3)])
`,database],{windowsHide:true});
  const created=await request.post(origin+"/reservation-batches",{
    headers:{"Idempotency-Key":key},data:{items:[{sku:"STATUS-KIT",quantity:4},{sku:"STATUS-WRAP",quantity:2}]},
  });
  expect(created.status()).toBe(201);
  const original=await created.json();
  const [kit,wrap]=original.items.map(row=>row.id);
  const reservation=id=>origin+"/reservations/"+encodeURIComponent(id);
  for(const [index,id] of [kit,wrap].entries()){
    const renewal=await request.post(reservation(id)+"/renewals",{
      headers:{"Idempotency-Key":"status-renew-"+index},
      data:{expected_expires_at_ms:original.expires_at_ms,extend_seconds:120},
    });
    expect(renewal.status()).toBe(201);
  }
  const receipt=page.getByRole("region",{name:"保留批次收據"});
  const current=page.getByRole("region",{name:"批次現況"});
  const snapshot=current.getByRole("status");
  const refresh=current.getByRole("button",{name:"重新擷取現況"});
  const kitRow=current.getByRole("listitem").filter({hasText:"STATUS-KIT"});
  const wrapRow=current.getByRole("listitem").filter({hasText:"STATUS-WRAP"});
  const comparison=page.getByRole("region",{name:"比對交班快照"});
  const upload=comparison.getByLabel("匯入上一班的現況 JSON");
  const differences=comparison.getByRole("status");
  const importSnapshot=async data=>{
    await upload.setInputFiles({name:"shift-status.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(data))});
    await expect(upload).toBeEnabled();
  };
  const pageWrites=[];
  page.on("request",req=>{
    if(!["GET","HEAD"].includes(req.method()))pageWrites.push(req.method());
  });
  const receiptUrl=origin+"/workbench/reservation-batch?batch="+key;
  try{
    await page.setViewportSize({width:360,height:780});
    await page.goto(receiptUrl);
    await expect(receipt).toContainText("初始保留期限（台灣）");
    await expect(current).toBeHidden();
    await expect(comparison).toBeHidden();
    await receipt.getByRole("button",{name:"查閱批次現況"}).click();
    await expect(page).toHaveURL(receiptUrl+"&view=status");
    await expect(snapshot).toHaveText("保留 6 件 · 已出貨 0 件 · 已釋回 0 件");
    await expect(kitRow).toContainText("STATUS-KIT · 保留中");
    await expect(kitRow).toContainText("SKU 庫存可用 4 件 · 實體 8 件");
    const firstDownload=page.waitForEvent("download");
    await current.getByRole("button",{name:"下載現況 JSON"}).click();
    const baselineFile=await (await firstDownload).path();
    const baseline=JSON.parse(await readFile(baselineFile,"utf8"));
    await upload.setInputFiles(baselineFile);
    await expect(differences).toHaveText("同批次在兩份快照間沒有變動。");
    const shipment=await request.post(reservation(kit)+"/fulfillments",{
      headers:{"Idempotency-Key":"status-shipment"},data:{quantity:1},
    });
    expect(shipment.status()).toBe(201);
    execFileSync(python,["-c",`import sqlite3, sys, time
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("UPDATE reservations SET expires_at_ms=? WHERE id=?", (int(time.time()*1000) - 1000, sys.argv[2]))
`,database,kit],{windowsHide:true});
    const expiredFetch=page.waitForResponse(batch+"/status");
    await refresh.click();
    const expired=await (await expiredFetch).json();
    await expect(snapshot).toHaveText("保留 2 件 · 已出貨 1 件 · 已釋回 3 件");
    await expect(kitRow).toContainText("STATUS-KIT · 已到期");
    await expect(kitRow).toContainText("SKU 庫存可用 7 件 · 實體 7 件");
    await expect(wrapRow).toContainText("STATUS-WRAP · 保留中");
    await expect(differences).toHaveText("保留 -4 件 · 已出貨 +1 件 · 已釋回 +3 件");
    const changed=comparison.getByRole("listitem");
    await expect(changed).toHaveCount(1);
    await expect(changed.first()).toContainText("SKU 全庫可用 4 → 7 件（+3）");
    await expect(changed.first()).toContainText("保留中 → 已到期");
    const warning=comparison.getByRole("alert");
    await importSnapshot({...baseline,batch_id:"other-batch"});
    await expect(warning).toContainText("同批次");
    await importSnapshot({...baseline,items:baseline.items.map((item,index)=>index?item:{...item,shipped:1})});
    await expect(warning).toContainText("欄位完整");
    await importSnapshot({...baseline,captured_at_ms:expired.captured_at_ms+1});
    await expect(warning).toContainText("比目前快照新");
    await importSnapshot({...baseline,captured_at_ms:expired.captured_at_ms});
    await expect(warning).toContainText("擷取毫秒相同但內容不同");
    await expect(differences).toHaveText("保留 -4 件 · 已出貨 +1 件 · 已釋回 +3 件");

    expect((await request.delete(batch)).status()).toBe(200);
    const fetched=page.waitForResponse(batch+"/status");
    await refresh.click();
    const saved=await (await fetched).json();
    await expect(snapshot).toContainText("保留 0 件 · 已出貨 1 件 · 已釋回 5 件 · 整批取消於");
    await expect(wrapRow).toContainText("STATUS-WRAP · 已釋回");
    await expect(differences).toHaveText("保留 -6 件 · 已出貨 +1 件 · 已釋回 +5 件 · 整批取消紀錄有變動");
    await expect(changed).toHaveCount(2);
    await expect(warning).toBeHidden();
    const captured=await current.locator("#batch-captured").textContent();
    await page.route(batch+"/status",route=>route.fulfill({status:503}),{times:1});
    await refresh.click();
    await expect(current.getByRole("alert")).toContainText("目前顯示上次取得的現況");
    await expect(current.locator("#batch-captured")).toHaveText(captured);
    await expect(snapshot).toContainText("保留 0 件 · 已出貨 1 件 · 已釋回 5 件");
    await expect(differences).toContainText("整批取消紀錄有變動");
    for(const [section,button,suffix,data] of [
      [current,"下載現況 JSON","status",saved],[receipt,"下載收據 JSON","reservation",original],
    ]){
      const downloading=page.waitForEvent("download");
      await section.getByRole("button",{name:button}).click();
      const file=await downloading;
      expect(file.suggestedFilename()).toBe(key+"-"+suffix+".json");
      expect(JSON.parse(await readFile(await file.path(),"utf8"))).toEqual(data);
    }
    await page.reload();
    await expect(snapshot).toContainText("整批取消於");
    await expect(current.getByRole("alert")).toBeHidden();
    await expect(differences).toBeHidden();
    await upload.setInputFiles(baselineFile);
    await expect(differences).toContainText("已釋回 +5 件");
    await comparison.getByRole("button",{name:"清除比對基準"}).click();
    await expect(differences).toBeHidden();
    expect(pageWrites).toEqual([]);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(360);
  }finally{
    await page.unrouteAll({behavior:"wait"});
    await request.delete(batch);
  }
});

test("mobile SKU allocation workbench follows a batch and reconciles current stock across pages",async({page,request})=>{
  const sku="PICK/茶 #1",key="alloc-shift",legacy="zz-alloc-legacy";
  const database=join(directory,"stockroom.sqlite");
  const setDeadline=(id,offset)=>execFileSync(python,["-c",`import sqlite3, sys, time
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("UPDATE reservations SET expires_at_ms=? WHERE id=?", (int(time.time()*1000) + int(sys.argv[3]), sys.argv[2]))
`,database,id,String(offset)],{windowsHide:true});
  execFileSync(python,["-c",`import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.executemany("INSERT INTO products VALUES (?,?,?)", [(sys.argv[2],15,13),("ALLOC-EMPTY",7,7)])
    db.execute("INSERT INTO reservations(id,sku,quantity,state) VALUES (?,?,2,'held')", (sys.argv[3],sys.argv[2]))
`,database,sku,legacy],{windowsHide:true});
  const created=await request.post(origin+"/reservation-batches",{
    headers:{"Idempotency-Key":key},data:{items:[{sku,quantity:4}]},
  });
  expect(created.status()).toBe(201);
  const [member]=(await created.json()).items;
  setDeadline(member.id,180000);
  const base=origin+"/workbench/sku-allocations";
  const scope=new URLSearchParams({sku,limit:"1"});
  const first=base+"?"+scope;
  const endpoint=origin+"/inventory-allocations?"+scope;
  const region=page.getByRole("region",{name:"目前保留來源"});
  const alert=page.getByRole("alert");
  try{
    await page.setViewportSize({width:360,height:780});
    await page.goto(origin+"/workbench/reservation-batch");
    await page.getByRole("link",{name:"依 SKU 查保留來源"}).click();
    await page.getByRole("searchbox",{name:"SKU"}).fill(sku);
    await page.getByRole("spinbutton",{name:"每頁筆數"}).fill("1");
    const capture=page.waitForResponse(endpoint);
    await page.getByRole("button",{name:"查詢保留來源"}).click();
    const raw=await (await capture).text();
    await expect(page).toHaveURL(first);
    await expect(region).toContainText("實體 15 件 · 可用 9 件 · 保留 6 件");
    await expect(region).toContainText("全 SKU 共 2 筆 · 無期限 1 筆、2 件");
    await expect(region.getByRole("listitem")).toHaveCount(1);
    await expect(region.getByRole("listitem")).toContainText(member.id);
    await expect(region).toContainText("最早到期（台灣）");
    const saved=page.waitForEvent("download");
    await region.getByRole("button",{name:"下載本頁 JSON"}).click();
    const download=await saved;
    expect(await readFile(await download.path(),"utf8")).toBe(raw);
    await region.getByRole("link",{name:"開啟批次 "+key}).click();
    await expect(page).toHaveURL(origin+"/workbench/reservation-batch?batch="+key+"&view=status");
    const batch=page.getByRole("region",{name:"批次現況"});
    await expect(batch).toContainText("保留 4 件");
    await expect(batch.getByRole("link",{name:"查看 "+sku+" 的保留來源"})).toHaveAttribute("href",
      "/workbench/sku-allocations?"+new URLSearchParams({sku}));
    await page.goBack();
    await expect(region).toContainText("全 SKU 共 2 筆");
    setDeadline(member.id,-1000);
    await region.getByRole("link",{name:"下一頁"}).click();
    await expect(page).toHaveURL(first+"&after_id="+member.id);
    await expect(region).toContainText("實體 15 件 · 可用 13 件 · 保留 2 件");
    await expect(region).toContainText("全 SKU 共 1 筆");
    await expect(region.getByRole("listitem")).toContainText(legacy);
    await expect(region.getByRole("listitem")).toContainText("未設期限");
    await expect(region.getByRole("link",{name:"下一頁"})).toBeHidden();
    await expect(region.getByRole("link",{name:"回到第一頁"})).toHaveAttribute("href","?"+scope);
    const stale=endpoint+"&after_id="+member.id;
    await page.route(stale,route=>route.fulfill({status:503}),{times:1});
    await page.getByRole("button",{name:"重新擷取本頁"}).click();
    await expect(alert).toContainText("仍顯示上次取得的本頁結果");
    await expect(region).toContainText(legacy);
    await page.goto(first+"&after_id="+legacy);
    await expect(region).toContainText("目前游標後沒有保留單");
    await expect(region).toContainText("全 SKU 共 1 筆");
    await region.getByRole("link",{name:"回到第一頁"}).click();
    await expect(page).toHaveURL(first);
    await expect(region.getByRole("listitem")).toContainText(legacy);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(360);
    await page.goto(base+"?sku=ALLOC-EMPTY");
    await expect(region).toContainText("目前沒有保留單。");
    await expect(region).toContainText("實體 7 件 · 可用 7 件 · 保留 0 件");
    await page.goto(base+"?sku=ALLOC-UNKNOWN");
    await expect(alert).toHaveText("找不到這個 SKU。");
    await expect(region).toBeHidden();
  }finally{
    await page.unrouteAll({behavior:"wait"});
    await request.delete(origin+"/reservation-batches/"+key);
  }
});

test("mobile expiry workbench keeps the cutoff, rejects an older batch and recovers a lost receipt", async ({page, request}) => {
  const sku = "EXPIRY-QA";
  const first = "expiry-a", second = "expiry-b", expired = "expiry-closed";
  execFileSync(python, ["-c", `import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("INSERT INTO products VALUES ('EXPIRY-QA', 30, 30)")
`, join(directory, "stockroom.sqlite")], {windowsHide:true});
  const post = (path, key, data) => request.post(origin + path, {headers:{"Idempotency-Key":key},data});
  const hold = async (key, quantity) => {
    const response = await post("/reservations",key,{sku,quantity});
    expect(response.status()).toBe(201);
    return (await response.json()).expires_at_ms;
  };
  const extend = async (key, previous, seconds, id) => {
    const response = await post("/reservations/" + key + "/renewals", id,
      {expected_expires_at_ms:previous,extend_seconds:seconds});
    expect(response.status()).toBe(201);
    return (await response.json()).expires_at_ms;
  };
  const a = await extend(first,await hold(first,5),120,"keep-expiry-a");
  const b = await extend(second,await hold(second,4),180,"keep-expiry-b");
  await hold(expired,6);
  expect((await post("/reservations/" + expired + "/fulfillments","box-1",{quantity:2})).status()).toBe(201);
  expect((await post("/reservations/" + expired + "/releases","release-1",{quantity:1})).status()).toBe(201);
  execFileSync(python, ["-c", `import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("UPDATE reservations SET expires_at_ms=0 WHERE id='expiry-closed'")
`, join(directory, "stockroom.sqlite")], {windowsHide:true});

  await page.setViewportSize({width:360,height:780});
  expect((await page.goto(origin + "/workbench/expiry")).status()).toBe(200);
  const search = page.getByRole("button",{name:"查詢",exact:true});
  const rows = page.getByRole("list",{name:"本頁保留單"});
  await page.getByLabel("SKU",{exact:true}).fill(sku);
  await page.getByLabel("每頁筆數").fill("1");
  const response = page.waitForResponse(result => result.url().includes("sku=EXPIRY-QA") && result.ok());
  await search.click();
  const original = await (await response).json();
  await expect(rows).toContainText(first);
  const continuation = page.waitForResponse(result => result.url().includes("after_id=expiry-a"));
  await page.getByRole("button",{name:"下一頁"}).click();
  expect((await (await continuation).json()).through_ms).toBe(original.through_ms);
  await expect(rows).toContainText(second);
  await expect(rows).not.toContainText(first);
  await page.getByLabel("每頁筆數").fill("25");
  await search.click();

  const choose = async () => {
    await page.getByRole("checkbox",{name:"續期 " + first}).check();
    await page.getByRole("checkbox",{name:"續期 " + second}).check();
    await page.getByLabel("延長秒數").fill("60");
    await page.getByRole("button",{name:"預覽續期"}).click();
    await expect(page.locator("#preview-items li")).toHaveCount(2);
  };
  await choose();
  await extend(first,a,240,"another-staff");
  await page.getByRole("button",{name:"確認整批續期"}).click();
  await expect(page.getByRole("alert")).toContainText("整批未續期");
  expect((await (await request.get(origin + "/reservations/" + second)).json()).expires_at_ms).toBe(b);
  await choose();

  let batch;
  await page.route(origin + "/renewal-batches", async route => {
    batch = route.request().headers()["idempotency-key"];
    expect((await route.fetch()).status()).toBe(201);
    await route.abort();
  }, {times:1});
  await page.getByRole("button",{name:"確認整批續期"}).click();
  await expect(page.getByRole("alert")).toContainText("暫時無法確認續期");
  expect(batch).toMatch(/^renew-/);
  await page.reload();
  await expect(page.getByLabel("續期批號")).toHaveValue(batch);
  await page.getByRole("button",{name:"查回收據"}).click();
  await expect(page.locator("#receipt-heading")).toHaveText("續期批號 " + batch);
  await expect(page.locator("#receipt-items li")).toHaveCount(2);
  const stored = await (await request.get(origin + "/renewal-batches/" + batch)).json();
  expect(stored.items.find(i=>i.reservation_id===second).expires_at_ms).toBe(b+60000);
  await expect(page.getByRole("button",{name:"原樣重送"})).toBeHidden();

  await page.getByLabel("查詢範圍").selectOption("history");
  await page.getByLabel("SKU",{exact:true}).fill(sku);
  await search.click();
  await expect(rows).toContainText(expired);
  await expect(rows).toContainText("釋回 3 件 · 原 6 件 · 已出貨 2 件 · 到期前減量 1 件");
  await expect(page.getByRole("heading",{name:"批次續期"})).toBeHidden();

  const activity = page.getByRole("region",{name:"保留單異動"});
  await page.getByRole("button",{name:"查看異動 " + expired}).click();
  await expect(activity).toContainText("到期釋回 3 件");
  await expect(activity.getByRole("list",{name:"減量紀錄"})).toContainText("單筆 release-1 · 釋回 1 件");
  await expect(activity.getByRole("list",{name:"續期紀錄"})).toContainText("本頁沒有續期紀錄");

  await activity.getByLabel("保留單號").fill(first);
  await activity.getByLabel("每類筆數").fill("1");
  await activity.getByRole("button",{name:"查詢異動"}).click();
  const renewals = activity.getByRole("list",{name:"續期紀錄"});
  await expect(renewals).toContainText("批次 " + batch);
  await activity.getByRole("button",{name:"更多續期"}).click();
  await expect(renewals).toContainText("單筆 another-staff");
  const download = page.waitForEvent("download");
  await activity.getByRole("button",{name:"下載異動 JSON"}).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("reservation-" + first + "-activity.json");
  expect(JSON.parse(await readFile(await file.path(),"utf8")).renewals[0].receipt_id).toBe("another-staff");
  await activity.getByRole("button",{name:"兩類紀錄回到首頁"}).click();
  await expect(renewals).toContainText("批次 " + batch);
  await activity.getByLabel("保留單號").fill("unknown-activity");
  await activity.getByRole("button",{name:"查詢異動"}).click();
  await expect(activity.getByRole("alert")).toHaveText("找不到這張保留單。");
  await expect(renewals).toBeHidden();

  await page.getByLabel("查詢範圍").selectOption("reclaimed");
  const {expiry} = await (await request.get(origin + "/reservations/" + expired + "/activity")).json();
  const date = new Intl.DateTimeFormat("sv-SE", { timeZone:"Asia/Taipei",
    year:"numeric", month:"2-digit", day:"2-digit" }).format(new Date(expiry.reclaimed_at_ms));
  await page.getByLabel("起始日（台灣）").fill(date);
  await page.getByLabel("結束日含當日（台灣）").fill(date);
  await search.click();
  await expect(page.getByRole("list",{name:"各 SKU 釋回總量"})).toHaveText(sku + " · 釋回 3 件 · 1 筆");
  await expect(rows).toContainText(expired);
  const ledger = page.waitForEvent("download");
  await page.getByRole("button",{name:"下載本頁 JSON"}).click();
  const capture = await ledger;
  expect(capture.suggestedFilename()).toBe("reclaim-ledger.json");
  const savedLedger = JSON.parse(await readFile(await capture.path(),"utf8"));
  expect(savedLedger.by_sku).toEqual([{sku,reservations:1,reclaimed:3}]);
  expect(savedLedger.reservations[0].reservation_id).toBe(expired);
  expect(savedLedger.until_ms - savedLedger.since_ms).toBe(86400000);
  const csvDownload = page.waitForEvent("download");
  await page.getByRole("button",{name:"下載範圍明細 CSV"}).click();
  const csvFile = await csvDownload;
  expect(csvFile.suggestedFilename()).toBe("reclaim-ledger.csv");
  const [csvHeader, line] = (await readFile(await csvFile.path(),"utf8")).trimEnd().split("\r\n");
  expect(csvHeader).toContain("實際回收時間（台灣）");
  expect(line.split(",").slice(0,2)).toEqual([expired, sku]);
  expect(line).toMatch(/,6,2,1,3$/);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(360);
});
