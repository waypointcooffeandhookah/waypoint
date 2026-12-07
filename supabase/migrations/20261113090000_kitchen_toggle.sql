-- ================================================================
-- WAYPOINT — Mutfak aç/kapa ayarı (fulfillment_settings.kitchen_enabled).
--
--  Açık (varsayılan): sistem aynen çalışır — Garson / Mutfak / Admin.
--  Kapalı: yalnızca Garson ve Admin çalışır; siparişler mutfak aşamasını atlar.
--   - Masa siparişi (garson veya QR) oluşturulduğu anda 'served' olur: ödeme ve masa kapatma beklemez.
--   - Paket / kurye siparişi oluşturulduğu anda 'ready' + 'awaiting_handoff' olur (Teslimat ekranında hazır sütunu).
--   - Kapatma anında mutfakta bekleyen ('new' / 'preparing') siparişler 'ready' olur: garson servis eder,
--     paket/kurye teslim bekler.
--   - Mutfak kapalıyken personele Mutfak rolü verilemez (var olan Mutfak hesapları dokunulmadan kalır;
--     mutfak ekranı kapalı olduğu için iş yapamazlar).
--   - Mutfak kapalıyken garson adisyondan ürünü (mutfak aşaması olmadığından) nedenini yazarak kaldırabilir.
-- Tekrar çalıştırılabilir.
-- ================================================================

begin;

alter table public.fulfillment_settings add column if not exists kitchen_enabled boolean not null default true;

create or replace function pos_private.kitchen_enabled() returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$ select coalesce((select kitchen_enabled from public.fulfillment_settings where id = 1), true) $$;

-- Ekranlar (garson, mutfak, yönetim) hangi akışı göstereceğini buradan öğrenir. Gizli bilgi değildir.
create or replace function public.pos_kitchen_enabled() returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$ select pos_private.kitchen_enabled() $$;

-- ── Mutfak kapalıyken yeni siparişler mutfağı atlar ─────────────
-- Masa siparişi: ilk durum kaydı ('new') yazılınca hemen 'served'.
create or replace function pos_private.skip_kitchen_dine_in() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if pos_private.kitchen_enabled() then return null; end if;
  if not exists (select 1 from public.orders where id = new.order_id and fulfillment_type = 'dine_in' and status = 'new') then return null; end if;
  insert into public.order_status_history(order_id, from_status, to_status, changed_by, reason)
    values (new.order_id, 'new', 'served', new.changed_by, 'Mutfak kapalı');
  update public.orders set status = 'served', updated_at = now() where id = new.order_id;
  return null;
end;
$$;

-- Paket / kurye: teslimat kaydı yazılırken (sipariş kaydından sonra) hazır + teslim bekliyor.
create or replace function pos_private.skip_kitchen_online() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  if pos_private.kitchen_enabled() or new.status <> 'pending' then return new; end if;
  if not exists (select 1 from public.orders where id = new.order_id and status = 'new') then return new; end if;
  insert into public.order_status_history(order_id, from_status, to_status, reason)
    values (new.order_id, 'new', 'ready', 'Mutfak kapalı');
  update public.orders set status = 'ready', updated_at = now() where id = new.order_id;
  new.status := 'awaiting_handoff';
  return new;
end;
$$;

do $$
begin
  if not exists (select 1 from pg_trigger where tgname = 'order_status_history_skip_kitchen') then
    create trigger order_status_history_skip_kitchen after insert on public.order_status_history
      for each row when (new.from_status is null and new.to_status = 'new') execute function pos_private.skip_kitchen_dine_in();
  end if;
  if not exists (select 1 from pg_trigger where tgname = 'order_fulfillments_skip_kitchen') then
    create trigger order_fulfillments_skip_kitchen before insert on public.order_fulfillments
      for each row execute function pos_private.skip_kitchen_online();
  end if;
end $$;

-- ── Yönetici: mutfağı aç / kapat ────────────────────────────────
create or replace function public.set_kitchen_enabled(p_enabled boolean) returns jsonb
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_actor  uuid := pos_private.require_role(array['admin']);
  v_order  public.orders;
  v_moved  integer := 0;
