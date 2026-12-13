/** Administrator capabilities. Director security settings always stay director-only. */
export const adminPermissionGroups = [
 {name:'Товары и склад',items:[
  {id:'products.edit',label:'Создавать и изменять товары',hint:'Название, артикул, цены и карточка товара'},
  {id:'categories.edit',label:'Добавлять категории',hint:'Новые категории в справочнике'},
  {id:'photos.upload',label:'Загружать и менять фотографии',hint:'Доступно вместе с изменением товаров'},
  {id:'inventory.create',label:'Проводить инвентаризацию',hint:'Изменяет остатки товаров'},
  {id:'writeoff.create',label:'Списывать товары',hint:'Уменьшает остатки на складе'}]},
 {name:'Закупки и накладные',items:[
  {id:'purchases.edit',label:'Создавать и изменять черновики накладных',hint:'Включая приход из карточки нового товара'},
  {id:'purchases.post',label:'Проводить накладные без оплаты',hint:'Изменяет остатки и долг поставщику'},
  {id:'purchases.unpost',label:'Возвращать накладные в черновик',hint:'Только документы без платежей; проверки остатков сохраняются'},
  {id:'purchases.cancel',label:'Отменять черновики накладных',hint:'Отмена непроведённых документов'}]},
 {name:'Продажи и справочники',items:[
  {id:'sales.create',label:'Оформлять продажи без оплаты',hint:'Только продажа в долг, без движения денег'},
  {id:'parties.edit',label:'Создавать и изменять клиентов и поставщиков',hint:'Имя, телефон и примечание'},
  {id:'services.edit',label:'Создавать и изменять услуги',hint:'Название и стоимость услуги'}]},
 {name:'Финансовая информация',items:[
  {id:'finances.view',label:'Видеть отчёты и финансовые суммы',hint:'Выручка, прибыль, долги и остатки денег. Не даёт права проводить платежи'}]}
] as const;
export type AdminPermission = typeof adminPermissionGroups[number]['items'][number]['id'];
export const adminPermissionIds:readonly AdminPermission[] = adminPermissionGroups.flatMap(group=>group.items.map(item=>item.id));
export const defaultAdminPermissions:readonly AdminPermission[] = adminPermissionIds.filter(id=>id!=='photos.upload'&&id!=='finances.view');
export function validAdminPermissions(value:unknown):value is AdminPermission[]{
 return Array.isArray(value)&&value.every(id=>typeof id==='string'&&adminPermissionIds.includes(id as AdminPermission))&&new Set(value).size===value.length;
}
export function hasAdminPermission(permissions:readonly AdminPermission[]|undefined,id:AdminPermission){return (permissions??defaultAdminPermissions).includes(id)}
export const adminActionPermissions:Readonly<Record<string,AdminPermission>>={
 product:'products.edit',favorite:'products.edit',category:'categories.edit',inventory:'inventory.create',writeoff:'writeoff.create',
 draft_new:'purchases.edit',draft_save:'purchases.edit',draft_post:'purchases.post',unpost_purchase:'purchases.unpost',cancel_draft:'purchases.cancel',
 sale:'sales.create',party:'parties.edit',service:'services.edit'
};
