-- Background scheduling: fixes the dead Lovable-era cron job and adds a
-- helper for scheduling secured background calls to the app's public cron
-- endpoints (works with any deployment URL — Vercel, Cloudflare, etc.).

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Drop the legacy job that pointed at the decommissioned Lovable preview URL.
select cron.unschedule('trendmatrix-risk-scan')
where exists (select 1 from cron.job where jobname = 'trendmatrix-risk-scan');

-- Schedule (or reschedule) a background POST to one of the app's cron
-- endpoints. Pass the live deployment URL and the CRON_SECRET shared with the
-- app server (sent as the x-cron-secret header).
--
-- Usage:
--   select public.trendmatrix_schedule_cron(
--     'trendmatrix-risk-scan', '*/30 * * * *',
--     'https://your-app.vercel.app/api/public/run-risk-scan', 'my-secret');
create or replace function public.trendmatrix_schedule_cron(
  job_name text,
  schedule text,
  endpoint text,
  secret text default null
) returns bigint
language plpgsql
security definer
set search_path = public, cron
as $$
declare
  headers jsonb := '{"Content-Type": "application/json"}'::jsonb;
  job_id bigint;
begin
  if exists (select 1 from cron.job where jobname = job_name) then
    perform cron.unschedule(job_name);
  end if;
  if secret is not null and length(secret) > 0 then
    headers := headers || jsonb_build_object('x-cron-secret', secret);
  end if;
  select cron.schedule(
    job_name,
    schedule,
    format(
      'select net.http_post(url := %L, headers := %L::jsonb, body := ''{}''::jsonb);',
      endpoint,
      headers::text
    )
  ) into job_id;
  return job_id;
end;
$$;

grant execute on function public.trendmatrix_schedule_cron(text, text, text, text) to service_role;
