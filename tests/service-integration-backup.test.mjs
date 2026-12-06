import assert from 'node:assert/strict';
import test,{after} from 'node:test';
import {DatabaseSync,backup} from 'node:sqlite';
import {stripTypeScriptTypes} from 'node:module';
import {readFile,writeFile,mkdtemp,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const compiled=await mkdtemp(join(tmpdir(),'oil-integration-backup-'));
const source=new URL('../lib/',import.meta.url);
for(const name of await readdir(source)){
 if(!name.endsWith('.ts')||name.endsWith('.d.ts'))continue;
 let code=stripTypeScriptTypes(await readFile(new URL(name,source),'utf8'),{mode:'transform'});
 code=code.replace(/from\s+(['"])(\.\/[^'"]+)\1/g,(_,quote,path)=>'from '+quote+path+'.mjs'+quote);
 await writeFile(join(compiled,name.replace(/\.ts$/,'.mjs')),code);
}
after(()=>rm(compiled,{recursive:true,force:true}));
const {initial,apply,totals}=await import(pathToFileURL(join(compiled,'ledger.mjs')));
const {serviceIntegration}=await import(pathToFileURL(join(compiled,'service-integration.mjs')));
const {createBackup,verifyBackup,validateSnapshot}=await import(pathToFileURL(join(compiled,'server-backup.mjs')));
const migration=await readFile(new URL('../drizzle/0001_service_integration_operations.sql',import.meta.url),'utf8');
const OWNER='test-backup-owner';
const TOKEN='test-only-backup-token-'.repeat(3);
const OP='11111111-1111-4111-8111-111111111111';
const REJECTED='33333333-3333-4333-8333-333333333333';
const ORDER='22222222-2222-4222-8222-222222222222';
const NOW=new Date('2026-12-06T10:00:00.000Z');

class D1{
 constructor(file=':memory:'){this.sql=new DatabaseSync(file);}
 prepare(query){const db=this;return {args:[],bind(...args){this.args=args;return this;},
  first(){return db.sql.prepare(query).get(...this.args)||null;},
  all(){return {success:true,results:db.sql.prepare(query).all(...this.args)};},
  run(){if(/^\s*SELECT/i.test(query))return this.all();const r=db.sql.prepare(query).run(...this.args);return {success:true,meta:{changes:Number(r.changes)}};}
 };}
 async batch(statements){this.sql.exec('BEGIN');try{const rows=statements.map(s=>s.run());this.sql.exec('COMMIT');return rows;}catch(error){this.sql.exec('ROLLBACK');throw error;}}
 close(){this.sql.close();}
}
class R2{
 constructor(){this.objects=new Map();}
 async put(key,value,options={}){
  if(options.onlyIf?.etagDoesNotMatch==='*'&&this.objects.has(key))return null;
  const bytes=typeof value==='string'?new TextEncoder().encode(value):new Uint8Array(value).slice();
  this.objects.set(key,{bytes,httpMetadata:options.httpMetadata||{},uploaded:NOW});return {key};
 }
 async head(key){return this.objects.has(key)?{key}:null;}
 async get(key){const object=this.objects.get(key);if(!object)return null;return {
  httpMetadata:object.httpMetadata,async json(){return JSON.parse(new TextDecoder().decode(object.bytes));},
  async arrayBuffer(){return object.bytes.slice().buffer;}
 };}
 async list({prefix=''}){return {objects:[...this.objects].filter(([key])=>key.startsWith(prefix)).map(([key,o])=>({key,uploaded:o.uploaded})),truncated:false};}
 async delete(keys){for(const key of Array.isArray(keys)?keys:[keys])this.objects.delete(key);}
}
function fixture(withRegistry=true){
 const db=new D1();db.sql.exec('CREATE TABLE ledgers(id TEXT PRIMARY KEY,data TEXT NOT NULL,version INTEGER NOT NULL)');if(withRegistry)db.sql.exec(migration);
 let state=initial(false);
 state=apply(state,{type:'party',kind:'supplier',name:'Supplier TEST'},{id:'supplier'});
 state=apply(state,{type:'party',kind:'client',name:'VAG Service TEST'},{id:'service-client'});
 state=apply(state,{type:'product',name:'Oil TEST',unit:'л',price:100,category:'Масло'},{id:'oil'});
 state=apply(state,{type:'purchase',partyId:'supplier',lines:[{id:'oil',qty:10,price:60,retail:100}],paid:0},{id:'purchase'});
 db.sql.prepare('INSERT INTO ledgers VALUES(?,?,?)').run(OWNER+':live',JSON.stringify(state),1);
 const env={DB:db,BUCKET:new R2(),POS_LEDGER_OWNER:OWNER,VAG_SERVICE_INTEGRATION_ENABLED:'1',VAG_SERVICE_INTEGRATION_TOKEN:TOKEN,VAG_SERVICE_INTEGRATION_LEDGER_OWNER:OWNER,VAG_SERVICE_INTEGRATION_CUSTOMER_ID:'service-client'};
 return {db,env};
}
async function buy(env,operationId=OP,price=10000){
 const payload={operation_id:operationId,branch_id:'khujand',order_id:ORDER,items:[{product_id:'oil',quantity_milli:4500,unit_price_diram:price}]};
 const response=await serviceIntegration(new Request('https://oil.test/vag-oil/api/service-integration/purchases',{method:'POST',headers:{authorization:'Bearer '+TOKEN,'content-type':'application/json'},body:JSON.stringify(payload)}),env);
 return {status:response.status,body:await response.json()};
}
function rows(db){return {ledgers:db.sql.prepare('SELECT * FROM ledgers ORDER BY id').all(),operations:db.sql.prepare('SELECT * FROM service_integration_operations ORDER BY operation_id').all(),changes:db.sql.prepare('SELECT total_changes() n').get().n};}
const key=id=>'ledger-backups/'+encodeURIComponent(OWNER)+'/'+id+'/manifest.json';
const getManifest=async(env,id)=>(await env.BUCKET.get(key(id))).json();

test('backup of an old database does not create integration tables or change the ledger',async()=>{
 const {db,env}=fixture(false);try{
  const before=db.sql.prepare('SELECT * FROM ledgers').all(),changes=db.sql.prepare('SELECT total_changes() n').get().n;
  const result=await createBackup(env,'manual',NOW),manifest=await getManifest(env,result.id);
  assert.deepEqual(manifest.serviceIntegrationOperations,[]);assert.equal(result.counts.integrationOperations,0);
  assert.equal(db.sql.prepare("SELECT count(*) n FROM sqlite_master WHERE name='service_integration_operations'").get().n,0);
  assert.deepEqual(db.sql.prepare('SELECT * FROM ledgers').all(),before);assert.equal(db.sql.prepare('SELECT total_changes() n').get().n,changes);
  assert.equal((await verifyBackup(env,result.id)).id,result.id);
 }finally{db.close();}
});
test('old v1 manifests without integration fields still verify',async()=>{
 const {db,env}=fixture(false);try{
  const result=await createBackup(env,'manual',NOW),old=await getManifest(env,result.id);
  delete old.serviceIntegrationOperations;delete old.counts.integrationOperations;
  await env.BUCKET.put(key(result.id),JSON.stringify(old));
  assert.equal((await verifyBackup(env,result.id)).id,result.id);assert.doesNotThrow(()=>validateSnapshot(old,OWNER));
 }finally{db.close();}
});
test('backup contains committed receipts and rejection tombstones of the correct owner',async()=>{
 const {db,env}=fixture();try{
  const sale=await buy(env);assert.equal(sale.status,201);
  const rejection=await buy(env,REJECTED,9000);assert.equal(rejection.status,409);assert.equal(rejection.body.status,'rejected');
  const foreign='44444444-4444-4444-8444-444444444444';
  db.sql.prepare('INSERT INTO service_integration_operations SELECT ?,?,payload_hash,scope,branch_id,order_id,customer_id,sale_id,receipt_json,created_at FROM service_integration_operations WHERE operation_id=?').run('other-owner:live',foreign,REJECTED);
  const before=rows(db),result=await createBackup(env,'manual',NOW),manifest=await getManifest(env,result.id);
  assert.equal(result.counts.integrationOperations,2);assert.equal(manifest.serviceIntegrationOperations.length,2);
  assert.deepEqual(JSON.parse(manifest.serviceIntegrationOperations.find(x=>x.operation_id===OP).receipt_json),sale.body);
  assert.deepEqual(JSON.parse(manifest.serviceIntegrationOperations.find(x=>x.operation_id===REJECTED).receipt_json),rejection.body);
  assert.equal(manifest.serviceIntegrationOperations.some(x=>x.operation_id===foreign),false);
  assert.equal((await verifyBackup(env,result.id)).counts.integrationOperations,2);assert.deepEqual(rows(db),before);
 }finally{db.close();}
});
test('backup verification rejects missing, malformed and mismatched integration records',async()=>{
 const {db,env}=fixture();try{
  await buy(env);await buy(env,REJECTED,9000);
  const result=await createBackup(env,'manual',NOW),original=await getManifest(env,result.id);
  const corruptions=[
   copy=>{delete copy.serviceIntegrationOperations;delete copy.counts.integrationOperations;},
   copy=>{copy.serviceIntegrationOperations=copy.serviceIntegrationOperations.filter(row=>row.operation_id!==OP);copy.counts.integrationOperations--;},
   copy=>{copy.serviceIntegrationOperations[0].ledger_id='other-owner:live';},
   copy=>{copy.serviceIntegrationOperations[0].scope='[]';},
   copy=>{copy.serviceIntegrationOperations.push(structuredClone(copy.serviceIntegrationOperations[0]));copy.counts.integrationOperations++;},
   copy=>{const row=copy.serviceIntegrationOperations.find(row=>row.operation_id===OP),receipt=JSON.parse(row.receipt_json);receipt.amount_diram++;row.receipt_json=JSON.stringify(receipt);},
   copy=>{const state=JSON.parse(copy.ledgers[0].data);state.entries.find(e=>e.id===OP).paid=1;copy.ledgers[0].data=JSON.stringify(state);},
   copy=>{const row=copy.serviceIntegrationOperations.find(row=>row.operation_id===REJECTED);row.sale_id=REJECTED;},
   copy=>{const row=copy.serviceIntegrationOperations.find(row=>row.operation_id===REJECTED),receipt=JSON.parse(row.receipt_json);receipt.error.code='LEDGER_BUSY';row.receipt_json=JSON.stringify(receipt);}
  ];
  for(const change of corruptions){const copy=structuredClone(original);change(copy);await env.BUCKET.put(key(result.id),JSON.stringify(copy));await assert.rejects(()=>verifyBackup(env,result.id));}
  await env.BUCKET.put(key(result.id),JSON.stringify(original));assert.equal((await verifyBackup(env,result.id)).id,result.id);
 }finally{db.close();}
});
test('a linked sale without its registry cannot silently create an incomplete backup',async()=>{
 const {db,env}=fixture();try{
  await buy(env);db.sql.exec('DROP TABLE service_integration_operations');
  const before=db.sql.prepare('SELECT * FROM ledgers').all(),changes=db.sql.prepare('SELECT total_changes() n').get().n;
  await assert.rejects(()=>createBackup(env,'manual',NOW),/отсутствует подтверждение/);
  assert.equal(env.BUCKET.objects.size,0);assert.deepEqual(db.sql.prepare('SELECT * FROM ledgers').all(),before);
  assert.equal(db.sql.prepare('SELECT total_changes() n').get().n,changes);
  assert.equal(db.sql.prepare("SELECT count(*) n FROM sqlite_master WHERE name='service_integration_operations'").get().n,0);
 }finally{db.close();}
});
test('a full SQLite backup restores both outcomes and retries create no new sale, debt or stock movement',async()=>{
 const {db,env}=fixture();let restored;
 try{
  const sale=await buy(env),rejection=await buy(env,REJECTED,9000);
  assert.equal(sale.status,201);assert.equal(rejection.status,409);assert.equal(rejection.body.status,'rejected');
  const sourceBefore=rows(db),destination=join(compiled,'restored-full-oil.sqlite');
  await backup(db.sql,destination);
  restored=new D1(destination);const restoredEnv={...env,DB:restored};
  const restoredBefore=rows(restored);
  assert.deepEqual(restoredBefore.ledgers,sourceBefore.ledgers);assert.deepEqual(restoredBefore.operations,sourceBefore.operations);
  for(const [id,expected] of [[OP,sale.body],[REJECTED,rejection.body]]){
   const response=await serviceIntegration(new Request('https://oil.test/vag-oil/api/service-integration/operations/'+id+'?branch_id=khujand',{headers:{authorization:'Bearer '+TOKEN}}),restoredEnv);
   assert.equal(response.status,200);assert.deepEqual(await response.json(),expected);
  }
  const saleRetry=await buy(restoredEnv),rejectionRetry=await buy(restoredEnv,REJECTED,9000);
  assert.equal(saleRetry.status,200);assert.deepEqual(saleRetry.body,sale.body);
  assert.equal(rejectionRetry.status,409);assert.deepEqual(rejectionRetry.body,rejection.body);
  const after=rows(restored),state=JSON.parse(after.ledgers[0].data);
  assert.equal(state.products.find(p=>p.id==='oil').qty,5.5);assert.equal(totals(state).customerDebt,450);
  assert.equal(state.entries.filter(e=>e.type==='sale').length,1);assert.equal(after.operations.length,2);
  assert.deepEqual(after,restoredBefore,'GET and repeated POST must write nothing to the restored copy');
  assert.deepEqual(rows(db),sourceBefore,'copying and using the restored database must not change the source');
 }finally{restored?.close();db.close();}
});
