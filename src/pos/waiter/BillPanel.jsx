import { useMemo, useState } from 'react'
import { Banknote, CheckCircle2, CreditCard, ListChecks, LoaderCircle, Minus, Plus, QrCode, Receipt, Trash2, UserRound } from 'lucide-react'
import { formatCents } from '../money'
import { STATUS_LABELS, SOURCE_LABELS, formatClock } from '../messages'
import {
  METHOD_LABELS, allocationTotals, billLines, canVoidLine, centsToInput, changeDue, closeBlocker, itemPaymentProblem, parseLira,
  paymentProblem, paymentTotals, selectionLines, selectionTotal, splitShare, voidNeedsReason, voidProblem,
} from './billPayment'

const BLOCKER_TEXT = {
  orders_in_progress: 'Önce bekleyen siparişler servis edilmeli (veya iptal ettirilmeli).',
  balance_due: 'Kalan bakiye ödenince hesap kapatılabilir.',
}

const VOID_PROBLEM_TEXT = {
  invalid_quantity: 'Adet geçersiz.',
  forbidden: 'Mutfakta hazırlanmaya başlanan ürünü yalnızca Admin kaldırabilir.',
  item_paid: 'Ödenmiş adet kaldırılamaz.',
  below_paid: 'Bu kaldırma toplamı tahsil edilen tutarın altına düşürür.',
}

function Stepper({ value, min, max, disabled, label, onChange }) {
  return (
    <span className="wt-stepper" role="group" aria-label={label}>
      <button type="button" disabled={disabled || value <= min} onClick={() => onChange(value - 1)} aria-label={`${label}: azalt`}><Minus size={15} /></button>
      <output aria-live="polite">{value}</output>
      <button type="button" disabled={disabled || value >= max} onClick={() => onChange(value + 1)} aria-label={`${label}: artır`}><Plus size={15} /></button>
    </span>
  )
}

function CashButtons({ busy, disabled, onPay }) {
  return (
    <div className="wt-pay-actions">
      <button type="button" className="pos-btn wt-pay-cash" disabled={busy || disabled} onClick={() => onPay('cash')}>
        {busy === 'cash' ? <LoaderCircle size={18} className="pos-spin" aria-hidden="true" /> : <Banknote size={18} aria-hidden="true" />} Nakit al
      </button>
      <button type="button" className="pos-btn wt-pay-card" disabled={busy || disabled} onClick={() => onPay('card')}>
        {busy === 'card' ? <LoaderCircle size={18} className="pos-spin" aria-hidden="true" /> : <CreditCard size={18} aria-hidden="true" />} Kartla al
      </button>
    </div>
  )
}

function GivenField({ givenText, setGivenText, amount, busy }) {
  const change = changeDue(parseLira(givenText), amount)
  return (
    <>
      <label className="wt-pay-field">
        <span>Nakitte müşterinin verdiği (isteğe bağlı)</span>
        <input className="input" inputMode="decimal" autoComplete="off" placeholder="ör. 500" value={givenText} disabled={busy} onChange={event => setGivenText(event.target.value)} />
      </label>
      {change !== null && <p className="wt-pay-change">Para üstü: <strong>{formatCents(change)}</strong></p>}
    </>
  )
}

