-- Live AI Debate Room: persistent transcript shared by the user and the AI panel.
-- The user posts opinions / doubts; the specialist agents and the Master reply.
create table if not exists public.debate_messages (
  id bigint generated always as identity primary key,
  session_id uuid not null,
  speaker text not null,           -- user | master | sector | monthly | weekly | history | fundamental | macro | system
  content text not null,
  reply_to bigint,                 -- id of the user message being answered
  meta jsonb,                      -- { kind: 'opening'|'reply'|'user'|'system' }
  created_at timestamptz not null default now()
);
create index if not exists debate_messages_session_idx on public.debate_messages (session_id, id);
alter table public.debate_messages enable row level security;
create policy "debate_messages public read" on public.debate_messages for select using (true);
