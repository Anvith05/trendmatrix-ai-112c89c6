-- Strategy backtester: persist what strategy produced each run, in the
-- strategy's own words plus the parsed rule spec and the computed stats.
ALTER TABLE public.backtest_runs
  ADD COLUMN IF NOT EXISTS label text,
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS strategy jsonb,
  ADD COLUMN IF NOT EXISTS stats jsonb;
