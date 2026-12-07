// Ürün kaldırma ve ürün seçerek ödeme: saf mantık ve demo akışı (sunucu kuralları billItems.db.test.mjs'te).
import test from 'node:test'
import assert from 'node:assert/strict'
import { allocationTotals, billLines, canVoidLine, itemPaymentProblem, selectionTotal, voidProblem } from '../../src/pos/waiter/billPayment.js'
import { createDemoBackend } from '../../src/pos/backend/demoBackend.js'
import { createDemoStore } from '../../src/pos/backend/demoStore.js'
import { mapKitchenOrder } from '../../src/pos/kitchen/kitchenOrders.js'

const catalogItems = [
  { id: 'cay', name: 'Çay', priceCents: 2000, available: true },
  { id: 'kahve', name: 'Kahve', priceCents: 9000, available: true },
]
const demo = (options = {}) => createDemoBackend({ catalogItems, latencyMs: 0, store: createDemoStore(), ...options })
const order = (backend, key, tableId, lines) => backend.submit({ key, payload: { tableId, lines, note: null } })

const bill = {
  paidCents: 5000, balanceCents: 6000, totalCents: 11000,
  orders: [
    { id: 'o1', orderNumber: 1, status: 'served', items: [{ id: 'i1', name: 'Çay', unitPriceCents: 2000, quantity: 3, orderedQuantity: 3, lineTotalCents: 6000 }] },
    { id: 'o2', orderNumber: 2, status: 'new', items: [{ id: 'i2', name: 'Kahve', unitPriceCents: 9000, quantity: 1, orderedQuantity: 2, lineTotalCents: 9000 }] },
    { id: 'o3', orderNumber: 3, status: 'cancelled', items: [{ id: 'i3', name: 'Su', unitPriceCents: 1000, quantity: 1, orderedQuantity: 1, lineTotalCents: 1000 }] },
  ],
  payments: [
    { id: 'p1', amountCents: 2000, method: 'cash', items: [{ itemId: 'i1', quantity: 1, amountCents: 2000 }] },
    { id: 'p2', amountCents: 3000, method: 'card', items: [] },
  ],
}

test('kalemler: ödenen, kaldırılan ve ödenebilir adet; iptal edilen sipariş dışarıda', () => {
  const lines = billLines(bill)
  assert.deepEqual(lines.map(l => [l.id, l.quantity, l.paidQuantity, l.unpaidQuantity, l.removedQuantity]), [['i1', 3, 1, 2, 0], ['i2', 1, 0, 1, 1]])
  assert.deepEqual(allocationTotals(bill), { allocated: 2000, unallocated: 3000 })
})

test('ürün seçimi: toplam otomatik; ödenmiş adet ve fazla tahsilat engellenir', () => {
  const lines = billLines(bill)
  assert.equal(selectionTotal(lines, { i1: 2 }), 4000)
  assert.equal(itemPaymentProblem(lines, {}, bill.balanceCents), 'empty_selection')
  assert.equal(itemPaymentProblem(lines, { i1: 3 }, bill.balanceCents), 'item_already_paid')
  assert.equal(itemPaymentProblem(lines, { i1: 2 }, bill.balanceCents), null)
  // Ürünsüz 30 ₺ ödeme yüzünden kalan 60 ₺: 1 kahve (90 ₺) seçilemez.
  assert.equal(itemPaymentProblem(lines, { i2: 1 }, bill.balanceCents), 'overpayment')
})

test('kaldırma: garson yalnızca yeni siparişte; ödenmiş adet ve tahsilatın altı engellenir', () => {
  const [tea, coffee] = billLines(bill)
  assert.equal(canVoidLine(tea, 'waiter'), false, 'servis edilmiş')
  assert.equal(canVoidLine(tea, 'admin'), true)
  assert.equal(canVoidLine(coffee, 'waiter'), true)
  assert.equal(voidProblem(tea, 1, bill, 'waiter'), 'forbidden')
  // Mutfak kapalıyken mutfak aşaması yoktur: garson servis edilmiş üründen de (nedenle) kaldırabilir.
  assert.equal(canVoidLine(tea, 'waiter', false), true)
  assert.equal(voidProblem(tea, 1, bill, 'waiter', false), null)
  assert.equal(voidProblem(tea, 3, bill, 'admin'), 'item_paid')
  assert.equal(voidProblem(tea, 2, bill, 'admin'), null)
  assert.equal(voidProblem(coffee, 1, bill, 'waiter'), 'below_paid')
  assert.equal(voidProblem(coffee, 2, bill, 'waiter'), 'invalid_quantity')
})

test('demo: adet azaltma toplamı düşürür, mutfak kaldırılanı görür, tamamı kaldırılınca sipariş iptal', async () => {
  const backend = demo()
  const placed = await order(backend, 'a', 'demo-masa-1', [{ menuItemId: 'cay', quantity: 3 }, { menuItemId: 'kahve', quantity: 1 }])
  let current = await backend.getTableBill('demo-masa-1')
  const [tea, coffee] = billLines(current)
  assert.equal(current.totalCents, 15000)

  assert.equal((await backend.voidBillItem(tea.id, 1, null, 'v1')).state, 'confirmed')
  assert.equal((await backend.voidBillItem(tea.id, 1, null, 'v1')).state, 'confirmed', 'aynı anahtar tekrar')
  current = await backend.getTableBill('demo-masa-1')
  assert.equal(current.totalCents, 13000)
  assert.equal(billLines(current)[0].quantity, 2)

  const kitchen = (await backend.listKitchenOrders()).find(o => o.id === placed.order.id)
  assert.deepEqual(kitchen.items.map(i => [i.name, i.quantity, i.removedQuantity]), [['Çay', 2, 1], ['Kahve', 1, 0]])

  await backend.voidBillItem(tea.id, 2, null, 'v2')
  await backend.voidBillItem(coffee.id, 1, null, 'v3')
  current = await backend.getTableBill('demo-masa-1')
  assert.equal(current.orders[0].status, 'cancelled')
  assert.equal(current.totalCents, 0)
  assert.equal((await backend.closeBill(current.sessionId)).state, 'confirmed')
})

