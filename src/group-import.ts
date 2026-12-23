import {telegramDocuments,type Document} from './domain.js';
// Export dates are local wall-clock strings; Bot API dates are UTC. Use Unix time to align them.
export function groupHistoryDocuments(data:any,groupId:number,groupType:string):Document[]{
 const chat=groupType==='supergroup'&&String(groupId).startsWith('-100')?String(groupId).slice(4):String(groupId).replace(/^-/,''),raw=String(data?.id||'');
 if(raw!==chat&&raw!==String(groupId))throw new Error('GROUP_EXPORT_MISMATCH');
 if(!Array.isArray(data?.messages))throw new Error('GROUP_EXPORT_INVALID');
 const messages=data.messages.map((m:any)=>({...m,...(/^\d+$/.test(String(m.date_unixtime||''))?{date:new Date(Number(m.date_unixtime)*1000).toISOString()}:{})}));
 return telegramDocuments({...data,id:chat,messages}).map(d=>({...d,metadata:{...d.metadata,telegramChatId:String(groupId)}}));
}
