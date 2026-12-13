import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {stripTypeScriptTypes} from 'node:module';
import {readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const dir=await mkdtemp(join(tmpdir(),'vag-admin-permissions-'));
try{
 const names=['request-security','admin-permissions','admin-access','password-auth','document-number','legacy-ledger','packaging','opening-stock','paid-stock','paid-stock-costs','paid-stock-draft','paid-stock-store','paid-stock-save-recovery','draft-stock','stock-advances','stock-sources','invoice-duplicates','working-ledger','sale-actor','ledger'];
 for(const name of names){const code=await readFile(new URL('../lib/'+name+'.ts',import.meta.url),'utf8');await writeFile(join(dir,name+'.mjs'),stripTypeScriptTypes(code).replace(/from '\.\/([^']+)'/g,"from './$1.mjs'"));}
 const auth=await import(pathToFileURL(join(dir,'password-auth.mjs'))),ledger=await import(pathToFileURL(join(dir,'ledger.mjs'))),contract=await import(pathToFileURL(join(dir,'admin-permissions.mjs')));
 class Database{
  sql=new DatabaseSync(':memory:');beforeLedgerUpdate=null;
  prepare(query){const db=this;return {args:[],bind(...args){this.args=args;return this},async first(){return db.sql.prepare(query).get(...this.args)||null},async all(){return {results:db.sql.prepare(query).all(...this.args)}},async run(){if(query.startsWith('UPDATE ledgers')&&db.beforeLedgerUpdate){const hook=db.beforeLedgerUpdate;db.beforeLedgerUpdate=null;await hook();}const result=db.sql.prepare(query).run(...this.args);return {meta:{changes:Number(result.changes)},success:true};}};}
  async batch(statements){this.sql.exec('BEGIN');try{const results=[];for(const statement of statements)results.push(await statement.run());this.sql.exec('COMMIT');return results}catch(error){this.sql.exec('ROLLBACK');throw error;}}
 }
 const db=new Database(),password='Director-test-only',salt='test-only',storedObjects=new Map();
 const env={DB:db,POS_LOGIN:'owner',POS_PASSWORD_HASH:await auth.passwordHash(password,salt),POS_PASSWORD_SALT:salt,POS_LEDGER_OWNER:'test-owner',POS_CASHIER_LOGIN:'cashier',POS_CASHIER_PASSWORD_HASH:await auth.passwordHash('Cashier-test-only',salt),POS_CASHIER_PASSWORD_SALT:salt,BUCKET:{async put(key,bytes){storedObjects.set(key,bytes)},async get(key){return storedObjects.has(key)?{body:storedObjects.get(key)}:null}}};
 globalThis.__vagPermissionsTestEnv=env;
 // Stub only the downstream services: the actual route guards must deny admin access before invoking them.
 await writeFile(join(dir,'server-backup.mjs'),"export function backupStatus(){throw Error('Backup guard bypassed')}export function createBackup(){throw Error('Backup guard bypassed')}");
 await writeFile(join(dir,'cashier-server.mjs'),"export function cashierStore(){throw Error('Cashier guard bypassed')}");
 const routes={};
 for(const name of ['admin-access','store','photos','cashiers','backups','cashier']){
  let code=await readFile(new URL('../app/api/'+name+'/route.ts',import.meta.url),'utf8');
  code=code.replace(/import \{\s*env\s*\} from 'cloudflare:workers';/,'const env=globalThis.__vagPermissionsTestEnv;').replace(/from '\.\.\/\.\.\/\.\.\/lib\/([^']+)'/g,"from './$1.mjs'");
  await writeFile(join(dir,'route-'+name+'.mjs'),stripTypeScriptTypes(code));routes[name]=await import(pathToFileURL(join(dir,'route-'+name+'.mjs')));
 }
 const request=(path,body,cookie='',origin='https://test.invalid')=>new Request('https://test.invalid'+path,{method:body===undefined?'GET':'POST',headers:{host:'test.invalid','content-type':'application/json',origin,cookie,'cf-connecting-ip':'permissions-test'},...(body===undefined?{}:{body:JSON.stringify(body)})});
 const login=async(login,password)=>{const response=await auth.authenticate(request('/api/auth',{action:'login',login,password}),env);assert.equal(response.status,200);return response.headers.get('set-cookie')};
 const director=await login('owner',password),cashier=await login('cashier','Cashier-test-only');
 assert.equal((await auth.authenticate(request('/api/auth',{action:'set_admin_credentials',login:'manager',password:'Admin-test-only',confirmPassword:'Admin-test-only',currentPassword:password},director),env)).status,200);
 const admin=await login('manager','Admin-test-only');
 db.sql.exec('CREATE TABLE ledgers (id TEXT PRIMARY KEY,data TEXT NOT NULL,version INTEGER NOT NULL)');
 const state=ledger.initial(false);
 state.products=[{id:'oil',code:'100001',name:'Oil',article:'',barcode:'',category:'Масло',unit:'л',qty:20,cost:30,price:50,wholesale:45,location:'',min:0,favorite:false,wholeOnly:false,imageKey:'11111111-1111-1111-1111-111111111111.png'}];
 state.parties=[{id:'supplier',name:'Supplier',kind:'supplier',phone:'',note:''},{id:'client',name:'Client',kind:'client',phone:'',note:''}];
 const draft={id:'draft',number:'000001',date:'2026-12-01T12:00:00+05:00',createdAt:'2026-12-01T12:00:00+05:00',type:'purchase',status:'draft',party:'Supplier',partyId:'supplier',lines:[{id:'oil',name:'Oil',kind:'product',qty:2,price:30,cost:30,expense:0,retail:50,wholesale:45}],total:60,paid:0,credit:0,cost:60,service:0,discount:0,discountValue:0,discountMode:'amount',draftPaid:0,note:''};
 state.entries=[draft,{...draft,id:'paid-draft',number:'000002',draftPaid:40},{...draft,id:'sale',type:'sale',status:'posted',party:'Client',partyId:'client',total:500,paid:100,draftPaid:undefined,initialPaid:100}];
 state.payments=[{id:'old-payment',date:'2026-12-01',amount:100,account:'cash',kind:'receipt',party:'Client',target:'sale',note:''}];delete state.stockSources;
 db.sql.prepare('INSERT INTO ledgers VALUES (?,?,0)').run('test-owner:live',JSON.stringify(ledger.normalize(state)));
 const raw=()=>JSON.parse(db.sql.prepare('SELECT data FROM ledgers').get().data),version=()=>db.sql.prepare('SELECT version FROM ledgers').get().version;
 const read=async(cookie=admin)=>{const response=await routes.store.GET(request('/api/store?mode=live',undefined,cookie));assert.equal(response.status,200);return response.json()};
 const post=(action,cookie=admin)=>routes.store.POST(request('/api/store?mode=live',{version:version(),action},cookie));
 const policyRead=async()=>{const response=await routes['admin-access'].GET(request('/api/admin-access',undefined,director));assert.equal(response.status,200);return response.json()};
 const setPolicy=async permissions=>{const current=await policyRead();const response=await routes['admin-access'].POST(request('/api/admin-access',{permissions,revision:current.revision,currentPassword:password},director));assert.equal(response.status,200,JSON.stringify(await response.clone().json()));return response.json()};
 const photoRequest=cookie=>{const form=new FormData();form.set('photo',new File([new Uint8Array([137,80,78,71,13,10,26,10,0,0])],'photo.png',{type:'image/png'}));return new Request('https://test.invalid/api/photos',{method:'POST',headers:{host:'test.invalid',origin:'https://test.invalid',cookie},body:form})};
 const defaults=await policyRead();assert.deepEqual(defaults.permissions,contract.defaultAdminPermissions);assert.equal(defaults.revision,0);assert.equal(defaults.login,'manager');assert.equal(defaults.configured,true);
 assert.deepEqual((await read()).permissions,contract.defaultAdminPermissions);assert.equal((await read()).data.payments[0].amount,0);
 for(const cookie of [admin,cashier]){
  assert.equal((await routes['admin-access'].GET(request('/api/admin-access',undefined,cookie))).status,403);
  assert.equal((await routes['admin-access'].POST(request('/api/admin-access',{permissions:[],revision:0,currentPassword:password},cookie))).status,403);
 }
 assert.equal((await routes['admin-access'].GET(request('/api/admin-access'))).status,401);
 assert.equal((await routes['admin-access'].POST(request('/api/admin-access',{permissions:[],revision:0,currentPassword:password}))).status,401);
 const valid={permissions:[],revision:0,currentPassword:password};
 for(const patch of [{permissions:'all'},{permissions:['unknown']},{permissions:['products.edit','products.edit']},{revision:-1},{revision:0.5},{currentPassword:password+'x'},{currentPassword:2}]){
  const response=await routes['admin-access'].POST(request('/api/admin-access',{...valid,...patch},director));assert.equal(response.status,typeof patch.currentPassword==='string'?401:400);
 }
 assert.equal((await routes['admin-access'].POST(request('/api/admin-access',valid,director,'https://evil.invalid'))).status,403);
 const huge=request('/api/admin-access',{...valid,extra:'x'.repeat(5000)},director);assert.equal((await routes['admin-access'].POST(huge)).status,413);
 const wrongType=request('/api/admin-access',valid,director);wrongType.headers.set('content-type','text/plain');assert.equal((await routes['admin-access'].POST(wrongType)).status,403);
 assert.equal((await routes['admin-access'].POST(new Request('https://test.invalid/api/admin-access',{method:'POST',headers:{host:'test.invalid',origin:'https://test.invalid','content-type':'application/json',cookie:director},body:'{'}))).status,400);
 assert.equal((await policyRead()).revision,0);assert.equal(version(),0);
 const empty=await setPolicy([]);assert.equal(empty.revision,1);
 const beforeEmpty=raw();
 for(const type of Object.keys(contract.adminActionPermissions))assert.equal((await post({type,id:'oil',name:'Denied'})).status,403,type);
 assert.deepEqual(raw(),beforeEmpty);assert.deepEqual((await read()).permissions,[]);
 assert.deepEqual((await (await auth.authenticate(request('/api/auth',undefined,admin),env)).json()).permissions,[],'existing session re-evaluates revoked rights');
 assert.equal((await routes['admin-access'].POST(request('/api/admin-access',valid,director))).status,409,'stale CAS rejected');
 const image=state.products[0].imageKey;
 await setPolicy(['products.edit']);
 assert.equal((await post({type:'product',...state.products[0],name:'Updated',imageKey:image})).status,200);
 assert.equal((await post({type:'product',...state.products[0],imageKey:''})).status,403,'cannot remove photo');
 assert.equal((await post({type:'product',...state.products[0],imageKey:'22222222-2222-2222-2222-222222222222.png'})).status,403,'cannot attach another photo');
 assert.equal((await post({type:'product',...state.products[0],category:'Unapproved new category'})).status,403,'product cannot smuggle a new category');
 assert.equal((await post({type:'product',name:'New oil',category:'Масло',unit:'л',price:50,wholesale:45,initialPurchase:{partyId:'supplier',line:{qty:1,price:30}}})).status,403,'product cannot smuggle a purchase');
 assert.equal((await routes.photos.POST(photoRequest(admin))).status,403);assert.equal(storedObjects.size,0);
 await setPolicy(['photos.upload']);assert.equal((await routes.photos.POST(photoRequest(admin))).status,403,'upload also requires product edit');
 await setPolicy(['products.edit','photos.upload']);const upload=await routes.photos.POST(photoRequest(admin));assert.equal(upload.status,200);const key=(await upload.json()).key;assert.equal(storedObjects.size,1);
 assert.equal((await post({type:'product',...state.products[0],imageKey:key})).status,200);
 await setPolicy(['products.edit']);assert.equal((await post({type:'product',...raw().products[0],name:'Keep same photo'})).status,200,'unchanged photo allowed after photo revocation');assert.equal((await routes.photos.POST(photoRequest(admin))).status,403);
 await setPolicy(['categories.edit']);assert.equal((await post({type:'category',name:'Approved category'})).status,200);assert.equal((await post({type:'product',...state.products[0]})).status,403);
 await setPolicy(['products.edit','purchases.edit']);
 assert.equal((await post({type:'product',name:'New litre oil',category:'Масло',unit:'л',price:70,wholesale:60,initialPurchase:{partyId:'supplier',date:'2026-12-01',line:{qty:1,price:40}}})).status,200);
 assert.equal(raw().products.at(-1).name,'New litre oil');assert.equal(raw().entries.at(-1).status,'draft');
 const initialPayments=raw().payments;
 const postDraft={...draft,type:'draft_post',date:'2026-12-01',paid:0};
 await setPolicy(['purchases.post']);
 assert.equal((await post({...postDraft,note:'Tampered'})).status,403,'post permission cannot edit saved draft');
 assert.equal((await post({...postDraft,lines:[{...draft.lines[0],qty:3}]})).status,403);
 assert.equal((await post({...postDraft,id:'paid-draft'})).status,403,'planned payment prevents administrator posting');
 assert.equal((await post(postDraft)).status,200,'post saved unpaid draft without edit permission');
 assert.deepEqual(raw().payments,initialPayments);
 await setPolicy(['purchases.edit','purchases.post']);
 assert.equal((await post({...postDraft,id:raw().entries.at(-1).id,lines:[{id:raw().products.at(-1).id,qty:1,price:40,retail:80,wholesale:60}]})).status,403,'posting cannot change catalog prices without product edit');
 const paidDraft=raw().entries.find(e=>e.id==='paid-draft');
 await setPolicy(['purchases.edit','finances.view']);
 assert.equal((await post({...paidDraft,type:'draft_save',date:'2026-12-01',paid:0,note:'Save visible paid plan'})).status,200);
 assert.equal(raw().entries.find(e=>e.id==='paid-draft').draftPaid,40,'financial read permission cannot change planned payment');
 await setPolicy(contract.adminPermissionIds);
 assert.equal((await read()).data.payments[0].amount,100);assert.deepEqual((await read()).permissions,contract.adminPermissionIds);
 const allBefore=raw();
 for(const type of ['payment','cash_in','cash_out','transfer','income','expense','cancel_expense','shift_open','shift_close','settings','account','delete_purchase','restore_purchase','return','paid_stock_draft_new'])assert.equal((await post({type,id:'draft'})).status,403,type+' remains director-only with all permissions');
 assert.deepEqual(raw(),allBefore);
 for(const name of ['cashiers','backups','cashier']){
  assert.equal((await routes[name].GET(request('/api/'+name,undefined,admin))).status,403,name+' read denied');
  assert.equal((await routes[name].POST(request('/api/'+name,{},admin))).status,403,name+' mutation denied');
 }
 assert.equal((await auth.authenticate(request('/api/auth',{action:'set_admin_credentials',login:'hijack',password:'New-admin-only',confirmPassword:'New-admin-only',currentPassword:password},admin),env)).status,403);
 assert.equal((await auth.authenticate(request('/api/auth',{action:'change_password',currentPassword:password,newPassword:'Changed-test-only',confirmPassword:'Changed-test-only'},admin),env)).status,403);
 assert.equal((await post({type:'service',name:'Oil change',price:25})).status,200);
 assert.equal((await post({type:'party',name:'New client',kind:'client'})).status,200);
 const writeoff=await post({type:'writeoff',lines:[{id:'oil',qty:1,stockOrigin:'credit',stockSplit:{paid:0,credit:1,unknown:0}}],note:'Test writeoff'});assert.equal(writeoff.status,200,JSON.stringify(await writeoff.clone().json()));
 await setPolicy(['sales.create']);
 const sale={type:'sale',partyId:'client',lines:[{id:'oil',qty:1,price:50,stockOrigin:'credit',stockSplit:{paid:0,credit:1,unknown:0}}],paid:0,received:0,paymentMethod:'debt'};
 for(const patch of [{paid:1},{received:1},{paymentMethod:'cashless'},{lines:[{id:'oil',qty:1,price:50,expense:1}]}])assert.equal((await post({...sale,...patch})).status,403);
 assert.equal((await post({...sale,partyId:undefined,walkIn:true,lines:[{id:'oil',qty:1,price:0}]})).status,403,'sale cannot smuggle new walk-in client');
 assert.equal((await post(sale)).status,200);assert.deepEqual(raw().payments,initialPayments);
 // Revoke after authentication but before the ledger commit: policy revision participates in its CAS.
 await setPolicy(['products.edit']);const beforeRace=raw(),versionBeforeRace=version();
 db.beforeLedgerUpdate=async()=>{await setPolicy([])};
 assert.equal((await post({type:'favorite',id:'oil'})).status,409);assert.deepEqual(raw(),beforeRace);assert.equal(version(),versionBeforeRace);
 assert.equal((await read()).data.payments[0].amount,0,'financial revocation affects active session');
 assert.equal((await routes.store.GET(request('/api/store?mode=live',undefined,cashier))).status,403);
 assert.equal((await post({type:'favorite',id:'oil'},cashier)).status,403);
 const beforeAudit=db.sql.prepare('SELECT * FROM pos_admin_access_audit ORDER BY revision').all();assert(beforeAudit.length>10);assert(!JSON.stringify(beforeAudit).includes(password));assert(!JSON.stringify(beforeAudit).includes(env.POS_PASSWORD_HASH));
 assert.equal(db.sql.prepare('SELECT hash FROM pos_credentials WHERE id=1').get().hash,env.POS_PASSWORD_HASH,'permissions never rotate credentials');
 db.sql.prepare('UPDATE pos_admin_access SET permissions=?').run('{broken');assert.deepEqual((await read()).permissions,[],'invalid stored configuration fails closed');
 assert.equal((await post({type:'favorite',id:'oil'})).status,403);
 console.log('PASS: director-only policy API, bounded JSON/origin/password validation, defaults/empty/all grants, CAS and secret-free audit.');
 console.log('PASS: live session grants/revokes, atomic policy revocation at ledger commit, server-side action/photo/nested-side-effect denials, unchanged photo and draft-payment preservation.');
 console.log('PASS: financial visibility remains read-only; cashier, backups, credentials and every money-moving action stay protected.');
 db.sql.close();
}finally{delete globalThis.__vagPermissionsTestEnv;await rm(dir,{recursive:true,force:true});}
