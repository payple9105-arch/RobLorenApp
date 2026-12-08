-- RobLoren: pagos verificados en servidor, planes de pago y comisiones por plan.
-- Se puede ejecutar más de una vez.

-- 1. Registro único de cada pago de PayPal (un mismo pago no se puede usar dos veces)
create table if not exists public.payments (
  paypal_order_id text primary key,
  kind text not null check (kind in ('store', 'service', 'plan')),
  user_id uuid not null references auth.users(id) on delete cascade,
  ref_id text,
  amount numeric not null,
  created_at timestamptz not null default now()
);
alter table public.payments enable row level security;
drop policy if exists "Users see own payments" on public.payments;
create policy "Users see own payments" on public.payments
  for select using (auth.uid() = user_id);

-- 2. Datos de pago en las solicitudes de servicio
alter table public.service_requests
  add column if not exists paypal_order_id text unique,
  add column if not exists amount_paid numeric,
  add column if not exists payment_status text not null default 'unpaid',
  add column if not exists completed_at timestamptz;

-- 3. Comisiones de servicios
alter table public.commissions
  add column if not exists service_request_id uuid
    references public.service_requests(id) on delete set null;

-- 4. El plan solo lo cambia el servidor (tras verificar el pago)
create or replace function public.protect_profile_plan()
returns trigger language plpgsql as $$
begin
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      new.plan_id := 'free';
      new.plan_expires_at := null;
    elsif new.plan_id is distinct from old.plan_id
       or new.plan_expires_at is distinct from old.plan_expires_at then
      raise exception 'El plan solo se puede cambiar pagando desde la página de planes';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists protect_profile_plan on public.profiles;
create trigger protect_profile_plan
  before insert or update on public.profiles
  for each row execute function public.protect_profile_plan();

-- 5. Los datos de pago de una solicitud solo los escribe el servidor
create or replace function public.protect_service_request_payment()
returns trigger language plpgsql as $$
begin
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      new.paypal_order_id := null;
      new.amount_paid := null;
      new.payment_status := 'unpaid';
    else
      new.paypal_order_id := old.paypal_order_id;
      new.amount_paid := old.amount_paid;
      new.payment_status := old.payment_status;
      new.completed_at := old.completed_at;
    end if;
  end if;
  if tg_op = 'UPDATE' and new.status = 'completed'
     and old.status is distinct from 'completed' then
    new.completed_at := now();
  end if;
  return new;
end $$;

drop trigger if exists protect_service_request_payment on public.service_requests;
create trigger protect_service_request_payment
  before insert or update on public.service_requests
  for each row execute function public.protect_service_request_payment();

-- 6. Liberar el dinero al vendedor cuando el CLIENTE confirma
--    (antes lo intentaba el navegador y la base de datos lo bloqueaba)
create or replace function public.release_service_commission()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'completed' and old.status is distinct from 'completed'
     and auth.uid() = new.client_id then
    update public.commissions set status = 'released'
      where service_request_id = new.id and status = 'pending';
  end if;
  return new;
end $$;

drop trigger if exists release_service_commission on public.service_requests;
create trigger release_service_commission
  after update on public.service_requests
  for each row execute function public.release_service_commission();

create or replace function public.release_order_commission()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'completed' and old.status is distinct from 'completed'
     and auth.uid() = new.buyer_id then
    update public.commissions set status = 'released'
      where order_id = new.id and status = 'pending';
  end if;
  return new;
end $$;

drop trigger if exists release_order_commission on public.orders;
create trigger release_order_commission
  after update on public.orders
  for each row execute function public.release_order_commission();

-- 7. Tarea diaria: vencer planes y liberar servicios terminados hace 7 días
--    aunque el cliente no los confirme.
select cron.schedule(
  'robloren-diario',
  '15 3 * * *',
  $job$
    update public.profiles set plan_id = 'free', plan_expires_at = null
      where plan_expires_at is not null and plan_expires_at < now();
    update public.commissions c set status = 'released'
      from public.service_requests r
      where c.service_request_id = r.id and c.status = 'pending'
        and r.status = 'completed' and r.completed_at < now() - interval '7 days';
  $job$
);
