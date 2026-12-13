/** Allocate above both the current count and every saved decimal document number.
 * This prevents collisions when old documents are removed. Explicit context
 * numbers are still handled by the callers. No ledger values are changed.
 */
export function nextDocumentNumber(entries:ReadonlyArray<{number?:unknown}>):string{
 let maximum=BigInt(entries.length);
 for(const entry of entries){
  const value=String(entry.number??'').trim();
  if(!/^\d+$/.test(value))continue;
  const numeric=BigInt(value);
  if(numeric>maximum)maximum=numeric;
 }
 return String(maximum+BigInt(1)).padStart(6,'0');
}