// Tutar girerek: kalanın tamamı / kişi başı / elle.
function AmountPayment({ bill, busy, onPay }) {
  const [amountText, setAmountText] = useState(() => centsToInput(bill.balanceCents))
  const [givenText, setGivenText] = useState('')
  const [split, setSplit] = useState(null)
  const amount = parseLira(amountText)
  const problem = paymentProblem(amount, bill.balanceCents)

  const setAmount = cents => { setAmountText(centsToInput(cents)); setGivenText('') }
  const pay = method => { if (!problem) onPay(amount, method, () => { setGivenText(''); setSplit(null) }) }

  return (
    <>
      <div className="wt-pay-quick">
        <button type="button" className={`pos-chip${split === null && amount === bill.balanceCents ? ' active' : ''}`} onClick={() => { setSplit(null); setAmount(bill.balanceCents) }}>Kalanın tamamı</button>
        {[2, 3, 4].map(people => (
          <button key={people} type="button" className={`pos-chip${split === people ? ' active' : ''}`} onClick={() => { setSplit(people); setAmount(splitShare(bill.balanceCents, people)) }}>{people} kişi</button>
        ))}
      </div>
      <label className="wt-pay-field">
        <span>Tutar (₺)</span>
        <input className="input" inputMode="decimal" autoComplete="off" value={amountText} disabled={busy} aria-invalid={Boolean(amountText) && Boolean(problem)}
          onChange={event => { setAmountText(event.target.value); setSplit(null) }} />
      </label>
      {amountText && problem === 'overpayment' && <p className="wt-pay-error" role="alert">Kalan bakiye {formatCents(bill.balanceCents)}; daha fazlası alınamaz.</p>}
      {amountText && problem === 'invalid_amount' && <p className="wt-pay-error" role="alert">Geçerli bir tutar girin (ör. 250 veya 250,50).</p>}
      {split && <p className="pos-muted wt-pay-hint">Kişi başı {formatCents(splitShare(bill.balanceCents, split))}. Kuruş farkı son ödemede kalır.</p>}
      <GivenField givenText={givenText} setGivenText={setGivenText} amount={amount} busy={busy} />
      <CashButtons busy={busy} disabled={Boolean(problem)} onPay={pay} />
    </>
  )
}

// Ürün seçerek: yalnızca henüz ödenmemiş adetler seçilebilir; toplam otomatik hesaplanır.
function ItemPayment({ bill, lines, unallocated, busy, onPayItems }) {
  const [selection, setSelection] = useState({})
  const [givenText, setGivenText] = useState('')
  const payable = lines.filter(line => line.unpaidQuantity > 0)
  const total = selectionTotal(payable, selection)
  const problem = itemPaymentProblem(payable, selection, bill.balanceCents)
  const set = (id, quantity) => { setSelection(current => ({ ...current, [id]: quantity })); setGivenText('') }
  const pay = method => {
    if (problem) return
    const chosen = selectionLines(payable, selection)
    onPayItems(chosen, total, method, () => { setSelection({}); setGivenText('') })
  }

  if (!payable.length) return <p className="pos-muted wt-pay-hint">Ödenmemiş ürün kalmadı. Kalan bakiye tutar girilerek alınabilir.</p>

  return (
    <>
      <ul className="wt-pick-list" aria-label="Ödenecek ürünler">
        {payable.map(line => {
          const value = selection[line.id] ?? 0
          return (
            <li key={line.id} className={value ? 'picked' : undefined}>
              <span className="wt-pick-name">
                {line.name}
                <small>{formatCents(line.unitPriceCents)} · ödenmemiş {line.unpaidQuantity}{line.paidQuantity ? ` / ${line.quantity}` : ''}</small>
              </span>
              {line.unpaidQuantity > 1 && <button type="button" className="pos-chip wt-pick-all" disabled={busy || value === line.unpaidQuantity} onClick={() => set(line.id, line.unpaidQuantity)}>Tümü</button>}
              <Stepper value={value} min={0} max={line.unpaidQuantity} disabled={Boolean(busy)} label={line.name} onChange={next => set(line.id, next)} />
            </li>
          )
        })}
      </ul>
      <p className="wt-pick-total">Seçilen ürünler <strong>{formatCents(total)}</strong></p>
      {unallocated > 0 && (
        <p className="pos-muted wt-pay-hint">Ürün seçmeden alınmış {formatCents(unallocated)} tahsilat hiçbir ürüne bağlanmadı; kalan bakiye {formatCents(bill.balanceCents)}.</p>
      )}
      {problem === 'overpayment' && <p className="wt-pay-error" role="alert">Seçim kalan bakiyeyi ({formatCents(bill.balanceCents)}) aşıyor; fazla tahsilat alınamaz. Tutar girerek ödeme alın.</p>}
      <GivenField givenText={givenText} setGivenText={setGivenText} amount={total} busy={busy} />
      <CashButtons busy={busy} disabled={Boolean(problem)} onPay={pay} />
    </>
  )
}

