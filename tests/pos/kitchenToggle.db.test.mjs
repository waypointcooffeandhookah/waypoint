// Mutfak aç/kapa ayarı (20261113090000_kitchen_toggle.sql).
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createDb, createUser, rpc, rpcError, addTable, menuItem, ANON } from './db-harness.mjs'

const MIGRATION = readFileSync(new URL('../../supabase/migrations/20261113090000_kitchen_toggle.sql', import.meta.url), 'utf8')
const db = await createDb({ simpleRoles: true })
await db.exec(MIGRATION)
const admin = await createUser(db, { role: 'admin', staffRole: 'admin', name: 'Patron' })
const waiter = await createUser(db, { staffRole: 'waiter', name: 'Garson' })
const kitchen = await createUser(db, { staffRole: 'kitchen', name: 'Mutfak' })
const kofte = await menuItem(db, 'Izgara Köfte')
await db.query('update public.fulfillment_settings set pickup_enabled = true, allow_pay_at_pickup = true, hours_enabled = false, accepting_orders = true where id = 1')

const items = (quantity = 1) => JSON.stringify([{ menu_item_id: kofte.id, quantity }])
let tableNo = 0
const staffOrder = async () => {
  const table = await addTable(db, `Mutfaksız ${++tableNo}`)
  return rpc(db, waiter, 'place_staff_order', { p_table_id: table.id, p_idempotency_key: randomUUID(), p_items: items() })
}
let phone = 0
const pickupOrder = () => rpc(db, ANON, 'place_online_order', {
  p_fulfillment_type: 'pickup', p_idempotency_key: randomUUID(), p_items: items(),
  p_customer: JSON.stringify({ name: 'Müşteri', phone: `0555${String(++phone).padStart(7, '0')}` }), p_address: null,
})
const orderRow = async id => (await db.query('select status, bill_id from public.orders where id = $1', [id])).rows[0]
const ffStatus = async id => (await db.query('select status from public.order_fulfillments where order_id = $1', [id])).rows[0].status
const setKitchen = (user, enabled) => rpc(db, user, 'set_kitchen_enabled', { p_enabled: enabled })

test('varsayılan açık: sipariş mutfağa düşer, akış değişmez', async () => {
  assert.equal(await rpc(db, ANON, 'pos_kitchen_enabled', {}), true)
  const order = await staffOrder()
  assert.equal((await orderRow(order.order_id)).status, 'new')
  const online = await pickupOrder()
  assert.equal((await orderRow(online.order_id)).status, 'new')
  assert.equal(await ffStatus(online.order_id), 'pending')
})

test('yalnızca Admin değiştirir', async () => {
  assert.match(await rpcError(db, waiter, 'set_kitchen_enabled', { p_enabled: false }), /forbidden/)
  assert.match(await rpcError(db, kitchen, 'set_kitchen_enabled', { p_enabled: false }), /forbidden/)
  assert.match(await rpcError(db, ANON, 'set_kitchen_enabled', { p_enabled: false }), /forbidden|permission/)
})

test('kapatınca mutfakta bekleyenler hazır olur; yeni siparişler mutfağı atlar', async () => {
  const waiting = await staffOrder()
  const online = await pickupOrder()
  const result = await setKitchen(admin, false)
  assert.equal(result.kitchen_enabled, false)
  assert.ok(result.orders_ready >= 2)
  assert.equal((await orderRow(waiting.order_id)).status, 'ready')
  assert.equal((await orderRow(online.order_id)).status, 'ready')
  assert.equal(await ffStatus(online.order_id), 'awaiting_handoff')
  assert.equal(await rpc(db, ANON, 'pos_kitchen_enabled', {}), false)

  const dineIn = await staffOrder()
  assert.equal((await orderRow(dineIn.order_id)).status, 'served')
  const { rows: history } = await db.query('select from_status, to_status from public.order_status_history where order_id = $1 order by changed_at, from_status nulls first', [dineIn.order_id])
  assert.deepEqual(history.map(row => `${row.from_status}>${row.to_status}`), ['null>new', 'new>served'])

  const pickup = await pickupOrder()
  assert.equal((await orderRow(pickup.order_id)).status, 'ready')
  assert.equal(await ffStatus(pickup.order_id), 'awaiting_handoff')

  // Ödeme ve masa kapatma mutfağı beklemez.
  const { bill_id } = await orderRow(dineIn.order_id)
  const balance = Number((await db.query('select balance_cents from public.bill_summaries where bill_id = $1', [bill_id])).rows[0].balance_cents)
  await rpc(db, waiter, 'record_payment', { p_bill_id: bill_id, p_amount_cents: balance, p_method: 'cash', p_idempotency_key: randomUUID() })
  const { rows: [session] } = await db.query('select session_id from public.orders where id = $1', [dineIn.order_id])
  await rpc(db, waiter, 'close_table_session', { p_session_id: session.session_id })
})

test('kapalıyken garson ürünü nedenle kaldırabilir; Mutfak rolü verilemez', async () => {
  const order = await staffOrder()
  const { rows: [item] } = await db.query('select id from public.order_items where order_id = $1', [order.order_id])
  const voidArgs = reason => ({ p_order_item_id: item.id, p_quantity: 1, p_idempotency_key: randomUUID(), p_reason: reason })
  assert.match(await rpcError(db, waiter, 'void_bill_item', voidArgs(null)), /reason_required/)
  await rpc(db, waiter, 'void_bill_item', voidArgs('Yanlış ürün girildi'))
  assert.equal((await orderRow(order.order_id)).status, 'cancelled')

  const person = await createUser(db, { name: 'Yeni' })
  assert.match(await rpcError(db, admin, 'upsert_staff_profile', { p_user_id: person.id, p_display_name: 'Yeni', p_role: 'kitchen', p_is_active: true }), /kitchen_disabled/)
  await rpc(db, admin, 'upsert_staff_profile', { p_user_id: person.id, p_display_name: 'Yeni', p_role: 'waiter', p_is_active: true })
  // Var olan Mutfak hesabı (ör. adı) güncellenebilir.
  await rpc(db, admin, 'upsert_staff_profile', { p_user_id: kitchen.id, p_display_name: 'Mutfak 2', p_role: 'kitchen', p_is_active: true })
})

test('tekrar açınca eski akış döner; migration tekrar çalıştırılabilir', async () => {
  await setKitchen(admin, true)
  const order = await staffOrder()
  assert.equal((await orderRow(order.order_id)).status, 'new')
  const { rows: [item] } = await db.query('select id from public.order_items where order_id = $1', [order.order_id])
  await rpc(db, kitchen, 'update_order_status', { p_order_id: order.order_id, p_status: 'preparing' })
  assert.match(await rpcError(db, waiter, 'void_bill_item', { p_order_item_id: item.id, p_quantity: 1, p_idempotency_key: randomUUID(), p_reason: 'x' }), /forbidden/)
  await db.exec(MIGRATION)
  assert.equal(await rpc(db, ANON, 'pos_kitchen_enabled', {}), true)
})