test('demo: garson mutfağın başladığı ürünü kaldıramaz; admin nedenle kaldırır', async () => {
  const store = createDemoStore()
  const waiter = createDemoBackend({ catalogItems, latencyMs: 0, store })
  const admin = createDemoBackend({ catalogItems, latencyMs: 0, store, staffRole: 'admin' })
  const placed = await order(waiter, 'b', 'demo-masa-2', [{ menuItemId: 'cay', quantity: 2 }])
  await waiter.setOrderStatus(placed.order.id, 'preparing')
  const [tea] = billLines(await waiter.getTableBill('demo-masa-2'))
  assert.equal((await waiter.voidBillItem(tea.id, 1, 'yanlış', 'w1')).code, 'forbidden')
  assert.equal((await admin.voidBillItem(tea.id, 1, '', 'a1')).code, 'reason_required')
  assert.equal((await admin.voidBillItem(tea.id, 1, 'Yanlış ürün', 'a2')).state, 'confirmed')
})

test('demo: 3 çaydan 1 tanesi ödenir; aynı adet ikinci kez ödenemez; ödenmiş adet kaldırılamaz', async () => {
  const backend = demo()
  await order(backend, 'c', 'demo-masa-3', [{ menuItemId: 'cay', quantity: 3 }])
  let current = await backend.getTableBill('demo-masa-3')
  const [tea] = billLines(current)
  assert.equal((await backend.recordItemPayment(current.billId, [{ itemId: tea.id, quantity: 1 }], 'card', 'p1', 1000)).code, 'amount_changed')
  assert.equal((await backend.recordItemPayment(current.billId, [{ itemId: tea.id, quantity: 1 }], 'card', 'p1', 2000)).state, 'confirmed')
  assert.equal((await backend.recordItemPayment(current.billId, [{ itemId: tea.id, quantity: 1 }], 'card', 'p1', 2000)).state, 'confirmed', 'aynı anahtar tekrar')
  current = await backend.getTableBill('demo-masa-3')
  assert.equal(current.paidCents, 2000)
  assert.deepEqual(current.payments[0].items, [{ itemId: tea.id, quantity: 1, amountCents: 2000 }])
  assert.equal(billLines(current)[0].unpaidQuantity, 2)

  assert.equal((await backend.recordItemPayment(current.billId, [{ itemId: tea.id, quantity: 3 }], 'cash', 'p2', 6000)).code, 'item_already_paid')
  assert.equal((await backend.voidBillItem(tea.id, 3, null, 'v1')).code, 'item_paid')
  await backend.voidBillItem(tea.id, 2, null, 'v2')
  assert.equal((await backend.voidBillItem(tea.id, 1, null, 'v3')).code, 'item_paid')
})

test('demo: ürünsüz kısmi ödeme ürünlere dağıtılmaz; seçim kalanı aşarsa reddedilir', async () => {
  const backend = demo()
  await order(backend, 'd', 'demo-masa-4', [{ menuItemId: 'cay', quantity: 3 }])
  let current = await backend.getTableBill('demo-masa-4')
  await backend.recordBillPayment(current.billId, 5000, 'cash', 'p1')
  current = await backend.getTableBill('demo-masa-4')
  assert.deepEqual(allocationTotals(current), { allocated: 0, unallocated: 5000 })
  const [tea] = billLines(current)
  assert.equal(tea.paidQuantity, 0)
  assert.equal((await backend.recordItemPayment(current.billId, [{ itemId: tea.id, quantity: 1 }], 'cash', 'p2', 2000)).code, 'overpayment')
  assert.equal((await backend.voidBillItem(tea.id, 1, null, 'v1')).code, 'below_paid')
})

test('demo: eski tarayıcı kaydı (kalem kimliği yok) okunurken tamamlanır', async () => {
  const store = createDemoStore()
  await store.update(() => ({ state: { orderNumber: 1, bills: { 'demo-masa-5': { billId: 'demo-adisyon-demo-masa-5', openedAt: 0, paidCents: 0, payments: [{ id: 'x', amountCents: 100, method: 'cash' }],
    orders: [{ id: 'eski', orderNumber: 1, status: 'new', createdAt: 0, items: [{ name: 'Çay', quantity: 2, lineTotalCents: 4000 }], subtotalCents: 4000 }] } } } }))
  const current = await createDemoBackend({ catalogItems, latencyMs: 0, store }).getTableBill('demo-masa-5')
  assert.deepEqual(billLines(current).map(l => [l.id, l.unitPriceCents, l.orderedQuantity]), [['eski-k1', 2000, 2]])
})

test('mutfak satırı kaldırılan adedi taşır (canlı)', () => {
  const mapped = mapKitchenOrder({ id: 'o', created_at: '2026-01-01', updated_at: '2026-01-01', order_items: [{ position: 1, item_name: 'Çay', quantity: 1, ordered_quantity: 3 }, { position: 2, item_name: 'Su', quantity: 1 }] })
  assert.deepEqual(mapped.items.map(i => [i.quantity, i.removedQuantity]), [[1, 2], [1, 0]])
})
