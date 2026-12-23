import type pg from 'pg';

type Latency={samples:number;p50Ms:number|null;p95Ms:number|null};
type Stage='queue'|'retrieval'|'model'|'telegramSend'|'total';
type Cost={
  calls:number;failedCalls:number;inputTokens:number;outputTokens:number;
  cacheReadTokens:number;cacheWriteTokens:number;estimatedUsd:number|null;unpricedCalls:number;unmeteredCalls:number;
};
type Counts={
  accepted:number;timedRequests:number;queued:number;running:number;finished:number;failed:number;
  delivered:number;deliveredWithModelCalls:number;finishedWithoutReply:number;generationFailures:number;
  unconfirmedDeliveries:number;deliveryAttempts:number;deliveryRetries:number;
};
type ReportData={
  counts:Counts;
  latency:Record<Stage,Latency>;
  usage:Cost & {usdPerDeliveredModelReply:number|null};
  models:(Cost & {provider:string;model:string})[];
};

export async function readServingReport(db:Pick<pg.Pool,'query'>,hours:number,until=new Date()){
  const since=new Date(until.getTime()-hours*3_600_000);
  const result=await db.query<{report:ReportData}>(`
    WITH cohort AS MATERIALIZED (
      SELECT i.bot_id,i.update_id,i.status,i.accepted_at,i.first_claimed_at,i.retrieval_ms,i.delivery_ms,
        i.delivery_attempts,i.delivery_retries,i.generation_failed,d.status AS delivery_status,d.sent_at
      FROM telegram_bot_inbox i LEFT JOIN telegram_bot_deliveries d USING(bot_id,update_id)
      WHERE i.kind='ai' AND i.accepted_at>=$1 AND i.accepted_at<$2
    ), calls AS MATERIALIZED (
      SELECT c.bot_id,c.update_id,u.provider,u.model,u.latency_ms,u.call_failed,u.estimated_usd,
        u.input_tokens,u.output_tokens,u.cache_read_tokens,u.cache_write_tokens
      FROM cohort c JOIN model_usage u ON u.telegram_bot_id=c.bot_id AND u.telegram_update_id=c.update_id
      WHERE u.telegram_bot_id IS NOT NULL AND u.created_at<$2
    ), per_request AS (
      SELECT bot_id,update_id,sum(latency_ms) AS model_ms FROM calls GROUP BY bot_id,update_id
    ), requests AS (
      SELECT c.*,p.model_ms,p.bot_id IS NOT NULL AS used_model
      FROM cohort c LEFT JOIN per_request p USING(bot_id,update_id)
    ), counts AS (
      SELECT count(*) AS accepted,count(first_claimed_at) AS "timedRequests",
        count(*) FILTER(WHERE status='queued') AS queued,count(*) FILTER(WHERE status='running') AS running,
        count(*) FILTER(WHERE status IN ('done','failed')) AS finished,count(*) FILTER(WHERE status='failed') AS failed,
        count(*) FILTER(WHERE delivery_status='sent') AS delivered,
        count(*) FILTER(WHERE delivery_status='sent' AND used_model) AS "deliveredWithModelCalls",
        count(*) FILTER(WHERE status='done' AND delivery_status IS NULL) AS "finishedWithoutReply",
        count(*) FILTER(WHERE generation_failed) AS "generationFailures",
        count(*) FILTER(WHERE status='failed' AND delivery_status='sending') AS "unconfirmedDeliveries",
        coalesce(sum(delivery_attempts),0) AS "deliveryAttempts",coalesce(sum(delivery_retries),0) AS "deliveryRetries"
      FROM requests
    ), stages AS (
      SELECT stage FROM (VALUES ('queue'),('retrieval'),('model'),('telegramSend'),('total')) AS names(stage)
    ), durations AS (
      SELECT stage,ms FROM requests CROSS JOIN LATERAL (VALUES
        ('queue',round(extract(epoch FROM first_claimed_at-accepted_at)*1000)::bigint),
        ('retrieval',retrieval_ms),('model',model_ms),('telegramSend',delivery_ms),
        ('total',round(extract(epoch FROM sent_at-accepted_at)*1000)::bigint)
      ) AS measurements(stage,ms)
      WHERE ms>=0
    ), percentiles AS (
      SELECT stages.stage,count(ms) AS samples,
        percentile_disc(0.5) WITHIN GROUP (ORDER BY ms) AS "p50Ms",
        percentile_disc(0.95) WITHIN GROUP (ORDER BY ms) AS "p95Ms"
      FROM stages LEFT JOIN durations USING(stage) GROUP BY stages.stage
    ), costs AS (
      SELECT provider,model,grouping(provider,model) AS total,count(*) AS calls,
        count(*) FILTER(WHERE call_failed) AS "failedCalls",
        coalesce(sum(input_tokens),0) AS "inputTokens",coalesce(sum(output_tokens),0) AS "outputTokens",
        coalesce(sum(cache_read_tokens),0) AS "cacheReadTokens",coalesce(sum(cache_write_tokens),0) AS "cacheWriteTokens",
        sum(estimated_usd) AS "estimatedUsd",count(*) FILTER(WHERE estimated_usd IS NULL) AS "unpricedCalls",
        count(*) FILTER(WHERE input_tokens IS NULL OR output_tokens IS NULL) AS "unmeteredCalls"
      FROM calls GROUP BY GROUPING SETS ((provider,model),())
    )
    SELECT jsonb_build_object(
      'counts',to_jsonb(counts),
      'latency',(SELECT jsonb_object_agg(stage,to_jsonb(percentiles)-'stage') FROM percentiles),
      'usage',(to_jsonb(costs)-'total'-'provider'-'model') || jsonb_build_object('usdPerDeliveredModelReply',
        CASE WHEN "unpricedCalls"=0 THEN "estimatedUsd"/nullif("deliveredWithModelCalls",0) END),
      'models',coalesce((SELECT jsonb_agg(to_jsonb(models)-'total' ORDER BY provider,model) FROM costs models WHERE total=0),'[]')
    ) AS report FROM counts CROSS JOIN costs WHERE costs.total=3`,[since,until]);
  return {since:since.toISOString(),until:until.toISOString(),...result.rows[0].report};
}

