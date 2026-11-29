'use client';

/**
 * CateringPickerModal — shared component used by the customer venue
 * page, admin/bookings/new, and admin/bookings/[id]. Renders the full
 * 美食到會 self-pick experience: tier choice → dish multi-select →
 * delivery zone → cutlery options, with a live running total.
 *
 * Opens as a modal. On Save it returns a fully-resolved options
 * object the caller should attach to the catering add-on entry.
 */

import { useState, useMemo, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { X as XIcon, Plus, Minus, Sparkles, Leaf, Flame, Baby } from 'lucide-react';
import {
  CATERING_CATEGORIES,
  CATERING_DELIVERY_ZONES,
  CATERING_NO_CUTLERY_DISCOUNT,
  CATERING_EXTRA_CUTLERY_SET_FEE,
  CATERING_EXTRA_FOOD_TONG_FEE,
  CATERING_MIN_LEAD_DAYS,
  type CateringTag,
} from '@/lib/cateringMenu';
// Dish list, tier prices and fees as set in 附加服務管理; tier prices come
// through cateringTiersOn so the 按送貨日期折扣 for the booking date shows.
import { cateringItemsAll, cateringTiers, cateringTiersOn, cateringDiscountOn, findCateringItem, cateringExtraDishFee, cateringDoorstepFee } from '@/lib/cateringCatalog';
import { formatCateringDiscount } from '@/lib/cateringDiscount';
import { calcCateringTotal } from '@/lib/pricing';

export interface CateringSelection {
  tierId: string;
  dishCodes: string[];
  deliveryZoneId: string;
  doorstepDelivery: boolean;
  noCutlery: boolean;
  extraCutlerySets: number;
  extraFoodTongs: number;
  /** HH:mm slot picked by the customer for supplier delivery — must
   *  fall within the booking's session so customer is on-site to
   *  accept it directly. Heidi 2026-06-22. */
  deliveryTime?: string;
}

interface Props {
  open: boolean;
  initial?: Partial<CateringSelection>;
  locale: 'zh' | 'en';
  /** Booking date YYYY-MM-DD — used to enforce the ≥2-day lead time. */
  bookingDate?: string;
  /** Booking session start HH:mm — delivery time must be on/after this. */
  bookingStartTime?: string;
  /** Booking session end HH:mm — delivery time must be ≤ this. Overnight
   *  bookings: pass the day-1 end clamped to "23:59". */
  bookingEndTime?: string;
  onClose: () => void;
  onSave: (selection: CateringSelection) => void;
  onRemove?: () => void;
}

const TAG_META: Record<CateringTag, { zh: string; en: string; cls: string; Icon: typeof Sparkles }> = {
  'chef-pick':     { zh: '廚師推介', en: 'Chef',     cls: 'bg-pink/10 text-pink',           Icon: Sparkles },
  'mild-spicy':    { zh: '微辣',     en: 'Mild',     cls: 'bg-rose-100 text-rose-700',      Icon: Flame },
  'vegetarian':    { zh: '素食',     en: 'Veggie',   cls: 'bg-emerald-50 text-emerald-700', Icon: Leaf },
  'kids-favorite': { zh: '小朋友最愛', en: 'Kids',     cls: 'bg-amber-50 text-amber-700',     Icon: Baby },
};

export default function CateringPickerModal({
  open, initial, locale, bookingDate, bookingStartTime, bookingEndTime,
  onClose, onSave, onRemove,
}: Props) {
  const [tierId, setTierId] = useState(initial?.tierId || cateringTiers()[0].id);
  const [dishCodes, setDishCodes] = useState<string[]>(initial?.dishCodes || []);
  const [deliveryZoneId, setDeliveryZoneId] = useState(initial?.deliveryZoneId || CATERING_DELIVERY_ZONES[0].id);
  const [doorstepDelivery, setDoorstepDelivery] = useState(!!initial?.doorstepDelivery);
  const [noCutlery, setNoCutlery] = useState(!!initial?.noCutlery);
  const [extraCutlerySets, setExtraCutlerySets] = useState(initial?.extraCutlerySets || 0);
  const [extraFoodTongs, setExtraFoodTongs] = useState(initial?.extraFoodTongs || 0);
  const [deliveryTime, setDeliveryTime] = useState<string>(initial?.deliveryTime || '');
  const [activeCategory, setActiveCategory] = useState<string>('main');
  const [activeTagFilter, setActiveTagFilter] = useState<CateringTag | null>(null);

  // Re-hydrate when the modal reopens with a different initial set.
  useEffect(() => {
    if (open) {
      setTierId(initial?.tierId || cateringTiers()[0].id);
      setDishCodes(initial?.dishCodes || []);
      setDeliveryZoneId(initial?.deliveryZoneId || CATERING_DELIVERY_ZONES[0].id);
      setDoorstepDelivery(!!initial?.doorstepDelivery);
      setNoCutlery(!!initial?.noCutlery);
      setExtraCutlerySets(initial?.extraCutlerySets || 0);
      setExtraFoodTongs(initial?.extraFoodTongs || 0);
      setDeliveryTime(initial?.deliveryTime || '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 按送貨日期折扣: the tier prices for THIS booking's date, and the row
  // that discounts them (null = full price, nothing to show).
  const discount = cateringDiscountOn(bookingDate);
  const tiersOnDate = cateringTiersOn(bookingDate);
  const tier = tiersOnDate.find((t) => t.id === tierId)!;
  // dishCodes carries one entry PER PORTION (盤) — the same code may
  // repeat (e.g. 20× '102'). Counts below are per-entry so pricing and
  // the tier progress reflect portions, not distinct dishes.
  const qtyOf = (code: string) => dishCodes.filter((c) => c === code).length;
  const nonAddonSelectedCount = dishCodes
    .filter((c) => findCateringItem(c)?.category !== 'addon').length;
  const overTierCount = Math.max(0, nonAddonSelectedCount - tier.pickCount);

  const total = useMemo(() => calcCateringTotal({
    tierId, dishCodes, deliveryZoneId, doorstepDelivery, noCutlery, extraCutlerySets, extraFoodTongs,
  }, undefined, bookingDate), [tierId, dishCodes, deliveryZoneId, doorstepDelivery, noCutlery, extraCutlerySets, extraFoodTongs, bookingDate]);

  // Lead-time check (≥2 days from today).
  const leadDaysOK = (() => {
    if (!bookingDate) return true;
    const bookingMs = new Date(`${bookingDate}T00:00:00+08:00`).getTime();
    return bookingMs >= Date.now() + CATERING_MIN_LEAD_DAYS * 24 * 60 * 60 * 1000;
  })();

  // Dishes on offer, plus any already on this order (a dish staff have
  // since paused can still be seen and removed).
  const visibleItems = cateringItemsAll()
    .filter((d) => !d.hidden || dishCodes.includes(d.code))
    .filter((d) => d.category === activeCategory)
    .filter((d) => !activeTagFilter || (d.tags || []).includes(activeTagFilter));

  const incDish = (code: string) => {
    setDishCodes((prev) => [...prev, code]);
  };
  const decDish = (code: string) => {
    setDishCodes((prev) => {
      const i = prev.lastIndexOf(code);
      if (i === -1) return prev;
      return [...prev.slice(0, i), ...prev.slice(i + 1)];
    });
  };

  // Delivery time options — 15-min increments within the booking
  // session [startTime, endTime]. Customer MUST be on-site to accept
  // supplier delivery directly, so we don't allow outside the
  // session. Falls back to a full-day list when booking times aren't
  // provided (legacy / admin contexts).
  const deliveryTimeOptions = useMemo(() => {
    const toMin = (s: string) => {
      const [h, m] = s.split(':').map(Number);
      return h * 60 + (m || 0);
    };
    const fmt = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const startMin = bookingStartTime ? toMin(bookingStartTime) : 8 * 60;
    let endMin     = bookingEndTime   ? toMin(bookingEndTime)   : 23 * 60 + 45;
    // Overnight sessions (e.g. 19:00–00:00 or 20:00–02:00): endTime is
    // on the next day, so its minute value is ≤ startMin and the loop
    // would produce ZERO options (customer saw an empty "Pick a time").
    // Deliveries only happen on Day 1, so cap the list at 23:45.
    if (endMin <= startMin) endMin = 23 * 60 + 45;
    const out: string[] = [];
    for (let m = startMin; m <= endMin; m += 15) out.push(fmt(m));
    return out;
  }, [bookingStartTime, bookingEndTime]);
  const deliveryTimeOK = !!deliveryTime && deliveryTimeOptions.includes(deliveryTime);

  const handleSave = () => {
    onSave({
      tierId, dishCodes, deliveryZoneId, doorstepDelivery, noCutlery, extraCutlerySets, extraFoodTongs,
      deliveryTime,
    });
  };

  if (!open) return null;

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
        className="fixed inset-0 z-50 bg-charcoal/40 backdrop-blur-sm flex items-end md:items-center justify-center p-0 md:p-6"
        onClick={onClose}
      >
        <motion.div
          initial={{ y: 40, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 40, opacity: 0 }}
          className="w-full max-w-5xl bg-white rounded-t-3xl md:rounded-3xl shadow-2xl max-h-[95vh] flex flex-col"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="flex items-center justify-between px-6 py-4 border-b border-charcoal/10">
            <div>
              <h2 className="text-xl font-bold font-display text-ink">
                {locale === 'zh' ? '美食到會餐單' : 'Catering Menu'}
              </h2>
              <p className="text-xs text-ink-soft mt-0.5">
                {locale === 'zh'
                  ? `揀好 tier → 揀心儀菜式 → 揀送貨方式（最少 ${CATERING_MIN_LEAD_DAYS} 日預訂）`
                  : `Pick tier → pick dishes → pick delivery (≥${CATERING_MIN_LEAD_DAYS}-day notice)`}
              </p>
            </div>
            <button onClick={onClose} className="w-9 h-9 rounded-full bg-charcoal/5 hover:bg-charcoal/10 flex items-center justify-center">
              <XIcon size={18} className="text-ink" />
            </button>
          </div>

          {/* Body */}
          <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6">
            {!leadDaysOK && (
              <div className="rounded-xl bg-rose-50 border border-rose-200 px-4 py-3 text-xs text-rose-700">
                {locale === 'zh'
                  ? `⚠️ 你嘅預訂日期距今唔夠 ${CATERING_MIN_LEAD_DAYS} 日，請改較遲嘅日子或 WhatsApp 聯絡 CS。`
                  : `⚠️ Booking date is < ${CATERING_MIN_LEAD_DAYS} days away. Pick a later date or contact CS.`}
              </div>
            )}

            {/* 按送貨日期折扣 — the booking date falls in a discount range. */}
            {discount && (
              <div className="rounded-xl bg-pink/10 border border-pink/30 px-4 py-3 text-xs text-pink flex items-start gap-2">
                <Sparkles size={14} className="shrink-0 mt-0.5" />
                <div>
                  <p className="font-bold">
                    {locale === 'zh'
                      ? `你所選嘅日子美食到會有指定折扣（${formatCateringDiscount(discount.pct, 'zh')}）`
                      : `Catering on your selected date has a special discount (${formatCateringDiscount(discount.pct, 'en')})`}
                  </p>
                  <p className="mt-0.5 opacity-80">
                    {locale === 'zh'
                      ? '折扣只計人數套餐價，額外每盤及追加款式按原價。'
                      : 'Applies to the group-size tier price only; extra dishes and add-on dishes are full price.'}
                  </p>
                </div>
              </div>
            )}

            {/* Tier picker */}
            <div>
              <h3 className="text-sm font-bold mb-2 text-ink">
                {locale === 'zh' ? '人數套餐' : 'Group-size tier'}
              </h3>
              <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
                {tiersOnDate.map((t) => {
                  const active = tierId === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setTierId(t.id)}
                      className={`p-3 rounded-xl border text-left transition-all ${
                        active ? 'border-pink bg-pink/5 ring-1 ring-pink' : 'border-charcoal/10 hover:border-charcoal/30'
                      }`}
                    >
                      <p className="text-xs text-ink-soft">{locale === 'zh' ? `${t.paxRange.min}-${t.paxRange.max} 人` : `${t.paxRange.min}-${t.paxRange.max} pax`}</p>
                      <p className="font-bold text-ink text-sm">{locale === 'zh' ? `任選 ${t.pickCount} 盤` : `${t.pickCount} dishes`}</p>
                      {t.price !== t.basePrice ? (
                        // Discounted for the date: the staff-set price struck through, the day's price beside it.
                        <p className="mt-1 flex items-baseline gap-1.5 flex-wrap">
                          <span className="text-[11px] text-ink-soft line-through">HK${t.basePrice.toLocaleString()}</span>
                          <span className="text-xs font-bold font-display text-gradient-pink">HK${t.price.toLocaleString()}</span>
                        </p>
                      ) : (
                        <p className="text-xs font-bold font-display text-gradient-pink mt-1">HK${t.price.toLocaleString()}</p>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Category tabs + tag filter */}
            <div>
              <div className="flex items-center justify-between gap-3 flex-wrap mb-3">
                <div className="flex gap-1.5 overflow-x-auto pb-1 flex-1 min-w-0">
                  {CATERING_CATEGORIES.map((c) => {
                    const active = activeCategory === c.id;
                    const cnt = dishCodes.filter((code) => findCateringItem(code)?.category === c.id).length;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setActiveCategory(c.id)}
                        className={`shrink-0 px-3 py-1.5 rounded-pill text-xs font-semibold transition-colors ${
                          active ? 'bg-charcoal text-white' : 'bg-charcoal/5 text-ink hover:bg-charcoal/10'
                        }`}
                      >
                        {c.label[locale]}{cnt > 0 ? ` · ${cnt}` : ''}
                      </button>
                    );
                  })}
                </div>
                <div className="flex gap-1 shrink-0">
                  {(['chef-pick', 'mild-spicy', 'vegetarian', 'kids-favorite'] as CateringTag[]).map((tag) => {
                    const M = TAG_META[tag];
                    const active = activeTagFilter === tag;
                    return (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => setActiveTagFilter(active ? null : tag)}
                        className={`px-2 py-1 rounded-pill text-[10px] font-semibold inline-flex items-center gap-1 transition-all ${
                          active ? `${M.cls} ring-1 ring-current` : 'bg-charcoal/5 text-ink-soft hover:bg-charcoal/10'
                        }`}
                        title={M[locale]}
                      >
                        <M.Icon size={10} />
                        {M[locale]}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Dish grid */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {visibleItems.map((d) => {
                  const qty = qtyOf(d.code);
                  const selected = qty > 0;
                  return (
                    <div
                      key={d.code}
                      role="button"
                      tabIndex={0}
                      onClick={() => { if (qty === 0) incDish(d.code); }}
                      onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && qty === 0) { e.preventDefault(); incDish(d.code); } }}
                      className={`text-left p-3 rounded-xl border transition-all cursor-pointer ${
                        selected ? 'border-pink bg-pink/5 ring-1 ring-pink' : 'border-charcoal/10 hover:border-charcoal/30 bg-white'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex-1 min-w-0">
                          <p className="text-xs text-ink-soft font-mono">{d.code}</p>
                          <p className="text-sm font-semibold text-ink leading-snug">{d.name[locale]}</p>
                          {d.tags && d.tags.length > 0 && (
                            <div className="flex flex-wrap gap-1 mt-1.5">
                              {d.tags.map((t) => {
                                const M = TAG_META[t];
                                return (
                                  <span key={t} className={`text-[9px] font-semibold px-1.5 py-0.5 rounded-pill inline-flex items-center gap-0.5 ${M.cls}`}>
                                    <M.Icon size={8} /> {M[locale]}
                                  </span>
                                );
                              })}
                            </div>
                          )}
                        </div>
                        {d.price && (
                          <span className="text-xs font-bold font-display text-pink whitespace-nowrap">+${d.price}</span>
                        )}
                        {/* Portion stepper — the same dish can be ordered
                          * many times (20 盤同一款都得); each portion is one
                          * dishCodes entry. */}
                        {selected ? (
                          <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              onClick={() => decDish(d.code)}
                              className="w-6 h-6 rounded-full border border-charcoal/20 bg-white flex items-center justify-center text-ink hover:bg-cream text-sm font-bold"
                              aria-label="minus one portion"
                            >−</button>
                            <span className="w-7 text-center text-sm font-bold text-pink">×{qty}</span>
                            <button
                              type="button"
                              onClick={() => incDish(d.code)}
                              className="w-6 h-6 rounded-full border border-pink bg-pink text-white flex items-center justify-center hover:opacity-90 text-sm font-bold"
                              aria-label="plus one portion"
                            >+</button>
                          </div>
                        ) : (
                          <div className="w-5 h-5 rounded-full border-2 border-charcoal/20 shrink-0" />
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Delivery + cutlery */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="p-4 rounded-xl bg-charcoal/5">
                <h4 className="text-sm font-bold mb-2 text-ink">{locale === 'zh' ? '送貨方式' : 'Delivery'}</h4>
                <select
                  value={deliveryZoneId}
                  onChange={(e) => setDeliveryZoneId(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-charcoal/15 text-sm bg-white mb-2"
                >
                  {CATERING_DELIVERY_ZONES.map((z) => (
                    <option key={z.id} value={z.id}>
                      {z.label[locale]}{z.fee > 0 ? ` (+$${z.fee})` : ''}
                    </option>
                  ))}
                </select>
                <label className="flex items-center gap-2 text-xs text-ink cursor-pointer mb-3">
                  <input type="checkbox" checked={doorstepDelivery} onChange={(e) => setDoorstepDelivery(e.target.checked)} className="w-4 h-4" />
                  <span>{locale === 'zh' ? `上門交收 (+HK$${cateringDoorstepFee()})` : `Door-to-door (+HK$${cateringDoorstepFee()})`}</span>
                </label>

                {/* Delivery time — must be inside booking session so
                 *  customer can accept directly from supplier. */}
                <label className="block text-xs font-semibold text-ink mb-1">
                  {locale === 'zh' ? '送貨時間 *' : 'Delivery time *'}
                </label>
                <select
                  value={deliveryTime}
                  onChange={(e) => setDeliveryTime(e.target.value)}
                  className={`w-full px-3 py-2 rounded-lg border text-sm ${
                    deliveryTime
                      ? 'border-charcoal/15 bg-white'
                      : 'border-rose-300 bg-rose-50 text-rose-700'
                  }`}
                >
                  <option value="">
                    {locale === 'zh'
                      ? bookingStartTime && bookingEndTime
                        ? `請揀（${bookingStartTime} – ${bookingEndTime} 內）`
                        : '請揀'
                      : 'Pick a time'}
                  </option>
                  {deliveryTimeOptions.map((t) => (
                    <option key={t} value={t}>{t}</option>
                  ))}
                </select>
                <p className="text-[11px] text-amber-700 mt-1.5 leading-snug">
                  ⚠️ {locale === 'zh'
                    ? '食物需要客人自行收貨，請揀已喺場地內嘅時間。供應商當日會直接聯絡客人交收。'
                    : 'You must be on-site to receive the delivery. Pick a time within your booking session — the supplier will contact you directly on the day.'}
                </p>
              </div>
              <div className="p-4 rounded-xl bg-charcoal/5">
                <h4 className="text-sm font-bold mb-2 text-ink">{locale === 'zh' ? '餐具選項' : 'Cutlery'}</h4>
                <label className="flex items-center gap-2 text-xs text-ink cursor-pointer mb-2">
                  <input type="checkbox" checked={noCutlery} onChange={(e) => setNoCutlery(e.target.checked)} className="w-4 h-4" />
                  <span>{locale === 'zh' ? `走餐具 (−HK$${CATERING_NO_CUTLERY_DISCOUNT})` : `No cutlery (−HK$${CATERING_NO_CUTLERY_DISCOUNT})`}</span>
                </label>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <Stepper label={locale === 'zh' ? '額外餐具' : 'Extra sets'} unitFee={CATERING_EXTRA_CUTLERY_SET_FEE} value={extraCutlerySets} onChange={setExtraCutlerySets} />
                  <Stepper label={locale === 'zh' ? '額外食物夾' : 'Extra tongs'}  unitFee={CATERING_EXTRA_FOOD_TONG_FEE}  value={extraFoodTongs}   onChange={setExtraFoodTongs} />
                </div>
              </div>
            </div>
          </div>

          {/* Footer summary */}
          <div className="border-t border-charcoal/10 px-6 py-4 space-y-2">
            <div className="flex items-center justify-between gap-3 text-sm">
              <div className="text-ink-soft">
                <span className="font-semibold text-ink">
                  {locale === 'zh' ? `已揀 ${nonAddonSelectedCount} / ${tier.pickCount} 盤` : `${nonAddonSelectedCount} / ${tier.pickCount} dishes`}
                </span>
                {overTierCount > 0 && (
                  <span className="ml-2 text-amber-700">
                    {locale === 'zh' ? `(額外 ${overTierCount} × HK$${cateringExtraDishFee()})` : `(+${overTierCount} × HK$${cateringExtraDishFee()})`}
                  </span>
                )}
              </div>
              <div className="text-right">
                <p className="text-2xl font-bold font-display text-gradient-pink">HK${total.toLocaleString()}</p>
                {discount && (
                  <p className="text-[10px] text-pink -mt-0.5">
                    {locale === 'zh' ? `已計人數套餐 ${formatCateringDiscount(discount.pct, 'zh')}` : `Tier at ${formatCateringDiscount(discount.pct, 'en')} applied`}
                  </p>
                )}
              </div>
            </div>
            <div className="flex gap-2">
              {onRemove && (
                <button type="button" onClick={onRemove} className="px-4 py-2 rounded-pill bg-rose-50 text-rose-700 text-sm font-semibold hover:bg-rose-100">
                  {locale === 'zh' ? '移除美食到會' : 'Remove catering'}
                </button>
              )}
              <button type="button" onClick={onClose} className="ml-auto px-4 py-2 rounded-pill bg-charcoal/5 text-ink text-sm font-semibold hover:bg-charcoal/10">
                {locale === 'zh' ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                onClick={handleSave}
                disabled={!leadDaysOK || nonAddonSelectedCount === 0 || !deliveryTimeOK}
                className="px-5 py-2 rounded-pill bg-gradient-pink text-white text-sm font-bold shadow-glow disabled:opacity-40 disabled:cursor-not-allowed"
                title={
                  !deliveryTimeOK
                    ? (locale === 'zh' ? '請揀送貨時間' : 'Pick a delivery time')
                    : nonAddonSelectedCount === 0
                      ? (locale === 'zh' ? '請揀至少 1 款菜' : 'Pick at least 1 dish')
                      : ''
                }
              >
                {locale === 'zh' ? '儲存' : 'Save'}
              </button>
            </div>
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
}

function Stepper({ label, unitFee, value, onChange }: { label: string; unitFee: number; value: number; onChange: (n: number) => void }) {
  return (
    <div className="flex items-center justify-between bg-white rounded-lg border border-charcoal/10 px-2 py-1">
      <span className="text-[10px] text-ink-soft flex-1 truncate">{label} (+${unitFee})</span>
      <div className="flex items-center gap-1 shrink-0">
        <button type="button" onClick={() => onChange(Math.max(0, value - 1))} disabled={value <= 0} className="w-6 h-6 rounded bg-charcoal/5 disabled:opacity-30 flex items-center justify-center"><Minus size={10} /></button>
        <span className="w-5 text-center font-bold text-xs">{value}</span>
        <button type="button" onClick={() => onChange(value + 1)} className="w-6 h-6 rounded bg-charcoal/5 flex items-center justify-center"><Plus size={10} /></button>
      </div>
    </div>
  );
}
