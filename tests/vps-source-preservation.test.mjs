import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {stripTypeScriptTypes} from 'node:module';
import {readFile,writeFile,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// The deployment must preserve the actual installed accounting source byte for byte.
const installedLedgerHash='af42f85c99ce5df74439b9304681bfcf8e535e9bac0522e25a35d0369e3528ea';
const actualLedger=await readFile(new URL('../lib/ledger.ts',import.meta.url));
assert.equal(createHash('sha256').update(actualLedger).digest('hex'),installedLedgerHash);
const dir=await mkdtemp(join(tmpdir(),'vag-vps-source-'));
try{
 const compiled=new Set();
 async function compile(name){
  if(compiled.has(name))return;compiled.add(name);
  let source=stripTypeScriptTypes(await readFile(new URL('../lib/'+name+'.ts',import.meta.url),'utf8'));
  const dependencies=[...source.matchAll(/from '\.\/([^']+)'/g)].map(match=>match[1]);
  source=source.replace(/from '\.\/([^']+)'/g,"from './$1.mjs'");
  await writeFile(join(dir,name+'.mjs'),source);
  for(const dependency of dependencies)await compile(dependency);
 }
 await compile('ledger');
 const {initial,apply}=await import(pathToFileURL(join(dir,'ledger.mjs')));
 let state=apply(initial(false),{type:'product',name:'First fixture item',category:'Масло',unit:'шт',price:10},{id:'first'});
 state.products[0].code='100090';
 state=apply(state,{type:'product',name:'Second fixture item',category:'Масло',unit:'шт',price:20},{id:'second'});
 assert.equal(state.products[0].code,'100090');
 assert.equal(state.products[1].code,'100091','new card must allocate above saved codes, not card count');
 const action={type:'cash_in',party:'Test fixture only',total:1,account:'cash'};
 state=apply(state,action,{id:'old',number:'009900'});
 state=apply(state,action,{id:'next'});
 assert.equal(state.entries.find(entry=>entry.id==='old').number,'009900');
 assert.equal(state.entries.find(entry=>entry.id==='next').number,'009901','new document must allocate above saved numbers');
 assert.equal(state.payments.length,2);
 assert.equal(state.payments.reduce((sum,payment)=>sum+payment.amount,0),2);
 console.log('PASS: actual installed ledger preserved byte for byte; product and document numbering improvements remain effective.');
}finally{await rm(dir,{recursive:true,force:true});}
