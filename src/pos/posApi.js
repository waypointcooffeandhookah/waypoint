// POS veritabanı RPC'lerine ince erişim katmanı. Fiyat ve toplam asla gönderilmez.
import { supabase } from '../supabaseClient'

const toLines = lines => lines.map(({ menuItemId, quantity, note }) => ({ menu_item_id: menuItemId, quantity, note: note || null }))

const call = (name, args, signal) => {
  const query = supabase.rpc(name, args)
  return signal ? query.abortSignal(signal) : query
}

// orderSubmission.submitOrder / reconcileOrder ile kullanılmak üzere
export const qrOrderTransport = {
  send: ({ key, payload }, signal) => call('place_qr_order', {
    p_table_token: payload.tableToken, p_idempotency_key: key, p_items: toLines(payload.lines),
    p_note: payload.note || null, p_client_ref: payload.clientRef || null,
  }, signal),
  lookup: async ({ key, payload }, signal) => {
    const { data, error } = await call('get_qr_orders', { p_table_token: payload.tableToken, p_idempotency_keys: [key] }, signal)
    return { data: data?.[0] ?? null, error }
  },
}

export const staffOrderTransport = {
  send: ({ key, payload }, signal) => call('place_staff_order', {
    p_table_id: payload.tableId, p_idempotency_key: key, p_items: toLines(payload.lines), p_note: payload.note || null,
  }, signal),
  lookup: ({ key }, signal) => call('get_order_by_idempotency_key', { p_idempotency_key: key }, signal),
}

// Paket ve kurye: ücret ve toplam gönderilmez. Sunucuda aynı anahtar aynı siparişi döndürür,
// bu yüzden doğrulama "kayıt yok" der ve aynı anahtarla yeniden göndermek güvenlidir.
export const onlineOrderTransport = {
  send: ({ key, payload }, signal) => call('place_online_order', {
    p_fulfillment_type: payload.fulfillmentType, p_idempotency_key: key, p_items: toLines(payload.lines),
    p_customer: payload.customer, p_address: payload.address, p_note: payload.note || null,
  }, signal),
  lookup: async () => ({ data: null, error: null }),
}

export const getOrderingConfig = () => call('get_ordering_config', {})
export const checkDeliveryAddress = (postalCode, district) => call('check_delivery_address', { p_postal_code: postalCode, p_district: district })
export const getOrderTracking = token => call('get_order_tracking', { p_tracking_token: token })
export const updateFulfillmentStatus = (orderId, status, courierName) => call('update_fulfillment_status', { p_order_id: orderId, p_status: status, p_courier_name: courierName || null })
export const assignOrderCourier = (orderId, courierName) => call('assign_order_courier', { p_order_id: orderId, p_courier_name: courierName })
export const recordFulfillmentPayment = (orderId, method) => call('record_fulfillment_payment', { p_order_id: orderId, p_method: method })

export const getQrTable = tableToken => call('get_qr_table', { p_table_token: tableToken })
export const startQrVisit = tableToken => call('start_qr_visit', { p_table_token: tableToken })
export const getQrVisit = visit => call('get_qr_visit', { p_visit: visit })
export const getQrOrders = (tableToken, keys) => call('get_qr_orders', { p_table_token: tableToken, p_idempotency_keys: keys })
export const openTableSession = tableId => call('open_table_session', { p_table_id: tableId })
export const updateOrderStatus = (orderId, status, reason) => call('update_order_status', { p_order_id: orderId, p_status: status, p_reason: reason || null })
export const recordPayment = (billId, amountCents, method, idempotencyKey, note) =>
  call('record_payment', { p_bill_id: billId, p_amount_cents: amountCents, p_method: method, p_idempotency_key: idempotencyKey, p_note: note || null })
export const closeTableSession = (sessionId, force = false) => call('close_table_session', { p_session_id: sessionId, p_force: force })
// Ürün seçerek ödeme: yalnızca kalem kimliği ve adet gider; tutarı sunucu hesaplar, onaylanan tutarla karşılaştırır.
export const recordItemPayment = (billId, items, method, idempotencyKey, expectedCents) =>
  call('record_item_payment', {
    p_bill_id: billId, p_items: items.map(({ itemId, quantity }) => ({ order_item_id: itemId, quantity })),
    p_method: method, p_idempotency_key: idempotencyKey, p_expected_amount_cents: expectedCents,
  })
export const voidBillItem = (itemId, quantity, reason, idempotencyKey) =>
  call('void_bill_item', { p_order_item_id: itemId, p_quantity: quantity, p_idempotency_key: idempotencyKey, p_reason: reason || null })
