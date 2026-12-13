'use client';
import {FormEvent,useCallback,useEffect,useRef,useState} from 'react';
import {Check,LockKeyhole,Search,ShieldCheck} from 'lucide-react';
import {AdminPermission,adminPermissionGroups,adminPermissionIds,defaultAdminPermissions,validAdminPermissions} from '../lib/admin-permissions';

type Policy={permissions:AdminPermission[],revision:number,login?:string,configured?:boolean};
const samePermissions=(a:readonly AdminPermission[],b:readonly AdminPermission[])=>a.length===b.length&&a.every(id=>b.includes(id));
function readPolicy(value:unknown):Policy{
 const data=value as Partial<Policy>|null;
 if(!data||!validAdminPermissions(data.permissions)||!Number.isSafeInteger(data.revision)||Number(data.revision)<0)throw Error('Не удалось прочитать сохранённые права. Повторите загрузку.');
 return {...data,permissions:[...data.permissions],revision:Number(data.revision)};
}

export function AdminPermissionsSettings({accountLogin}:{accountLogin?:string}){
 const [saved,setSaved]=useState<Policy|null>(null),[selected,setSelected]=useState<AdminPermission[]>([]);
 const [loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
 const [query,setQuery]=useState(''),[currentPassword,setCurrentPassword]=useState(''),[conflict,setConflict]=useState(false);
 const generation=useRef(0),submitting=useRef(false);
 const dirty=!!saved&&!samePermissions(selected,saved.permissions);
 const load=useCallback(async()=>{
  const request=++generation.current;setLoading(true);setError('');setMessage('');
  try{
   const response=await fetch('/vag-oil/api/admin-access',{cache:'no-store'});
   const data=await response.json();if(!response.ok)throw Error(data.error||'Не удалось загрузить права администратора');
   const policy=readPolicy(data);if(request!==generation.current)return;
   setSaved(policy);setSelected(policy.permissions);setConflict(false);setCurrentPassword('');
  }catch(e){if(request===generation.current)setError((e as Error).message)}finally{if(request===generation.current)setLoading(false)}
 },[]);
 useEffect(()=>{void load();return()=>{generation.current++}},[load]);
 function change(next:readonly AdminPermission[]){setSelected([...next]);setMessage('');setCurrentPassword('')}
 function toggle(id:AdminPermission,checked:boolean){
  const next=new Set(selected);if(checked)next.add(id);else next.delete(id);
  if(id==='photos.upload'&&checked)next.add('products.edit');
  if(id==='products.edit'&&!checked)next.delete('photos.upload');
  change([...next]);
 }
 function toggleGroup(ids:readonly AdminPermission[]){
  const all=ids.every(id=>selected.includes(id)),next=new Set(selected);
  for(const id of ids)if(all)next.delete(id);else next.add(id);
  if(!next.has('products.edit'))next.delete('photos.upload');
  change([...next]);
 }
 function reset(){if(!saved)return;change(saved.permissions);setError('')}
 async function submit(event:FormEvent<HTMLFormElement>){
  event.preventDefault();if(!saved||!dirty||busy||loading||conflict||submitting.current)return;
  submitting.current=true;setBusy(true);setError('');setMessage('');
  try{
   const response=await fetch('/vag-oil/api/admin-access',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({permissions:selected,revision:saved.revision,currentPassword})});
   const data=await response.json();if(response.status===409)setConflict(true);
   if(!response.ok)throw Error(data.error||'Не удалось сохранить права администратора');
   const policy=readPolicy(data);setSaved(policy);setSelected(policy.permissions);setConflict(false);setMessage('Права администратора сохранены. Ограничения применяются и к уже открытым сеансам.');
  }catch(e){setError((e as Error).message)}finally{setCurrentPassword('');setBusy(false);submitting.current=false}
 }
 const search=query.trim().toLocaleLowerCase('ru');
 const groups=adminPermissionGroups.map(group=>({...group,visible:group.items.filter(item=>[group.name,item.label,item.hint].some(value=>value.toLocaleLowerCase('ru').includes(search)))})).filter(group=>group.visible.length);
 return <section className="adminPermissions" aria-labelledby="admin-permissions-heading" aria-busy={loading||busy}>
  <div className="adminPermissionsHeading"><span className="adminPermissionsIcon"><ShieldCheck size={23}/></span><div><h3 id="admin-permissions-heading">Права администратора</h3><p>Выберите галочками, что разрешено отдельной учётной записи администратора.</p></div></div>
  <p className="adminPermissionsBoundary"><LockKeyhole size={17}/><span>Пароли, пользователи, резервные копии, платежи и кассовые операции остаются доступны только директору — даже если выбрать все права ниже.</span></p>
  {loading?<p role="status">Загружаем сохранённые права…</p>:!saved?<div>{error&&<p className="error" role="alert">{error}</p>}<button type="button" onClick={()=>void load()}>Повторить загрузку прав</button></div>:<form onSubmit={event=>void submit(event)}>
   <fieldset className="adminPermissionsFields" disabled={busy||loading}>
    <legend className="adminPermissionsSrOnly">Разрешения роли администратора</legend>
    <div className="adminPermissionsTop"><label>Роль<input value="Администратор" readOnly/></label><label>Поиск разрешений<span className="adminPermissionsSearch"><Search size={17} aria-hidden="true"/><input type="search" placeholder="Название действия или раздела" value={query} onChange={event=>setQuery(event.target.value)}/></span></label></div>
    <div className="adminPermissionsAccount">{accountLogin||saved.login?<>Логин администратора: <b>{accountLogin||saved.login}</b></>:saved.configured===false?'Учётная запись ещё не создана. Сохранённые права будут действовать после создания логина выше.':'Права одной учётной записи администратора'}</div>
    <div className="adminPermissionsToolbar"><span><b>{selected.length}</b> из {adminPermissionIds.length} прав выбрано</span><div><button type="button" onClick={()=>change(adminPermissionIds)} disabled={selected.length===adminPermissionIds.length}>Выбрать все права</button><button type="button" onClick={()=>change([])} disabled={!selected.length}>Снять все</button><button type="button" onClick={()=>change(defaultAdminPermissions)} disabled={samePermissions(selected,defaultAdminPermissions)}>Стандартные права</button></div></div>
    {search&&<p className="adminPermissionsSearchNote">Поиск скрывает строки только для просмотра. Кнопки выбора всех прав и раздела применяются ко всему списку.</p>}
    <div className="adminPermissionsGroups">{groups.map(group=>{
     const ids=group.items.map(item=>item.id),count=ids.filter(id=>selected.includes(id)).length;
     return <section className="adminPermissionsGroup" key={group.name} aria-label={group.name}><div className="adminPermissionsGroupHead"><h4>{group.name}<span>{count}/{ids.length}</span></h4><button type="button" onClick={()=>toggleGroup(ids)} aria-label={(count===ids.length?'Снять все права раздела ':'Выбрать все права раздела ')+group.name}>{count===ids.length?'Снять все':'Выбрать все'}</button></div><div className="adminPermissionsOptions">{group.visible.map(item=><label className={'adminPermissionOption'+(selected.includes(item.id)?' isSelected':'')} key={item.id}><input type="checkbox" checked={selected.includes(item.id)} onChange={event=>toggle(item.id,event.target.checked)}/><span><b>{item.label}</b><small>{item.hint}</small></span></label>)}</div></section>;
    })}</div>
    {!groups.length&&<p className="adminPermissionsEmpty">Разрешения не найдены. Измените поиск.</p>}
    {!selected.length&&<p className="adminPermissionsReadOnly">Все изменения запрещены. Администратор сможет просматривать товары и документы; финансовые суммы останутся скрыты.</p>}
    <div className="adminPermissionsSave"><div><p className="adminPermissionsDirty" role="status">{dirty?'Есть несохранённые изменения':'Показаны сохранённые права'}</p>{dirty&&!conflict&&<label>Ваш текущий пароль директора<input type="password" autoComplete="current-password" maxLength={256} required value={currentPassword} onChange={event=>setCurrentPassword(event.target.value)}/></label>}{error&&<p className="error" role="alert">{error}</p>}{message&&<p className="adminPermissionsSuccess" role="status"><Check size={18}/>{message}</p>}{conflict&&<p>Права уже изменены в другом окне. Ваш выбор сохранён на экране. Загрузите актуальные права перед повторным редактированием.</p>}</div><div className="adminPermissionsSaveButtons">{conflict?<button type="button" onClick={()=>void load()}>Загрузить сохранённые права и сбросить изменения</button>:<><button type="submit" className="green" disabled={!dirty||busy}>{busy?'Сохранение…':'Сохранить права'}</button><button type="button" disabled={!dirty||busy} onClick={reset}>Отменить изменения</button></>}</div></div>
   </fieldset>
  </form>}
 </section>;
}