function PaymentBox({ bill, lines, unallocated, busy, onPay, onPayItems, mode, setMode }) {
  const itemsAvailable = Boolean(onPayItems) && bill.itemOps && lines.some(line => line.unpaidQuantity > 0)
  const active = itemsAvailable ? mode : 'amount'
  return (
    <section className="wt-pay" aria-label="Ödeme al">
      <h3>Ödeme al</h3>
      {itemsAvailable && (
        <div className="pos-segment wt-pay-mode" role="tablist" aria-label="Ödeme şekli">
          <button type="button" role="tab" aria-selected={active === 'amount'} className={active === 'amount' ? 'active' : ''} onClick={() => setMode('amount')}><Banknote size={15} /> Tutar ile</button>
          <button type="button" role="tab" aria-selected={active === 'items'} className={active === 'items' ? 'active' : ''} onClick={() => setMode('items')}><ListChecks size={15} /> Ürün seçerek</button>
        </div>
      )}
      {active === 'items'
        ? <ItemPayment key={`${bill.billId}:${bill.balanceCents}`} bill={bill} lines={lines} unallocated={unallocated} busy={busy} onPayItems={onPayItems} />
        : <AmountPayment key={`${bill.billId}:${bill.balanceCents}`} bill={bill} busy={busy} onPay={onPay} />}
    </section>
  )
}

// Kaldırma onayı: ürün, adet, tutar ve yeni toplam açıkça gösterilir; onaylanınca sunucuya gider.
function VoidBox({ line, bill, role, kitchenEnabled, busy, onConfirm, onCancel }) {
  const [quantity, setQuantity] = useState(1)
  const [reason, setReason] = useState('')
  const needsReason = voidNeedsReason(line)
  const problem = voidProblem(line, quantity, bill, role, kitchenEnabled) ?? (needsReason && !reason.trim() ? 'reason' : null)
  const amount = line.unitPriceCents * quantity
  return (
    <div className="wt-void" role="group" aria-label={`${line.name} kaldır`}>
      <p className="wt-void-title"><strong>{line.name}</strong> adisyondan kaldırılsın mı?</p>
      <div className="wt-void-row">
        <span>Adet {line.paidQuantity ? <small>(ödenmemiş {line.unpaidQuantity})</small> : null}</span>
        <Stepper value={quantity} min={1} max={line.unpaidQuantity} disabled={busy} label="Kaldırılacak adet" onChange={setQuantity} />
      </div>
      <label className="wt-pay-field">
        <span>{needsReason ? (kitchenEnabled ? 'Neden (zorunlu: mutfak başlamış)' : 'Neden (zorunlu)') : 'Neden (isteğe bağlı)'}</span>
        <input className="input wt-void-reason" maxLength={200} value={reason} disabled={busy} placeholder="ör. Yanlış ürün girildi" onChange={event => setReason(event.target.value)} />
      </label>
      <p className="wt-void-summary">
        {quantity} × {line.name} = <strong>{formatCents(amount)}</strong> kaldırılacak. Yeni toplam {formatCents(bill.totalCents - amount)}, kalan {formatCents(Math.max(0, bill.balanceCents - amount))}.
      </p>
      {problem && problem !== 'reason' && <p className="wt-pay-error" role="alert">{VOID_PROBLEM_TEXT[problem]}</p>}
      <div className="wt-void-actions">
        <button type="button" className="pos-btn pos-btn-ghost" disabled={busy} onClick={onCancel}>Vazgeç</button>
        <button type="button" className="pos-btn wt-void-confirm" disabled={busy || Boolean(problem)} onClick={() => onConfirm(quantity, reason.trim())}>
          {busy ? <LoaderCircle size={16} className="pos-spin" aria-hidden="true" /> : <Trash2 size={16} aria-hidden="true" />} Evet, {quantity} adet kaldır
        </button>
      </div>
    </div>
  )
}

