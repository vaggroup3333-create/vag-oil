import {apply, normalize} from './ledger';
import type {State, Product} from './ledger';
import {stockBalance} from './stock-sources';

/** Disabled by default. This adapter never accepts a browser/director session. */
export type ServiceIntegrationEnv = {
  DB?: D1Database;
  VAG_SERVICE_INTEGRATION_ENABLED?: string;
  VAG_SERVICE_INTEGRATION_TOKEN?: string;
  VAG_SERVICE_INTEGRATION_LEDGER_OWNER?: string;
  VAG_SERVICE_INTEGRATION_CUSTOMER_ID?: string;
  VAG_SERVICE_INTEGRATION_PRICE_TIER?: string;
};
type Config = {db:D1Database; ledgerId:string; customerId:string; tier:'retail'|'wholesale'; scope:string};
type Item = {product_id:string; quantity_milli:number; unit_price_diram:number};
type Purchase = {operation_id:string; branch_id:'khujand'; order_id:string; items:Item[]};
type ReceiptItem = Item & {name:string; article:string; unit:string; quantity_scale:1000|1; total_diram:number};
type Receipt = {version:1; operation_id:string; branch_id:'khujand'; order_id:string; sale_id:string; sale_number:string; currency:'TJS'; amount_diram:number; paid_diram:0; debt_diram:number; items:ReceiptItem[]};
type Rejection = {version:1; operation_id:string; branch_id:'khujand'; order_id:string; status:'rejected'; error:{code:string;message:string}};
type Outcome = Receipt|Rejection;
type OperationRow = {ledger_id:string; operation_id:string; sale_id:string; payload_hash:string; scope:string; branch_id:string; order_id:string; customer_id:string; receipt_json:string};
const BRANCH = 'khujand' as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY = 65536;
const MAX_ITEMS = 100;
const MAX_PRICE = 99_999_999;
const MAX_AMOUNT = 99_999_999;
const MAX_QUANTITY = 1_000_000_000;
const terminalRejections = new Set(['PRICE_CHANGED','INSUFFICIENT_STOCK','PRODUCT_NOT_FOUND','WHOLE_QUANTITY_REQUIRED','STOCK_SOURCE_AMBIGUOUS','STOCK_CONFLICT','AMOUNT_LIMIT']);
const responseHeaders = {'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff'};
class ApiError extends Error {
  readonly status:number;
  readonly code:string;
  constructor(status:number, code:string, message:string) {super(message);this.status=status;this.code=code;}
}
function fail(status:number, code:string, message:string):never {throw new ApiError(status,code,message);}
function json(value:unknown,status=200) {return Response.json(value,{status,headers:responseHeaders});}
function errorResponse(error:unknown) {
  if(error instanceof ApiError) return json({version:1,error:{code:error.code,message:error.message}},error.status);
  // Do not disclose SQL, the owner key, tokens, or unrelated business records.
  return json({version:1,error:{code:'STORE_UNAVAILABLE',message:'Учёт VAG Oil временно недоступен. Проверьте результат по тому же номеру операции.'}},503);
}
async function hash(value:string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)));
  return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
}
async function equalSecret(received:string,expected:string) {
  const a = await hash(received), b = await hash(expected);
  let difference=0;for(let i=0;i<a.length;i++) difference |= a.charCodeAt(i)^b.charCodeAt(i);
  return difference===0;
}
async function authorize(req:Request,env:ServiceIntegrationEnv):Promise<Config> {
  if(env.VAG_SERVICE_INTEGRATION_ENABLED!=='1') fail(404,'INTEGRATION_DISABLED','Подключение VAG Service выключено.');
  const expected=env.VAG_SERVICE_INTEGRATION_TOKEN||'';
  if(expected.length<32||expected.length>256||/\s/.test(expected)) fail(503,'INTEGRATION_NOT_CONFIGURED','Подключение VAG Service не настроено.');
  const header=req.headers.get('authorization')||'';
  const match=/^Bearer ([^\s]{1,256})$/.exec(header);
  if(!match||!await equalSecret(match[1],expected)) fail(401,'UNAUTHORIZED','Нет доступа к подключению VAG Service.');
  const owner=env.VAG_SERVICE_INTEGRATION_LEDGER_OWNER||'', customerId=env.VAG_SERVICE_INTEGRATION_CUSTOMER_ID||'';
  const tier=env.VAG_SERVICE_INTEGRATION_PRICE_TIER||'retail';
  if(!env.DB||!owner||owner.length>200||owner.trim()!==owner||/[\u0000-\u001f]/.test(owner)||!customerId||customerId.length>128||customerId.trim()!==customerId||/[\u0000-\u001f]/.test(customerId)||!['retail','wholesale'].includes(tier)) {
    fail(503,'INTEGRATION_NOT_CONFIGURED','Подключение VAG Service не настроено.');
  }
  return {db:env.DB,ledgerId:owner+':live',customerId,tier:tier as 'retail'|'wholesale',scope:JSON.stringify(['vag-service-v1',BRANCH,customerId])};
}
function branch(value:unknown) {
  if(value!==BRANCH) fail(403,'BRANCH_FORBIDDEN','Подключение доступно только филиалу Худжанд.');
}
function uuid(value:unknown,code:string):string {
  if(typeof value!=='string'||!UUID.test(value)) fail(400,code,'Нужен корректный UUID операции или заказ-наряда.');
  return value.toLowerCase();
}
function object(value:unknown):value is Record<string,unknown> {return !!value&&typeof value==='object'&&!Array.isArray(value);}
function exactKeys(value:Record<string,unknown>,keys:string[]) {
  if(Object.keys(value).some(k=>!keys.includes(k))||keys.some(k=>!Object.prototype.hasOwnProperty.call(value,k))) fail(400,'INVALID_PAYLOAD','Проверьте поля запроса.');
}
function integer(value:unknown,min:number,max:number):value is number {return typeof value==='number'&&Number.isSafeInteger(value)&&value>=min&&value<=max;}
async function readJson(req:Request):Promise<unknown> {
  if(!/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type')||'')) fail(415,'JSON_REQUIRED','Требуется JSON-запрос.');
  const declared=req.headers.get('content-length');
  if(declared!==null&&(!/^\d+$/.test(declared)||Number(declared)>MAX_BODY)) fail(413,'PAYLOAD_TOO_LARGE','Запрос слишком большой.');
  if(!req.body) fail(400,'INVALID_JSON','Пустой запрос.');
  const reader=req.body.getReader(),chunks:Uint8Array[]=[];let length=0;
  try {
    for(;;){const {value,done}=await reader.read();if(done)break;length+=value.byteLength;if(length>MAX_BODY){await reader.cancel();fail(413,'PAYLOAD_TOO_LARGE','Запрос слишком большой.');}chunks.push(value);}
  } finally {reader.releaseLock();}
  const bytes=new Uint8Array(length);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
  try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{fail(400,'INVALID_JSON','Некорректный JSON-запрос.');}
}
function parsePurchase(raw:unknown):Purchase {
  if(!object(raw)) fail(400,'INVALID_PAYLOAD','Проверьте запрос закупки.');
  exactKeys(raw,['operation_id','branch_id','order_id','items']);branch(raw.branch_id);
  const operation_id=uuid(raw.operation_id,'INVALID_OPERATION_ID'),order_id=uuid(raw.order_id,'INVALID_ORDER_ID');
  if(!Array.isArray(raw.items)||!raw.items.length||raw.items.length>MAX_ITEMS) fail(400,'INVALID_ITEMS','Нужно от 1 до 100 строк товаров.');
  const seen=new Set<string>();
  const items=raw.items.map(item=>{
    if(!object(item)) fail(400,'INVALID_ITEMS','Проверьте строки товаров.');
    exactKeys(item,['product_id','quantity_milli','unit_price_diram']);
    if(typeof item.product_id!=='string'||!item.product_id||item.product_id.length>128||item.product_id.trim()!==item.product_id||/[\u0000-\u001f]/.test(item.product_id)||seen.has(item.product_id)) fail(400,'INVALID_PRODUCT_ID','Товар должен встречаться в запросе один раз.');
    if(!integer(item.quantity_milli,1,MAX_QUANTITY)) fail(400,'INVALID_QUANTITY','Количество укажите целым числом тысячных долей.');
    if(!integer(item.unit_price_diram,0,MAX_PRICE)) fail(400,'INVALID_PRICE','Цену укажите целым числом дирам.');
    seen.add(item.product_id);return {product_id:item.product_id,quantity_milli:item.quantity_milli,unit_price_diram:item.unit_price_diram};
  }).sort((a,b)=>a.product_id<b.product_id?-1:a.product_id>b.product_id?1:0);
  return {operation_id,branch_id:BRANCH,order_id,items};
}
async function readLedger(c:Config) {
  // No CREATE, INSERT OR IGNORE, bootstrap, or migration on GET/POST.
  const row=await c.db.prepare('SELECT data,version FROM ledgers WHERE id=?').bind(c.ledgerId).first<{data:string;version:number}>();
  if(!row) fail(503,'LEDGER_NOT_CONFIGURED','Рабочий учёт для подключения не найден.');
  const data=normalize(JSON.parse(row.data));
  if(!data.parties.some(p=>p.id===c.customerId&&p.kind==='client')) fail(503,'CUSTOMER_NOT_CONFIGURED','Клиент VAG Service для передачи товаров не настроен.');
  return {data,version:row.version};
}
function quantityScale(p:Product):1000|1 {return p.wholeOnly?1:1000;}
function stockMilli(p:Product) {
  if(!Number.isFinite(p.qty)||Math.abs(p.qty*1000-Math.round(p.qty*1000))>0.00001||!Number.isSafeInteger(Math.round(p.qty*1000))) fail(503,'INVALID_CATALOG_DATA','В остатках товара требуется проверка.');
  return Math.max(0,Math.round(p.qty*1000));
}
function priceDiram(p:Product,c:Config) {
  const price=c.tier==='wholesale'?p.wholesale:p.price,value=Math.round(price*100);
  if(!Number.isFinite(price)||!integer(value,0,MAX_PRICE)||Math.abs(price*100-value)>0.00001) fail(503,'INVALID_CATALOG_DATA','В цене товара требуется проверка.');
  return value;
}
function purchaseBlock(data:State,p:Product) {
  const sources=stockBalance(data,p.id),available=['paid','credit','unknown'].filter(k=>sources[k as keyof typeof sources]>0);
  return stockMilli(p)>0&&available.length!==1?{purchase_blocked_code:'STOCK_SOURCE_AMBIGUOUS',purchase_blocked_reason:'В VAG Oil нужно уточнить источник остатка: оплаченный или полученный в долг.'}:{};
}
function singleQuery(url:URL,name:string,required=false) {
  const values=url.searchParams.getAll(name);
  if(values.length>1||required&&!values.length) fail(400,'INVALID_QUERY','Проверьте параметры запроса.');
  return values[0];
}
async function catalogue(url:URL,c:Config) {
  branch(singleQuery(url,'branch_id',true));
  const q=(singleQuery(url,'q')||'').trim().toLocaleLowerCase('ru');
  if(q.length>120) fail(400,'INVALID_QUERY','Поисковый запрос слишком длинный.');
  const limitRaw=singleQuery(url,'limit')||'50',offsetRaw=singleQuery(url,'offset')||'0';
  if(!/^\d{1,3}$/.test(limitRaw)||!/^\d{1,9}$/.test(offsetRaw)||!integer(Number(limitRaw),1,100)) fail(400,'INVALID_QUERY','Проверьте страницу каталога.');
  const limit=Number(limitRaw),offset=Number(offsetRaw),row=await readLedger(c);
  const products=row.data.products.filter(p=>!q||[p.id,p.article,p.name,p.code,p.barcode,p.qrCode||''].some(x=>String(x).toLocaleLowerCase('ru').includes(q))).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  const selected=products.slice(offset,offset+limit).map(p=>({id:p.id,article:p.article,name:p.name,unit:p.unit,quantity_scale:quantityScale(p),stock_milli:stockMilli(p),unit_price_diram:priceDiram(p,c),...purchaseBlock(row.data,p)}));
  const has_more=offset+limit<products.length;
  return json({version:1,branch_id:BRANCH,currency:'TJS',price_tier:c.tier,products:selected,has_more,next_offset:has_more?offset+limit:null});
}
async function operation(c:Config,id:string) {
  return c.db.prepare('SELECT ledger_id,operation_id,sale_id,payload_hash,scope,branch_id,order_id,customer_id,receipt_json FROM service_integration_operations WHERE operation_id=?').bind(id).first<OperationRow>();
}
function savedReceipt(row:OperationRow,c:Config,payloadHash?:string):Outcome {
  if(row.ledger_id!==c.ledgerId||row.scope!==c.scope||row.branch_id!==BRANCH||row.customer_id!==c.customerId) fail(409,'OPERATION_SCOPE_CONFLICT','Номер операции относится к другой настройке подключения.');
  if(payloadHash!==undefined&&row.payload_hash!==payloadHash) fail(409,'IDEMPOTENCY_CONFLICT','Номер операции уже использован для другой закупки.');
  const result=JSON.parse(row.receipt_json) as Outcome;
  if(result.version!==1||result.branch_id!==BRANCH||result.order_id!==row.order_id||result.operation_id!==row.operation_id) fail(503,'INVALID_RECEIPT','Сохранённое подтверждение требует проверки.');
  if('status' in result&&result.status==='rejected') {
    if(row.sale_id!==''||!result.error||!terminalRejections.has(result.error.code)||typeof result.error.message!=='string') fail(503,'INVALID_RECEIPT','Сохранённое подтверждение требует проверки.');
    return result;
  }
  const receipt=result as Receipt;
  if(receipt.sale_id!==row.sale_id||receipt.currency!=='TJS'||receipt.paid_diram!==0||!integer(receipt.amount_diram,0,MAX_AMOUNT)||receipt.debt_diram!==receipt.amount_diram||!Array.isArray(receipt.items)||receipt.items.reduce((sum,line)=>sum+line.total_diram,0)!==receipt.amount_diram) fail(503,'INVALID_RECEIPT','Сохранённое подтверждение требует проверки.');
  return result;
}
function postOutcome(outcome:Outcome){return json(outcome,'status' in outcome&&outcome.status==='rejected'?409:200);}
async function recordRejection(c:Config,payload:Purchase,payloadHash:string,error:ApiError):Promise<Outcome> {
  const outcome:Rejection={version:1,operation_id:payload.operation_id,branch_id:BRANCH,order_id:payload.order_id,status:'rejected',error:{code:error.code,message:error.message}};
  try {
    await c.db.prepare('INSERT INTO service_integration_operations (ledger_id,operation_id,payload_hash,scope,branch_id,order_id,customer_id,sale_id,receipt_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)').bind(c.ledgerId,payload.operation_id,payloadHash,c.scope,BRANCH,payload.order_id,c.customerId,'',JSON.stringify(outcome),new Date().toISOString()).run();
    return outcome;
  } catch(failure) {
    const saved=await operation(c,payload.operation_id);
    if(saved)return savedReceipt(saved,c,payloadHash);
    throw failure;
  }
}
async function operationStatus(url:URL,id:string,c:Config) {
  branch(singleQuery(url,'branch_id',true));const opId=uuid(id,'INVALID_OPERATION_ID'),saved=await operation(c,opId);
  if(!saved) fail(404,'OPERATION_NOT_FOUND','Операция с таким номером пока не найдена.');
  return json(savedReceipt(saved,c));
}
function receiptLines(payload:Purchase,data:State,c:Config) {
  const lines:ReceiptItem[]=[];
  for(const item of payload.items) {
    const p=data.products.find(p=>p.id===item.product_id);
    if(!p) fail(409,'PRODUCT_NOT_FOUND','Товар из запроса больше не доступен в VAG Oil.');
    if(item.unit_price_diram!==priceDiram(p,c)) fail(409,'PRICE_CHANGED','Цена VAG Oil изменилась. Обновите каталог и проверьте закупку.');
    if(p.wholeOnly&&item.quantity_milli%1000!==0) fail(400,'WHOLE_QUANTITY_REQUIRED','Штучный товар можно передавать только целиком.');
    if(item.quantity_milli>stockMilli(p)) fail(409,'INSUFFICIENT_STOCK','Недостаточно подтверждённого остатка в VAG Oil.');
    if(purchaseBlock(data,p).purchase_blocked_code) fail(409,'STOCK_SOURCE_AMBIGUOUS','В VAG Oil нужно уточнить источник остатка: оплаченный или полученный в долг.');
    const numerator=BigInt(item.quantity_milli)*BigInt(item.unit_price_diram);
    lines.push({...item,name:p.name,article:p.article,unit:p.unit,quantity_scale:quantityScale(p),total_diram:Number((numerator+BigInt(500))/BigInt(1000))});
  }
  const total=lines.reduce((sum,line)=>sum+line.total_diram,0);
  if(!integer(total,0,MAX_AMOUNT)) fail(400,'AMOUNT_LIMIT','Сумма закупки слишком велика.');
  return {lines,total};
}
async function purchase(req:Request,c:Config) {
  const payload=parsePurchase(await readJson(req)),payloadHash=await hash(JSON.stringify(payload));
  try {
  for(let attempt=0;attempt<5;attempt++) {
    const existing=await operation(c,payload.operation_id);
    if(existing) return postOutcome(savedReceipt(existing,c,payloadHash));
    const row=await readLedger(c);
    if(row.data.entries.some(e=>e.id===payload.operation_id)) {
      const recorded=await operation(c,payload.operation_id);
      if(recorded) return postOutcome(savedReceipt(recorded,c,payloadHash));
      fail(409,'SALE_ID_CONFLICT','Номер операции уже занят документом VAG Oil.');
    }
    const {lines,total}=receiptLines(payload,row.data,c),now=new Date().toISOString();
    let data:State;
    try {
      data=apply(row.data,{type:'sale',partyId:c.customerId,walkIn:false,allowDraftStock:false,lines:lines.map(l=>({id:l.product_id,qty:l.quantity_milli/1000,price:l.unit_price_diram/100,discount:0})),discountMode:'amount',discountValue:0,paid:0,received:0,paymentMethod:'debt',note:'VAG Service · Худжанд · заказ '+payload.order_id+' · операция '+payload.operation_id},{id:payload.operation_id,now,role:'administrator',actor:'service-integration:khujand',saleRounding:'per_line',serviceIntegration:{provider:'vag-service',operationId:payload.operation_id,branchId:BRANCH,orderId:payload.order_id}});
    } catch {fail(409,'STOCK_CONFLICT','Не удалось провести передачу по текущим остаткам VAG Oil. Обновите каталог и проверьте товар.');}
    const sale=data.entries.find(e=>e.id===payload.operation_id)!;
    if(!sale||Math.round(sale.total*100)!==total||sale.paid!==0||data.payments.length!==row.data.payments.length) fail(503,'LEDGER_RESULT_MISMATCH','Результат расчёта требует проверки; закупка не сохранена.');
    const receipt:Receipt={version:1,operation_id:payload.operation_id,branch_id:BRANCH,order_id:payload.order_id,sale_id:sale.id,sale_number:sale.number,currency:'TJS',amount_diram:total,paid_diram:0,debt_diram:total,items:lines};
    try {
      const result=await c.db.batch([
        c.db.prepare('UPDATE ledgers SET data=?,version=version+1 WHERE id=? AND version=?').bind(JSON.stringify(data),c.ledgerId,row.version),
        c.db.prepare('INSERT INTO service_integration_operations (ledger_id,operation_id,payload_hash,scope,branch_id,order_id,customer_id,sale_id,receipt_json,created_at) SELECT ?,?,?,?,?,?,?,?,?,? WHERE changes()=1').bind(c.ledgerId,payload.operation_id,payloadHash,c.scope,BRANCH,payload.order_id,c.customerId,sale.id,JSON.stringify(receipt),now)
      ]);
      if(result[0].meta.changes) return json(receipt,201);
    } catch(error) {
      // A same-operation race can violate the unique key. D1 batch rolls back both statements.
      const saved=await operation(c,payload.operation_id);
      if(saved) return postOutcome(savedReceipt(saved,c,payloadHash));
      throw error;
    }
  }
  fail(409,'LEDGER_BUSY','Учёт занят. Повторите запрос с тем же номером операции.');
  } catch(error) {
    // Recheck after a definite validation/CAS rejection in case a concurrent retry committed.
    if(error instanceof ApiError&&error.status>=400&&error.status<500) {
      const saved=await operation(c,payload.operation_id);
      if(saved) return postOutcome(savedReceipt(saved,c,payloadHash));
      if(terminalRejections.has(error.code)) return postOutcome(await recordRejection(c,payload,payloadHash,error));
    }
    throw error;
  }
}

export async function serviceIntegration(req:Request,env:ServiceIntegrationEnv):Promise<Response> {
  try {
    const c=await authorize(req,env),url=new URL(req.url);
    const match=/^(?:\/vag-oil)?\/api\/service-integration(\/.*)?$/.exec(url.pathname),path=match?.[1]||'';
    if(!match) fail(404,'ENDPOINT_NOT_FOUND','Метод подключения не найден.');
    if(req.method==='GET'&&path==='/catalog') return await catalogue(url,c);
    if(req.method==='GET'&&/^\/operations\/[^/]+$/.test(path)) return await operationStatus(url,path.slice('/operations/'.length),c);
    if(req.method==='POST'&&path==='/purchases') return await purchase(req,c);
    if(['/catalog','/purchases'].includes(path)||path.startsWith('/operations/')) fail(405,'METHOD_NOT_ALLOWED','Метод запроса не поддерживается.');
    fail(404,'ENDPOINT_NOT_FOUND','Метод подключения не найден.');
  } catch(error) {return errorResponse(error);}
}
