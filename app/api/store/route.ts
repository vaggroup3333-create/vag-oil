import {principalActor} from '../../../lib/sale-actor';
import {draftStock} from '../../../lib/draft-stock';
import { env } from 'cloudflare:workers';
import {savePaidStockDraft} from '../../../lib/paid-stock-store';
import {workingModeError} from '../../../lib/working-ledger';
import {sessionPrincipal} from '../../../lib/password-auth';
import type {AdminPermission} from '../../../lib/admin-permissions';
import {adminActionPermissions,hasAdminPermission} from '../../../lib/admin-permissions';
import {isSameOrigin} from '../../../lib/request-security';
import type {State,Entry} from '../../../lib/ledger';
import {initial,apply,normalize,purchaseUnpostReason} from '../../../lib/ledger';
export const dynamic='force-dynamic';
export async function GET(req:Request){return handle(req,false)}
export async function POST(req:Request){return handle(req,true)}
async function handle(req:Request,write:boolean){
 const principal=await sessionPrincipal(req,env);if(!principal)return Response.json({error:'Войдите по логину и паролю'},{status:401});
 if(principal.role==='cashier')return Response.json({error:'Кассиру доступен только интерфейс кассы'},{status:403});
 const user=principal.owner;
 const modeError=workingModeError(req);if(modeError)return modeError;const key=user+':live';const db=env.DB!;
 try{
  await db.prepare('INSERT OR IGNORE INTO ledgers (id,data,version) VALUES (?,?,0)').bind(key,JSON.stringify(initial(false))).run();
  const row=await db.prepare('SELECT data,version FROM ledgers WHERE id=?').bind(key).first<{data:string,version:number}>();
  if(!row)throw Error('Не удалось открыть учёт');let data=normalize(JSON.parse(row.data));
  if(write){
   if(!isSameOrigin(req))return Response.json({error:'Запрос отклонён'},{status:403});
   const body=await req.json() as any;
   if(!body||typeof body!=='object'||Array.isArray(body)||!body.action||typeof body.action!=='object'||Array.isArray(body.action))return Response.json({error:'Некорректная операция'},{status:400});
   if(principal.role==='director'&&['paid_stock_draft_save','paid_stock_draft_post'].includes(body.action.type)){
    const saved=await savePaidStockDraft(db,key,body.action,principal.login);return Response.json(saved,{headers:{'Cache-Control':'no-store'}});
   }
   if(body.version!==row.version)return Response.json({error:'Данные изменились. Обновите страницу и повторите.'},{status:409});
   if(principal.role==='administrator'){
    const reason=adminActionError(body.action,data,principal.permissions);
    if(reason)return Response.json({error:reason},{status:403});
    // A hidden planned payment must never be replaced with the redacted zero.
    // Reading financial data grants no right to change a planned payment either.
    if(body.action.type==='draft_save'){
     const draft=data.entries.find(e=>e.id===body.action.id&&e.status==='draft');body.action.paid=draft?.draftPaid??0;
    }
   }
   data=apply(data,body.action,{role:principal.role,actor:principal.login,cashier:principalActor(principal)});
   const r=principal.role==='administrator'
    ?await db.prepare('UPDATE ledgers SET data=?,version=version+1 WHERE id=? AND version=? AND ((?=0 AND NOT EXISTS (SELECT 1 FROM pos_admin_access WHERE id=1)) OR EXISTS (SELECT 1 FROM pos_admin_access WHERE id=1 AND revision=?))').bind(JSON.stringify(data),key,row.version,principal.adminPolicyRevision,principal.adminPolicyRevision).run()
    :await db.prepare('UPDATE ledgers SET data=?,version=version+1 WHERE id=? AND version=?').bind(JSON.stringify(data),key,row.version).run();
   if(!r.meta.changes)return Response.json({error:'Данные или права доступа изменились. Обновите страницу.'},{status:409});
  }
  return Response.json({data:principal.role==='administrator'&&!hasAdminPermission(principal.permissions,'finances.view')?hideFinancialData(data):data,version:row.version+(write?1:0),...(principal.role==='administrator'?{permissions:principal.permissions}:{})},{headers:{'Cache-Control':'no-store'}});
 }catch(e){return Response.json({error:(e as Error).message},{status:(e as any).code==='PAID_DRAFT_CONFLICT'?409:400});}
}

