import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import ts from 'typescript';
const dir=await mkdtemp(join(tmpdir(),'pos-auth-test-'));
try{
 let source=await readFile(new URL('../lib/password-auth.ts',import.meta.url),'utf8');
 const security=await readFile(new URL('../lib/request-security.ts',import.meta.url),'utf8');
 await writeFile(join(dir,'request-security.mjs'),ts.transpileModule(security,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText);
 for(const name of ['admin-permissions','admin-access']){
  const code=(await readFile(new URL('../lib/'+name+'.ts',import.meta.url),'utf8')).replace(/from '\.\/([^']+)'/g,"from './$1.mjs'");
  await writeFile(join(dir,name+'.mjs'),ts.transpileModule(code,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText);
 }
 source=source.replace(/from '\.\/([^']+)'/g,"from './$1.mjs'");
 await writeFile(join(dir,'auth.mjs'),ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText);
 const {authenticate,passwordHash,ledgerOwner,digest,sessionToken}=await import(pathToFileURL(join(dir,'auth.mjs')));
 class Database{sql=new DatabaseSync(':memory:');prepare(query){const db=this;return {args:[],bind(...args){this.args=args;return this},async first(){return db.sql.prepare(query).get(...this.args)||null},async run(){const r=db.sql.prepare(query).run(...this.args);return {meta:{changes:Number(r.changes)},success:true}}}}async batch(statements){this.sql.exec('BEGIN');try{const results=[];for(const s of statements)results.push(await s.run());this.sql.exec('COMMIT');return results}catch(e){this.sql.exec('ROLLBACK');throw e}}}
 const db=new Database(),password='Test-pass-not-real',salt='unit-test-only-salt';const env={DB:db,POS_LOGIN:'testuser',POS_PASSWORD_HASH:await passwordHash(password,salt),POS_PASSWORD_SALT:salt,POS_LEDGER_OWNER:'existing-owner-scope'};
 const req=(body,ip='1',cookie='',origin='https://test.invalid')=>new Request('https://test.invalid/api/auth',{method:'POST',headers:{host:'test.invalid','content-type':'application/json',origin,'cf-connecting-ip':ip,cookie},body:JSON.stringify(body)});
 const signedOut=new Request('https://test.invalid/api/store');assert.equal(await ledgerOwner(signedOut,env),null);assert.equal((await (await authenticate(new Request('https://test.invalid/api/auth'),env)).json()).authenticated,false);
 assert.equal((await authenticate(req({action:'login',login:'testuser',password},'1','','https://evil.invalid'),env)).status,403);
 assert.equal((await authenticate(req({action:'login',login:'testuser',password:'wrong'}),env)).status,401);
 const login=await authenticate(req({action:'login',login:'testuser',password}),env);assert.equal(login.status,200);const cookie=login.headers.get('set-cookie');assert.match(cookie,/HttpOnly/);assert.match(cookie,/Secure/);assert.match(cookie,/SameSite=Strict/);
 const token=sessionToken(new Request('https://test.invalid',{headers:{cookie}}));assert.equal(token.length,64);assert.ok(db.sql.prepare('SELECT * FROM pos_sessions WHERE token_hash=?').get(await digest(token)));assert.ok(!db.sql.prepare('SELECT * FROM pos_sessions WHERE token_hash=?').get(token));assert.equal(await ledgerOwner(new Request('https://test.invalid/api/store',{headers:{cookie}}),env),'existing-owner-scope');
 const forged='__Host-vag_session='+'a'.repeat(64);assert.equal(await ledgerOwner(new Request('https://test.invalid/api/store',{headers:{cookie:forged}}),env),null);
 await authenticate(req({action:'logout'},'1',cookie),env);assert.equal(await ledgerOwner(new Request('https://test.invalid/api/store',{headers:{cookie}}),env),null);
 for(let i=0;i<5;i++)assert.equal((await authenticate(req({action:'login',login:'testuser',password:'wrong'},'2'),env)).status,401);assert.equal((await authenticate(req({action:'login',login:'testuser',password},'2'),env)).status,429);
 const loginAgain=await authenticate(req({action:'login',login:'testuser',password},'3'),env),cookieA=loginAgain.headers.get('set-cookie');
 const second=await authenticate(req({action:'login',login:'testuser',password},'4'),env),cookieB=second.headers.get('set-cookie');
 const change=(values,cookie= cookieA,ip='3')=>authenticate(req({action:'change_password',currentPassword:password,newPassword:'New-pass-for-test',confirmPassword:'New-pass-for-test',...values},ip,cookie),env);
 assert.equal((await change({},'')).status,401);
 assert.equal((await change({currentPassword:'incorrect'})).status,401);
 assert.equal((await change({confirmPassword:'mismatch'})).status,400);
 assert.equal((await change({newPassword:'short',confirmPassword:'short'})).status,400);
 assert.equal((await change({newPassword:password,confirmPassword:password})).status,400);
 assert.equal((await change({})).status,200);
 for(const cookie of [cookieA,cookieB])assert.equal(await ledgerOwner(new Request('https://test.invalid/api/store',{headers:{cookie}}),env),null);
 assert.equal((await authenticate(req({action:'login',login:'testuser',password},'5'),env)).status,401);
 assert.equal((await authenticate(req({action:'login',login:'testuser',password:'New-pass-for-test'},'5'),env)).status,200);
 const stored=db.sql.prepare('SELECT hash,salt FROM pos_credentials WHERE id=1').get();assert.notEqual(stored.hash,env.POS_PASSWORD_HASH);assert.notEqual(stored.salt,salt);assert.equal(stored.hash,await passwordHash('New-pass-for-test',stored.salt));
 const pinLogin=await authenticate(req({action:'login',login:'testuser',password:'New-pass-for-test'},'6'),env);const pinCookie=pinLogin.headers.get('set-cookie');
 assert.equal((await authenticate(req({action:'change_password',currentPassword:'New-pass-for-test',newPassword:'123',confirmPassword:'123'},'6',pinCookie),env)).status,400);
 assert.equal((await authenticate(req({action:'change_password',currentPassword:'New-pass-for-test',newPassword:'abcd',confirmPassword:'abcd'},'6',pinCookie),env)).status,400);
 assert.equal((await authenticate(req({action:'change_password',currentPassword:'New-pass-for-test',newPassword:'0487',confirmPassword:'0487'},'6',pinCookie),env)).status,200);
 assert.equal((await authenticate(req({action:'login',login:'testuser',password:'0487'},'7'),env)).status,200);
 assert.equal((await authenticate(req({action:'login',login:'testuser',password:'New-pass-for-test'},'7'),env)).status,401);
 console.log('PASS: four-digit password including a leading zero is accepted; invalid short values rejected; old password revoked');
 console.log('PASS: password change requires session and current password, rejects mismatch/weak/reused passwords, revokes every session, rejects old password and accepts new password with salted hash in SQLite');
 assert.equal((await authenticate(new Request('https://test.invalid/api/auth'),{})).status,503);
 console.log('PASS: login, existing ledger scope, HttpOnly cookie, hashed session storage, forged-session rejection, logout, rate limiting, CSRF rejection and fail-closed configuration');
}finally{await rm(dir,{recursive:true,force:true})}
