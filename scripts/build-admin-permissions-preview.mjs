// Rebuild the self-contained review demo with esbuild and the project's React dependencies.
// Optional isolated tools prefix: VAG_PREVIEW_TOOLS=/absolute/path/to/tools node scripts/build-admin-permissions-preview.mjs
import {createRequire} from 'node:module';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const toolRoot=process.env.VAG_PREVIEW_TOOLS;
const require=createRequire(toolRoot?resolve(toolRoot,'package.json'):import.meta.url);
const {build}=require('esbuild');
const result=await build({entryPoints:[resolve(root,'docs/admin-permissions-preview.tsx')],bundle:true,write:false,format:'iife',jsx:'automatic',minify:true,define:{'process.env.NODE_ENV':'"production"'},...(toolRoot?{nodePaths:[resolve(toolRoot,'node_modules')]}:{}),plugins:[{name:'demo-credential-label',setup(build){build.onLoad({filter:/admin-permissions-settings\.tsx$/},async args=>({loader:'tsx',contents:(await readFile(args.path,'utf8')).replace('Ваш текущий пароль директора','Для пробного сохранения введите demo').replace('type="password" autoComplete="current-password"','type="text" autoComplete="off"')}))}}]});
const css=(await Promise.all(['globals.css','appearance.css','admin-permissions.css'].map(name=>readFile(resolve(root,'app',name),'utf8')))).join('\n').replace(/@font-face\{[^}]*\}/g,'');
const demoCSS='.previewBanner{max-width:1200px;margin:22px auto 0;padding:18px 22px;background:#fff8e8;border:1px solid #ead8ae;border-radius:12px;color:#5c4924;line-height:1.6}.previewBanner b{font-size:20px}.previewBanner p{margin:8px 0}.previewBanner small{font-size:13px}.app .previewMain{margin:0 auto;padding:20px;max-width:1240px}.app .previewMain>.panel{margin:0;max-width:none;width:100%}.adminPermissions{margin-top:0;padding-top:0;border-top:0}@media(max-width:600px){.previewBanner{margin:12px 12px 0;padding:14px}.previewBanner b{font-size:18px}.app .previewMain{padding:12px}}';
const script=result.outputFiles[0].text.replace(/<\/script/gi,'<\\/script');
await writeFile(resolve(root,'docs/admin-permissions-preview.html'),'<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;; script-src &apos;unsafe-inline&apos;; style-src &apos;unsafe-inline&apos;; img-src data:; font-src data:; connect-src &apos;none&apos;"><title>VAG Oil — права администратора, тестовый макет</title><style>'+css+'\n'+demoCSS+'</style></head><body><div id="root"></div><script>'+script+'</script></body></html>');
console.log('Built docs/admin-permissions-preview.html');
