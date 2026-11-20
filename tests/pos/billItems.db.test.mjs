// Adisyondan ürün kaldırma ve ürün seçerek ödeme (20261112090000_bill_item_void_and_item_payments.sql).
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createDb, createUser, rpc, rpcError, as, addTable, menuItem, ANON, qrVisit } from './db-harness.mjs'

let db, admin, waiter, kitchen, kofte, kunefe, corba
before(async () => {
  db = await createDb()
  admin = await createUser(db, { role: 'admin' })
  waiter = await createUser(db, { staffRole: 'waiter', name: 'Garson' })
  kitchen = await createUser(db, { staffRole: 'kitchen', name: 'Mutfak' })
  kofte = await menuItem(db, 'Izgara Köfte') // 220 ₺
  kunefe = await menuItem(db, 'Künefe') // 140 ₺
  corba = await menuItem(db, 'Mercimek Çorbası') // 75 ₺
})

const items = (...lines) => JSON.stringify(lines.map(([item, quantity]) => ({ menu_item_id: item.id, quantity })))
let tableNo = 0
async function openTable(...lines) {
  const table = await addTable(db, `Kalem ${++tableNo}`)
  const order = await rpc(db, waiter, 'place_staff_order', { p_table_id: table.id, p_idempotency_key: randomUUID(), p_items: items(...lines) })
  const { rows: [bill] } = await db.query('select bill_id from public.orders where id = $1', [order.order_id])
  return { table, order, billId: bill.bill_id }
}
const lineOf = async (orderId, position = 1) => (await db.query('select * from public.order_items where order_id = $1 and position = $2', [orderId, position])).rows[0]
const summary = async billId => {
  const { rows: [row] } = await db.query('select * from public.bill_summaries where bill_id = $1', [billId])
  return { total: Number(row.total_cents), paid: Number(row.paid_cents), balance: Number(row.balance_cents), orders: row.order_count }
}
const voidItem = (user, itemId, quantity, reason = null, key = randomUUID()) =>
  rpc(db, user, 'void_bill_item', { p_order_item_id: itemId, p_quantity: quantity, p_idempotency_key: key, p_reason: reason })
const voidError = (user, itemId, quantity, reason = null) =>
  rpcError(db, user, 'void_bill_item', { p_order_item_id: itemId, p_quantity: quantity, p_idempotency_key: randomUUID(), p_reason: reason })
const payItems = (user, billId, lines, method, expected, key = randomUUID()) =>
  rpc(db, user, 'record_item_payment', { p_bill_id: billId, p_items: JSON.stringify(lines), p_method: method, p_idempotency_key: key, p_expected_amount_cents: expected })
const payItemsError = (user, billId, lines, expected, method = 'cash') =>
  rpcError(db, user, 'record_item_payment', { p_bill_id: billId, p_items: JSON.stringify(lines), p_method: method, p_idempotency_key: randomUUID(), p_expected_amount_cents: expected })
const payAmount = (billId, amount) => rpc(db, waiter, 'record_payment', { p_bill_id: billId, p_amount_cents: amount, p_method: 'cash', p_idempotency_key: randomUUID() })

test('garson adet azaltır: toplam düşer, ilk adet ve geçmiş kalır, mutfak yeni adedi görür', async () => {
  const { order, billId } = await openTable([corba, 3], [kunefe, 1])
  const line = await lineOf(order.order_id)
  const result = await voidItem(waiter, line.id, 1)
  assert.equal(result.remaining_quantity, 2)
  assert.equal(result.balance_cents, 2 * 7500 + 14000)
  assert.deepEqual(await summary(billId), { total: 29000, paid: 0, balance: 29000, orders: 1 })

  const after = await lineOf(order.order_id)
  assert.equal(after.quantity, 2)
  assert.equal(after.ordered_quantity, 3)
  assert.equal(Number(after.line_total_cents), 15000)

  const seen = await as(db, kitchen, tx => tx.query('select quantity, ordered_quantity from public.order_items where id = $1', [line.id]))
  assert.deepEqual(seen.rows[0], { quantity: 2, ordered_quantity: 3 })
  const history = await as(db, kitchen, tx => tx.query('select quantity, amount_cents, order_status from public.order_item_voids where order_item_id = $1', [line.id]))
  assert.deepEqual(history.rows.map(r => [r.quantity, Number(r.amount_cents), r.order_status]), [[1, 7500, 'new']])
  const { rows: audit } = await db.query("select details from public.audit_log where action = 'order_item.void' and entity_id = $1", [line.id])
  assert.equal(audit[0].details.item_name, 'Mercimek Çorbası')
})

