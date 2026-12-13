/** Demo harness only. Never imports credentials, ledger records or network clients. */
import React from 'react';
import {createRoot} from 'react-dom/client';
import {AdminPermissionsSettings} from '../components/admin-permissions-settings';
import {defaultAdminPermissions,validAdminPermissions} from '../lib/admin-permissions';

let policy={permissions:[...defaultAdminPermissions],revision:0,login:'demo-administrator',configured:true};
// All requests remain in this page. No server, storage or production API is used.
window.fetch=async(input,init={})=>{
 if(String(input)!=='/vag-oil/api/admin-access')return Response.json({error:'В макете этот запрос недоступен'},{status:400});
 if(init.method==='POST'){
  const body=JSON.parse(String(init.body||'{}'));
  if(body.currentPassword!=='demo')return Response.json({error:'Это только макет. Для пробного сохранения введите слово demo. Реальные пароли не вводите.'},{status:400});
  if(!validAdminPermissions(body.permissions))return Response.json({error:'Неизвестное разрешение'},{status:400});
  if(body.revision!==policy.revision)return Response.json({error:'Обновите тестовый макет'},{status:409});
  policy={...policy,permissions:[...body.permissions],revision:policy.revision+1};
 }
 return Response.json(policy);
};
createRoot(document.getElementById('root')!).render(<>
 <div className="previewBanner"><b>Тестовый макет прав администратора</b><p>К рабочей базе VAG Oil не подключён. Можно переключать галочки и пробовать сохранение. Реальные логины и пароли здесь не вводите.</p><small>Для пробного сохранения используйте слово <strong>demo</strong>. После обновления страницы выбор сбрасывается.</small></div>
 <div className="app"><main className="previewMain"><section className="panel settings"><AdminPermissionsSettings/></section></main></div>
 </>);
