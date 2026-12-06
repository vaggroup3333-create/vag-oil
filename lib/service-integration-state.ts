import type {State,Entry} from './ledger';

export type IntegrationState={head_operation_id:string,purchase_total_diram:number,paid_diram:number,returned_diram:number,debt_diram:number,remaining:{product_id:string,quantity_milli:number}[]};
export type IntegrationMutation={kind:'payment'|'return',operationId:string,purchaseOperationId:string,branchId:'khujand',orderId:string};
export const integrationTerminalCodes=new Set(['PRICE_CHANGED','INSUFFICIENT_STOCK','PRODUCT_NOT_FOUND','WHOLE_QUANTITY_REQUIRED','STOCK_SOURCE_AMBIGUOUS','STOCK_CONFLICT','AMOUNT_LIMIT','PURCHASE_STATE_CHANGED','PAYMENT_EXCEEDS_DEBT','RETURN_EXCEEDS_REMAINING','RETURN_EXCEEDS_DEBT','RETURN_AMOUNT_CHANGED','RETURN_PRODUCT_NOT_FOUND','DATE_OUT_OF_RANGE']);
const integer=(value:number,min=0)=>Number.isSafeInteger(value)&&value>=min;
export function diram(value:number){const result=Math.round(value*100);if(!integer(result)||Math.abs(value*100-result)>.00001)throw Error('Некорректная сумма связанного документа');return result;}
export function milli(value:number){const result=Math.round(value*1000);if(!integer(result)||Math.abs(value*1000-result)>.00001)throw Error('Некорректное количество связанного документа');return result;}
export function remainingAmount(quantityMilli:number,priceDiram:number){
 if(!integer(quantityMilli)||!integer(priceDiram))throw Error('Некорректная точность связанного документа');
 const result=Number((BigInt(quantityMilli)*BigInt(priceDiram)+BigInt(500))/BigInt(1000));
 if(!integer(result))throw Error('Сумма связанного документа слишком велика');return result;
}
export function sameIntegrationState(a:IntegrationState,b:IntegrationState){return JSON.stringify(a)===JSON.stringify(b);}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function validateStateSnapshot(value:any):IntegrationState{
 if(!value||typeof value!=='object'||!uuid.test(value.head_operation_id)||['purchase_total_diram','paid_diram','returned_diram','debt_diram'].some(key=>!integer(value[key])||value[key]>99999999)||value.purchase_total_diram!==value.paid_diram+value.returned_diram+value.debt_diram||!Array.isArray(value.remaining)||!value.remaining.length||value.remaining.length>100)throw Error('Повреждено состояние закупки');
 const ids=new Set<string>();let last='';
 for(const line of value.remaining){if(!line||typeof line.product_id!=='string'||!line.product_id||ids.has(line.product_id)||line.product_id<last||!integer(line.quantity_milli)||line.quantity_milli>1000000000)throw Error('Повреждены остатки закупки');ids.add(line.product_id);last=line.product_id;}
 return {head_operation_id:value.head_operation_id,purchase_total_diram:value.purchase_total_diram,paid_diram:value.paid_diram,returned_diram:value.returned_diram,debt_diram:value.debt_diram,remaining:value.remaining.map((line:any)=>({product_id:line.product_id,quantity_milli:line.quantity_milli}))};
}
export function validateMutationOutcome(receipt:any){
 if(!receipt||receipt.version!==1||!['payment','return'].includes(receipt.kind)||!uuid.test(receipt.operation_id)||!uuid.test(receipt.order_id)||!uuid.test(receipt.purchase_operation_id)||receipt.operation_id===receipt.purchase_operation_id||receipt.sale_id!==receipt.purchase_operation_id||receipt.branch_id!=='khujand'||receipt.currency!=='TJS'||!integer(receipt.amount_diram)||receipt.amount_diram>99999999)throw Error('Повреждено подтверждение изменения закупки');
 const before=validateStateSnapshot(receipt.before),after=validateStateSnapshot(receipt.after);
 if(after.head_operation_id!==receipt.operation_id||before.head_operation_id===receipt.operation_id||before.purchase_total_diram!==after.purchase_total_diram||before.debt_diram-receipt.amount_diram!==after.debt_diram)throw Error('Повреждён переход состояния закупки');
 const validDate=(value:any)=>typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
 const validText=(value:any,min:number,max:number)=>typeof value==='string'&&value.length<=max&&value.trim().length>=min&&!/[\u0000-\u001f]/.test(value);
 if(receipt.kind==='payment'){
  if(receipt.payment_id!==receipt.operation_id||receipt.amount_diram<=0||after.paid_diram!==before.paid_diram+receipt.amount_diram||after.returned_diram!==before.returned_diram||JSON.stringify(before.remaining)!==JSON.stringify(after.remaining)||!['cash','card','transfer'].includes(receipt.payment_method)||!validText(receipt.account_id,1,128)||!validText(receipt.note,0,500)||!validDate(receipt.payment_date)||(receipt.payment_method==='cash'?receipt.account_id!=='cash':receipt.account_id==='cash'))throw Error('Повреждено подтверждение оплаты');
 }else{
  if(receipt.return_id!==receipt.operation_id||receipt.refund_diram!==0||after.paid_diram!==before.paid_diram||after.returned_diram!==before.returned_diram+receipt.amount_diram||!Array.isArray(receipt.items)||!receipt.items.length||receipt.items.length>100||receipt.items.reduce((n:number,l:any)=>n+l.total_diram,0)!==receipt.amount_diram||!validDate(receipt.return_date)||!validText(receipt.reason,1,500))throw Error('Повреждено подтверждение возврата');
  const ids=new Set<string>();
  for(const line of receipt.items){const prior=before.remaining.find(l=>l.product_id===line.product_id),next=after.remaining.find(l=>l.product_id===line.product_id);if(ids.has(line.product_id)||!prior||!next||!integer(line.quantity_milli,1)||line.quantity_milli>1000000000||!integer(line.unit_price_diram)||line.unit_price_diram>99999999||!integer(line.total_diram)||![1,1000].includes(line.quantity_scale)||line.quantity_scale===1&&line.quantity_milli%1000!==0||prior.quantity_milli-next.quantity_milli!==line.quantity_milli||remainingAmount(prior.quantity_milli,line.unit_price_diram)-remainingAmount(next.quantity_milli,line.unit_price_diram)!==line.total_diram)throw Error('Повреждена строка возврата');ids.add(line.product_id);}
  if(before.remaining.length!==after.remaining.length||before.remaining.some(line=>!ids.has(line.product_id)&&after.remaining.find(l=>l.product_id===line.product_id)?.quantity_milli!==line.quantity_milli))throw Error('Поврежден остаток после возврата');
 }
 return {before,after};
}
export function integrationState(state:State,sale:Entry):IntegrationState{
 const link=sale.serviceIntegration;
 if(sale.type!=='sale'||sale.status!=='posted'||link?.provider!=='vag-service'||link.operationId!==sale.id||link.purchaseOperationId&&link.purchaseOperationId!==sale.id||sale.moneyRounding!=='per_line')throw Error('Нет исходной связанной продажи');
 const returned=new Map<string,number>();let returnedMoney=0,paid=0;
 for(const entry of state.entries.filter(e=>e.target===sale.id&&e.type==='sale_return'&&e.status==='posted'&&!e.cancelledAt)){
  if(entry.serviceIntegration?.provider!=='vag-service'||entry.serviceIntegration.purchaseOperationId!==sale.id||entry.serviceIntegration.operationId!==entry.id||entry.serviceIntegration.orderId!==link.orderId||entry.serviceIntegration.branchId!==link.branchId||entry.refund!==0)throw Error('История связанного возврата требует проверки');
  returnedMoney+=diram(entry.total);
  for(const line of entry.lines)returned.set(line.id,(returned.get(line.id)||0)+milli(line.qty));
 }
 for(const payment of state.payments.filter(p=>p.target===sale.id)){
  if(payment.kind!=='receipt'||payment.cancelledAt||payment.reversalId||payment.serviceIntegration?.provider!=='vag-service'||payment.serviceIntegration.purchaseOperationId!==sale.id||payment.serviceIntegration.operationId!==payment.id||payment.serviceIntegration.orderId!==link.orderId||payment.serviceIntegration.branchId!==link.branchId)throw Error('История связанной оплаты требует проверки');
  paid+=diram(payment.amount);
 }
 const remaining=sale.lines.map(line=>{
  const original=milli(line.qty),left=original-(returned.get(line.id)||0);
  if(!integer(left)||line.kind==='service'||diram(line.price)<0||line.saleTotalDiram!==remainingAmount(original,diram(line.price)))throw Error('Строки связанной продажи требуют проверки');
  returned.delete(line.id);return {product_id:line.id,quantity_milli:left};
 }).sort((a,b)=>a.product_id<b.product_id?-1:a.product_id>b.product_id?1:0);
 if(returned.size||new Set(remaining.map(line=>line.product_id)).size!==remaining.length)throw Error('История количества требует проверки');
 const total=diram(sale.total),left=remaining.reduce((sum,line)=>sum+remainingAmount(line.quantity_milli,diram(sale.lines.find(l=>l.id===line.product_id)!.price)),0);
 if(sale.lines.reduce((sum,line)=>sum+line.saleTotalDiram!,0)!==total||returnedMoney!==diram(sale.credit)||paid!==diram(sale.paid)||total-left!==returnedMoney||paid>left)throw Error('Суммы связанной продажи требуют проверки');
 return {head_operation_id:link.headOperationId||sale.id,purchase_total_diram:total,paid_diram:paid,returned_diram:returnedMoney,debt_diram:left-paid,remaining};
}
