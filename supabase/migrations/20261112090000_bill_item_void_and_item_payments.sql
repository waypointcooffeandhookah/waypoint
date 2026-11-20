-- ================================================================
-- WAYPOINT — Adisyondan ürün kaldırma / adet azaltma ve ürün seçerek ödeme
--
--  * order_items.quantity artık "adisyonda kalan" adettir (0 olabilir); ilk
--    sipariş edilen adet ordered_quantity'de değişmeden kalır. Her kaldırma
--    order_item_voids'a (kim, ne zaman, kaç adet, neden) ve audit_log'a yazılır.
--    Hiçbir kayıt silinmez.
--  * Sipariş tutarı (orders.subtotal_cents) kalan adetlerden yeniden hesaplanır;
--    bill_summaries, mutfak, gelir raporu ve müşteri ekranı değişmeden doğru tutarı görür.
--    Bir siparişin tüm ürünleri kaldırılırsa sipariş geçmişiyle birlikte iptal olur.
--  * payment_allocations: ürün seçerek alınan ödemede hangi kalemin kaç adedinin
--    ödendiği. Ürün seçmeden alınan ödemeler hiçbir kaleme dağıtılmaz
--    (bağlanmamış tahsilat = ödenen − ürünlere bağlı tutar).
--  * Kurallar (sunucuda): ödenmiş adet kaldırılamaz, toplam tahsil edilen tutarın
--    altına inemez, aynı adet iki kez ödenemez, fazla tahsilat yok. Personel
--    işlemleri adisyon satırını kilitleyerek sıraya girer (eşzamanlı çift işlem yok).
--  * Yetki: "Yeni" (mutfak başlamamış) siparişteki ürünü garson kaldırabilir;
--    hazırlanan/hazır/servis edilmiş üründe yalnızca Admin (veya Müdür), nedenle.
--    Bu, mevcut sipariş iptali kuralıyla aynıdır.
--
-- Yıkıcı değildir; tekrar çalıştırılabilir.
-- ================================================================

begin;

-- ── Kalem adetleri ─────────────────────────────────────────────
alter table public.order_items add column if not exists ordered_quantity integer;
update public.order_items set ordered_quantity = quantity where ordered_quantity is null;
alter table public.order_items alter column ordered_quantity set not null;

create or replace function pos_private.order_item_defaults() returns trigger
language plpgsql set search_path = public, pg_temp
as $$
begin
  new.ordered_quantity := coalesce(new.ordered_quantity, new.quantity);
  return new;
end;
$$;

do $$
declare v_name text;
begin
  if not exists (select 1 from pg_trigger where tgname = 'order_items_defaults') then
    create trigger order_items_defaults before insert on public.order_items
      for each row execute function pos_private.order_item_defaults();
  end if;
  -- Eski "quantity between 1 and 20" kısıtı: kaldırılan kalem 0 adede inebilmeli.
  for v_name in
    select conname from pg_constraint
    where conrelid = 'public.order_items'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%quantity%'
      and conname not in ('order_items_quantity_range', 'order_items_ordered_quantity_range')
  loop
    execute format('alter table public.order_items drop constraint %I', v_name);
  end loop;
  if not exists (select 1 from pg_constraint where conname = 'order_items_ordered_quantity_range') then
    alter table public.order_items add constraint order_items_ordered_quantity_range check (ordered_quantity between 1 and 20);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'order_items_quantity_range') then
    alter table public.order_items add constraint order_items_quantity_range check (quantity between 0 and 20 and quantity <= ordered_quantity);
  end if;
end $$;

