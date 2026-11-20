// POS ekranlarının ortak Türkçe metinleri.
const ORDER_ERRORS = {
  item_unavailable: 'Sepetteki bir ürün artık mevcut değil. Ürünü çıkarıp tekrar deneyin.',
  invalid_quantity: 'Adetler 1 ile 20 arasında olmalı.',
  invalid_line: 'Sepette geçersiz bir satır var.',
  too_many_lines: 'Bir siparişte en fazla 30 farklı ürün olabilir.',
  empty_order: 'Sepet boş.',
  note_too_long: 'Not çok uzun.',
  table_not_found: 'Masa bulunamadı veya kullanım dışı.',
  invalid_table: 'Masa kodu geçersiz. Lütfen masadaki QR kodu yeniden okutun.',
  qr_visit_expired: 'Güvenliğiniz için masa doğrulamasının süresi doldu. Masadaki QR kodu tekrar okutun; sepetiniz korunur.',
  qr_visit_invalid: 'Masa doğrulanamadı. Lütfen masadaki QR kodu tekrar okutun.',
  qr_visit_required: 'Lütfen masadaki QR kodu telefonunuzun kamerasıyla okutun.',
  invalid_price: 'Sepetteki bir ürünün fiyatı doğrulanamadı. Personelimize danışın.',
  bill_closed: 'Bu masanın adisyonu kapatılmış.',
  forbidden: 'Bu işlem için yetkiniz yok. Yeniden giriş yapın.',
  rate_limited: 'Çok sık sipariş gönderildi, biraz sonra tekrar deneyin.',
  idempotency_key_conflict: 'Gönderim çakıştı. Sepeti kontrol edip yeniden gönderin.',
  channel_closed: 'Bu sipariş türü şu anda kapalı. Başka bir seçenek deneyin.',
  ordering_closed: 'Şu anda sipariş alınmıyor. Lütfen daha sonra tekrar deneyin.',
  outside_hours: 'Çalışma saatlerimiz dışında sipariş alınmıyor.',
  out_of_area: 'Bu adres teslimat bölgemizin dışında.',
  below_minimum: 'Sepet tutarı bu bölgenin asgari sipariş tutarının altında.',
  invalid_name: 'Adınızı ve soyadınızı kontrol edin.',
  invalid_phone: 'Telefon numaranızı kontrol edin.',
  invalid_address: 'Adres bilgilerinizi kontrol edin.',
}

export const orderErrorMessage = code => ORDER_ERRORS[code] ?? 'Sipariş kabul edilmedi. Lütfen tekrar deneyin.'

// Sipariş alımı kapalıyken menü ve sepet açık kalır; gönderim sunucuda reddedilir. Müşteriye açıkça söylenir.
const ORDERING_BLOCKED = {
  ordering_closed: 'Sipariş sistemi geçici olarak kapalı. Menüyü inceleyip sepetinizi hazırlayabilirsiniz; şu anda sipariş gönderilemez.',
  outside_hours: 'Şu anda çalışma saatlerimiz dışındayız. Menüyü inceleyip sepetinizi hazırlayabilirsiniz; şu anda sipariş gönderilemez.',
}
export const orderingBlockedMessage = code => code ? ORDERING_BLOCKED[code] ?? ORDERING_BLOCKED.ordering_closed : null

const STATUS_ERRORS = {
  invalid_transition: 'Sipariş başka bir ekranda güncellenmiş. Liste yenilendi.',
  order_not_found: 'Sipariş bulunamadı. Liste yenilendi.',
  bill_closed: 'Bu masanın adisyonu kapatılmış.',
  forbidden: 'Bu işlem için yetkiniz yok.',
  courier_required: 'Önce kurye adını girin.',
  reason_required: 'Neden yazılması gerekli (iptal veya kaldırma).',
  overpayment: 'Tutar kalan bakiyeden fazla. Kalanı kontrol edin.',
  invalid_amount: 'Geçerli bir tutar girin.',
  invalid_method: 'Ödeme yöntemi geçersiz.',
  orders_in_progress: 'Servis edilmemiş sipariş var. Önce servis edin veya iptal ettirin.',
  balance_due: 'Kalan bakiye ödenmeden hesap kapatılamaz.',
  session_closed: 'Bu masa zaten kapatılmış.',
  session_not_found: 'Masa oturumu bulunamadı. Liste yenilendi.',
  invalid_label: 'Ad en fazla 40 karakter olabilir.',
  item_not_found: 'Ürün adisyonda bulunamadı. Adisyon yenilendi.',
  item_paid: 'Ödenmiş ürün adisyondan kaldırılamaz.',
  item_already_paid: 'Seçilen adetlerden bazıları zaten ödenmiş. Adisyon yenilendi.',
  items_paid: 'Bu siparişte ödenmiş ürün var; sipariş iptal edilemez.',
  below_paid: 'Bu işlem toplamı tahsil edilen tutarın altına düşürür; yapılamaz.',
  amount_changed: 'Adisyon başka bir ekranda değişti; tutar güncellendi. Seçimi kontrol edip tekrar deneyin.',
  empty_selection: 'Ödenecek ürün seçin.',
  order_cancelled: 'Bu sipariş zaten iptal edilmiş.',
  not_table_order: 'Bu işlem yalnızca masa adisyonlarında yapılabilir.',
  invalid_quantity: 'Adet geçersiz. Adisyon yenilendi.',
  invalid_line: 'Seçimde geçersiz bir satır var.',
  note_too_long: 'Açıklama en fazla 200 karakter olabilir.',
  table_not_found: 'Masa bulunamadı veya kullanım dışı.',
}

export const statusErrorMessage = code => STATUS_ERRORS[code] ?? 'Durum güncellenemedi. Bağlantınızı kontrol edip tekrar deneyin.'

export const STATUS_LABELS = {
  new: 'Yeni',
  preparing: 'Hazırlanıyor',
  ready: 'Hazır',
  served: 'Servis edildi',
  cancelled: 'İptal',
}

export const SOURCE_LABELS = { qr: 'QR Müşteri', waiter: 'Garson' }

export const formatClock = time => new Date(time).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' })

export function formatElapsed(time, now = Date.now()) {
  const minutes = Math.max(0, Math.floor((now - time) / 60000))
  if (minutes < 1) return 'şimdi'
  if (minutes < 60) return `${minutes} dk`
  return `${Math.floor(minutes / 60)} sa ${minutes % 60} dk`
}