test('aynı anahtarla tekrar kaldırma çift düşüş yapmaz; fazla adet reddedilir', async () => {
  const { order } = await openTable([corba, 2])
  const line = await lineOf(order.order_id)
  const key = randomUUID()
  await voidItem(waiter, line.id, 1, null, key)
  assert.equal((await voidItem(waiter, line.id, 1, null, key)).duplicate, true)
  assert.equal((await lineOf(order.order_id)).quantity, 1)
  assert.match(await voidError(waiter, line.id, 2), /pos:invalid_quantity/)
  assert.match(await voidError(waiter, line.id, 0), /pos:invalid_quantity/)
})

test('tüm ürünler kaldırılınca sipariş iptal olur ve hesap kapatılabilir', async () => {
  const { order, billId, table } = await openTable([kunefe, 1])
  const line = await lineOf(order.order_id)
  const result = await voidItem(waiter, line.id, 1)
  assert.equal(result.order_status, 'cancelled')
  const { rows: [row] } = await db.query('select status, subtotal_cents from public.orders where id = $1', [order.order_id])
  assert.deepEqual([row.status, Number(row.subtotal_cents)], ['cancelled', 0])
  const { rows: hist } = await db.query("select to_status, reason from public.order_status_history where order_id = $1 order by id", [order.order_id])
  assert.equal(hist.at(-1).to_status, 'cancelled')
  assert.equal((await summary(billId)).total, 0)
  const { rows: [session] } = await db.query("select id from public.table_sessions where table_id = $1 and status = 'open'", [table.id])
  await rpc(db, waiter, 'close_table_session', { p_session_id: session.id })
})

test('mutfak başladıysa garson kaldıramaz; Admin nedenle kaldırabilir', async () => {
  const { order } = await openTable([kofte, 2])
  await rpc(db, kitchen, 'update_order_status', { p_order_id: order.order_id, p_status: 'preparing' })
  const line = await lineOf(order.order_id)
  assert.match(await voidError(waiter, line.id, 1, 'yanlış'), /pos:forbidden/)
  assert.match(await voidError(admin, line.id, 1), /pos:reason_required/)
  const result = await voidItem(admin, line.id, 1, 'Yanlış ürün girildi')
  assert.equal(result.remaining_quantity, 1)
  const { rows } = await db.query('select reason, order_status from public.order_item_voids where order_item_id = $1', [line.id])
  assert.deepEqual(rows.map(r => [r.reason, r.order_status]), [['Yanlış ürün girildi', 'preparing']])
})

test('mutfak ve anonim ürün kaldıramaz, ödeme alamaz; tablolara doğrudan yazılamaz', async () => {
  const { order, billId } = await openTable([corba, 2])
  const line = await lineOf(order.order_id)
  assert.match(await voidError(kitchen, line.id, 1), /pos:forbidden/)
  assert.match(await voidError(ANON, line.id, 1), /permission denied|pos:forbidden/)
  assert.match(await payItemsError(kitchen, billId, [{ order_item_id: line.id, quantity: 1 }], 7500), /pos:forbidden/)
  await assert.rejects(as(db, waiter, tx => tx.query('update public.order_items set quantity = 0 where id = $1', [line.id])))
  await assert.rejects(as(db, waiter, tx => tx.query('insert into public.order_item_voids(idempotency_key, order_item_id, order_id, bill_id, quantity, unit_price_cents, amount_cents, order_status, voided_by) values ($1, $2, $3, $4, 1, 0, 0, $5, $6)',
    [randomUUID(), line.id, order.order_id, billId, 'new', waiter.id])))
  const kitchenAllocations = await as(db, kitchen, tx => tx.query('select * from public.payment_allocations'))
  assert.equal(kitchenAllocations.rows.length, 0)
})

