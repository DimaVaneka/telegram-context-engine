import { createHash } from 'node:crypto';
import { z } from 'zod';

export const documentSchema = z.object({
  title: z.string().min(1).max(500), text: z.string().min(1).max(300_000),
  metadata: z.record(z.string(), z.string()).default({}),
  source: z.object({authorId:z.string().min(1).max(200).optional(),forwardedFrom:z.string().min(1).max(500).optional()}).optional(),
});
export const importSchema = z.object({ documents: z.array(documentSchema).min(1).max(100) });
export type Document = z.infer<typeof documentSchema>;
export type Chunk = { id: string; title: string; content: string; metadata: Record<string, string> };
export type Job = { id: string; status: string; attempts: number; error?: string | null };
// Source identity enriches an existing message; it must not change its content/job ID.
export const documentBase=({source,...document}:Document)=>document;
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') return '{' + Object.entries(value).sort(([a],[b]) => a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+canonical(v)).join(',') + '}';
  return JSON.stringify(value);
}
export function chunkDocuments(documents: Document[]): Chunk[] {
  return documents.flatMap(doc => {
    const identity = hash(canonical(documentBase(doc)));
    const result: Chunk[] = [];
    for (let start=0; start<doc.text.length; start+=1600) {
      result.push({ id: hash(`${identity}:${start}`), title: doc.title, content: doc.text.slice(start,start+1800), metadata: {...doc.metadata,...doc.source} });
      if (start+1800>=doc.text.length) break;
    }
    return result;
  });
}
export function telegramDocuments(data: any): Document[] {
  if (!Array.isArray(data?.messages)) throw new Error('Expected a Telegram JSON export with messages[]');
  const chat = String(data.id ?? data.name ?? 'telegram');
  return data.messages.filter((m:any)=>m.type==='message').flatMap((m:any)=>{
    const text = typeof m.text==='string' ? m.text : Array.isArray(m.text) ? m.text.map((p:any)=>typeof p==='string'?p:p.text??'').join('') : '';
    if (!text.trim()) return [];
    return [{ title: `${data.name ?? 'Telegram'} · ${m.from ?? 'Unknown'} · ${m.date ?? ''}`,
      text, metadata: { chat, messageId: String(m.id), author: String(m.from ?? ''), date: String(m.date ?? ''), replyTo: String(m.reply_to_message_id ?? '') },
      source:{...(m.from_id?{authorId:String(m.from_id)}:{}),...(m.forwarded_from?{forwardedFrom:String(m.forwarded_from)}:{})} }];
  });
}
