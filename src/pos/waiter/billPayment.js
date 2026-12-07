// Adisyon ödemesi ve kapatmanın saf mantığı (testli). Asıl kural sahibi sunucudur:
// record_payment fazla ödemeyi, close_table_session açık sipariş ve kalan bakiyeyi reddeder.

export const METHOD_LABELS = { cash: 'Nakit', card: 'Kart' }

// "437,50", "437.5", "₺ 1.250,00" → kuruş. Geçersiz/sıfır tutar null.
export function parseLira(text) {
  let value = String(text ?? '').replace(/[₺\s]/g, '')
  if (!value) return null
  if (/,\d{1,2}$/.test(value)) value = value.replace(/\./g, '').replace(',', '.') // Türkçe: binlik nokta, ondalık virgül
  else if (/^\d{1,3}(\.\d{3})+$/.test(value)) value = value.replace(/\./g, '') // yalnızca binlik nokta
  if (!/^\d+(\.\d{1,2})?$/.test(value)) return null
  const cents = Math.round(Number(value) * 100)
  return cents > 0 ? cents : null
}

// Kuruşu giriş kutusu için yazar: 43750 → "437,50", 40000 → "400".
export const centsToInput = cents => (cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2).replace('.', ','))

// Kişi başı: kalan n'e bölünür, kuruş yukarı yuvarlanır; son kişi kalanı öder (fazla ödeme olmaz).
export const splitShare = (balanceCents, people) => (people >= 1 ? Math.min(balanceCents, Math.ceil(balanceCents / people)) : balanceCents)

export function changeDue(givenCents, amountCents) {
  if (!givenCents || !amountCents) return null
  return givenCents >= amountCents ? givenCents - amountCents : null
}

export function paymentTotals(payments = []) {
  const totals = { cash: 0, card: 0 }
  for (const payment of payments) totals[payment.method] = (totals[payment.method] ?? 0) + payment.amountCents
  return totals
}

// Kapatma engeli: servis edilmemiş sipariş veya kalan bakiye (sunucuyla aynı kural).
export function closeBlocker(bill) {
  if (!bill) return 'no_bill'
  if (bill.orders.some(order => ['new', 'preparing', 'ready'].includes(order.status))) return 'orders_in_progress'
  if (bill.balanceCents > 0) return 'balance_due'
  return null
}

export function paymentProblem(amountCents, balanceCents) {
  if (!amountCents) return 'invalid_amount'
  if (amountCents > balanceCents) return 'overpayment'
  return null
}

// ── Ürün kalemleri: kaldırma ve ürün seçerek ödeme ─────────────
// Sunucu kuralının aynası (void_bill_item / record_item_payment); asıl karar sunucudadır.

// İptal edilmemiş siparişlerin kalemleri: kalan, ödenen, kaldırılan ve ödenebilir adet.
export function billLines(bill) {
  if (!bill) return []
  const paid = new Map()
  for (const payment of bill.payments ?? []) {
    for (const allocation of payment.items ?? []) paid.set(allocation.itemId, (paid.get(allocation.itemId) ?? 0) + allocation.quantity)
  }
  return bill.orders.filter(order => order.status !== 'cancelled').flatMap(order => order.items
    .filter(item => item.id)
    .map(item => {
      const paidQuantity = paid.get(item.id) ?? 0
      return {
        id: item.id, orderId: order.id, orderNumber: order.orderNumber, orderStatus: order.status, name: item.name, note: item.note ?? null,
        unitPriceCents: item.unitPriceCents, quantity: item.quantity, orderedQuantity: item.orderedQuantity ?? item.quantity,
        removedQuantity: (item.orderedQuantity ?? item.quantity) - item.quantity, paidQuantity,
        unpaidQuantity: Math.max(0, item.quantity - paidQuantity),
      }
    }))
}

// Ürün seçmeden alınan tahsilat: hiçbir kaleme dağıtılmaz, ayrıca gösterilir.
export function allocationTotals(bill) {
  let allocated = 0
  for (const payment of bill?.payments ?? []) for (const allocation of payment.items ?? []) allocated += allocation.amountCents
  return { allocated, unallocated: Math.max(0, (bill?.paidCents ?? 0) - allocated) }
}

// selection: { [kalemId]: adet } → sunucuya giden satırlar ve otomatik toplam.
export function selectionLines(lines, selection) {
  return lines.filter(line => selection[line.id] > 0).map(line => ({ line, quantity: selection[line.id] }))
}
export const selectionTotal = (lines, selection) => selectionLines(lines, selection).reduce((sum, { line, quantity }) => sum + line.unitPriceCents * quantity, 0)

export function itemPaymentProblem(lines, selection, balanceCents) {
  const chosen = selectionLines(lines, selection)
  if (!chosen.length) return 'empty_selection'
  if (chosen.some(({ line, quantity }) => !Number.isInteger(quantity) || quantity > line.unpaidQuantity)) return 'item_already_paid'
  if (selectionTotal(lines, selection) > balanceCents) return 'overpayment'
  return null
}

// Yeni (mutfak başlamamış) siparişte garson; sonrasında yalnızca Admin/Müdür, nedenle (update_order_status ile aynı).
// Mutfak kapalıyken mutfak aşaması yoktur: garson da her siparişten nedenle kaldırabilir (void_bill_item ile aynı).
export const VOID_ANY_STATUS_ROLES = ['admin', 'manager']
const canVoidAnyStatus = (role, kitchenEnabled) => !kitchenEnabled || VOID_ANY_STATUS_ROLES.includes(role)
export const canVoidLine = (line, role, kitchenEnabled = true) => line.unpaidQuantity > 0 && line.quantity > 0 && (line.orderStatus === 'new' || canVoidAnyStatus(role, kitchenEnabled))
export const voidNeedsReason = line => line.orderStatus !== 'new'

export function voidProblem(line, quantity, bill, role, kitchenEnabled = true) {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > line.quantity) return 'invalid_quantity'
  if (line.orderStatus !== 'new' && !canVoidAnyStatus(role, kitchenEnabled)) return 'forbidden'
  if (quantity > line.unpaidQuantity) return 'item_paid'
  if (line.unitPriceCents * quantity > bill.balanceCents) return 'below_paid'
  return null
}