export default function BillPanel({ bill, error, role = null, kitchenEnabled = true, onServe, onPay, onPayItems, onVoid, onClose, paying = null, closing = false, voiding = null }) {
  const [payMode, setPayMode] = useState('amount')
  const [voidTarget, setVoidTarget] = useState(null) // kalem kimliği
  const lines = useMemo(() => billLines(bill), [bill])
  const lineById = useMemo(() => new Map(lines.map(line => [line.id, line])), [lines])
  const itemNames = useMemo(() => new Map((bill?.orders ?? []).flatMap(order => order.items.map(item => [item.id, item.name]))), [bill])

  if (error && !bill) return <p className="pos-alert" role="alert">Adisyon yüklenemedi. Otomatik olarak yeniden denenecek.</p>
  if (bill === undefined) return <div className="loading-screen" role="status"><div className="spinner" />Adisyon yükleniyor…</div>
  if (!bill) {
    return (
      <div className="empty-state wt-cart-empty">
        <Receipt size={40} aria-hidden="true" />
        <h3>Açık adisyon yok</h3>
        <p>Bu masaya gönderilen ilk sipariş adisyonu otomatik açar.</p>
      </div>
    )
  }

  const payments = bill.payments ?? []
  const totals = paymentTotals(payments)
  const { allocated, unallocated } = allocationTotals(bill)
  const blocker = closeBlocker(bill)
  const canPay = Boolean(onPay) && bill.balanceCents > 0
  const voidEnabled = Boolean(onVoid) && bill.itemOps
  const lockedForRole = voidEnabled && lines.some(line => line.unpaidQuantity > 0 && !canVoidLine(line, role, kitchenEnabled))

  return (
    <div className="wt-bill">
      <div className="wt-bill-summary">
        <div><span>Toplam</span><strong>{formatCents(bill.totalCents)}</strong></div>
        <div><span>Ödenen</span><strong>{formatCents(bill.paidCents)}</strong></div>
        <div className="accent"><span>Kalan</span><strong>{formatCents(bill.balanceCents)}</strong></div>
      </div>

      {canPay && <PaymentBox bill={bill} lines={lines} unallocated={unallocated} busy={paying} onPay={onPay} onPayItems={onPayItems} mode={payMode} setMode={setPayMode} />}

      {payments.length > 0 && (
        <section className="wt-payments" aria-label="Alınan ödemeler">
          <h3>Alınan ödemeler</h3>
          <ul>
            {payments.map(payment => (
              <li key={payment.id}>
                <span>{formatClock(payment.createdAt)}</span>
                <span className={`wt-method wt-method-${payment.method}`}>{payment.method === 'card' ? <CreditCard size={13} aria-hidden="true" /> : <Banknote size={13} aria-hidden="true" />}{METHOD_LABELS[payment.method] ?? payment.method}</span>
                <strong>{formatCents(payment.amountCents)}</strong>
                {payment.items?.length > 0 && (
                  <span className="wt-payment-items">{payment.items.map(a => `${a.quantity}× ${itemNames.get(a.itemId) ?? 'Ürün'}`).join(' · ')}</span>
                )}
              </li>
            ))}
          </ul>
          <p className="wt-payments-total">Nakit {formatCents(totals.cash)} · Kart {formatCents(totals.card)}</p>
          {allocated > 0 && <p className="wt-payments-total">Ürünlere bağlı {formatCents(allocated)} · Ürüne bağlanmamış {formatCents(unallocated)}</p>}
        </section>
      )}

      {onClose && (
        <section className="wt-close" aria-label="Hesabı kapat">
          <button type="button" className="pos-btn pos-btn-primary wt-close-btn" disabled={Boolean(blocker) || closing} onClick={onClose}>
            {closing ? <LoaderCircle size={18} className="pos-spin" aria-hidden="true" /> : <CheckCircle2 size={18} aria-hidden="true" />} Hesabı kapat
          </button>
          {blocker && <p className="pos-muted wt-close-hint">{BLOCKER_TEXT[blocker]}</p>}
        </section>
      )}

      {lockedForRole && <p className="pos-muted wt-pay-hint">Mutfakta hazırlanmaya başlanan ürünleri yalnızca Admin kaldırabilir.</p>}

      <ol className="wt-orders">
        {[...bill.orders].reverse().map(order => (
          <li key={order.id} className={`wt-order${order.status === 'cancelled' ? ' cancelled' : ''}${order.status === 'ready' ? ' ready' : ''}`}>
            <div className="wt-order-head">
              <span className="wt-order-number">#{order.orderNumber}</span>
              <span className={`pos-source pos-source-${order.source}`}>
                {order.source === 'qr' ? <QrCode size={12} aria-hidden="true" /> : <UserRound size={12} aria-hidden="true" />}
                {SOURCE_LABELS[order.source]}
              </span>
              <span className="wt-order-time">{formatClock(order.createdAt)}</span>
              <span className={`pos-status pos-status-${order.status}`}>{STATUS_LABELS[order.status]}</span>
            </div>
            <ul className="wt-order-items">
              {order.items.map((item, index) => {
                const line = item.id ? lineById.get(item.id) : null
                const removed = (item.orderedQuantity ?? item.quantity) - item.quantity
                const removable = voidEnabled && line && canVoidLine(line, role, kitchenEnabled)
                return (
                  <li key={item.id ?? index} className={item.quantity === 0 ? 'removed' : undefined}>
                    <span className="wt-order-qty">{item.quantity === 0 ? item.orderedQuantity : item.quantity}×</span>
                    <span className="wt-order-name">
                      {item.name}{item.note && <em>{item.note}</em>}
                      {(line?.paidQuantity > 0 || removed > 0) && (
                        <span className="wt-line-tags">
                          {line?.paidQuantity > 0 && <span className="wt-tag wt-tag-paid">{line.paidQuantity === item.quantity ? 'Ödendi' : `${line.paidQuantity} ödendi`}</span>}
                          {removed > 0 && <span className="wt-tag wt-tag-removed">{item.quantity === 0 ? 'Kaldırıldı' : `${removed} kaldırıldı`}</span>}
                        </span>
                      )}
                    </span>
                    <span className="wt-order-amount">{formatCents(item.lineTotalCents)}</span>
                    {removable && voidTarget !== item.id && (
                      <button type="button" className="pos-icon-btn wt-line-remove" disabled={Boolean(voiding)} onClick={() => setVoidTarget(item.id)} aria-label={`${item.name} kaldır veya adet azalt`}>
                        <Trash2 size={15} />
                      </button>
                    )}
                    {removable && voidTarget === item.id && (
                      <VoidBox key={`${item.id}:${item.quantity}:${line.paidQuantity}`} line={line} bill={bill} role={role} kitchenEnabled={kitchenEnabled} busy={voiding === item.id}
                        onCancel={() => setVoidTarget(null)}
                        onConfirm={(quantity, reason) => onVoid(line, quantity, reason, () => setVoidTarget(null))} />
                    )}
                  </li>
                )
              })}
            </ul>
            {order.note && <p className="wt-order-note">Not: {order.note}</p>}
            {order.status === 'ready' && (
              <button type="button" className="pos-btn pos-btn-primary wt-serve" onClick={() => onServe(order)}>Servis edildi</button>
            )}
          </li>
        ))}
      </ol>
    </div>
  )
}
