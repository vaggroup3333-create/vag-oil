'use client';
import {useEffect,useState} from 'react';

/** Opt-in preview only; deliberately no storage or business API calls. */
export function DirectorDesignPreview(){
 const [enabled,setEnabled]=useState(false);
 useEffect(()=>{
  const query=new URLSearchParams(window.location.search);
  const active=query.get('design')==='compact'&&!window.location.pathname.includes('cashier');
  if(active)document.documentElement.dataset.vagDesign='compact';
  setEnabled(active);
  return()=>{delete document.documentElement.dataset.vagDesign};
 },[]);
 if(!enabled)return null;
 return <div className="directorDesignPreviewBadge" role="status"><span>Тестовый дизайн</span><button type="button" onClick={()=>{delete document.documentElement.dataset.vagDesign;setEnabled(false);const url=new URL(window.location.href);url.searchParams.delete('design');history.replaceState(null,'',url)}}>Вернуть обычный вид</button></div>;
}