-- ── Kaldırma geçmişi ───────────────────────────────────────────
create table if not exists public.order_item_voids (
  id               bigint generated always as identity primary key,
  idempotency_key  uuid not null unique,
  order_item_id    uuid not null references public.order_items(id),
  order_id         uuid not null references public.orders(id),
  bill_id          uuid not null references public.bills(id),
  quantity         integer not null check (quantity between 1 and 20),
  unit_price_cents bigint not null check (unit_price_cents >= 0),
  amount_cents     bigint not null check (amount_cents >= 0),
  order_status     text not null,
  reason           text check (char_length(reason) <= 200),
  voided_by        uuid not null references auth.users(id),
  created_at       timestamptz not null default now()
);
create index if not exists order_item_voids_bill_idx on public.order_item_voids(bill_id);
create index if not exists order_item_voids_item_idx on public.order_item_voids(order_item_id);

-- ── Ödemenin ürünlere bağlanması ───────────────────────────────
create table if not exists public.payment_allocations (
  payment_id    uuid not null references public.payments(id),
  order_item_id uuid not null references public.order_items(id),
  quantity      integer not null check (quantity between 1 and 20),
  amount_cents  bigint not null check (amount_cents >= 0),
  primary key (payment_id, order_item_id)
);
create index if not exists payment_allocations_item_idx on public.payment_allocations(order_item_id);

create or replace function pos_private.item_paid_quantity(p_order_item_id uuid) returns integer
language sql stable set search_path = public, pg_temp
as $$ select coalesce(sum(quantity), 0)::int from public.payment_allocations where order_item_id = p_order_item_id $$;

-- Savunma katmanı: RPC dışından gelen bir yazma da ödenmiş adedi bozamaz.
create or replace function pos_private.guard_item_quantity() returns trigger
language plpgsql set search_path = public, pg_temp
as $$
begin
  if new.quantity < pos_private.item_paid_quantity(new.id) then perform pos_private.fail('item_paid'); end if;
  return new;
end;
$$;

create or replace function pos_private.guard_allocation() returns trigger
language plpgsql set search_path = public, pg_temp
as $$
declare v_quantity integer;
begin
  select quantity into v_quantity from public.order_items where id = new.order_item_id for update;
  if pos_private.item_paid_quantity(new.order_item_id) + new.quantity > v_quantity then
    perform pos_private.fail('item_already_paid', new.order_item_id::text);
  end if;
  return new;
end;
$$;

do $$
begin
  if not exists (select 1 from pg_trigger where tgname = 'order_items_guard_paid') then
    create trigger order_items_guard_paid before update of quantity on public.order_items
      for each row execute function pos_private.guard_item_quantity();
  end if;
  if not exists (select 1 from pg_trigger where tgname = 'payment_allocations_guard') then
    create trigger payment_allocations_guard before insert on public.payment_allocations
      for each row execute function pos_private.guard_allocation();
  end if;
end $$;