function adminActionError(action:any,state:State,permissions:AdminPermission[]|undefined){
 const allowed=(id:AdminPermission)=>hasAdminPermission(permissions,id);
 const permission=typeof action.type==='string'?adminActionPermissions[action.type]:undefined;
 if(!permission||!allowed(permission))return 'У администратора нет права на эту операцию';
 if(action.type==='product'){
  const old=state.products.find(p=>p.id===action.id);
  if(action.initialPurchase&&!allowed('purchases.edit'))return 'Для прихода из карточки товара нужно право изменять накладные';
  if(action.imageKey!==undefined&&String(action.imageKey||'')!==String(old?.imageKey||'')&&!allowed('photos.upload'))return 'У администратора нет права менять фотографию';
  const category=String(action.category??'').trim().toLocaleLowerCase('ru');
  if(category&&!(state.categories||[]).some(c=>c.toLocaleLowerCase('ru')===category)&&!allowed('categories.edit'))return 'Для новой категории нужно отдельное право';
 }
 if(action.type==='sale'&&action.walkIn&&!action.partyId&&!state.parties.some(p=>p.kind==='client'&&p.name==='Наличный клиент')&&!allowed('parties.edit'))return 'Для нового клиента нужно право изменять клиентов и поставщиков';
 if(action.type==='unpost_purchase'){
  const entry=state.entries.find(e=>e.id===action.id&&e.type==='purchase');
  if(!entry||entry.openingOwnerDebt||Number(entry.paid||0)!==0||Number(entry.initialPaid||0)!==0||state.payments.some(p=>p.target===entry.id))return 'Администратор может возвращать в черновик только накладные без платежей. Денежные операции выполняет директор.';
  const reason=purchaseUnpostReason(state,entry);if(reason)return reason;
 }
 if(action.type==='draft_post'){
  const draft=state.entries.find(e=>e.id===action.id&&e.type==='purchase'&&e.status==='draft');
  if(Number(draft?.draftPaid||0)!==0)return 'В черновике запланирована оплата. Проведение доступно директору.';
  if(draft&&!allowed('purchases.edit')&&!sameDraftContent(action,draft,state))return 'Без права изменять накладные можно провести только сохранённый черновик';
  if(!allowed('products.edit')&&(action.lines||[]).some((line:any)=>{
   const product=state.products.find(p=>p.id===line.id);return product&&(Number(line.retail??product.price)!==product.price||Number(line.wholesale??product.wholesale)!==product.wholesale);
  }))return 'Для изменения цен товаров нужно право изменять товары';
 }
 if(['sale','draft_post'].includes(action.type)){
  if(Number(action.paid||0)!==0||Number(action.received||0)!==0||(action.lines||[]).some((line:any)=>Number(line.expense||0)!==0)||(action.paymentMethod&&action.paymentMethod!=='debt'))return 'Администратор может оформлять документы без оплаты и расхода из кассы. Денежные операции выполняет директор.';
 }
 return '';
}
function sameDraftContent(action:any,draft:Entry,state:State){
 const text=(value:any)=>String(value??'').trim().slice(0,300),number=(value:any)=>Number(value??0);
 const localDay=(value:string)=>new Date(Date.parse(value)+5*3600000).toISOString().slice(0,10);
 const line=(value:any)=>{const product=state.products.find(p=>p.id===value.id);return {id:value.id,kind:value.kind==='service'?'service':'product',qty:number(value.qty),price:number(value.price),discount:number(value.discount),expense:number(value.expense),retail:number(value.retail??product?.price),wholesale:number(value.wholesale??product?.wholesale),packaging:value.packaging?{kind:value.packaging.kind,volume:number(value.packaging.volume),count:number(value.packaging.count),unitPrice:number(value.packaging.unitPrice)}:null};};
 return text(action.partyId||draft.partyId)===text(draft.partyId)&&text(action.date)===localDay(draft.date)&&['car','mileage','note','account','expenseAccount'].every(key=>text(action[key])===text((draft as any)[key]))&&(action.discountMode==='percent'?'percent':'amount')===(draft.discountMode==='percent'?'percent':'amount')&&number(action.discountValue??action.discount)===number(draft.discountValue??draft.discount)&&JSON.stringify((action.lines||[]).map(line))===JSON.stringify(draft.lines.map(line));
}

function hideFinancialData(state:any){
 const copy=structuredClone(state),moneyFields=['total','paid','credit','cost','service','discount','discountValue','expenses','received','change','draftPaid','initialPaid','refund','variance','beforeCost','afterCost','returnCostRounding','openingOwnerDebtExpense'];
 copy.cashierIncomingStock=draftStock(state);
 for(const p of copy.products||[])if(p.stockValue!==undefined)p.stockValue=0;
 if(copy.stockAdvances)copy.stockAdvances=copy.stockAdvances.map((x:any)=>({...x,estimate:0,settlements:x.settlements.map((r:any)=>({...r,cost:0}))}));
 delete copy.paidStockDrafts;
 for(const entry of copy.entries||[]){
  const hideAmounts=entry.openingOwnerDebt||['sale','sale_return','purchase_return','purchase_return_reversal','opening_stock','opening_stock_reversal','expense','expense_reversal','income','receipt','payout','transfer','cash_in','cash_out','inventory','writeoff'].includes(entry.type);
  if(hideAmounts){for(const key of moneyFields)if(key in entry)entry[key]=0;for(const line of entry.lines||[]){for(const key of ['price','cost','returnCostAmount','discount','expense','retail','wholesale'])if(key in line)line[key]=0;if(line.packaging)line.packaging.unitPrice=0;}}
  else for(const key of ['paid','initialPaid','draftPaid'])if(key in entry)entry[key]=0;
  if(entry.openingStockSnapshot){entry.openingStockSnapshot.beforeCost=0;entry.openingStockSnapshot.afterCost=0;}
  for(const snapshot of entry.openingStockSnapshots||[]){snapshot.beforeCost=0;snapshot.afterCost=0;}
  for(const payment of entry.deletedPayments||[])payment.amount=0;
  for(const stock of entry.deletionStock||[])for(const key of ['beforeCost','afterCost'])stock[key]=0;
 }
 for(const payment of copy.payments||[])payment.amount=0;
 for(const shift of copy.shifts||[]){delete shift.expected;delete shift.actual;}
 return copy;
}
