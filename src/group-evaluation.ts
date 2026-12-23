export type GroupEvalCase={id:string;question:string;history?:{question:string;answer:string}[];replyTo?:string;required?:string[];any?:string[];forbidden?:string[];maxChars?:number;minLines?:number};
export function scoreGroupAnswer(answer:string,item:GroupEvalCase){
 const text=answer.toLocaleLowerCase('ru').replace(/ё/g,'е'),normalize=(s:string)=>s.toLocaleLowerCase('ru').replace(/ё/g,'е');
 const checks={nonEmpty:!!answer.trim(),length:answer.length<=(item.maxChars||3600),required:(item.required||[]).every(s=>text.includes(normalize(s))),any:!item.any?.length||item.any.some(s=>text.includes(normalize(s))),forbidden:(item.forbidden||[]).every(s=>!text.includes(normalize(s))),lines:answer.split('\n').filter(s=>s.trim()).length>=(item.minLines||1)};
 return {passed:Object.values(checks).every(Boolean),score:Object.values(checks).filter(Boolean).length/Object.keys(checks).length,checks};
}