-- ── Ürün kaldırma / adet azaltma ───────────────────────────────
create or replace function public.void_bill_item(
  p_order_item_id uuid, p_quantity integer, p_idempotency_key uuid, p_reason text default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_actor   uuid := pos_private.require_role(array['waiter', 'cashier', 'manager', 'admin']);
  v_role    text := public.pos_current_role();
  v_item    public.order_items;
  v_order   public.orders;
  v_void    public.order_item_voids;
  v_reason  text := nullif(trim(p_reason), '');
  v_paid    integer;
  v_amount  bigint;
  v_balance bigint;
begin
  if p_idempotency_key is null then perform pos_private.fail('idempotency_key_required'); end if;
  select * into v_void from public.order_item_voids where idempotency_key = p_idempotency_key;
  if found then
    if v_void.order_item_id <> p_order_item_id then perform pos_private.fail('idempotency_key_conflict'); end if;
    return jsonb_build_object('void_id', v_void.id, 'duplicate', true, 'balance_cents', pos_private.bill_balance(v_void.bill_id));
  end if;

  select * into v_item from public.order_items where id = p_order_item_id;
  if not found then perform pos_private.fail('item_not_found'); end if;
  -- Kilit sırası update_order_status ile aynı: önce sipariş, sonra adisyon, sonra kalem.
  select * into v_order from public.orders where id = v_item.order_id for update;
  if v_order.fulfillment_type <> 'dine_in' or v_order.bill_id is null then perform pos_private.fail('not_table_order'); end if;
  perform 1 from public.bills where id = v_order.bill_id and status = 'open' for no key update;
  if not found then perform pos_private.fail('bill_closed'); end if;

  select * into v_void from public.order_item_voids where idempotency_key = p_idempotency_key;
  if found then
    if v_void.order_item_id <> p_order_item_id then perform pos_private.fail('idempotency_key_conflict'); end if;
    return jsonb_build_object('void_id', v_void.id, 'duplicate', true, 'balance_cents', pos_private.bill_balance(v_void.bill_id));
  end if;

  if v_order.status = 'cancelled' then perform pos_private.fail('order_cancelled'); end if;
  if v_order.status <> 'new' then
    if not v_role = any(array['manager', 'admin']) then perform pos_private.fail('forbidden'); end if;
    if v_reason is null then perform pos_private.fail('reason_required'); end if;
  end if;
  if char_length(v_reason) > 200 then perform pos_private.fail('note_too_long'); end if;

  select * into v_item from public.order_items where id = p_order_item_id for update;
  if p_quantity is null or p_quantity < 1 or p_quantity > v_item.quantity then perform pos_private.fail('invalid_quantity'); end if;
  v_paid := pos_private.item_paid_quantity(v_item.id);
  if p_quantity > v_item.quantity - v_paid then perform pos_private.fail('item_paid', v_paid::text); end if;
  v_amount := v_item.unit_price_cents * p_quantity;
  v_balance := pos_private.bill_balance(v_order.bill_id);
  if v_amount > v_balance then perform pos_private.fail('below_paid', v_balance::text); end if;

  update public.order_items set quantity = quantity - p_quantity where id = v_item.id returning * into v_item;
  insert into public.order_item_voids(idempotency_key, order_item_id, order_id, bill_id, quantity, unit_price_cents,
                                      amount_cents, order_status, reason, voided_by)
    values (p_idempotency_key, v_item.id, v_order.id, v_order.bill_id, p_quantity, v_item.unit_price_cents,
            v_amount, v_order.status, v_reason, v_actor)
    returning * into v_void;

  -- Sipariş tutarı kalan adetlerden yeniden hesaplanır; updated_at değişimi tüm ekranlara Realtime sinyali olur.
  update public.orders set subtotal_cents = (select coalesce(sum(line_total_cents), 0) from public.order_items where order_id = v_order.id),
         updated_at = now()
    where id = v_order.id returning * into v_order;
  if not exists (select 1 from public.order_items where order_id = v_order.id and quantity > 0) then
    insert into public.order_status_history(order_id, from_status, to_status, changed_by, reason)
      values (v_order.id, v_order.status, 'cancelled', v_actor, 'Tüm ürünler adisyondan kaldırıldı');
    update public.orders set status = 'cancelled', cancelled_at = now(), cancel_reason = 'Tüm ürünler adisyondan kaldırıldı'
      where id = v_order.id returning * into v_order;
  end if;

  insert into public.audit_log(actor, action, entity, entity_id, details)
    values (v_actor, 'order_item.void', 'order_items', v_item.id::text,
            jsonb_build_object('order_id', v_order.id, 'bill_id', v_order.bill_id, 'item_name', v_item.item_name,
                               'quantity', p_quantity, 'amount_cents', v_amount, 'remaining_quantity', v_item.quantity,
                               'order_status', v_void.order_status, 'reason', v_reason));
  return jsonb_build_object('void_id', v_void.id, 'duplicate', false, 'order_item_id', v_item.id,
                            'remaining_quantity', v_item.quantity, 'order_status', v_order.status,
                            'balance_cents', pos_private.bill_balance(v_order.bill_id));
end;
$$;

-- ── Ürün seçerek ödeme ─────────────────────────────────────────
-- p_items: [{"order_item_id": "...", "quantity": 1}, ...]. Tutar sunucuda kalemlerden hesaplanır;
-- p_expected_amount_cents garsonun onayladığı tutardır, farklıysa (fiyat/adet değişmiş) reddedilir.
create or replace function public.record_item_payment(
  p_bill_id uuid, p_items jsonb, p_method text, p_idempotency_key uuid,
  p_expected_amount_cents bigint, p_note text default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_actor   uuid := pos_private.require_role(array['waiter', 'cashier', 'manager', 'admin']);
  v_payment public.payments;
  v_line    jsonb;
  v_item_id uuid;
  v_qty     integer;
  v_item    public.order_items;
  v_total   bigint := 0;
  v_ids     uuid[] := '{}';
  v_lines   jsonb := '[]'::jsonb;
begin
  if p_idempotency_key is null then perform pos_private.fail('idempotency_key_required'); end if;
  select * into v_payment from public.payments where idempotency_key = p_idempotency_key;
  if found then
    if v_payment.bill_id <> p_bill_id then perform pos_private.fail('idempotency_key_conflict'); end if;
    return jsonb_build_object('payment_id', v_payment.id, 'duplicate', true, 'amount_cents', v_payment.amount_cents,
                              'balance_cents', pos_private.bill_balance(p_bill_id));
  end if;
  perform 1 from public.bills where id = p_bill_id and status = 'open' for no key update;
  if not found then perform pos_private.fail('bill_closed'); end if;
  select * into v_payment from public.payments where idempotency_key = p_idempotency_key;
  if found then
    if v_payment.bill_id <> p_bill_id then perform pos_private.fail('idempotency_key_conflict'); end if;
    return jsonb_build_object('payment_id', v_payment.id, 'duplicate', true, 'amount_cents', v_payment.amount_cents,
                              'balance_cents', pos_private.bill_balance(p_bill_id));
  end if;

  if p_method not in ('cash', 'card') or p_method is null then perform pos_private.fail('invalid_method'); end if;
  if char_length(p_note) > 200 then perform pos_private.fail('note_too_long'); end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then perform pos_private.fail('empty_selection'); end if;
  if jsonb_array_length(p_items) > 100 then perform pos_private.fail('too_many_lines'); end if;

  for v_line in select value from jsonb_array_elements(p_items) loop
    begin
      v_item_id := (v_line ->> 'order_item_id')::uuid;
      v_qty := (v_line ->> 'quantity')::integer;
    exception when others then
      perform pos_private.fail('invalid_line');
    end;
    if v_item_id is null or v_item_id = any(v_ids) then perform pos_private.fail('invalid_line'); end if;
    if v_qty is null or v_qty < 1 then perform pos_private.fail('invalid_quantity'); end if;
    v_ids := v_ids || v_item_id;
    select i.* into v_item from public.order_items i join public.orders o on o.id = i.order_id
      where i.id = v_item_id and o.bill_id = p_bill_id and o.status <> 'cancelled'
      for update of i;
    if not found then perform pos_private.fail('item_not_found', v_item_id::text); end if;
    if v_qty > v_item.quantity - pos_private.item_paid_quantity(v_item.id) then
      perform pos_private.fail('item_already_paid', v_item_id::text);
    end if;
    v_total := v_total + v_item.unit_price_cents * v_qty;
    v_lines := v_lines || jsonb_build_object('order_item_id', v_item.id, 'quantity', v_qty,
                                             'amount_cents', v_item.unit_price_cents * v_qty, 'item_name', v_item.item_name);
  end loop;

  if v_total <= 0 then perform pos_private.fail('invalid_amount'); end if;
  if p_expected_amount_cents is distinct from v_total then perform pos_private.fail('amount_changed', v_total::text); end if;
  if v_total > pos_private.bill_balance(p_bill_id) then perform pos_private.fail('overpayment'); end if;

  insert into public.payments(idempotency_key, bill_id, amount_cents, method, note, recorded_by)
    values (p_idempotency_key, p_bill_id, v_total, p_method, nullif(trim(p_note), ''), v_actor)
    returning * into v_payment;
  insert into public.payment_allocations(payment_id, order_item_id, quantity, amount_cents)
    select v_payment.id, (l ->> 'order_item_id')::uuid, (l ->> 'quantity')::int, (l ->> 'amount_cents')::bigint
    from jsonb_array_elements(v_lines) l;
  insert into public.audit_log(actor, action, entity, entity_id, details)
    values (v_actor, 'payment.record_items', 'bills', p_bill_id::text,
            jsonb_build_object('amount_cents', v_total, 'method', p_method, 'items', v_lines));
  return jsonb_build_object('payment_id', v_payment.id, 'duplicate', false, 'amount_cents', v_total,
                            'balance_cents', pos_private.bill_balance(p_bill_id));
end;
$$;

-- ── Sipariş iptali: ödenmiş ürün ve tahsilatın altına inme engeli ──
-- 20261101090000_pos_multichannel.sql sürümüyle aynı; yalnızca masa siparişi iptalinde adisyon
-- satırı yazma kilidiyle alınır ve iki kontrol eklenir.
create or replace function public.update_order_status(
  p_order_id uuid, p_status text, p_reason text default null
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_role   text := public.pos_current_role();
  v_actor  uuid := auth.uid();
  v_order  public.orders;
  v_allowed text[];
  v_online boolean;
begin
  if v_role is null then perform pos_private.fail('forbidden'); end if;
  select * into v_order from public.orders where id = p_order_id for update;
  if not found then perform pos_private.fail('order_not_found'); end if;
  if v_order.status = p_status then return pos_private.order_json(v_order, true); end if;
  v_online := v_order.fulfillment_type <> 'dine_in';
  if not v_online then
    if p_status = 'cancelled' then
      -- İptal bakiyeyi değiştirir: ödeme ve ürün kaldırma ile aynı kilitle sıraya girer.
      perform 1 from public.bills where id = v_order.bill_id and status = 'open' for no key update;
    else
      -- FOR SHARE: eşzamanlı masa kapatma ile yarışmaz; kapanış bitene kadar bekler.
      perform 1 from public.bills where id = v_order.bill_id and status = 'open' for share;
    end if;
    if not found then perform pos_private.fail('bill_closed'); end if;
  end if;

  -- Geçiş → bu geçişi yapabilen roller
  v_allowed := case v_order.status || '>' || p_status
    when 'new>preparing'      then array['kitchen', 'manager', 'admin']
    when 'preparing>ready'    then array['kitchen', 'manager', 'admin']
    when 'ready>served'       then case when v_online then null else array['waiter', 'kitchen', 'manager', 'admin'] end
    when 'new>cancelled'      then case when v_online then array['cashier', 'manager', 'admin'] else array['waiter', 'manager', 'admin'] end
    when 'preparing>cancelled' then array['manager', 'admin']
    when 'ready>cancelled'    then array['manager', 'admin']
    when 'served>cancelled'   then case when v_online then null else array['manager', 'admin'] end
  end;
  if v_allowed is null then perform pos_private.fail('invalid_transition', v_order.status || '>' || p_status); end if;
  if not v_role = any(v_allowed) then perform pos_private.fail('forbidden'); end if;
  if p_status = 'cancelled' and v_order.status <> 'new' and nullif(trim(p_reason), '') is null then
    perform pos_private.fail('reason_required');
  end if;
  if p_status = 'cancelled' and not v_online then
    if exists (select 1 from public.payment_allocations a join public.order_items i on i.id = a.order_item_id
               where i.order_id = v_order.id) then
      perform pos_private.fail('items_paid');
    end if;
    if v_order.subtotal_cents > pos_private.bill_balance(v_order.bill_id) then
      perform pos_private.fail('below_paid');
    end if;
  end if;

  insert into public.order_status_history(order_id, from_status, to_status, changed_by, reason)
    values (p_order_id, v_order.status, p_status, v_actor, nullif(trim(p_reason), ''));
  update public.orders set status = p_status, updated_at = now(),
         cancelled_at = case when p_status = 'cancelled' then now() end,
         cancel_reason = case when p_status = 'cancelled' then nullif(trim(p_reason), '') end
    where id = p_order_id returning * into v_order;
  if v_online and p_status in ('ready', 'cancelled') then
    update public.order_fulfillments
       set status = case when p_status = 'ready' then 'awaiting_handoff' else 'cancelled' end, updated_at = now(), updated_by = v_actor
     where order_id = p_order_id;
  end if;
  if p_status = 'cancelled' then
    insert into public.audit_log(actor, action, entity, entity_id, details)
      values (v_actor, 'order.cancel', 'orders', p_order_id::text,
              jsonb_build_object('reason', p_reason, 'subtotal_cents', v_order.subtotal_cents));
  end if;
  return pos_private.order_json(v_order, false);
end;
$$;

-- ── Müşterinin sipariş listesi: kaldırılan kalemler görünmez ───
-- 20261105090000_pos_qr_visits.sql sürümüyle aynı; yalnızca quantity > 0 süzgeci eklendi.
create or replace function public.get_qr_orders(p_table_token text, p_idempotency_keys uuid[])
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp
as $$
declare v_table_id uuid := (pos_private.qr_visit(p_table_token, false)).table_id;
begin
  if cardinality(p_idempotency_keys) > 50 then perform pos_private.fail('too_many_keys'); end if;
  return coalesce((
    select jsonb_agg(pos_private.order_json(o, false) || jsonb_build_object('items', (
             select jsonb_agg(jsonb_build_object('name', i.item_name, 'quantity', i.quantity,
                    'line_total_cents', i.line_total_cents, 'note', i.note) order by i.position)
             from public.order_items i where i.order_id = o.id and i.quantity > 0)) order by o.created_at)
    from public.orders o
    where o.table_id = v_table_id and o.idempotency_key = any(p_idempotency_keys)
  ), '[]'::jsonb);
end;
$$;

-- ── Erişim ─────────────────────────────────────────────────────
alter table public.order_item_voids enable row level security;
alter table public.payment_allocations enable row level security;
revoke all on public.order_item_voids, public.payment_allocations from anon, authenticated;
grant select on public.order_item_voids, public.payment_allocations to authenticated;

do $$
declare
  p text[];
begin
  foreach p slice 1 in array array[
    ['order_item_voids', 'Staff read item voids',
     $q$for select to authenticated using ((select public.pos_current_role()) is not null)$q$],
    ['payment_allocations', 'Billing staff read payment allocations',
     $q$for select to authenticated using ((select public.pos_has_role(array['waiter', 'cashier', 'manager', 'admin'])))$q$]
  ] loop
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = p[1] and policyname = p[2]) then
      execute format('create policy %I on public.%I %s', p[2], p[1], p[3]);
    end if;
  end loop;
end $$;

revoke all on all functions in schema pos_private from public, anon, authenticated;
revoke execute on function public.void_bill_item(uuid, integer, uuid, text),
  public.record_item_payment(uuid, jsonb, text, uuid, bigint, text),
  public.update_order_status(uuid, text, text) from public, anon, authenticated;
grant execute on function public.void_bill_item(uuid, integer, uuid, text),
  public.record_item_payment(uuid, jsonb, text, uuid, bigint, text),
  public.update_order_status(uuid, text, text) to authenticated;
revoke execute on function public.get_qr_orders(text, uuid[]) from public;
grant execute on function public.get_qr_orders(text, uuid[]) to anon, authenticated;

do $$
declare t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['payment_allocations', 'order_item_voids'] loop
      if not exists (select 1 from pg_publication_tables
                     where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;

commit;