test('ürün seçerek ödeme: 3 çorbadan 1 tanesi ödenir, aynı adet ikinci kez ödenemez', async () => {
  const { order, billId } = await openTable([corba, 3], [kunefe, 1])
  const soup = await lineOf(order.order_id, 1)
  const result = await payItems(waiter, billId, [{ order_item_id: soup.id, quantity: 1 }], 'card', 7500)
  assert.equal(result.amount_cents, 7500)
  assert.deepEqual(await summary(billId), { total: 36500, paid: 7500, balance: 29000, orders: 1 })

  const { rows: alloc } = await as(db, waiter, tx => tx.query(
    'select a.quantity, a.amount_cents, p.method from public.payment_allocations a join public.payments p on p.id = a.payment_id where a.order_item_id = $1', [soup.id]))
  assert.deepEqual(alloc.map(r => [r.quantity, Number(r.amount_cents), r.method]), [[1, 7500, 'card']])

  await payItems(waiter, billId, [{ order_item_id: soup.id, quantity: 2 }], 'cash', 15000)
  assert.match(await payItemsError(waiter, billId, [{ order_item_id: soup.id, quantity: 1 }], 7500), /pos:item_already_paid/)
  assert.equal((await summary(billId)).balance, 14000)
})

test('ürün seçerek ödemede tutar sunucuda hesaplanır; beklenen tutar uyuşmazsa reddedilir', async () => {
  const { order, billId } = await openTable([corba, 2])
  const soup = await lineOf(order.order_id)
  assert.match(await payItemsError(waiter, billId, [{ order_item_id: soup.id, quantity: 1 }], 100), /pos:amount_changed/)
  assert.match(await payItemsError(waiter, billId, [], 0), /pos:empty_selection/)
  assert.match(await payItemsError(waiter, billId, [{ order_item_id: soup.id, quantity: 1 }, { order_item_id: soup.id, quantity: 1 }], 15000), /pos:invalid_line/)
  assert.match(await payItemsError(waiter, billId, [{ order_item_id: soup.id, quantity: 3 }], 22500), /pos:item_already_paid/)
  assert.match(await payItemsError(waiter, billId, [{ order_item_id: soup.id, quantity: 1 }], 7500, 'crypto'), /pos:invalid_method/)
  const other = await openTable([kunefe, 1])
  const foreign = await lineOf(other.order.order_id)
  assert.match(await payItemsError(waiter, billId, [{ order_item_id: foreign.id, quantity: 1 }], 14000), /pos:item_not_found/)
  assert.equal((await summary(billId)).paid, 0)
})

test('aynı anahtarla tekrar gelen ürün ödemesi çift kayıt yapmaz', async () => {
  const { order, billId } = await openTable([corba, 2])
  const soup = await lineOf(order.order_id)
  const key = randomUUID()
  await payItems(waiter, billId, [{ order_item_id: soup.id, quantity: 1 }], 'cash', 7500, key)
  const again = await payItems(waiter, billId, [{ order_item_id: soup.id, quantity: 1 }], 'cash', 7500, key)
  assert.equal(again.duplicate, true)
  assert.equal((await summary(billId)).paid, 7500)
})

test('ürünsüz kısmi ödeme ürünlere dağıtılmaz; seçim kalan bakiyeyi aşarsa fazla tahsilat reddedilir', async () => {
  const { order, billId } = await openTable([corba, 3]) // 225 ₺
  const soup = await lineOf(order.order_id)
  await payAmount(billId, 20000) // kalan 25 ₺
  const { rows } = await db.query('select count(*)::int as n from public.payment_allocations where order_item_id = $1', [soup.id])
  assert.equal(rows[0].n, 0)
  assert.match(await payItemsError(waiter, billId, [{ order_item_id: soup.id, quantity: 1 }], 7500), /pos:overpayment/)
  await payAmount(billId, 2500)
  assert.equal((await summary(billId)).balance, 0)
})