export function printServingReport(report:Awaited<ReturnType<typeof readServingReport>>){
  const {counts,latency,usage,models}=report;
  const duration=(ms:number|null)=>ms===null?'—':`${ms} мс`;
  const money=(usd:number|null)=>usd===null?'—':`$${usd.toFixed(6)}`;
  console.log(`Telegram Context Engine · ${report.since} — ${report.until} · UTC`);
  console.log(`Очередь AI · принято ${counts.accepted} · завершено ${counts.finished} · ошибок очереди ${counts.failed} · ожидают ${counts.queued} · выполняются ${counts.running}`);
  console.log(`Ответы · доставлено ${counts.delivered} · завершено без ответа ${counts.finishedWithoutReply} · ошибок подготовки ${counts.generationFailures}`);
  console.log(`Telegram · попыток отправки ${counts.deliveryAttempts} · отложено для повтора ${counts.deliveryRetries} · без подтверждения ${counts.unconfirmedDeliveries}`);
  console.table([
    ['Ожидание в очереди','queue'],['Поиск и чтение контекста','retrieval'],['Вызовы модели','model'],
    ['Отправка в Telegram','telegramSend'],['От приёма до доставки','total']
  ].map(([label,stage])=>{
    const m=latency[stage as Stage];
    return {Этап:label,Замеров:m.samples,p50:duration(m.p50Ms),p95:duration(m.p95Ms)};
  }));
  console.log(`Модели · вызовов ${usage.calls} · ошибок API ${usage.failedCalls} · без цены ${usage.unpricedCalls} · без данных о токенах ${usage.unmeteredCalls} · учтено ${money(usage.estimatedUsd)}`);
  if(models.length)console.table(models.map(model=>({
    Модель:model.model,Вызовы:model.calls,Вход:model.inputTokens,Выход:model.outputTokens,
    'Чтение кеша':model.cacheReadTokens,'Запись кеша':model.cacheWriteTokens,
    'Без цены':model.unpricedCalls,'Оценка USD':money(model.estimatedUsd)
  })));
  console.log(`Оценка на доставленный ответ с моделью · ${money(usage.usdPerDeliveredModelReply)} · ответов ${counts.deliveredWithModelCalls}`);
}
