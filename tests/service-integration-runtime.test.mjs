import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,writeFile,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {serviceIntegrationBindings,serviceIntegrationKeys} from '../scripts/service-integration-env.mjs';
import {localWorkerOptions} from '../scripts/serve-worker.mjs';

const fakeToken='fictional-runtime-token-'.repeat(3);
test('runtime mapper is disabled unless literal 1 and forwards no secret values while disabled',()=>{
  for(const flag of [undefined,'0','true','yes','']){
    const values={VAG_SERVICE_INTEGRATION_TOKEN:fakeToken,...(flag===undefined?{}:{VAG_SERVICE_INTEGRATION_ENABLED:flag})};
    const bindings=serviceIntegrationBindings(values,{});
    assert.equal(bindings.VAG_SERVICE_INTEGRATION_ENABLED.value,'0');
    assert.equal(bindings.VAG_SERVICE_INTEGRATION_TOKEN.value,'');
    assert.equal(bindings.VAG_SERVICE_INTEGRATION_LEDGER_OWNER.value,'');
  }
});
test('allowlist only exposes named integration values as secret_text, preserving explicit process override',()=>{
  const bindings=serviceIntegrationBindings({
    VAG_SERVICE_INTEGRATION_ENABLED:'1',VAG_SERVICE_INTEGRATION_TOKEN:fakeToken,
    VAG_SERVICE_INTEGRATION_LEDGER_OWNER:'private-owner',VAG_SERVICE_INTEGRATION_CUSTOMER_ID:'service-client',VAG_SERVICE_INTEGRATION_PAYMENT_ACCOUNTS:'["cash","city"]',
    POS_PASSWORD_HASH:'do-not-forward',AWS_SECRET_ACCESS_KEY:'do-not-forward',VAG_SERVICE_OTHER:'do-not-forward'
  },{VAG_SERVICE_INTEGRATION_PRICE_TIER:'wholesale'});
  assert.deepEqual(Object.keys(bindings),serviceIntegrationKeys);
  assert.equal(bindings.VAG_SERVICE_INTEGRATION_TOKEN.value,fakeToken);
  assert.equal(bindings.VAG_SERVICE_INTEGRATION_PRICE_TIER.value,'wholesale');
  assert.equal(bindings.VAG_SERVICE_INTEGRATION_PAYMENT_ACCOUNTS.value,'["cash","city"]');
  assert.ok(Object.values(bindings).every(value=>value.type==='secret_text'));
  assert.equal(JSON.stringify(bindings).includes('do-not-forward'),false);
  assert.equal(serviceIntegrationBindings({VAG_SERVICE_INTEGRATION_ENABLED:'1',VAG_SERVICE_INTEGRATION_TOKEN:fakeToken},{VAG_SERVICE_INTEGRATION_ENABLED:'0'}).VAG_SERVICE_INTEGRATION_TOKEN.value,'');
});
test('actual worker options read adjacent private config without setup, writes, remote runtime or inspector',async()=>{
  const root=await mkdtemp(join(tmpdir(),'oil-integration-runtime-'));
  try{
    const config=join(root,'wrangler.json'),privatePath=join(root,'.dev.vars'),state=join(root,'isolated-state');
    const contents='POS_LOGIN="test-user"\nVAG_SERVICE_INTEGRATION_ENABLED="1"\nVAG_SERVICE_INTEGRATION_TOKEN='+JSON.stringify(fakeToken)+'\nVAG_SERVICE_INTEGRATION_LEDGER_OWNER="fixture-owner"\nVAG_SERVICE_INTEGRATION_CUSTOMER_ID="fixture-service-client"\n';
    await writeFile(config,'{}');await writeFile(privatePath,contents,{mode:0o600});
    const before=await readdir(root),options=await localWorkerOptions({config,state,port:19088},{});
    assert.equal(options.config,config);assert.equal(options.bindings.VAG_SERVICE_INTEGRATION_TOKEN.value,fakeToken);
    assert.equal(options.bindings.VAG_SERVICE_INTEGRATION_LEDGER_OWNER.value,'fixture-owner');
    assert.equal(options.bindings.VAG_SERVICE_INTEGRATION_CUSTOMER_ID.value,'fixture-service-client');
    assert.equal(options.dev.persist,state);assert.equal(options.dev.remote,false);assert.equal(options.dev.inspector,false);
    assert.equal(options.dev.server.hostname,'127.0.0.1');assert.equal(options.dev.server.port,19088);assert.equal(options.sendMetrics,false);
    assert.deepEqual(await readdir(root),before);assert.equal(await readFile(privatePath,'utf8'),contents);
  }finally{await rm(root,{recursive:true,force:true});}
});
test('missing private file leaves feature off and does not create a file or data directory',async()=>{
  const root=await mkdtemp(join(tmpdir(),'oil-integration-empty-'));
  try{
    const options=await localWorkerOptions({config:join(root,'wrangler.json'),state:join(root,'state')},{});
    assert.equal(options.bindings.VAG_SERVICE_INTEGRATION_ENABLED.value,'0');assert.deepEqual(await readdir(root),[]);
  }finally{await rm(root,{recursive:true,force:true});}
});
