import assert from 'node:assert/strict';
import test,{after} from 'node:test';
import {DatabaseSync,backup} from 'node:sqlite';
import {stripTypeScriptTypes} from 'node:module';
import {readFile,writeFile,mkdtemp,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const compiled=await mkdtemp(join(tmpdir(),'oil-lifecycle-'));
for(const name of await readdir(new URL('../lib/',import.meta.url))){if(!name.endsWith('.ts')||name.endsWith('.d.ts'))continue;let code=stripTypeScriptTypes(await readFile(new URL('../lib/'+name,import.meta.url),'utf8'),{mode:'transform'});code=code.replace(/from\s+(['"])(\.\/[^'"]+)\1/g,(_,q,p)=>'from '+q+p+'.mjs'+q);await writeFile(join(compiled,name.replace(/\.ts$/,'.mjs')),code);}
after(()=>rm(compiled,{recursive:true,force:true}));
const {serviceIntegration}=await import(pathToFileURL(join(compiled,'service-integration.mjs')));
const {initial,apply,totals,balance}=await import(pathToFileURL(join(compiled,'ledger.mjs')));
const {saleLineAmounts,productSales}=await import(pathToFileURL(join(compiled,'reporting.mjs')));
const {validateSnapshot}=await import(pathToFileURL(join(compiled,'server-backup.mjs')));
const migration=await readFile(new URL('../drizzle/0001_service_integration_operations.sql',import.meta.url),'utf8');
const NOW='2026-12-06T12:00:00+05:00',DAY='2026-12-06',TOKEN='test-only-lifecycle-token-'.repeat(3),OWNER='test-owner';
const PURCHASE='11111111-1111-4111-8111-111111111111',ORDER='22222222-2222-4222-8222-222222222222',PAYMENT='33333333-3333-4333-8333-333333333333',RETURN='44444444-4444-4444-8444-444444444444';
class D1{
 constructor(file=':memory:'){this.sql=new DatabaseSync(file);this.beforeBatch=null;this.failReceipt=false;}
 prepare(query){const db=this;return {args:[],bind(...args){this.args=args;return this;},first(){return db.sql.prepare(query).get(...this.args)||null;},all(){return {success:true,results:db.sql.prepare(query).all(...this.args)};},run(){if(db.failReceipt&&query.startsWith('INSERT INTO service_integration_operations')){db.failReceipt=false;throw Error('Injected receipt failure');}if(/^SELECT/.test(query))return this.all();const r=db.sql.prepare(query).run(...this.args);return {success:true,meta:{changes:Number(r.changes)}};}};}
 async batch(statements){if(this.beforeBatch){const hook=this.beforeBatch;this.beforeBatch=null;await hook();}this.sql.exec('BEGIN');try{const result=statements.map(s=>s.run());this.sql.exec('COMMIT');return result;}catch(error){this.sql.exec('ROLLBACK');throw error;}}
 close(){this.sql.close();}
}
function env(db){return {DB:db,VAG_SERVICE_INTEGRATION_ENABLED:'1',VAG_SERVICE_INTEGRATION_TOKEN:TOKEN,VAG_SERVICE_INTEGRATION_LEDGER_OWNER:OWNER,VAG_SERVICE_INTEGRATION_CUSTOMER_ID:'service-client'};}
function snapshot(db){const row=db.sql.prepare('SELECT data,version FROM ledgers WHERE id=?').get(OWNER+':live');return {data:JSON.parse(row.data),version:row.version,operations:db.sql.prepare('SELECT * FROM service_integration_operations ORDER BY operation_id').all(),changes:db.sql.prepare('SELECT total_changes() n').get().n};}
async function call(environment,path,method='GET',payload){const response=await serviceIntegration(new Request('https://oil.test/vag-oil/api/service-integration'+path,{method,headers:{authorization:'Bearer '+TOKEN,'content-type':'application/json'},...(payload===undefined?{}:{body:JSON.stringify(payload)})}),environment,{now:NOW});return {status:response.status,body:await response.json()};}
const current=async environment=>(await call(environment,'/purchases/'+PURCHASE+'?branch_id=khujand')).body;
const status=(environment,id)=>call(environment,'/operations/'+id+'?branch_id=khujand');
const payment=(before,extra={})=>({operation_id:PAYMENT,purchase_operation_id:PURCHASE,branch_id:'khujand',order_id:ORDER,expected_before:before,amount_diram:10000,payment_method:'cash',account_id:'cash',payment_date:DAY,note:'Test payment',...extra});
const returned=(before,extra={})=>({operation_id:RETURN,purchase_operation_id:PURCHASE,branch_id:'khujand',order_id:ORDER,expected_before:before,items:[{product_id:'oil',quantity_milli:1000}],expected_amount_diram:6000,return_date:DAY,reason:'Unused test oil returned',...extra});
async function fixture({price=60,quantity=4500}={}){
 const db=new D1();db.sql.exec('CREATE TABLE ledgers(id TEXT PRIMARY KEY,data TEXT NOT NULL,version INTEGER NOT NULL)');db.sql.exec(migration);let data=initial(false);
 for(const [id,kind,name] of [['supplier','supplier','Supplier TEST'],['service-client','client','VAG Service TEST']])data=apply(data,{type:'party',kind,name},{id,now:NOW});
 data=apply(data,{type:'product',name:'Oil TEST',unit:'л',category:'Масло',price},{id:'oil',now:NOW});
 data=apply(data,{type:'purchase',partyId:'supplier',lines:[{id:'oil',qty:10,price:price/2,retail:price}],paid:0},{id:'source',now:NOW});
 db.sql.prepare('INSERT INTO ledgers VALUES(?,?,?)').run(OWNER+':live',JSON.stringify(data),1);const environment=env(db);
 const purchased=await call(environment,'/purchases','POST',{operation_id:PURCHASE,branch_id:'khujand',order_id:ORDER,items:[{product_id:'oil',quantity_milli:quantity,unit_price_diram:Math.round(price*100)}]});
 assert.equal(purchased.status,201,JSON.stringify(purchased));return {db,env:environment,purchase:purchased.body};
}

test('native cycle purchase270 payment100 return60 ends at debt110 and preserves ordinary API locks',async()=>{
 const f=await fixture();try{
  const start=await current(f.env);assert.equal(start.kind,'purchase_state');assert.deepEqual(start.state,{head_operation_id:PURCHASE,purchase_total_diram:27000,paid_diram:0,returned_diram:0,debt_diram:27000,remaining:[{product_id:'oil',quantity_milli:4500}]});
  const accounts=await call(f.env,'/payment-accounts?branch_id=khujand');assert.equal(accounts.status,200);assert.deepEqual(accounts.body.accounts.map(a=>a.id),['cash']);
  const paid=await call(f.env,'/payments','POST',payment(start.state));assert.equal(paid.status,201,JSON.stringify(paid));assert.equal(paid.body.payment_id,PAYMENT);assert.equal(paid.body.after.debt_diram,17000);
  const result=await call(f.env,'/returns','POST',returned(paid.body.after));assert.equal(result.status,201,JSON.stringify(result));assert.equal(result.body.return_id,RETURN);assert.equal(result.body.refund_diram,0);assert.equal(result.body.after.debt_diram,11000);
  const saved=snapshot(f.db).data,sale=saved.entries.find(e=>e.id===PURCHASE),credit=saved.entries.find(e=>e.id===RETURN);
  assert.equal(sale.total,270);assert.equal(sale.paid,100);assert.equal(sale.credit,60);assert.equal(totals(saved).customerDebt,110);assert.equal(balance(saved,'cash'),100);assert.equal(saved.products.find(p=>p.id==='oil').qty,6.5);
  assert.equal(saved.payments.length,1);assert.equal(saved.payments[0].id,PAYMENT);assert.equal(saved.payments[0].operationId,PAYMENT);assert.equal(credit.refund,0);assert.equal(credit.lines[0].returnTotalDiram,6000);assert.equal(saleLineAmounts(credit)[0].revenue,60);
  for(const action of [{type:'payment',target:PURCHASE,amount:1,account:'cash'},{type:'payment_party',partyId:'service-client',amount:1,account:'cash'},{type:'return',target:PURCHASE,lines:[{id:'oil',qty:1}]}])assert.throws(()=>apply(saved,action,{role:'director'}),/связан с VAG Service/);
 }finally{f.db.close();}
});
test('idempotent mutation receipts survive changed account configuration and body collisions',async()=>{
 const f=await fixture();try{
  const before=(await current(f.env)).state,payload=payment(before),first=await call(f.env,'/payments','POST',payload);assert.equal(first.status,201);
  const saved=snapshot(f.db),repeat=await call({...f.env,VAG_SERVICE_INTEGRATION_PAYMENT_ACCOUNTS:'[]'},'/payments','POST',payload);assert.equal(repeat.status,200);assert.deepEqual(repeat.body,first.body);assert.deepEqual(snapshot(f.db),saved);
  assert.deepEqual((await status(f.env,PAYMENT)).body,first.body);
  const conflict=await call(f.env,'/payments','POST',{...payload,amount_diram:9999});assert.equal(conflict.body.error.code,'IDEMPOTENCY_CONFLICT');assert.deepEqual(snapshot(f.db),saved);
 }finally{f.db.close();}
});
test('concurrent operations from one head yield one commit and one durable stale-state rejection',async()=>{
 const f=await fixture();try{
  const before=(await current(f.env)).state;
  const results=await Promise.all([call(f.env,'/payments','POST',payment(before)),call(f.env,'/returns','POST',returned(before))]);
  assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);const rejected=results.find(r=>r.status===409);assert.equal(rejected.body.status,'rejected');assert.equal(rejected.body.error.code,'PURCHASE_STATE_CHANGED');assert.equal(rejected.body.purchase_operation_id,PURCHASE);assert(['payment','return'].includes(rejected.body.kind));
  assert.deepEqual((await status(f.env,rejected.body.operation_id)).body,rejected.body);assert.equal(snapshot(f.db).operations.length,3);
 }finally{f.db.close();}
});
test('receipt failure rolls back payment and return including cash, stock, head and debt',async()=>{
 const f=await fixture();try{
  for(const [path,payload] of [['/payments',payment((await current(f.env)).state)],['/returns',returned((await current(f.env)).state)]]){
   const before=snapshot(f.db);f.db.failReceipt=true;const failed=await call(f.env,path,'POST',payload);assert.equal(failed.status,503,JSON.stringify(failed));const after=snapshot(f.db);assert.deepEqual(after.data,before.data);assert.equal(after.version,before.version);assert.deepEqual(after.operations,before.operations);
  }
  assert.equal((await call(f.env,'/payments','POST',payment((await current(f.env)).state))).status,201);
 }finally{f.db.close();}
});
test('return amount follows rounded remaining quantity and permits positive quantity with zero credit',async()=>{
 const f=await fixture({price:0.01,quantity:1000});try{
  const initialState=(await current(f.env)).state;
  const first=await call(f.env,'/returns','POST',returned(initialState,{items:[{product_id:'oil',quantity_milli:500}],expected_amount_diram:0}));assert.equal(first.status,201,JSON.stringify(first));assert.equal(first.body.amount_diram,0);assert.equal(first.body.after.debt_diram,1);assert.equal(first.body.after.remaining[0].quantity_milli,500);
  const second=await call(f.env,'/returns','POST',returned(first.body.after,{operation_id:crypto.randomUUID(),items:[{product_id:'oil',quantity_milli:500}],expected_amount_diram:1}));assert.equal(second.status,201,JSON.stringify(second));assert.equal(second.body.after.debt_diram,0);assert.equal(second.body.after.remaining[0].quantity_milli,0);
  const state=snapshot(f.db).data;assert.equal(state.products.find(p=>p.id==='oil').qty,10);assert.equal(state.payments.length,0);assert.equal(state.entries.find(e=>e.id===PURCHASE).credit,0.01);assert.equal(productSales(state.entries,'oil').revenue,0);
 }finally{f.db.close();}
});
test('overpayment and a return requiring cash refund are durable rejections without business changes',async()=>{
 const f=await fixture();try{
  const before=(await current(f.env)).state,over=await call(f.env,'/payments','POST',payment(before,{operation_id:crypto.randomUUID(),amount_diram:27001}));assert.equal(over.body.status,'rejected');assert.equal(over.body.error.code,'PAYMENT_EXCEEDS_DEBT');
  const paid=await call(f.env,'/payments','POST',payment(before,{amount_diram:25000}));assert.equal(paid.status,201);const snapshotBefore=snapshot(f.db);
  const result=await call(f.env,'/returns','POST',returned(paid.body.after));assert.equal(result.status,409);assert.equal(result.body.error.code,'RETURN_EXCEEDS_DEBT');assert.equal(result.body.kind,'return');assert.equal(result.body.purchase_operation_id,PURCHASE);assert.deepEqual(snapshot(f.db).data,snapshotBefore.data);assert.equal(snapshot(f.db).version,snapshotBefore.version);
  assert.deepEqual((await status(f.env,RETURN)).body,result.body);
 }finally{f.db.close();}
});
test('payment accounts are allowlisted exactly and never guessed from a method or bank name',async()=>{
 const f=await fixture();try{
  const before=(await current(f.env)).state,saved=snapshot(f.db),payload=payment(before,{account_id:'city',payment_method:'card'});
  assert.equal((await call(f.env,'/payments','POST',payload)).status,503);assert.deepEqual(snapshot(f.db),saved);
  const allowed={...f.env,VAG_SERVICE_INTEGRATION_PAYMENT_ACCOUNTS:'["cash","city","nonexistent"]'};
  assert.deepEqual((await call(allowed,'/payment-accounts?branch_id=khujand')).body.accounts.map(a=>a.id),['cash','city']);
  assert.equal((await call(allowed,'/payments','POST',{...payload,payment_method:'cash'})).body.error.code,'PAYMENT_ACCOUNT_METHOD_MISMATCH');
  assert.equal((await call(allowed,'/payments','POST',payload)).status,201);assert.equal(balance(snapshot(f.db).data,'city'),100);assert.equal(balance(snapshot(f.db).data,'cash'),0);
 }finally{f.db.close();}
});
test('scope, expected remaining and historical/future dates are enforced',async()=>{
 const f=await fixture();try{
  const before=(await current(f.env)).state,saved=snapshot(f.db);
  const wrongOrder=await call(f.env,'/payments','POST',payment(before,{order_id:crypto.randomUUID()}));assert.equal(wrongOrder.body.error.code,'OPERATION_SCOPE_CONFLICT');assert.deepEqual(snapshot(f.db),saved);
  const wrongQuantity=structuredClone(before);wrongQuantity.remaining[0].quantity_milli--;
  assert.equal((await call(f.env,'/payments','POST',payment(wrongQuantity,{operation_id:crypto.randomUUID()}))).body.error.code,'PURCHASE_STATE_CHANGED');
  for(const date of ['2026-12-05','2026-12-07']){const result=await call(f.env,'/payments','POST',payment(before,{operation_id:crypto.randomUUID(),payment_date:date}));assert.equal(result.body.status,'rejected');assert.equal(result.body.error.code,'DATE_OUT_OF_RANGE');}
  assert.deepEqual(snapshot(f.db).data,saved.data);
 }finally{f.db.close();}
});
test('full SQLite copy preserves payment, return and rejection outcomes with no duplicate on retry',async()=>{
 const f=await fixture();let restored;try{
  const paymentPayload=payment((await current(f.env)).state),paid=await call(f.env,'/payments','POST',paymentPayload);
  const returnPayload=returned(paid.body.after),credit=await call(f.env,'/returns','POST',returnPayload);
  const rejectedPayload=payment(credit.body.after,{operation_id:crypto.randomUUID(),amount_diram:11001}),rejected=await call(f.env,'/payments','POST',rejectedPayload);
  const path=join(compiled,'restored-lifecycle.sqlite');await backup(f.db.sql,path);restored=new D1(path);const restoredEnv=env(restored),before=snapshot(restored);
  for(const [path,payload,expected] of [['/payments',paymentPayload,paid],['/returns',returnPayload,credit],['/payments',rejectedPayload,rejected]]){const result=await call(restoredEnv,path,'POST',payload);assert.equal(result.status,expected.body.status==='rejected'?409:200);assert.deepEqual(result.body,expected.body);assert.deepEqual((await status(restoredEnv,payload.operation_id)).body,expected.body);}
  assert.deepEqual(snapshot(restored),before);assert.equal(totals(before.data).customerDebt,110);assert.equal(before.data.payments.length,1);assert.equal(before.data.entries.filter(e=>e.type==='sale_return').length,1);
 }finally{restored?.close();f.db.close();}
});
test('backup validates the complete mutation chain against current sale, cash and return records',async()=>{
 const f=await fixture();try{
  const paid=await call(f.env,'/payments','POST',payment((await current(f.env)).state));
  const credit=await call(f.env,'/returns','POST',returned(paid.body.after));
  await call(f.env,'/payments','POST',payment(credit.body.after,{operation_id:crypto.randomUUID(),amount_diram:11001}));
  const saved=snapshot(f.db),manifest={format:'vag-oil-backup-v1',id:'manual-'+crypto.randomUUID(),createdAt:NOW,ledgers:f.db.sql.prepare('SELECT id,data,version FROM ledgers').all(),operations:[],resets:[],serviceIntegrationOperations:saved.operations,photos:[],counts:{products:1,documents:saved.data.entries.length,photos:0,integrationOperations:saved.operations.length},exclusions:[]};
  assert.doesNotThrow(()=>validateSnapshot(manifest,OWNER));
  for(const modify of [
   copy=>{copy.serviceIntegrationOperations=copy.serviceIntegrationOperations.filter(r=>r.operation_id!==PAYMENT);copy.counts.integrationOperations--;},
   copy=>{copy.serviceIntegrationOperations=copy.serviceIntegrationOperations.filter(r=>r.operation_id!==RETURN);copy.counts.integrationOperations--;},
   copy=>{const row=copy.serviceIntegrationOperations.find(r=>r.operation_id===PAYMENT),receipt=JSON.parse(row.receipt_json);receipt.after.debt_diram--;row.receipt_json=JSON.stringify(receipt);},
   copy=>{const row=copy.ledgers[0],data=JSON.parse(row.data);data.payments[0].amount++;row.data=JSON.stringify(data);},
   copy=>{const row=copy.ledgers[0],data=JSON.parse(row.data);data.entries.find(e=>e.id===RETURN).lines[0].returnTotalDiram--;row.data=JSON.stringify(data);},
   copy=>{const row=copy.ledgers[0],data=JSON.parse(row.data);data.entries.find(e=>e.id===PURCHASE).serviceIntegration.headOperationId=PAYMENT;row.data=JSON.stringify(data);}
  ]){const copy=structuredClone(manifest);modify(copy);assert.throws(()=>validateSnapshot(copy,OWNER));}
  assert.deepEqual(snapshot(f.db),saved);
 }finally{f.db.close();}
});
test('collision with an unrelated native document never becomes a false integration rejection receipt',async()=>{
 const f=await fixture();try{
  const collision=crypto.randomUUID(),native=apply(snapshot(f.db).data,{type:'income',party:'Test unrelated income',total:1,account:'cash'},{id:collision,now:NOW});
  f.db.sql.prepare('UPDATE ledgers SET data=?,version=version+1 WHERE id=?').run(JSON.stringify(native),OWNER+':live');
  const before=snapshot(f.db),result=await call(f.env,'/payments','POST',payment((await current(f.env)).state,{operation_id:collision}));
  assert.equal(result.status,409);assert.equal(result.body.error.code,'OPERATION_ID_CONFLICT');assert.equal(result.body.status,undefined);assert.deepEqual(snapshot(f.db),before);
 }finally{f.db.close();}
});
test('ignored payment and return receipts roll back their complete batches',async()=>{
 const f=await fixture();try{
  f.db.sql.exec("CREATE TRIGGER ignore_mutation_receipt BEFORE INSERT ON service_integration_operations BEGIN SELECT RAISE(IGNORE); END");
  const state=(await current(f.env)).state;
  for(const [path,payload] of [['/payments',payment(state)],['/returns',returned(state)]]){
   const before=snapshot(f.db),result=await call(f.env,path,'POST',payload),after=snapshot(f.db);
   assert.equal(result.status,503,JSON.stringify(result));assert.deepEqual(after.data,before.data);assert.equal(after.version,before.version);assert.deepEqual(after.operations,before.operations);assert.equal((await status(f.env,payload.operation_id)).status,404);
  }
 }finally{f.db.close();}
});
test('ignored rejection receipt never claims a durable terminal outcome',async()=>{
 const f=await fixture();try{
  const before=snapshot(f.db),payload=payment((await current(f.env)).state,{amount_diram:27001});
  f.db.sql.exec("CREATE TRIGGER ignore_rejection BEFORE INSERT ON service_integration_operations BEGIN SELECT RAISE(IGNORE); END");
  const result=await call(f.env,'/payments','POST',payload);
  assert.equal(result.status,503);assert.equal(result.body.status,undefined);assert.equal((await status(f.env,PAYMENT)).status,404);assert.deepEqual(snapshot(f.db),before);
  f.db.sql.exec('DROP TRIGGER ignore_rejection');const retry=await call(f.env,'/payments','POST',payload);assert.equal(retry.status,409);assert.equal(retry.body.status,'rejected');assert.deepEqual((await status(f.env,PAYMENT)).body,retry.body);
 }finally{f.db.close();}
});