test('ödenmiş adet kaldırılamaz; toplam tahsil edilen tutarın altına inemez', async () => {
  const { order, billId } = await openTable([corba, 3], [kunefe, 1]) // 365 ₺
  const soup = await lineOf(order.order_id, 1)
  const dessert = await lineOf(order.order_id, 2)
  await payItems(waiter, billId, [{ order_item_id: soup.id, quantity: 2 }], 'cash', 15000)
  assert.match(await voidError(waiter, soup.id, 2), /pos:item_paid/)
  await voidItem(waiter, soup.id, 1) // ödenmemiş üçüncü çorba
  assert.match(await voidError(waiter, soup.id, 1), /pos:item_paid/)

  await payAmount(billId, 10000) // bağlanmamış 100 ₺; toplam 290, ödenen 250
  assert.match(await voidError(waiter, dessert.id, 1), /pos:below_paid/)
  assert.deepEqual(await summary(billId), { total: 29000, paid: 25000, balance: 4000, orders: 1 })
})

test('sipariş iptali ödenmiş ürünü veya tahsilatın altına inmeyi kabul etmez', async () => {
  const a = await openTable([corba, 1])
  const soup = await lineOf(a.order.order_id)
  await payItems(waiter, a.billId, [{ order_item_id: soup.id, quantity: 1 }], 'cash', 7500)
  assert.match(await rpcError(db, waiter, 'update_order_status', { p_order_id: a.order.order_id, p_status: 'cancelled' }), /pos:items_paid/)

  const b = await openTable([kunefe, 1])
  await payAmount(b.billId, 5000)
  assert.match(await rpcError(db, waiter, 'update_order_status', { p_order_id: b.order.order_id, p_status: 'cancelled' }), /pos:below_paid/)
})

test('eşzamanlı: iki personel aynı son adedi öder ya da biri öderken diğeri kaldırır — tek işlem geçer', async () => {
  const { order, billId } = await openTable([corba, 1], [kunefe, 1])
  const soup = await lineOf(order.order_id, 1)
  const results = await Promise.allSettled([
    payItems(waiter, billId, [{ order_item_id: soup.id, quantity: 1 }], 'cash', 7500),
    payItems(admin, billId, [{ order_item_id: soup.id, quantity: 1 }], 'card', 7500),
    voidItem(waiter, soup.id, 1),
  ])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  const after = await lineOf(order.order_id, 1)
  const { rows } = await db.query('select coalesce(sum(quantity), 0)::int as paid from public.payment_allocations where order_item_id = $1', [soup.id])
  // Tek çorba ya bir kez ödendi ya da kaldırıldı; ikisi birden veya iki kez değil.
  assert.equal(rows[0].paid + (1 - after.quantity), 1)
  assert.equal((await summary(billId)).balance >= 0, true)
})

test('müşteri kendi siparişinde kaldırılan ürünü görmez; yeni sipariş ilk adedi korur', async () => {
  const table = await addTable(db, 'Kalem QR')
  const key = randomUUID()
  const visit = await qrVisit(db, table.token)
  const order = await rpc(db, ANON, 'place_qr_order', { p_table_token: visit, p_idempotency_key: key, p_items: items([corba, 1], [kunefe, 2]) })
  const soup = await lineOf(order.order_id, 1)
  assert.equal(soup.ordered_quantity, 1)
  await voidItem(waiter, soup.id, 1)
  const [seen] = await rpc(db, ANON, 'get_qr_orders', { p_table_token: visit, p_idempotency_keys: [key] })
  assert.deepEqual(seen.items.map(i => [i.name, i.quantity]), [['Künefe', 2]])
  assert.equal(seen.subtotal_cents, 28000)
})
