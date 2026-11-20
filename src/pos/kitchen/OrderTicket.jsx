import { memo } from 'react'
import { Bike, Check, ChefHat, Clock, HandPlatter, LoaderCircle, QrCode, ShoppingBag, UserRound } from 'lucide-react'
import { SOURCE_LABELS, STATUS_LABELS, formatClock, formatElapsed } from '../messages'
import { NEXT_STATUS } from '../orderStatus'
import { isLate, isOnlineOrder } from './kitchenOrders'

const ACTIONS = {
  new: { label: 'Hazırlamaya başla', Icon: ChefHat },
  preparing: { label: 'Hazır', Icon: Check },
  ready: { label: 'Servis edildi', Icon: HandPlatter },
}

function OrderTicket({ order, now, busy, onAdvance }) {
  const online = isOnlineOrder(order)
  // Paket ve kuryede son adım mutfağın değil, teslimat ekranındaki personelindir.
  const action = online && order.status === 'ready' ? null : ACTIONS[order.status]
  const late = isLate(order, now)
  const fulfillment = order.fulfillmentType ?? 'dine_in'

  return (
    <li className={`kt-ticket kt-ticket-${order.status} kt-from-${order.source} kt-type-${fulfillment}${late ? ' late' : ''}`}>
      <div className="kt-ticket-head">
        <h3 className="kt-ticket-table">{order.tableLabel}{order.guestLabel && <small className="kt-guest">{order.guestLabel}</small>}</h3>
        {online ? (
          <span className="pos-source kt-source-online">
            {fulfillment === 'pickup' ? <ShoppingBag size={13} aria-hidden="true" /> : <Bike size={13} aria-hidden="true" />}
            Online
          </span>
        ) : (
          <span className={`pos-source pos-source-${order.source}`}>
            {order.source === 'qr' ? <QrCode size={13} aria-hidden="true" /> : <UserRound size={13} aria-hidden="true" />}
            {SOURCE_LABELS[order.source]}
          </span>
        )}
      </div>
      <div className="kt-ticket-meta">
        <span className="kt-ticket-number">#{order.orderNumber}</span>
        <span>{formatClock(order.createdAt)}</span>
        <span className="kt-elapsed"><Clock size={13} aria-hidden="true" />{formatElapsed(order.createdAt, now)}</span>
        <span className={`pos-status pos-status-${order.status}`}>{STATUS_LABELS[order.status]}</span>
      </div>

      <ul className="kt-items">
        {order.items.map((item, index) => (
          <li key={index} className={item.quantity === 0 ? 'kt-item-removed' : undefined}>
            <span className="kt-qty">{item.quantity}×</span>
            <span className="kt-item-name">
              {item.name}{item.note && <em>{item.note}</em>}
              {/* Garson adisyondan kaldırdıysa mutfak da görür: hazırlanmayacak adet. */}
              {item.removedQuantity > 0 && <strong className="kt-removed">{item.quantity === 0 ? 'Kaldırıldı — hazırlamayın' : `${item.removedQuantity} adet kaldırıldı`}</strong>}
            </span>
          </li>
        ))}
      </ul>
      {order.note && <p className="kt-order-note">Not: {order.note}</p>}
      {online && order.status === 'ready' && <p className="kt-handoff-note">{fulfillment === 'pickup' ? 'Müşteriye teslim bekliyor' : 'Kuryeye teslim bekliyor'}</p>}

      {action && (
        <button type="button" className={`pos-btn kt-action kt-action-${order.status}`} disabled={busy} onClick={() => onAdvance(order, NEXT_STATUS[order.status])}>
          {busy ? <LoaderCircle size={20} className="pos-spin" /> : <action.Icon size={20} aria-hidden="true" />}
          {action.label}
        </button>
      )}
    </li>
  )
}

export default memo(OrderTicket)
