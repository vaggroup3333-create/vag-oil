import {env} from 'cloudflare:workers';
import {sessionPrincipal,passwordHash,secureEqual} from '../../../lib/password-auth';
import {readAdminAccess,saveAdminAccess} from '../../../lib/admin-access';
import {validAdminPermissions} from '../../../lib/admin-permissions';
import {isSameOrigin} from '../../../lib/request-security';
export const dynamic='force-dynamic';
const headers={'Cache-Control':'no-store'};
const error=(message:string,status:number)=>Response.json({error:message},{status,headers});
export async function GET(req:Request){
 const principal=await sessionPrincipal(req,env);
 if(!principal)return error('Войдите в систему',401);
 if(principal.role!=='director')return error('Настраивать доступ может только директор',403);
 const account=await env.DB!.prepare('SELECT login FROM pos_admin_credentials WHERE id=1').first<{login:string}>();
 return Response.json({...await readAdminAccess(env.DB!),configured:!!account,login:account?.login||'administrator'},{headers});
}
export async function POST(req:Request){
 const principal=await sessionPrincipal(req,env);
 if(!principal)return error('Войдите в систему',401);
 if(principal.role!=='director')return error('Настраивать доступ может только директор',403);
 if(!isSameOrigin(req)||req.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')return error('Запрос отклонён',403);
 const maxBytes=4096;
 if(Number(req.headers.get('content-length'))>maxBytes)return error('Запрос слишком большой',413);
 let body:any;
 try{
  const reader=req.body?.getReader();if(!reader)return error('Некорректный запрос',400);
  const chunks:Uint8Array[]=[];let size=0;
  while(true){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>maxBytes){await reader.cancel();return error('Запрос слишком большой',413)}chunks.push(part.value);}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
  body=JSON.parse(new TextDecoder().decode(bytes));
 }catch{return error('Некорректный запрос',400);}
 if(!body||typeof body!=='object'||Array.isArray(body)||!validAdminPermissions(body.permissions))return error('Выберите только известные права без повторений',400);
 if(!Number.isSafeInteger(body.revision)||body.revision<0||body.revision>=Number.MAX_SAFE_INTEGER)return error('Некорректная версия настроек. Обновите страницу',400);
 if(typeof body.currentPassword!=='string'||!body.currentPassword||body.currentPassword.length>256)return error('Введите текущий пароль директора',400);
 const director=await env.DB!.prepare('SELECT hash,salt FROM pos_credentials WHERE id=1').first<{hash:string,salt:string}>();
 if(!director||!secureEqual(await passwordHash(body.currentPassword,director.salt),director.hash))return error('Неверный пароль директора',401);
 const saved=await saveAdminAccess(env.DB!,{permissions:body.permissions,revision:body.revision,actor:principal.login,directorHash:director.hash});
 if(!saved)return error('Настройки или пароль уже изменены. Обновите страницу и повторите',409);
 return Response.json({...saved,message:'Права администратора сохранены'},{headers});
}
