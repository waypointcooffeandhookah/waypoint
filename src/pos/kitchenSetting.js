import { useEffect, useState } from 'react'
import { supabase } from '../supabaseClient'

// Mutfak aç/kapa ayarı (fulfillment_settings.kitchen_enabled). Asıl kuralı sunucu uygular;
// ekranlar yalnızca doğru akışı göstermek için okur. Okunamazsa (ör. migration yok) mutfak açık sayılır.
const CHANGED_EVENT = 'waypoint:kitchen-changed'

export async function fetchKitchenEnabled(client = supabase) {
  try {
    const { data, error } = await client.rpc('pos_kitchen_enabled')
    return error ? true : data !== false
  } catch {
    return true
  }
}

// Ayar bu sekmede değişince (Ayarlar ekranı) açık ekranlar yeniden okur.
export const announceKitchenChange = enabled => window.dispatchEvent(new CustomEvent(CHANGED_EVENT, { detail: enabled }))

// active=false (ör. demo modu) iken sorgu yapılmaz, mutfak açık kabul edilir.
export function useKitchenEnabled(active = true) {
  const [enabled, setEnabled] = useState(true)
  useEffect(() => {
    if (!active) return
    let alive = true
    fetchKitchenEnabled().then(value => { if (alive) setEnabled(value) })
    const onChange = event => setEnabled(event.detail !== false)
    window.addEventListener(CHANGED_EVENT, onChange)
    return () => { alive = false; window.removeEventListener(CHANGED_EVENT, onChange) }
  }, [active])
  return active ? enabled : true
}