begin
  if p_enabled is null then perform pos_private.fail('invalid_settings'); end if;
  update public.fulfillment_settings set kitchen_enabled = p_enabled, updated_at = now() where id = 1;

  if not p_enabled then
    -- Mutfakta bekleyenler hazır sayılır; kilit sırası update_order_status ile aynı (önce sipariş).
    for v_order in select * from public.orders where status in ('new', 'preparing') order by created_at for update loop
      insert into public.order_status_history(order_id, from_status, to_status, changed_by, reason)
        values (v_order.id, v_order.status, 'ready', v_actor, 'Mutfak kapatıldı');
      update public.orders set status = 'ready', updated_at = now() where id = v_order.id;
      if v_order.fulfillment_type <> 'dine_in' then
        update public.order_fulfillments set status = 'awaiting_handoff', updated_at = now(), updated_by = v_actor
          where order_id = v_order.id and status = 'pending';
      end if;
      v_moved := v_moved + 1;
    end loop;
  end if;

  insert into public.audit_log(actor, action, entity, entity_id, details)
    values (v_actor, 'settings.kitchen', 'fulfillment_settings', '1', jsonb_build_object('kitchen_enabled', p_enabled, 'orders_ready', v_moved));
  return jsonb_build_object('kitchen_enabled', p_enabled, 'orders_ready', v_moved);
end;
$$;

-- ── Mutfak kapalıyken Mutfak rolü verilemez ─────────────────────
create or replace function public.upsert_staff_profile(
  p_user_id uuid, p_display_name text, p_role text, p_is_active boolean default true
) returns void
language plpgsql security definer set search_path = public, pg_temp
as $$
declare
  v_actor   uuid := pos_private.require_role(array['admin']);
  v_current text;
begin
  select role into v_current from public.staff_profiles where user_id = p_user_id;
  if v_current = 'admin' then
    -- Tek Admin: rolü değiştirilemez, erişimi kapatılamaz.
    if p_role is distinct from 'admin' or p_is_active is distinct from true then perform pos_private.fail('last_admin'); end if;
  elsif p_role not in ('waiter', 'kitchen') or p_role is null then
    perform pos_private.fail('role_not_allowed');
  elsif p_role = 'kitchen' and v_current is distinct from 'kitchen' and not pos_private.kitchen_enabled() then
    perform pos_private.fail('kitchen_disabled');
  end if;
  if nullif(trim(p_display_name), '') is null or char_length(trim(p_display_name)) > 60 then perform pos_private.fail('invalid_name'); end if;

  insert into public.staff_profiles(user_id, display_name, role, is_active)
    values (p_user_id, trim(p_display_name), p_role, p_is_active)
  on conflict (user_id) do update set display_name = excluded.display_name, role = excluded.role,
    is_active = excluded.is_active, updated_at = now();
  insert into public.audit_log(actor, action, entity, entity_id, details)
    values (v_actor, 'staff.upsert', 'staff_profiles', p_user_id::text,
            jsonb_build_object('role', p_role, 'is_active', p_is_active));
end;
$$;

-- ── Mutfak kapalıyken garson ürünü nedenle kaldırabilir ─────────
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
    if not (v_role = any(array['manager', 'admin']) or not pos_private.kitchen_enabled()) then perform pos_private.fail('forbidden'); end if;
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

-- ── Yetkiler ───────────────────────────────────────────────────
revoke all on all functions in schema pos_private from public, anon, authenticated;
revoke execute on function public.pos_kitchen_enabled(), public.set_kitchen_enabled(boolean),
  public.upsert_staff_profile(uuid, text, text, boolean), public.void_bill_item(uuid, integer, uuid, text) from public, anon, authenticated;
grant execute on function public.pos_kitchen_enabled() to anon, authenticated;
grant execute on function public.set_kitchen_enabled(boolean), public.upsert_staff_profile(uuid, text, text, boolean),
  public.void_bill_item(uuid, integer, uuid, text) to authenticated;

commit;
