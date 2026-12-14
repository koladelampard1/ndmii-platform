-- Business receipts acknowledge an actual payment; they do not create a payment.
create table if not exists public.business_receipts (
  id uuid primary key default gen_random_uuid(),
  provider_profile_id uuid not null references public.provider_profiles(id) on delete cascade,
  msme_id uuid not null references public.msmes(id) on delete cascade,
  invoice_id uuid references public.invoices(id) on delete set null,
  receipt_number text not null unique,
  customer_name text not null check (length(trim(customer_name)) > 0),
  customer_email text,
  description text not null check (length(trim(description)) > 0),
  amount numeric(14,2) not null check (amount > 0),
  payment_method text not null,
  payment_reference text,
  payment_date date not null,
  created_at timestamptz not null default now()
);
create index if not exists business_receipts_msme_created_idx on public.business_receipts(msme_id, created_at desc);
create unique index if not exists business_receipts_invoice_once_idx on public.business_receipts(invoice_id) where invoice_id is not null;
alter table public.business_receipts enable row level security;
grant select, insert on public.business_receipts to service_role;
do $$ begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'business_receipts' and policyname = 'Business owners can read receipts') then
    create policy "Business owners can read receipts" on public.business_receipts for select to authenticated
      using (msme_id in (select m.id from public.msmes m where m.created_by in (select u.id from public.users u where u.auth_user_id = auth.uid())));
  end if;
end $$;
