-- E-signature for the Future FG portal: send the raised HP agreement and
-- personal guarantees for signature, and keep a tamper-evident record of it.
-- Additive only: three new tables and one private storage bucket.
-- Safe to run more than once. Run in the Supabase SQL Editor.

-- One envelope = one send of a deal's documents.
create table if not exists public.ffg_sign_envelopes (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  proposal_id uuid not null references public.ffg_proposals(id) on delete cascade,
  agreement_number text,
  company_name text,
  status text not null default 'sent'
    check (status in ('sent','completed','declined','voided')),
  created_by text,
  created_by_email text,
  -- [{ key, kind: 'hp'|'pg', title, file_name, original_path, original_sha256,
  --    signed_path, signed_sha256, drive_link, sealed }]
  documents jsonb not null default '[]'::jsonb,
  expires_at timestamptz not null default (now() + interval '30 days'),
  completed_at timestamptz,
  declined_at timestamptz,
  decline_reason text,
  voided_at timestamptz,
  voided_by text,
  void_reason text
);

create index if not exists ffg_sign_envelopes_proposal_idx on public.ffg_sign_envelopes (proposal_id, created_at desc);

-- Everyone who signs: hirer, second hirer signatory, guarantors, their witnesses, and FFG.
create table if not exists public.ffg_sign_recipients (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  envelope_id uuid not null references public.ffg_sign_envelopes(id) on delete cascade,
  role text not null check (role in ('hirer','co_hirer','guarantor','witness','owner')),
  doc_keys text[] not null default '{}',
  witness_for uuid references public.ffg_sign_recipients(id) on delete cascade,
  name text not null,
  email text not null,
  phone text,
  position text,
  address text,
  -- Guarantors confirm their date of birth before they can sign.
  dob date,
  check_attempts integer not null default 0,
  -- Only a SHA-256 of the link token is stored; the link itself is only in the email.
  token_hash text unique,
  status text not null default 'waiting'
    check (status in ('waiting','sent','viewed','signed','declined')),
  sent_at timestamptz,
  viewed_at timestamptz,
  identity_checked_at timestamptz,
  signed_at timestamptz,
  signed_ip text,
  signed_user_agent text,
  signed_name text,
  signature_method text check (signature_method in ('drawn','typed')),
  signature_path text,
  declined_at timestamptz,
  decline_reason text,
  reminders integer not null default 0
);

create index if not exists ffg_sign_recipients_envelope_idx on public.ffg_sign_recipients (envelope_id);

-- Append-only history. Each row carries the hash of the row before it, so a
-- deleted or edited row breaks the chain and shows up on verification.
create table if not exists public.ffg_sign_events (
  id uuid primary key default gen_random_uuid(),
  envelope_id uuid not null references public.ffg_sign_envelopes(id) on delete cascade,
  recipient_id uuid references public.ffg_sign_recipients(id) on delete set null,
  at timestamptz not null default now(),
  kind text not null,
  ip text,
  user_agent text,
  detail jsonb not null default '{}'::jsonb,
  prev_hash text not null,
  hash text not null
);

create index if not exists ffg_sign_events_envelope_idx on public.ffg_sign_events (envelope_id, at);
-- Two writes racing for the same place in the chain: one fails and retries.
create unique index if not exists ffg_sign_events_chain_uidx on public.ffg_sign_events (envelope_id, prev_hash);

-- Block edits and deletes of history rows, even through the service role.
create or replace function public.ffg_sign_events_immutable() returns trigger
language plpgsql as $$
begin
  raise exception 'ffg_sign_events is append-only';
end $$;

drop trigger if exists ffg_sign_events_no_update on public.ffg_sign_events;
create trigger ffg_sign_events_no_update before update or delete on public.ffg_sign_events
  for each row when (pg_trigger_depth() = 0) execute function public.ffg_sign_events_immutable();

-- Same as the other tables: row level security on, no policies. Reached only
-- through the service role from the portal's API routes.
alter table public.ffg_sign_envelopes enable row level security;
alter table public.ffg_sign_recipients enable row level security;
alter table public.ffg_sign_events enable row level security;

-- Private bucket for the originals, signatures and signed copies.
insert into storage.buckets (id, name, public)
values ('esign', 'esign', false)
on conflict (id) do nothing;
