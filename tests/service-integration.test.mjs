import assert from 'node:assert/strict';
import test, {after} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {stripTypeScriptTypes} from 'node:module';
import {readFile,writeFile,mkdtemp,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const compiled=await mkdtemp(join(tmpdir(),'oil-service-integration-'));
const source=new URL('../lib/',import.meta.url);
for(const name of await readdir(source)) {
  if(!name.endsWith('.ts')||name.endsWith('.d.ts'))continue;
  let text=stripTypeScriptTypes(await readFile(new URL(name,source),'utf8'),{mode:'transform'});
  text=text.replace(/from\s+(['"])(\.\/[^'"]+)\1/g,(_,quote,path)=>'from '+quote+path+'.mjs'+quote);
  await writeFile(join(compiled,name.replace(/\.ts$/,'.mjs')),text);
}
after(()=>rm(compiled,{recursive:true,force:true}));
const {serviceIntegration}=await import(pathToFileURL(join(compiled,'service-integration.mjs')));
const {initial,apply,totals,returnQuote}=await import(pathToFileURL(join(compiled,'ledger.mjs')));
const {saleLineAmounts,productSales}=await import(pathToFileURL(join(compiled,'reporting.mjs')));
const migration=await readFile(new URL('../drizzle/0001_service_integration_operations.sql',import.meta.url),'utf8');
const TOKEN='test-only-secret-'.repeat(4);
const OP='11111111-1111-4111-8111-111111111111';
const ORDER='22222222-2222-4222-8222-222222222222';

class D1 {
  constructor(file=':memory:'){this.sql=new DatabaseSync(file);this.prepared=0;this.beforeBatch=null;this.failReceipt=false;}
  prepare(query){
    this.prepared++;const db=this;
    return {args:[],bind(...args){this.args=args;return this;},
      first(){return db.sql.prepare(query).get(...this.args)||null;},
      run(){if(db.failReceipt&&query.startsWith('INSERT INTO service_integration_operations')){db.failReceipt=false;throw Error('Injected receipt write failure');}const r=db.sql.prepare(query).run(...this.args);return {success:true,meta:{changes:Number(r.changes)}};}
    };
  }
  async batch(statements){
    if(this.beforeBatch){const hook=this.beforeBatch;this.beforeBatch=null;await hook();}
    this.sql.exec('BEGIN');
    try {const results=statements.map(s=>s.run());this.sql.exec('COMMIT');return results;}
    catch(e){this.sql.exec('ROLLBACK');throw e;}
  }
  close(){this.sql.close();}
}
function fixtureState(){
  let s=initial(false);
  s=apply(s,{type:'party',name:'Test supplier',kind:'supplier'},{id:'supplier'});
  s=apply(s,{type:'party',name:'VAG Service TEST',kind:'client'},{id:'service-client'});
  s=apply(s,{type:'party',name:'PRIVATE unrelated client',kind:'client',phone:'PRIVATE phone'},{id:'private-client'});
  s=apply(s,{type:'product',name:'Oil TEST',article:'OIL-T',category:'Масло',unit:'л',price:100,wholesale:90},{id:'oil'});
  s=apply(s,{type:'product',name:'Filter TEST',article:'FIL-T',category:'Фильтры',unit:'шт',price:80,wholesale:70},{id:'filter'});
  return apply(s,{type:'purchase',partyId:'supplier',lines:[{id:'oil',qty:10,price:60,retail:100,wholesale:90},{id:'filter',qty:8,price:45,retail:80,wholesale:70}],paid:0},{id:'source-purchase'});
}
function environment(db){return {DB:db,VAG_SERVICE_INTEGRATION_ENABLED:'1',VAG_SERVICE_INTEGRATION_TOKEN:TOKEN,VAG_SERVICE_INTEGRATION_LEDGER_OWNER:'test-owner',VAG_SERVICE_INTEGRATION_CUSTOMER_ID:'service-client'};}
function fixture(state=fixtureState(),file=':memory:'){
  const db=new D1(file);db.sql.exec('CREATE TABLE ledgers (id TEXT PRIMARY KEY,data TEXT NOT NULL,version INTEGER NOT NULL)');db.sql.exec(migration);
  db.sql.prepare('INSERT INTO ledgers VALUES(?,?,?)').run('test-owner:live',JSON.stringify(state),1);
  return {db,env:environment(db)};
}
function body(extra={}){return {operation_id:OP,branch_id:'khujand',order_id:ORDER,items:[{product_id:'oil',quantity_milli:4500,unit_price_diram:10000}],...extra};}
function req(path,method='GET',payload,headers={}) {return new Request('https://oil.test/vag-oil/api/service-integration'+path,{method,headers:{authorization:'Bearer '+TOKEN,...(payload!==undefined?{'content-type':'application/json'}:{}),...headers},...(payload!==undefined?{body:typeof payload==='string'?payload:JSON.stringify(payload)}:{})});}
async function call(env,path,method='GET',payload,headers={}){const response=await serviceIntegration(req(path,method,payload,headers),env);return {status:response.status,body:await response.json(),headers:response.headers};}
const buy=(env,payload=body())=>call(env,'/purchases','POST',payload);
function snapshot(db,owner='test-owner'){const row=db.sql.prepare('SELECT data,version FROM ledgers WHERE id=?').get(owner+':live');return {...row,data:JSON.parse(row.data)};}
function operationCount(db){return db.sql.prepare('SELECT count(*) n FROM service_integration_operations').get().n;}
function replaceState(db,state,owner='test-owner'){db.sql.prepare('UPDATE ledgers SET data=?,version=version+1 WHERE id=?').run(JSON.stringify(state),owner+':live');}

test('disabled, bad token and invalid configuration never access DB',async()=>{
  const db={prepare(){throw Error('DB must not be touched');},batch(){throw Error('DB must not be touched');}};
  assert.equal((await call({...environment(db),VAG_SERVICE_INTEGRATION_ENABLED:'0'},'/catalog?branch_id=khujand')).status,404);
  assert.equal((await call(environment(db),'/catalog?branch_id=khujand','GET',undefined,{authorization:'Bearer wrong'})).status,401);
  assert.equal((await call({...environment(db),VAG_SERVICE_INTEGRATION_TOKEN:'short'},'/catalog?branch_id=khujand')).status,503);
  assert.equal((await call({...environment(db),VAG_SERVICE_INTEGRATION_LEDGER_OWNER:''},'/catalog?branch_id=khujand')).status,503);
});
test('catalog is minimal, uses retail price, paginates, and does not write',async()=>{
  const {db,env}=fixture();try{
    const before=snapshot(db),changes=db.sql.prepare('SELECT total_changes() n').get().n;
    const result=await call(env,'/catalog?branch_id=khujand&q=OIL-T');
    assert.equal(result.status,200);assert.equal(result.headers.get('cache-control'),'no-store');
    assert.deepEqual(result.body.products,[{id:'oil',article:'OIL-T',name:'Oil TEST',unit:'л',quantity_scale:1000,stock_milli:10000,unit_price_diram:10000}]);
    assert.equal(result.body.currency,'TJS');assert.equal(result.body.price_tier,'retail');
    assert.equal(JSON.stringify(result.body).includes('PRIVATE'),false);assert.equal(JSON.stringify(result.body).includes('cost'),false);
    assert.deepEqual(snapshot(db),before);assert.equal(db.sql.prepare('SELECT total_changes() n').get().n,changes);
    const page=await call(env,'/catalog?branch_id=khujand&limit=1');assert.equal(page.body.products.length,1);assert.equal(page.body.has_more,true);assert.equal(page.body.next_offset,1);
    const second=await call(env,'/catalog?branch_id=khujand&limit=1&offset=1');assert.equal(second.body.has_more,false);
    assert.equal((await call({...env,VAG_SERVICE_INTEGRATION_PRICE_TIER:'wholesale'},'/catalog?branch_id=khujand&q=OIL-T')).body.products[0].unit_price_diram,9000);
  }finally{db.close();}
});
test('branch isolation is checked before database access',async()=>{
  const {db,env}=fixture();try{const prepared=db.prepared;
    assert.equal((await call(env,'/catalog?branch_id=dushanbe')).status,403);
    assert.equal((await buy(env,body({branch_id:'dushanbe'}))).status,403);
    assert.equal((await call(env,'/operations/'+OP+'?branch_id=dushanbe')).status,403);
    assert.equal(db.prepared,prepared);
  }finally{db.close();}
});
test('4.5 litre sale uses supplier retail, reduces stock once, records debt and no payment',async()=>{
  const {db,env}=fixture();try{const before=snapshot(db).data,result=await buy(env);
    assert.equal(result.status,201);assert.equal(result.body.amount_diram,45000);assert.equal(result.body.debt_diram,45000);assert.equal(result.body.paid_diram,0);
    assert.equal(result.body.items[0].quantity_milli,4500);assert.equal(result.body.items[0].total_diram,45000);
    const after=snapshot(db).data;assert.equal(after.products.find(p=>p.id==='oil').qty,5.5);assert.deepEqual(after.payments,before.payments);
    assert.equal(after.entries.find(e=>e.id===OP).partyId,'service-client');assert.equal(after.entries.find(e=>e.id===OP).paymentMethod,'debt');
    assert.equal(totals(after).customerDebt,450);assert.equal(operationCount(db),1);
    const status=await call(env,'/operations/'+OP+'?branch_id=khujand');assert.deepEqual(status.body,result.body);
  }finally{db.close();}
});
test('durable receipt survives reopen and price/tier changes without another sale',async()=>{
  const path=join(compiled,'durable.sqlite');let {db,env}=fixture(fixtureState(),path);
  const first=await buy(env);assert.equal(first.status,201);db.close();
  db=new D1(path);env=environment(db);try{
    const changed=snapshot(db).data;changed.products.find(p=>p.id==='oil').price=123;replaceState(db,changed);
    const before=snapshot(db),repeat=await buy({...env,VAG_SERVICE_INTEGRATION_PRICE_TIER:'wholesale'});
    assert.equal(repeat.status,200);assert.deepEqual(repeat.body,first.body);assert.deepEqual(snapshot(db),before);assert.equal(operationCount(db),1);
  }finally{db.close();}
});
test('same operation with changed payload/order is rejected and never applied twice',async()=>{
  const {db,env}=fixture();try{assert.equal((await buy(env)).status,201);const before=snapshot(db);
    for(const payload of [body({order_id:'33333333-3333-4333-8333-333333333333'}),body({items:[{product_id:'oil',quantity_milli:1000,unit_price_diram:10000}]})]){
      const r=await buy(env,payload);assert.equal(r.status,409);assert.equal(r.body.error.code,'IDEMPOTENCY_CONFLICT');
    }
    assert.deepEqual(snapshot(db),before);assert.equal(operationCount(db),1);
  }finally{db.close();}
});
test('global operation ID cannot create another sale after owner/customer change',async()=>{
  const {db,env}=fixture();try{await buy(env);const before=snapshot(db);
    const secondOwner={...env,VAG_SERVICE_INTEGRATION_LEDGER_OWNER:'another-owner'};
    const otherCustomer={...env,VAG_SERVICE_INTEGRATION_CUSTOMER_ID:'private-client'};
    for(const changed of [secondOwner,otherCustomer]){
      const r=await buy(changed);assert.equal(r.status,409);assert.equal(r.body.error.code,'OPERATION_SCOPE_CONFLICT');
      assert.equal((await call(changed,'/operations/'+OP+'?branch_id=khujand')).status,409);
    }
    assert.deepEqual(snapshot(db),before);assert.equal(db.sql.prepare('SELECT count(*) n FROM ledgers').get().n,1);assert.equal(operationCount(db),1);
  }finally{db.close();}
});
test('stale price, insufficient stock, whole-unit fractions and invalid inputs do not mutate state',async()=>{
  const {db,env}=fixture();try{const before=snapshot(db);
    const cases=[
      [body({items:[{product_id:'oil',quantity_milli:4500,unit_price_diram:6000}]}),409,'PRICE_CHANGED'],
      [body({items:[{product_id:'oil',quantity_milli:11000,unit_price_diram:10000}]}),409,'INSUFFICIENT_STOCK'],
      [body({items:[{product_id:'filter',quantity_milli:500,unit_price_diram:8000}]}),409,'WHOLE_QUANTITY_REQUIRED'],
      [body({items:[{product_id:'oil',quantity_milli:1.5,unit_price_diram:10000}]}),400,'INVALID_QUANTITY'],
      [body({items:[{product_id:'missing',quantity_milli:1000,unit_price_diram:10000}]}),409,'PRODUCT_NOT_FOUND'],
      [body({items:[...body().items,...body().items]}),400,'INVALID_PRODUCT_ID'],
      [body({paid_diram:5}),400,'INVALID_PAYLOAD'],
      [body({operation_id:'not-a-uuid'}),400,'INVALID_OPERATION_ID'],
      [body({items:Array.from({length:101},(_,i)=>({product_id:'p'+i,quantity_milli:1000,unit_price_diram:1}))}),400,'INVALID_ITEMS']
    ];
    for(const [payload,status,code] of cases){if(payload.operation_id===OP)payload.operation_id=crypto.randomUUID();const r=await buy(env,payload);assert.equal(r.status,status);assert.equal(r.body.error.code,code);assert.deepEqual(snapshot(db),before);}
    assert.equal(operationCount(db),4);
  }finally{db.close();}
});
test('payload is bounded by actual bytes and requires JSON',async()=>{
  const {db,env}=fixture();try{const before=snapshot(db);
    assert.equal((await call(env,'/purchases','POST','x'.repeat(65537))).status,413);
    assert.equal((await call(env,'/purchases','POST','{}',{'content-type':'text/plain'})).status,415);
    assert.equal((await call(env,'/purchases','POST','{')).status,400);
    assert.deepEqual(snapshot(db),before);assert.equal(operationCount(db),0);
  }finally{db.close();}
});
test('receipt insert failure rolls back stock, sale, debt and version atomically',async()=>{
  const {db,env}=fixture();try{const before=snapshot(db);db.failReceipt=true;
    const failure=await buy(env);assert.equal(failure.status,503);assert.deepEqual(snapshot(db),before);assert.equal(operationCount(db),0);
    assert.equal((await buy(env)).status,201);assert.equal(snapshot(db).data.products.find(p=>p.id==='oil').qty,5.5);assert.equal(operationCount(db),1);
  }finally{db.close();}
});
test('a silently ignored receipt INSERT aborts the purchase batch instead of acknowledging a sale',async()=>{
  const {db,env}=fixture();try{
    db.sql.exec("CREATE TRIGGER ignore_receipt BEFORE INSERT ON service_integration_operations BEGIN SELECT RAISE(IGNORE); END");
    const before=snapshot(db),result=await buy(env);
    assert.equal(result.status,503);assert.deepEqual(snapshot(db),before);assert.equal(operationCount(db),0);
    db.sql.exec('DROP TRIGGER ignore_receipt');assert.equal((await buy(env)).status,201);assert.equal(operationCount(db),1);
  }finally{db.close();}
});
test('two concurrent requests with same operation return one stored receipt',async()=>{
  const {db,env}=fixture();try{const results=await Promise.all([buy(env),buy(env)]);
    assert.deepEqual(results.map(r=>r.status).sort(),[200,201]);assert.deepEqual(results[0].body,results[1].body);
    assert.equal(operationCount(db),1);assert.equal(snapshot(db).data.products.find(p=>p.id==='oil').qty,5.5);
  }finally{db.close();}
});
test('concurrent competing operations cannot oversell',async()=>{
  const {db,env}=fixture();try{const first=body({items:[{product_id:'oil',quantity_milli:6000,unit_price_diram:10000}]});
    const second={...first,operation_id:'44444444-4444-4444-8444-444444444444'};
    const results=await Promise.all([buy(env,first),buy(env,second)]);assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
    assert.equal(operationCount(db),2);assert.equal(snapshot(db).data.products.find(p=>p.id==='oil').qty,4);
  }finally{db.close();}
});
test('ledger CAS conflict retries against new state without duplicate operation',async()=>{
  const {db,env}=fixture();try{db.beforeBatch=()=>db.sql.exec('UPDATE ledgers SET version=version+1');
    assert.equal((await buy(env)).status,201);assert.equal(snapshot(db).version,3);assert.equal(operationCount(db),1);
  }finally{db.close();}
});
test('durable rejection wins against a delayed successful batch and rolls it back',async()=>{
  const {db,env}=fixture();try{const before=snapshot(db);let rejected;
    db.beforeBatch=async()=>{
      const original=db.prepare.bind(db);let injected=false;
      db.prepare=query=>{const statement=original(query);if(query.startsWith('SELECT data,version')){const first=statement.first.bind(statement);statement.first=()=>{const row=first();if(!injected){injected=true;const changed=JSON.parse(row.data);changed.products.find(p=>p.id==='oil').price=120;return {...row,data:JSON.stringify(changed)};}return row;};}return statement;};
      rejected=await buy(env);db.prepare=original;
    };
    const delayed=await buy(env);assert.equal(rejected.status,409);assert.equal(rejected.body.status,'rejected');assert.equal(rejected.body.error.code,'PRICE_CHANGED');
    assert.equal(delayed.status,409);assert.deepEqual(delayed.body,rejected.body);assert.deepEqual(snapshot(db),before);assert.equal(operationCount(db),1);
    const status=await call(env,'/operations/'+OP+'?branch_id=khujand');assert.equal(status.status,200);assert.deepEqual(status.body,rejected.body);
  }finally{db.close();}
});
test('a committed sale wins against a racing terminal rejection',async()=>{
  const {db,env}=fixture();try{const original=db.prepare.bind(db);let changedRead=false,committed;
    db.prepare=query=>{const statement=original(query);
      if(query.startsWith('SELECT data,version')){const first=statement.first.bind(statement);statement.first=()=>{const row=first();if(!changedRead){changedRead=true;const changed=JSON.parse(row.data);changed.products.find(p=>p.id==='oil').price=120;return {...row,data:JSON.stringify(changed)};}return row;};}
      if(query.startsWith('INSERT INTO service_integration_operations')&&query.includes('VALUES')){const run=statement.run.bind(statement);statement.run=async()=>{db.prepare=original;committed=await buy(env);return run();};}
      return statement;
    };
    const raced=await buy(env);assert.equal(committed.status,201);assert.equal(raced.status,200);assert.deepEqual(raced.body,committed.body);assert.equal(operationCount(db),1);assert.equal(snapshot(db).data.products.find(p=>p.id==='oil').qty,5.5);
  }finally{db.close();}
});
test('lost unsent purchase then changed price has a durable recoverable rejection',async()=>{
  const {db,env}=fixture();try{
    // The original request never reached Oil; no business operation exists.
    assert.equal((await call(env,'/operations/'+OP+'?branch_id=khujand')).status,404);
    const changed=snapshot(db).data;changed.products.find(p=>p.id==='oil').price=120;replaceState(db,changed);const before=snapshot(db);
    const rejected=await buy(env);assert.equal(rejected.status,409);assert.equal(rejected.body.status,'rejected');assert.equal(rejected.body.error.code,'PRICE_CHANGED');
    const status=await call(env,'/operations/'+OP+'?branch_id=khujand');assert.equal(status.status,200);assert.deepEqual(status.body,rejected.body);
    assert.deepEqual((await buy(env)).body,rejected.body);assert.deepEqual(snapshot(db),before);assert.equal(operationCount(db),1);
  }finally{db.close();}
});
test('GET operations and missing schema never bootstrap a ledger or table',async()=>{
  const db=new D1();db.sql.exec('CREATE TABLE ledgers (id TEXT PRIMARY KEY,data TEXT NOT NULL,version INTEGER NOT NULL)');const env=environment(db);try{
    assert.equal((await call(env,'/operations/'+OP+'?branch_id=khujand')).status,503);
    assert.equal((await call(env,'/catalog?branch_id=khujand')).status,503);
    assert.equal(db.sql.prepare('SELECT count(*) n FROM ledgers').get().n,0);
    assert.equal(db.sql.prepare("SELECT count(*) n FROM sqlite_master WHERE name='service_integration_operations'").get().n,0);
  }finally{db.close();}
});
test('mixed sources are visibly blocked and draft stock cannot be sold',async()=>{
  let state=fixtureState();state.stockSources.balances.oil={paid:5,credit:5,unknown:0};
  const {db,env}=fixture(state);try{const before=snapshot(db);
    const catalogue=await call(env,'/catalog?branch_id=khujand&q=OIL-T');assert.equal(catalogue.body.products[0].purchase_blocked_code,'STOCK_SOURCE_AMBIGUOUS');
    assert.equal((await buy(env)).body.error.code,'STOCK_SOURCE_AMBIGUOUS');assert.deepEqual(snapshot(db),before);
    state=snapshot(db).data;state.products.find(p=>p.id==='oil').qty=0;state.stockSources.balances.oil={paid:0,credit:0,unknown:0};state.cashierIncomingStock={oil:{paid:0,credit:10,unknown:0}};replaceState(db,state);
    const result=await buy(env,body({operation_id:crypto.randomUUID()}));assert.equal(result.status,409);assert.equal(result.body.error.code,'INSUFFICIENT_STOCK');assert.equal(operationCount(db),2);
  }finally{db.close();}
});
test('bulk sale uses existing package consumption instead of a separate stock decrement',async()=>{
  const state=fixtureState();state.packageLots=[{id:'lot',productId:'oil',sourceId:'source-purchase',kind:'canister',volume:5,sealed:2,opened:[],stockOrigin:'credit'}];
  const {db,env}=fixture(state);try{assert.equal((await buy(env)).status,201);const next=snapshot(db).data;
    assert.equal(next.products.find(p=>p.id==='oil').qty,5.5);assert.equal(next.packageLots[0].sealed,1);assert.deepEqual(next.packageLots[0].opened,[0.5]);
  }finally{db.close();}
});
test('per-line dirams persist into reports, partial returns and full debt reversal; native rounding unchanged',async()=>{
  let state=fixtureState();const items=[];
  for(let i=0;i<5;i++){
    const id='fraction-'+i,price=i===4?1:0.01,quantity_milli=i===4?1004:600;
    state=apply(state,{type:'product',name:id,article:id,category:'Test',unit:'л',price,wholesale:price},{id});
    state=apply(state,{type:'purchase',partyId:'supplier',lines:[{id,qty:10,price:0,retail:price,wholesale:price}],paid:0},{id:'purchase-'+i});
    items.push({product_id:id,quantity_milli,unit_price_diram:Math.round(price*100)});
  }
  const native=apply(state,{type:'sale',partyId:'service-client',lines:items.map(l=>({id:l.product_id,qty:l.quantity_milli/1000,price:l.unit_price_diram/100})),paid:0,received:0,paymentMethod:'debt'},{id:'native-sale'});
  assert.equal(native.entries.find(e=>e.id==='native-sale').total,1.03);assert.equal(native.entries.find(e=>e.id==='native-sale').moneyRounding,undefined);
  const legacy={id:'legacy-native',type:'sale',status:'posted',total:1.23,cost:0,discount:0,service:0,lines:[{id:'oil',qty:1.2345,price:1,cost:0}]};
  assert.equal(returnQuote(state,legacy,[{id:'oil',qty:0.5}]).total,0.5,'ordinary historical quantities keep their existing precision rules');
  const {db,env}=fixture(state);try{
    const result=await buy(env,body({items}));assert.equal(result.status,201);assert.equal(result.body.amount_diram,104);assert.deepEqual(result.body.items.map(l=>l.total_diram),[1,1,1,1,100]);
    let next=snapshot(db).data;const sale=next.entries.find(e=>e.id===OP);assert.equal(sale.moneyRounding,'per_line');assert.equal(sale.total,1.04);
    assert.deepEqual(saleLineAmounts(sale).map(l=>Math.round(l.revenue*100)),[1,1,1,1,100]);
    assert.equal(totals(next).customerDebt,1.04);assert.equal(sale.serviceIntegration.operationId,OP);
    assert.throws(()=>apply(next,{type:'return',target:OP,lines:[{id:items[0].product_id,qty:0.3}]}),/связан с VAG Service/);
    // Independently test normal per-line arithmetic without the integration lock.
    next=apply(state,{type:'sale',partyId:'service-client',lines:items.map(l=>({id:l.product_id,qty:l.quantity_milli/1000,price:l.unit_price_diram/100})),paid:0,received:0,paymentMethod:'debt'},{id:OP,saleRounding:'per_line'});
    for(const item of items){const qty=item.quantity_milli/1000;const half=qty/2;
      next=apply(next,{type:'return',target:OP,lines:[{id:item.product_id,qty:half}]});
      next=apply(next,{type:'return',target:OP,lines:[{id:item.product_id,qty:half}]});
      assert.equal(next.products.find(p=>p.id===item.product_id).qty,10);
      assert.equal(productSales(next.entries,item.product_id).revenue,0);
    }
    assert.equal(totals(next).customerDebt,0);assert.equal(next.entries.filter(e=>e.type==='sale_return').reduce((n,e)=>n+Math.round(e.total*100),0),104);
    assert.deepEqual(next.payments,state.payments);
    assert.equal(returnQuote(next,next.entries.find(e=>e.id===OP),[]).total,0);
  }finally{db.close();}
});

test('ordinary actions cannot pay, return, edit or delete a linked integration sale',async()=>{
 const {db,env}=fixture();try{
  assert.equal((await buy(env)).status,201);const state=snapshot(db).data,before=structuredClone(state);
  for(const action of [
   {type:'payment',id:OP,amount:1,account:'cash'},
   {type:'payment',target:OP,amount:1,account:'cash'},
   {type:'payment_party',partyId:'service-client',amount:1,account:'cash'},
   {type:'return',target:OP,lines:[{id:'oil',qty:1}]},
   {type:'delete_sale',id:OP}, {type:'edit_sale',id:OP}, {type:'cancel_sale',id:OP}
  ]){assert.throws(()=>apply(state,action),/связан с VAG Service/);assert.deepEqual(state,before);}
  const native=apply(fixtureState(),{type:'sale',partyId:'service-client',lines:[{id:'oil',qty:1,price:100}],paid:0,received:0,paymentMethod:'debt',serviceIntegration:{provider:'vag-service',operationId:'forged'}},{id:'ordinary'});
  assert.equal(native.entries.find(e=>e.id==='ordinary').serviceIntegration,undefined);
  const paid=apply(native,{type:'payment_party',partyId:'service-client',amount:1,account:'cash'});assert.equal(totals(paid).customerDebt,99);
 }finally{db.close();}
});
