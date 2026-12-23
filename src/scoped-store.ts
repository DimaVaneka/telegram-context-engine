import type {Store,SearchOptions} from './store.js';

// Enforce the group boundary in code, independently of model-selected tool arguments.
export function scopedStore(store:Store,chat:string):Store {
  return new Proxy(store,{
    get(target,key){
      if(key==='search')return (query:string,limit:number,options:SearchOptions={})=>target.search(query,limit,{...options,chat});
      if(key==='activity')return (scope:Parameters<Store['activity']>[0])=>target.activity({...scope,chat});
      if(key==='recent')return (_chat:string,limit:number,threadId?:string)=>target.recent(chat,limit,threadId);
      if(key==='thread')return (_chat:string,messageId:string,limit:number)=>target.thread(chat,messageId,limit);
      if(key==='authors')return (name:string,limit:number)=>target.authors(name,limit,chat);
      if(key==='fetch')return async(id:string)=>{const source=await target.fetch(id);return source?.metadata.chat===chat?source:undefined;};
      if(key==='related')return async(id:string,limit:number)=>{const source=await target.fetch(id);return source?.metadata.chat===chat?(await target.related(id,limit)).filter(c=>c.metadata.chat===chat):[];};
      const value=Reflect.get(target,key);return typeof value==='function'?value.bind(target):value;
    },
  });
}
