// Canlı veri kaynağı: Milestone 1 migration'ı uygulanmış Supabase.
import { submitOrder, reconcileOrder } from '../orderSubmission.js'
import { assignOrderCourier, closeTableSession, recordFulfillmentPayment, recordItemPayment, recordPayment, staffOrderTransport, updateFulfillmentStatus, updateOrderStatus, voidBillItem } from '../posApi.js'
import { FULFILLMENT_LIMIT, FULFILLMENT_SELECT, FULFILLMENT_WINDOW_MS, mapFulfillmentRow } from '../fulfillment/fulfillmentOrders.js'
import { statusResult } from '../orderStatus.js'
import { mapKitchenOrder, SERVED_WINDOW_MS } from '../kitchen/kitchenOrders.js'
import { randomUUID } from '../../utils/uuid.js'
import { readBillSnapshot } from './billSnapshot.js'
import { HISTORY_LIMIT, HISTORY_WINDOW_MS, READY_NOTIFICATION_SELECT, mapNotificationRow } from '../waiter/notifications.js'

const mapOrder = order => ({
  id: order.id,
  orderNumber: order.order_number,
  source: order.source,
  status: order.status,
  createdAt: Date.parse(order.created_at),
  note: order.note,
  subtotalCents: Number(order.subtotal_cents),
  items: [...(order.order_items ?? [])]
    .sort((a, b) => a.position - b.position)
    .map(item => ({
      id: item.id ?? null, name: item.item_name, quantity: item.quantity, orderedQuantity: item.ordered_quantity ?? item.quantity,
      unitPriceCents: item.unit_price_cents == null ? null : Number(item.unit_price_cents), lineTotalCents: Number(item.line_total_cents), note: item.note,
    })),
})

// Kalem kaldırma / ürünle ödeme migration'ı (20261112090000) henüz uygulanmamışsa eski sütunlarla okunur
// ve bu özellikler arayüzde gizlenir; adisyon ve mutfak çalışmaya devam eder.
const BILL_ITEMS_FULL = 'order_items(id, position, item_name, quantity, ordered_quantity, unit_price_cents, line_total_cents, note)'
const BILL_ITEMS_LEGACY = 'order_items(position, item_name, quantity, line_total_cents, note)'
const missingItemSchema = error => Boolean(error) && (error.code === '42703' || error.code === 'PGRST200' || /ordered_quantity|payment_allocations/.test(error.message ?? ''))
async function withLegacyFallback(full, legacy) {
  const result = await full()
  if (!missingItemSchema(result.error)) return { ...result, full: true }
  return { ...(await legacy()), full: false }
}

