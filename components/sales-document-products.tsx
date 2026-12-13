'use client';

import {useId,useState} from 'react';

type NamedLine={name:string};

export function documentProductNames(lines:readonly NamedLine[]):string[]{
 return lines.map(line=>typeof line.name==='string'&&line.name.trim()?line.name:'Название не указано');
}

export function documentProductsText(lines:readonly NamedLine[]):string{
 return documentProductNames(lines).join('; ')||'Нет товарных позиций';
}

export function SalesDocumentProducts({lines,documentNumber}:{lines:readonly NamedLine[];documentNumber:string}){
 const names=documentProductNames(lines);
 const [expanded,setExpanded]=useState(false);
 const remainingId=useId();
 const remaining=names.length-2;
 if(!names.length)return <span className="salesDocumentProductsEmpty">Нет товарных позиций</span>;
 return <div className="salesDocumentProducts" onDoubleClick={event=>event.stopPropagation()}>
  <ul aria-label={'Товары документа № '+documentNumber}>{names.slice(0,2).map((name,index)=><li key={index}>{name}</li>)}</ul>
  {remaining>0&&<>
   <ul id={remainingId} hidden={!expanded} aria-label={'Остальные товары документа № '+documentNumber}>{names.slice(2).map((name,index)=><li key={index+2}>{name}</li>)}</ul>
   <button type="button" className="salesDocumentProductsToggle" aria-expanded={expanded} aria-controls={remainingId} aria-label={(expanded?'Скрыть остальные позиции':'Показать остальные позиции ('+remaining+')')+' документа № '+documentNumber} onClick={event=>{event.stopPropagation();setExpanded(value=>!value)}}>{expanded?'Свернуть':'Ещё '+remaining}</button>
  </>}
 </div>;
}
