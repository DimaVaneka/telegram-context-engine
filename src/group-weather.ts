import {z} from 'zod';

async function get(url:URL,signal:AbortSignal){
  const response=await fetch(url,{signal:AbortSignal.any([signal,AbortSignal.timeout(6000)]),redirect:'error'});
  if(!response.ok)throw new Error('WEATHER_UNAVAILABLE');
  return response.json();
}
export async function weather(city:string,date:string,signal:AbortSignal){
  const geo=new URL('https://geocoding-api.open-meteo.com/v1/search');
  geo.search=new URLSearchParams({name:city,count:'1',language:'ru'}).toString();
  const place=z.object({name:z.string(),country:z.string(),latitude:z.number(),longitude:z.number()})
    .safeParse((await get(geo,signal)).results?.[0]);
  if(!place.success)return 'Город не найден. Уточни название города.';
  const {latitude,longitude,name,country}=place.data;
  const url=new URL('https://api.open-meteo.com/v1/forecast');
  url.search=new URLSearchParams({latitude:String(latitude),longitude:String(longitude),forecast_days:'7',
    timezone:'auto',daily:'temperature_2m_max,temperature_2m_min,precipitation_probability_max'}).toString();
  const daily=(await get(url,signal)).daily;
  const i=daily.time.indexOf(date);
  if(i<0)return 'Прогноз доступен на ближайшие семь дней.';
  const [lo,hi,rain]=z.array(z.number()).parse([daily.temperature_2m_min[i],daily.temperature_2m_max[i],daily.precipitation_probability_max[i]]);
  return name+', '+country+' · '+date+' · '+lo+'…'+hi+' °C · вероятность осадков до '+rain+'% · Open-Meteo (https://open-meteo.com/)';
}
