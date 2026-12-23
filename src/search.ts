// Question wording is not useful retrieval context. Keep meaningful topic terms.
const stopWords=new Set(('как что где когда почему зачем сколько какой какая какие какого каким какую которых который которые '+
  'чтобы можно нужно надо хочу узнать расскажи расскажите пожалуйста про по это этот эти такого такой такие '+
  'в во на из для с со и а но или не нет ли бы же у к ко от за до о об обо при между '+
  'мы вы я ты он она они меня мне тебя тебе нам нас вам вас мой мои свой свои наш наши ваш ваши '+
  'был была были быть будет будут есть делать сделать хорошо лучше вообще просто '+
  'how what where when why who which i you me my we our your a an the is are was were be been '+
  'and or in of on for to from with about please tell can could would should do does did').split(/\s+/));

export function searchTerms(query:string):string[]{
  return [...new Set((query.toLowerCase().match(/[\p{L}\p{N}]+/gu)||[]).filter(term=>!stopWords.has(term)))].slice(0,16);
}
