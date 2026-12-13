import type {AdminPermission} from './admin-permissions';
import {defaultAdminPermissions,validAdminPermissions} from './admin-permissions';

export type AdminAccessPolicy={permissions:AdminPermission[],revision:number,updatedAt:string|null,updatedBy:string|null};
const prepared=new WeakMap<D1Database,Promise<unknown>>();
export async function prepareAdminAccess(db:D1Database){
 let ready=prepared.get(db);
 if(!ready){ready=db.batch([
  db.prepare('CREATE TABLE IF NOT EXISTS pos_admin_access (id INTEGER PRIMARY KEY CHECK(id=1), permissions TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, change_id TEXT NOT NULL)'),
  db.prepare('CREATE TABLE IF NOT EXISTS pos_admin_access_audit (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, permissions TEXT NOT NULL, changed_at TEXT NOT NULL, changed_by TEXT NOT NULL)')
 ]);prepared.set(db,ready);}
 try{await ready}catch(error){prepared.delete(db);throw error;}
}
/** Read on every authenticated admin request so existing sessions obey revocations. */
export async function readAdminAccess(db:D1Database):Promise<AdminAccessPolicy>{
 await prepareAdminAccess(db);
 const row=await db.prepare('SELECT permissions,revision,updated_at,updated_by FROM pos_admin_access WHERE id=1').first<{permissions:string,revision:number,updated_at:string,updated_by:string}>();
 if(!row)return {permissions:[...defaultAdminPermissions],revision:0,updatedAt:null,updatedBy:null};
 let permissions:unknown;try{permissions=JSON.parse(row.permissions)}catch{permissions=[];}
 return {permissions:validAdminPermissions(permissions)?permissions:[],revision:row.revision,updatedAt:row.updated_at,updatedBy:row.updated_by};
}
/** CAS and director-password guard share one transaction; audit stores no credentials. */
export async function saveAdminAccess(db:D1Database,input:{permissions:AdminPermission[],revision:number,actor:string,directorHash:string}):Promise<AdminAccessPolicy|null>{
 await prepareAdminAccess(db);
 const permissions=JSON.stringify(input.permissions),changeId=crypto.randomUUID(),now=new Date().toISOString(),next=input.revision+1;
 const statement=input.revision===0
  ?db.prepare('INSERT INTO pos_admin_access (id,permissions,revision,updated_at,updated_by,change_id) SELECT 1,?,1,?,?,? WHERE NOT EXISTS (SELECT 1 FROM pos_admin_access WHERE id=1) AND EXISTS (SELECT 1 FROM pos_credentials WHERE id=1 AND hash=?)').bind(permissions,now,input.actor,changeId,input.directorHash)
  :db.prepare('UPDATE pos_admin_access SET permissions=?,revision=?,updated_at=?,updated_by=?,change_id=? WHERE id=1 AND revision=? AND EXISTS (SELECT 1 FROM pos_credentials WHERE id=1 AND hash=?)').bind(permissions,next,now,input.actor,changeId,input.revision,input.directorHash);
 const result=await db.batch([statement,db.prepare('INSERT INTO pos_admin_access_audit (id,revision,permissions,changed_at,changed_by) SELECT change_id,revision,permissions,updated_at,updated_by FROM pos_admin_access WHERE id=1 AND change_id=?').bind(changeId)]);
 return result[0].meta.changes?{permissions:[...input.permissions],revision:next,updatedAt:now,updatedBy:input.actor}:null;
}
