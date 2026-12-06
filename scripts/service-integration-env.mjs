import {readFile} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';
import {parseEnv} from 'node:util';

export const serviceIntegrationKeys=Object.freeze([
  'VAG_SERVICE_INTEGRATION_ENABLED',
  'VAG_SERVICE_INTEGRATION_TOKEN',
  'VAG_SERVICE_INTEGRATION_LEDGER_OWNER',
  'VAG_SERVICE_INTEGRATION_CUSTOMER_ID',
  'VAG_SERVICE_INTEGRATION_PRICE_TIER',
  'VAG_SERVICE_INTEGRATION_PAYMENT_ACCOUNTS',
]);

// Only explicitly named integration settings can cross from the private
// launcher environment into the worker. Never print or persist their values.
export function serviceIntegrationBindings(privateValues={},processValues={}) {
  const values={};
  for(const key of serviceIntegrationKeys) {
    const value=Object.prototype.hasOwnProperty.call(processValues,key)?processValues[key]:privateValues[key];
    values[key]=typeof value==='string'?value:'';
  }
  const enabled=values.VAG_SERVICE_INTEGRATION_ENABLED==='1';
  return Object.fromEntries(serviceIntegrationKeys.map(key=>[
    key,
    {type:'secret_text',value:key==='VAG_SERVICE_INTEGRATION_ENABLED'?(enabled?'1':'0'):(enabled?values[key]:'')}
  ]));
}

export async function loadServiceIntegrationBindings(config,processValues=process.env) {
  let privateValues={};
  try {
    // start-local already copies its own private file next to this config.
    // No fallback to another checkout, no default secret and no file writes.
    const text=await readFile(resolve(dirname(resolve(config)),'.dev.vars'),'utf8');
    privateValues=parseEnv(text);
  } catch(error) {
    if(error.code!=='ENOENT') throw new Error('Cannot read private VAG Oil runtime settings');
  }
  return serviceIntegrationBindings(privateValues,processValues);
}
