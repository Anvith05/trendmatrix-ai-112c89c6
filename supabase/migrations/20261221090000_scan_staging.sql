-- Chunked universe scanning support: staging table + run cursor so a scan of
-- the full NSE universe (~2500 symbols) can run across several serverless
-- invocations without hitting function time limits.

alter table public.agent_runs add column if not exists cursor int not null default 0;

create table if not exists public.scan_staging (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.agent_runs(id) on delete cascade,
  symbol text not null,
  payload jsonb not null,
  created_at timestamptz not null default now(),
  unique (run_id, symbol)
);

alter table public.scan_staging enable row level security;
create index if not exists scan_staging_run_idx on public.scan_staging(run_id);

-- Fix: yahoo_symbol is URL-encoded at request time (encodeURIComponent in
-- yahoo.server.ts), so the raw symbol must be stored. The legacy seed stored
-- the already-encoded form, which produced a double-encoded dead request.
update public.stock_universe set yahoo_symbol = 'M&M.NS' where symbol = 'M&M' and yahoo_symbol <> 'M&M.NS';