export function createLiveBackend(supabase) {
  return {
    mode: 'live',

    async listTables() {
      const [tables, bills, ready, sessions] = await Promise.all([
        supabase.from('restaurant_tables').select('id, label, sort_order').eq('is_active', true).order('sort_order').order('label'),
        supabase.from('bill_summaries').select('table_id, total_cents, order_count').eq('status', 'open'),
        supabase.from('orders').select('table_id').eq('status', 'ready'),
        supabase.from('table_sessions').select('table_id, guest_label').eq('status', 'open'),
      ])
      if (tables.error) throw tables.error
      if (bills.error) throw bills.error
      if (ready.error) throw ready.error
      const open = new Map(bills.data.map(bill => [bill.table_id, bill]))
      // Ad sütunu henüz yoksa (migration öncesi) masalar yine listelenir.
      const labels = new Map((sessions.error ? [] : sessions.data).map(row => [row.table_id, row.guest_label]))
      return tables.data.map(table => {
        const bill = open.get(table.id)
        return {
          id: table.id, label: table.label, guestLabel: labels.get(table.id) ?? null, occupied: Boolean(bill), totalCents: Number(bill?.total_cents ?? 0), orderCount: bill?.order_count ?? 0,
          readyCount: ready.data.filter(order => order.table_id === table.id).length,
        }
      })
    },

    async getTableBill(tableId) {
      const snapshot = await readBillSnapshot(
        async () => {
          const { data, error } = await supabase.from('bill_summaries')
            .select('bill_id, session_id, subtotal_cents, total_cents, paid_cents, balance_cents, order_count')
            .eq('table_id', tableId).eq('status', 'open').maybeSingle()
          if (error) throw error
          return data
        },
        async bill => {
          const select = items => () => supabase.from('orders')
            .select(`id, order_number, source, status, created_at, note, subtotal_cents, ${items}`)
            .eq('bill_id', bill.bill_id).order('created_at')
          const { data, error } = await withLegacyFallback(select(BILL_ITEMS_FULL), select(BILL_ITEMS_LEGACY))
          if (error) throw error
          return data
        })
      if (!snapshot) return null
      const { summary: bill, orders } = snapshot
      const payments = await withLegacyFallback(
        () => supabase.from('payments').select('id, amount_cents, method, created_at, payment_allocations(order_item_id, quantity, amount_cents)').eq('bill_id', bill.bill_id).order('created_at'),
        () => supabase.from('payments').select('id, amount_cents, method, created_at').eq('bill_id', bill.bill_id).order('created_at'))
      if (payments.error) throw payments.error
      const mapped = orders.map(mapOrder)
      return {
        billId: bill.bill_id, sessionId: bill.session_id, totalCents: Number(bill.total_cents), paidCents: Number(bill.paid_cents),
        balanceCents: Number(bill.balance_cents), orderCount: bill.order_count, orders: mapped,
        // Kalem işlemleri yalnızca kalem kimlikleri ve ödeme dağılımı okunabildiyse açılır.
        itemOps: payments.full && mapped.every(order => order.items.every(item => item.id)),
        payments: payments.data.map(row => ({
          id: row.id, amountCents: Number(row.amount_cents), method: row.method, createdAt: Date.parse(row.created_at),
          items: (row.payment_allocations ?? []).map(a => ({ itemId: a.order_item_id, quantity: a.quantity, amountCents: Number(a.amount_cents) })),
        })),
      }
    },

    // Masa ödemesi (record_payment): aynı anahtarla tekrar çift kayıt üretmez; fazla ödemeyi sunucu reddeder.
    recordBillPayment: async (billId, amountCents, method, key) => statusResult(await recordPayment(billId, amountCents, method, key)),
    // Ürün seçerek ödeme: tutarı sunucu kalemlerden hesaplar; onaylanan tutar uyuşmazsa reddeder. Aynı adet iki kez ödenemez.
    recordItemPayment: async (billId, items, method, key, expectedCents) => statusResult(await recordItemPayment(billId, items, method, key, expectedCents)),
    // Kalem kaldırma / adet azaltma: geçmişte kalır; ödenmiş adet ve tahsilatın altına inme sunucuda reddedilir.
    voidBillItem: async (itemId, quantity, reason, key) => statusResult(await voidBillItem(itemId, quantity, reason, key)),
    // Geçici adisyon adı: boş masaya verilirse oturum açılır; boş ad kaldırır. Hesap kapanınca silinir.
    setTableLabel: async (tableId, label) => statusResult(await supabase.rpc('set_table_session_label', { p_table_id: tableId, p_label: label ?? '' })),
    // Adisyonu kapatır: servis edilmemiş sipariş veya kalan bakiye varsa sunucu reddeder (zorla kapatma yalnızca yönetimde).
    closeBill: async sessionId => statusResult(await closeTableSession(sessionId)),

    submit: submission => submitOrder(submission, staffOrderTransport),
    reconcile: submission => reconcileOrder(submission, staffOrderTransport),

    // Mutfak fiyat görmez; yalnızca hazırlık için gerekli alanlar okunur (RLS: tüm personel).
    async listKitchenOrders() {
      const since = new Date(Date.now() - SERVED_WINDOW_MS).toISOString()
      const select = items => () => supabase.from('orders')
        .select(`id, order_number, source, fulfillment_type, status, created_at, updated_at, note, table_id, restaurant_tables(label), table_sessions(guest_label), ${items}`)
        .or(`status.in.(new,preparing,ready),and(status.eq.served,updated_at.gte.${since})`)
        .order('created_at').limit(200)
      const { data, error } = await withLegacyFallback(select('order_items(position, item_name, quantity, ordered_quantity, note)'), select('order_items(position, item_name, quantity, note)'))
      if (error) throw error
      return data.map(mapKitchenOrder)
    },

    // Hazır bildirimleri kalıcı durum geçmişinden okunur (RLS: yalnızca personel).
    async listReadyNotifications() {
      const since = new Date(Date.now() - HISTORY_WINDOW_MS).toISOString()
      const { data, error } = await supabase.from('order_status_history')
        .select(READY_NOTIFICATION_SELECT)
        .eq('to_status', 'ready').gte('changed_at', since).eq('orders.fulfillment_type', 'dine_in')
        .order('id', { ascending: false }).limit(HISTORY_LIMIT)
      if (error) throw error
      return data.map(mapNotificationRow)
    },

    // Web Push: cihaz aboneliği sunucuya bildirilir; yetki ve uç nokta listesi sunucuda denetlenir.
    async registerPushSubscription({ endpoint, p256dh, auth, userAgent }) {
      const { error } = await supabase.rpc('register_push_subscription', { p_endpoint: endpoint, p_p256dh: p256dh, p_auth: auth, p_user_agent: userAgent || null })
      if (error) throw error
    },
    async unregisterPushSubscription(endpoint) {
      const { error } = await supabase.rpc('unregister_push_subscription', { p_endpoint: endpoint })
      if (error) throw error
    },

    // Müşteri bilgileri yalnızca kasiyer, müdür ve yönetici için döner (RLS).
    async listFulfillmentOrders() {
      const since = new Date(Date.now() - FULFILLMENT_WINDOW_MS).toISOString()
      const { data, error } = await supabase.from('order_fulfillments')
        .select(FULFILLMENT_SELECT).gte('created_at', since).order('created_at', { ascending: false }).limit(FULFILLMENT_LIMIT)
      if (error) throw error
      return data.map(mapFulfillmentRow)
    },
    setFulfillmentStatus: async (orderId, status, courierName) => statusResult(await updateFulfillmentStatus(orderId, status, courierName)),
    assignCourier: async (orderId, courierName) => statusResult(await assignOrderCourier(orderId, courierName)),
    recordPayment: async (orderId, method) => statusResult(await recordFulfillmentPayment(orderId, method)),
    cancelOrder: async (orderId, reason) => statusResult(await updateOrderStatus(orderId, 'cancelled', reason)),

    async setOrderStatus(orderId, status) {
      try {
        return statusResult(await updateOrderStatus(orderId, status))
      } catch {
        return { state: 'error' }
      }
    },

    // Realtime yalnızca "yeniden oku" sinyalidir; kaynak her zaman veritabanı kayıtlarıdır.
    subscribe(onChange, onConnection) {
      const channel = supabase.channel(`pos-orders-${randomUUID()}`)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'orders' }, onChange)
        // Başka garsonun aldığı ödeme de adisyonları yeniler (mutfak RLS gereği bu olayları almaz).
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'payments' }, onChange)
        .subscribe(status => onConnection(status === 'SUBSCRIBED' ? 'connected' : 'disconnected'))
      return () => supabase.removeChannel(channel)
    },
  }
}
