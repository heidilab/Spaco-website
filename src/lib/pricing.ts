import { Venue, AddOn, AddOnOptions } from '@/types';
import {
  PRICE_EDITABLE_ADDON_IDS, configuredAddOnPrice, getAddOnConfig, isCustomAddOnId, customAddOnSettings,
  type AddOnConfig, type CustomAddOnSetting, type CustomAddOnUnit,
} from './addOnConfig';
import {
  CATERING_DELIVERY_ZONES,
  CATERING_NO_CUTLERY_DISCOUNT,
  CATERING_EXTRA_CUTLERY_SET_FEE,
  CATERING_EXTRA_FOOD_TONG_FEE,
} from './cateringMenu';
import { cateringTiersOn, cateringDiscountPctOn, findCateringItem, cateringExtraDishFee, cateringDoorstepFee } from './cateringCatalog';
import { NO_CATERING_DISCOUNT_PCT, formatCateringDiscount } from './cateringDiscount';
import { getBookingRules, securityDepositFor } from './bookingRules';
import {
  HOTPOT_EXTRA_SOUP_PRICE,
  HOTPOT_TWO_SOUP_MIN_EQUIV,
  hotpotSoupSummary,
  isHotpotPackage,
} from './hotpot';

/** Catering total = tier base + extras (non-addon dishes beyond tier
 *  count × \$155) + addon dishes (A1-A10 own prices) + delivery
 *  (zone fee + optional \$150 doorstep) + cutlery (−\$10 no cutlery,
 *  +\$3/set extras, +\$9/tong extras). Used by both calculatePricing
 *  and the CateringPickerModal live preview.
 *
 *  `bookingDate` (YYYY-MM-DD) is the delivery date: the tier price is
 *  the one 按送貨日期折扣 gives for that day (lib/cateringCatalog
 *  cateringTiersOn). Pass it from every surface — the server never
 *  trusts a total the client sends. */
export function calcCateringTotal(opts: {
  tierId?: string;
  dishCodes?: string[];
  deliveryZoneId?: string;
  doorstepDelivery?: boolean;
  noCutlery?: boolean;
  extraCutlerySets?: number;
  extraFoodTongs?: number;
}, config: AddOnConfig = getAddOnConfig(), bookingDate?: string | null): number {
  // Tier prices (discounted for the date), the dish list and the two
  // fees follow 附加服務管理.
  const tier = cateringTiersOn(bookingDate, config).find((t) => t.id === opts.tierId);
  if (!tier) return 0;
  // `dishCodes` may contain REPEATED codes — one entry per 盤 (portion),
  // so 20 portions of dish 102 = twenty '102' entries. Every entry counts
  // toward the tier pick-count / extras fee (or its own price for A1-A10
  // add-on dishes). Legacy bookings with unique codes behave identically.
  const codes = opts.dishCodes || [];
  const entries = codes
    .map((c) => findCateringItem(c, config))
    .filter((d): d is NonNullable<ReturnType<typeof findCateringItem>> => !!d);
  const nonAddonCount = entries.filter((d) => d.category !== 'addon').length;
  const extras = Math.max(0, nonAddonCount - tier.pickCount);
  const extrasFee = extras * cateringExtraDishFee(config);
  const addonDishesFee = entries
    .filter((d) => d.category === 'addon')
    .reduce((s, d) => s + (d.price || 0), 0);
  const zone = CATERING_DELIVERY_ZONES.find((z) => z.id === opts.deliveryZoneId);
  const deliveryFee = (zone?.fee || 0) + (opts.doorstepDelivery ? cateringDoorstepFee(config) : 0);
  const cutleryFee = (opts.noCutlery ? -CATERING_NO_CUTLERY_DISCOUNT : 0)
    + (opts.extraCutlerySets || 0) * CATERING_EXTRA_CUTLERY_SET_FEE
    + (opts.extraFoodTongs || 0) * CATERING_EXTRA_FOOD_TONG_FEE;
  return Math.max(0, tier.price + extrasFee + addonDishesFee + deliveryFee + cutleryFee);
}

// Add-on definitions for the booking UI
export const addOns: AddOn[] = [
  {
    id: 'bbq-standard',
    name: { zh: 'BBQ 標準套餐（只有肉類及丸）', en: 'BBQ Standard Package (Meat & Balls)' },
    pricePerUnit: 158,
    unit: 'person',
    description: {
      zh: '銅鑼灣及上環每位 $158 / 尖沙咀每位 $138',
      en: 'CWB & SW: $158/pax / TST: $138/pax',
    },
  },
  {
    id: 'bbq-premium',
    name: { zh: 'BBQ 豪華套餐（有海鮮、肉類、丸及蔬菜）', en: 'BBQ Premium Package (Seafood, Meat & Veggies)' },
    pricePerUnit: 328,
    unit: 'person',
    description: {
      zh: '統一每位 $328，包含大扇貝、活鮑魚、海蝦等',
      en: '$328/pax, includes scallops, live abalone, prawns & more',
    },
  },
  {
    id: 'bbq-grill',
    name: { zh: 'BBQ 爐租用', en: 'BBQ Grill Rental' },
    pricePerUnit: 500,
    unit: 'item',
    maxQuantity: 2,
    description: {
      zh: '自攜食物必須租用 BBQ 爐（最多 2 個）',
      en: 'BBQ grill rental required for BYO food (max 2 units)',
    },
  },
  {
    // Helper chef — staff sent to operate the BBQ. Custom pricing:
    // $300/hour × num_chefs × booking_hours. Min booking 5 hours
    // (enforced in venue page UI) and 7 days advance notice.
    // Hidden at venues in noBBQVenues (灣仔店 / wanchai).
    id: 'bbq-helper',
    name: { zh: '代燒員', en: 'BBQ Helper Chef' },
    pricePerUnit: 300,
    // unit:'item' (not 'person') because the quantity = number of
    // chefs, not pax. Admin pages render 'person' add-ons as a
    // simple checkbox (charged against guest count); we need the
    // 1-6 stepper for chef count.
    unit: 'item',
    maxQuantity: 6,
    description: {
      zh: '每位代燒員每小時 $300；最少訂 5 小時；需提前最少 7 日預訂（灣仔店不適用）',
      en: '$300/hr per chef; min 5-hour booking; reserve ≥ 7 days ahead (not available at Wan Chai)',
    },
  },
  {
    // Self-pick catering — customer fills its own modal-driven picker
    // (CateringPickerModal). pricePerUnit is a token; the real total
    // is derived from options.tierId + options.dishCodes
    // + options.deliveryZoneId + cutlery flags by the calc branch
    // below. Needs ≥ 2 days advance per the menu image footer.
    id: 'catering',
    name: { zh: '美食到會服務', en: 'Catering Service' },
    pricePerUnit: 0,
    unit: 'item',
    maxQuantity: 1,
    description: {
      zh: '60+ 款菜式自選；按人數 tier 計價；需提前最少 2 日預訂',
      en: '60+ dishes to pick; tier-based pricing by group size; reserve ≥ 2 days ahead',
    },
  },
  {
    id: 'hotpot-standard',
    name: { zh: '火鍋標準套餐', en: 'Hotpot Standard Package' },
    pricePerUnit: 168,
    unit: 'person',
    description: {
      zh: '每位 $168，包含肉類、丸類及蔬菜，須揀湯底（須最少三日前預訂）',
      en: '$168/pax, includes meat, balls & vegetables; soup base required (min. 3 days advance booking)',
    },
  },
  {
    id: 'hotpot-seafood',
    name: { zh: '海鮮火鍋套餐', en: 'Seafood Hotpot Package' },
    pricePerUnit: 348,
    unit: 'person',
    description: {
      zh: '每位 $348，包含海鮮、肉類、丸類及蔬菜，須揀湯底（須最少三日前預訂）',
      en: '$348/pax, includes seafood, meat, balls & vegetables; soup base required (min. 3 days advance booking)',
    },
  },
  {
    id: 'hotpot-extra-soup',
    name: { zh: '加購額外湯底', en: 'Extra Soup Base' },
    pricePerUnit: HOTPOT_EXTRA_SOUP_PRICE,
    unit: 'item',
    maxQuantity: 1,
    description: {
      zh: `計價人數 ${HOTPOT_TWO_SOUP_MIN_EQUIV} 位以下（小童計 ½）只包一個湯底，如需加購湯底，每個 +$${HOTPOT_EXTRA_SOUP_PRICE}（${HOTPOT_TWO_SOUP_MIN_EQUIV} 位或以上已包兩個湯底）`,
      en: `Under ${HOTPOT_TWO_SOUP_MIN_EQUIV} charged guests (kids count ½): one soup base; each extra soup base is +$${HOTPOT_EXTRA_SOUP_PRICE} (${HOTPOT_TWO_SOUP_MIN_EQUIV}+ already include two)`,
    },
  },
  {
    // Early setup access — customer gets the venue N hours before their
    // booked start for decoration/setup. Per-hour price varies by venue
    // (earlySetupPriceByVenue); quantity = number of hours. The setup
    // window is locked on the calendar via a 'setup' blocked_slot, and
    // conflicts with the previous booking's cleaning buffer are rejected.
    id: 'early-setup',
    name: { zh: '提早入場佈置', en: 'Early Setup Access' },
    pricePerUnit: 500, // token — real price from earlySetupPriceByVenue
    unit: 'item',
    maxQuantity: 3,
    description: {
      zh: '每小時收費：灣仔 $500／尖沙咀 $800／銅鑼灣 $1,000／上環 Room A $800／Room B $1,200／全場 $2,000。佈置時段會鎖定喺你預訂時間之前',
      en: 'Per hour: Wan Chai $500 / TST $800 / CWB $1,000 / SW Room A $800 / Room B $1,200 / Full Floor $2,000. The setup window is reserved before your booked start time',
    },
  },
  {
    id: 'drinks',
    name: { zh: '無酒精飲品任飲', en: 'Unlimited Non-Alcoholic Drinks' },
    pricePerUnit: 25,
    unit: 'person',
    description: {
      zh: '飲品由供應商隨機供應，不能指定飲品，一般均為罐裝汽水及紙包飲品',
      en: 'Drinks are randomly supplied by our vendor (no specific selection) — typically canned soft drinks and packaged beverages',
    },
  },
  {
    // Shisha is a tiered package — pricePerUnit here is the base for the
    // first head; the actual price uses calcShishaPrice() below to handle
    // the 1-head / 2-head / extra-head tiers + optional staff setup.
    id: 'shisha',
    name: { zh: 'Shisha 水煙套餐', en: 'Shisha Package' },
    pricePerUnit: 390,
    unit: 'item',
    maxQuantity: 10,
    description: {
      zh: '1 支水煙 + 1 個煙頭 $390 / 2 支 + 2 頭 $750 / 額外每個煙頭 +$250；自助形式（食完一個頭可以換新嘅）；最多 2 支水煙；需活動 2 日前預訂',
      en: '1 pipe + 1 head $390 / 2 pipes + 2 heads $750 / +$250 each extra head (DIY swap); max 2 pipes per venue; order ≥ 2 days ahead',
    },
    variants: [
      { id: 'A', category: 'fruity-minty', name: { zh: 'A · 芒果菠蘿檸檬綠茶',     en: 'A · Mango Pineapple Lemon Green Tea' } },
      { id: 'B', category: 'fruity-minty', name: { zh: 'B · 蜜桃伯爵茶',           en: 'B · Peach Earl Grey' } },
      { id: 'C', category: 'fruity-minty', name: { zh: 'C · 提子茉莉青瓜',         en: 'C · Grape Jasmine Cucumber' } },
      { id: 'D', category: 'creamy',       name: { zh: 'D · 士多啤梨窩夫',         en: 'D · Strawberry Waffle' } },
      { id: 'E', category: 'creamy',       name: { zh: 'E · 蜜瓜牛奶',             en: 'E · Melon Milk' } },
      { id: 'F', category: 'floral',       name: { zh: 'F · 茉莉雞蛋花青檸',       en: 'F · Jasmine Frangipani Lemon Lime' } },
      { id: 'G', category: 'woody',        name: { zh: 'G · 檀香伯爵蜜桃針葉',     en: 'G · Sandalwood Earl Grey Peach Needle' } },
      { id: 'H', category: 'woody',        name: { zh: 'H · 檀香綠茶蘋果',         en: 'H · Sandalwood Green Tea Apple' } },
    ],
  },
];

// ── custom add-ons (附加服務管理 → 新增附加服務; lib/addOnConfig) ──
// Staff-created add-ons have no entry above. They are sold per person,
// per item or flat at the price set beside them, and carry a finance
// column + supplier flag. Everything that lists add-ons uses allAddOns()
// / findAddOn() so a new one appears in every form without a code change.

/** The custom add-ons in the active settings, as catalog entries. */
export function customAddOnDefinitions(config: AddOnConfig = getAddOnConfig()): AddOn[] {
  return customAddOnSettings(config).map(({ id, setting, custom }) => ({
    id,
    name: custom.name,
    description: custom.description,
    pricePerUnit: typeof setting.price === 'number' ? setting.price : 0,
    unit: custom.unit,
    maxQuantity: custom.unit === 'item' ? (custom.maxQuantity ?? 20) : 1,
  }));
}

/** Every add-on there is: the coded catalog plus the custom ones. */
export function allAddOns(config: AddOnConfig = getAddOnConfig()): AddOn[] {
  return [...addOns, ...customAddOnDefinitions(config)];
}

/** One add-on by id, coded or custom. */
export function findAddOn(id: string, config: AddOnConfig = getAddOnConfig()): AddOn | undefined {
  return addOns.find((a) => a.id === id)
    ?? (isCustomAddOnId(id) ? customAddOnDefinitions(config).find((a) => a.id === id) : undefined);
}

/** A custom add-on's settings (unit, finance column, supplier flag). */
export function customAddOnSetting(id: string, config: AddOnConfig = getAddOnConfig()): CustomAddOnSetting | undefined {
  return isCustomAddOnId(id) ? config[id]?.custom : undefined;
}

/** How a custom add-on entry is sold: the current setting, else what was
 *  stamped on the entry when it was priced (the add-on may be gone). */
export function customAddOnUnit(entry: { id: string; options?: AddOnOptions }): CustomAddOnUnit {
  return customAddOnSetting(entry.id)?.unit ?? entry.options?.customUnit ?? 'item';
}

/** What a custom add-on entry costs: its unit price (the one it was sold
 *  at, else today's) × charged guests / quantity, or flat. */
export function customAddOnEntryCost(
  entry: { id: string; quantity: number; options?: AddOnOptions },
  adultEquiv: number,
  venue?: PriceVenue | null,
): number {
  const price = addOnEntryUnitPrice(entry, venue);
  const unit = customAddOnUnit(entry);
  if (unit === 'person') return Math.round(price * Math.max(0, adultEquiv));
  if (unit === 'item') return price * Math.max(0, entry.quantity || 0);
  return price;
}

/** Shisha pricing.
 *  - 1 pipe + 1 head = $390 (single base)
 *  - 2 pipes + 2 heads = $750 (double base)
 *  - Each extra head beyond `pipes` = +$250 (for mid-session swap)
 *  - Optional staff setup = +$180 flat */
export function calcShishaPrice(
  pipes: number,
  heads: number,
  staffSetup = false,
  config: AddOnConfig = getAddOnConfig(),
): number {
  if (pipes <= 0 || heads <= 0) return 0;
  const price = shishaPrices(config);
  const validPipes = Math.min(2, Math.max(1, Math.floor(pipes)));
  const validHeads = Math.max(validPipes, Math.floor(heads));
  const base = validPipes === 1 ? price.onePipe : price.twoPipes;
  const extra = (validHeads - validPipes) * price.extraHead;
  return base + extra + (staffSetup ? price.staffSetup : 0);
}

/** Shisha prices in force: staff settings over the built-in ones. */
export function shishaPrices(config: AddOnConfig = getAddOnConfig()): {
  onePipe: number; twoPipes: number; extraHead: number; staffSetup: number;
} {
  const s = config.shisha?.shishaPrices;
  return {
    onePipe: s?.onePipe ?? 390,
    twoPipes: s?.twoPipes ?? 750,
    extraHead: s?.extraHead ?? 250,
    staffSetup: s?.staffSetup ?? SHISHA_STAFF_SETUP_FEE,
  };
}

/** The shisha line under its name on the booking form, with today's prices. */
export function shishaDescription(locale: 'zh' | 'en'): string {
  const p = shishaPrices();
  return locale === 'zh'
    ? `1 支水煙 + 1 個煙頭 $${p.onePipe} / 2 支 + 2 頭 $${p.twoPipes} / 額外每個煙頭 +$${p.extraHead}；自助形式（食完一個頭可以換新嘅）；最多 2 支水煙；需活動 2 日前預訂`
    : `1 pipe + 1 head $${p.onePipe} / 2 pipes + 2 heads $${p.twoPipes} / +$${p.extraHead} each extra head (DIY swap); max 2 pipes per venue; order ≥ 2 days ahead`;
}

type ShishaFlavor = { id: string; name: { zh: string; en: string }; hidden?: boolean };

/** Every shisha flavour staff keep, hidden ones included. */
function shishaFlavorsAll(config: AddOnConfig = getAddOnConfig()): ShishaFlavor[] {
  const custom = config.shisha?.flavors;
  if (custom && custom.length > 0) {
    return custom.map((f) => ({ id: f.id, name: { zh: f.zh, en: f.en }, ...(f.hidden ? { hidden: true } : {}) }));
  }
  return (addOns.find((a) => a.id === 'shisha')?.variants || []).map((v) => ({ id: v.id, name: v.name }));
}

/** Flavours offered now, plus any in `keep` (what a booking already
 *  holds) so an old pick stays selectable while editing that booking. */
export function shishaFlavors(keep: readonly string[] = [], config: AddOnConfig = getAddOnConfig()): ShishaFlavor[] {
  return shishaFlavorsAll(config).filter((f) => !f.hidden || keep.includes(f.id));
}

/** Max simultaneous pipes per venue. Currently uniform across venues. */
export const SHISHA_MAX_PIPES = 2;

export const SHISHA_STAFF_SETUP_FEE = 180;

// Concise staff-facing add-on labels, used for supplier ordering, the master
// calendar popup, admin booking lists, and Google Calendar event descriptions.
// These strip the consumer-facing parenthetical detail from name.en so staff
// can scan and order quickly. Falls back to the id if not mapped.
const STAFF_ADDON_LABELS: Record<string, { zh: string; en: string }> = {
  'bbq-standard':     { zh: 'BBQ 標準套餐',   en: 'BBQ Standard Package' },
  // "Premium" told the cleaner / helper nothing — say what has to be
  // ordered and handled: seafood (Heidi 2026-11-13).
  'bbq-premium':      { zh: 'BBQ 豪華海鮮套餐', en: 'BBQ Seafood Package' },
  'bbq-grill':        { zh: 'BBQ 爐租用',      en: 'BBQ Grill Rental' },
  'hotpot-standard':  { zh: '火鍋標準套餐',   en: 'Standard Hotpot Package' },
  'hotpot-seafood':   { zh: '海鮮火鍋套餐',   en: 'Seafood Hotpot Package' },
  'hotpot-extra-soup':{ zh: '額外湯底',        en: 'Extra Soup Base' },
  'drinks':           { zh: '無酒精飲品任飲', en: 'Drinks Package' },
  'shisha':           { zh: 'Shisha 水煙',     en: 'Shisha Package' },
};

export function getAddOnLabel(id: string, locale: 'zh' | 'en' = 'en'): string {
  return STAFF_ADDON_LABELS[id]?.[locale] || findAddOn(id)?.name[locale] || id;
}

/** Resolve a Shisha flavor variant id → its display label. */
export function getShishaFlavorLabel(variantId: string, locale: 'zh' | 'en' = 'en'): string {
  // Staff list first (hidden flavours included), then the built-in one —
  // a flavour removed later still reads properly on an old booking.
  const v = shishaFlavorsAll().find((x) => x.id === variantId)
    ?? addOns.find((a) => a.id === 'shisha')?.variants?.find((x) => x.id === variantId);
  return v?.name[locale] || variantId;
}

/** Format a booking's addOns as a comma-separated staff-facing string,
 *  e.g. "BBQ Standard Package ×4, Drinks Package ×4". For Shisha, also
 *  surface pipe count + flavor breakdown + setup option:
 *  "Shisha 水煙 (2支/3頭: A·芒果菠蘿×2, C·提子×1, +人手setup)". */
// ── 附加服務管理: prices, availability and menus staff can change ──
// (settings in lib/addOnConfig; empty settings = the catalog as coded)

type PriceVenue = Pick<Venue, 'id'> & Partial<Pick<Venue, 'bbqStandardPrice' | 'earlySetupPricePerHour' | 'bbqAvailable' | 'drinksIncluded'>>;

/** The unit price coded for an add-on, before any staff setting. */
export function builtInAddOnPrice(id: string, venue?: PriceVenue | null): number {
  if (id === 'bbq-standard') return venue?.bbqStandardPrice ?? bbqStandardPriceByVenue[venue?.id || ''] ?? 158;
  if (id === 'early-setup') return venue?.earlySetupPricePerHour ?? earlySetupPriceByVenue[venue?.id || ''] ?? 500;
  if (id === 'hotpot-extra-soup') return HOTPOT_EXTRA_SOUP_PRICE;
  return addOns.find((a) => a.id === id)?.pricePerUnit ?? 0;
}

/** Today's unit price of an add-on at a venue (per person / item / hour):
 *  the staff setting when there is one, else the built-in price. */
export function addOnUnitPrice(id: string, venue?: PriceVenue | null, config: AddOnConfig = getAddOnConfig()): number {
  return configuredAddOnPrice(id, venue?.id, config) ?? builtInAddOnPrice(id, venue);
}

/** The unit price to charge for an add-on ENTRY: the price stamped on it
 *  when it was sold, else today's. A booking made at $158 stays at $158
 *  after staff raise the price. */
export function addOnEntryUnitPrice(
  entry: { id: string; options?: AddOnOptions } | undefined,
  venue?: PriceVenue | null,
): number {
  const stamped = entry?.options?.unitPrice;
  if (typeof stamped === 'number' && Number.isFinite(stamped) && stamped >= 0) return stamped;
  return addOnUnitPrice(entry?.id || '', venue);
}

/** Stamp today's unit price on entries that carry none (see
 *  AddOnOptions.unitPrice). `keepFrom` is the booking's stored add-ons:
 *  an entry rebuilt by a form keeps the price it already had. */
export function stampAddOnPrices<T extends { id: string; quantity: number; options?: AddOnOptions }>(
  entries: readonly T[],
  venue: PriceVenue | null | undefined,
  keepFrom?: readonly { id: string; quantity?: number; options?: AddOnOptions }[] | null,
  /** The booking's date (YYYY-MM-DD) — decides the 到會 按送貨日期折扣. */
  bookingDate?: string | null,
): T[] {
  return keepSoldTotals(entries, keepFrom, bookingDate).map((entry) => {
    // 到會 / 水煙: sold as a total for the selection (see keepSoldTotals).
    if (entry.id === 'catering' || entry.id === 'shisha') {
      if (typeof entry.options?.soldTotal === 'number') return entry;
      return { ...entry, options: stampSoldTotal(entry, getAddOnConfig(), bookingDate) };
    }
    if (isCustomAddOnId(entry.id)) {
      // Custom add-on: the price as for a built-in one, plus the name /
      // unit / finance column it is sold with — the add-on may later be
      // renamed or deleted in 附加服務管理 and the booking must still read.
      const def = customAddOnSetting(entry.id);
      const kept = keepFrom?.find((a) => a.id === entry.id)?.options;
      const options: AddOnOptions = { ...(entry.options || {}) };
      if (typeof options.unitPrice !== 'number') {
        options.unitPrice = typeof kept?.unitPrice === 'number' ? kept.unitPrice : addOnUnitPrice(entry.id, venue);
      }
      if (def) {
        options.customName = def.name.zh;
        options.customUnit = def.unit;
        options.customCategory = def.category;
      } else {
        if (!options.customName && kept?.customName) options.customName = kept.customName;
        if (!options.customUnit && kept?.customUnit) options.customUnit = kept.customUnit;
        if (!options.customCategory && kept?.customCategory) options.customCategory = kept.customCategory;
      }
      return { ...entry, options };
    }
    if (!(PRICE_EDITABLE_ADDON_IDS as readonly string[]).includes(entry.id)) return entry;
    if (typeof entry.options?.unitPrice === 'number') return entry;
    const kept = keepFrom?.find((a) => a.id === entry.id)?.options?.unitPrice;
    const unitPrice = typeof kept === 'number' ? kept : addOnUnitPrice(entry.id, venue);
    return { ...entry, options: { ...(entry.options || {}), unitPrice } };
  });
}

/** What identifies a 到會 / 水煙 selection for pricing — two entries with
 *  the same key cost the same. */
function addOnSelectionKey(entry: { id: string; quantity?: number; options?: AddOnOptions }): string {
  const o = entry.options || {};
  if (entry.id === 'catering') {
    return JSON.stringify([
      o.tierId || '', [...(o.dishCodes || [])].sort(), o.deliveryZoneId || '', !!o.doorstepDelivery,
      !!o.noCutlery, o.extraCutlerySets || 0, o.extraFoodTongs || 0,
    ]);
  }
  return JSON.stringify([entry.quantity || 0, o.pipes ?? null, !!o.staffSetup]);
}

/** Today's total for a 到會 / 水煙 entry's selection. For 到會 the tier
 *  price is the one for `bookingDate` (按送貨日期折扣). */
export function addOnSelectionTotal(
  entry: { id: string; quantity: number; options?: AddOnOptions },
  config: AddOnConfig = getAddOnConfig(),
  bookingDate?: string | null,
): number {
  if (entry.id === 'catering') return calcCateringTotal(entry.options || {}, config, bookingDate);
  const heads = entry.quantity;
  const pipes = Math.min(SHISHA_MAX_PIPES, Math.max(1, entry.options?.pipes ?? Math.min(2, heads)));
  return calcShishaPrice(pipes, heads, !!entry.options?.staffSetup, config);
}

/** The options of a 到會 / 水煙 entry with today's total stamped on it —
 *  and, for 到會, the pct of the tier price that total used for the
 *  booking's date, so finance can tell a 75折 order from a full-price
 *  one (AddOnOptions.cateringDiscountPct). */
export function stampSoldTotal(
  entry: { id: string; quantity: number; options?: AddOnOptions },
  config: AddOnConfig = getAddOnConfig(),
  bookingDate?: string | null,
): AddOnOptions {
  const options: AddOnOptions = { ...(entry.options || {}), soldTotal: addOnSelectionTotal(entry, config, bookingDate) };
  if (entry.id === 'catering') options.cateringDiscountPct = cateringDiscountPctOn(bookingDate, config);
  return options;
}

/** What a 到會 / 水煙 entry costs: the total it was sold at, else today's
 *  (for 到會, today's price for `bookingDate`). */
export function addOnEntryTotal(entry: { id: string; quantity: number; options?: AddOnOptions }, bookingDate?: string | null): number {
  const sold = entry.options?.soldTotal;
  return typeof sold === 'number' && Number.isFinite(sold) && sold >= 0 ? sold : addOnSelectionTotal(entry, getAddOnConfig(), bookingDate);
}

/**
 * Carry `soldTotal` (AddOnOptions) across an edit: a 到會 / 水煙 entry
 * keeps the total stored on the booking only while its selection is the
 * same; a changed selection loses it and is priced at today's prices.
 * Whatever soldTotal the incoming entry carries is never trusted.
 *
 * 到會 is also priced by delivery date (按送貨日期折扣): a stored total
 * stamped with a `cateringDiscountPct` stays only while `bookingDate`
 * still carries that pct — move the booking from a 75折 day to a
 * full-price one and the supplier charges full price, so the booking is
 * re-priced. A total stamped before this existed (no pct) is kept as is.
 */
export function keepSoldTotals<T extends { id: string; quantity: number; options?: AddOnOptions }>(
  entries: readonly T[],
  keepFrom?: readonly { id: string; quantity?: number; options?: AddOnOptions }[] | null,
  bookingDate?: string | null,
): T[] {
  return entries.map((entry) => {
    if (entry.id !== 'catering' && entry.id !== 'shisha') return entry;
    const stored = keepFrom?.find((a) => a.id === entry.id);
    const sameSelection = !!stored && typeof stored.options?.soldTotal === 'number'
      && addOnSelectionKey(stored) === addOnSelectionKey(entry);
    const storedPct = entry.id === 'catering' ? stored?.options?.cateringDiscountPct : undefined;
    const sameDiscount = typeof storedPct !== 'number' || storedPct === cateringDiscountPctOn(bookingDate);
    const kept = sameSelection && sameDiscount ? stored?.options?.soldTotal : undefined;
    const keptPct = typeof kept === 'number' ? storedPct : undefined;
    if (kept === entry.options?.soldTotal && keptPct === entry.options?.cateringDiscountPct) return entry;
    const options = { ...(entry.options || {}) };
    if (typeof kept === 'number') options.soldTotal = kept; else delete options.soldTotal;
    if (typeof keptPct === 'number') options.cateringDiscountPct = keptPct; else delete options.cateringDiscountPct;
    return { ...entry, options };
  });
}

/** Can a CUSTOMER pick this add-on at this venue? Staff settings first
 *  (switched off / limited to listed venues), then the built-in rules:
 *  no BBQ where there is no BBQ area, no paid drinks where drinks are
 *  included. A venue list set by staff replaces the built-in rule. */
export function addOnAvailableAt(id: string, venue: PriceVenue): boolean {
  const setting = getAddOnConfig()[id];
  if (setting?.enabled === false) return false;
  if (Array.isArray(setting?.venueIds)) return setting.venueIds.includes(venue.id);
  if (id.startsWith('bbq-')) return venue.bbqAvailable ?? !noBBQVenues.includes(venue.id);
  if (id === 'drinks') return !(venue.drinksIncluded ?? freeDrinksVenues.includes(venue.id));
  return true;
}

/** The menu customers see for a package: staff-edited when set, else the
 *  built-in one. Null for add-ons without a menu. */
export function addOnMenu(id: string): { zh: string[]; en: string[]; notes: { zh: string[]; en: string[] } } | null {
  const custom = getAddOnConfig()[id]?.menu;
  if (custom && custom.zh.length > 0) {
    return {
      zh: custom.zh,
      en: custom.en.length > 0 ? custom.en : custom.zh,
      notes: { zh: custom.notesZh, en: custom.notesEn.length > 0 ? custom.notesEn : custom.notesZh },
    };
  }
  return builtInAddOnMenu(id);
}

/** The menu coded for a package, before any staff edit. */
export function builtInAddOnMenu(id: string): { zh: string[]; en: string[]; notes: { zh: string[]; en: string[] } } | null {
  const builtIn: Record<string, { zh: string[]; en: string[]; notes: { zh: string[]; en: string[] } }> = {
    'bbq-standard': bbqStandardMenu,
    'bbq-premium': bbqPremiumMenu,
    'hotpot-standard': hotpotStandardMenu,
    'hotpot-seafood': hotpotSeafoodMenu,
  };
  return builtIn[id] || null;
}

/** Per-person food packages staff can charge for only part of the group
 *  (Heidi 2026-11-13). Drinks stay whole-group: free-drinks promos and
 *  included-drinks venues are computed off the full head count. */
export const PARTIAL_PAX_ADDON_IDS = ['bbq-standard', 'bbq-premium', 'hotpot-standard', 'hotpot-seafood'] as const;

/** The partial head count on a per-person package entry (options.pax),
 *  or null when it is charged for the whole group. */
export function addOnPartialPax(
  entry: { id: string; options?: AddOnOptions } | undefined,
): number | null {
  if (!entry || !(PARTIAL_PAX_ADDON_IDS as readonly string[]).includes(entry.id)) return null;
  const pax = Number(entry.options?.pax);
  return Number.isFinite(pax) && pax > 0 ? pax : null;
}

export function formatAddOnsForStaff(
  bookingAddOns: { id: string; quantity: number; options?: AddOnOptions }[] | undefined,
  locale: 'zh' | 'en' = 'en',
): string {
  if (!bookingAddOns || bookingAddOns.length === 0) return '';
  return bookingAddOns.map((a) => {
    // Admin-defined custom add-on. Use the stored customName directly
    // — there's no catalog entry to look up. Suffix the price so staff
    // / gcal description tells the reader what was charged for.
    if (a.id.startsWith('custom-')) {
      const name = a.options?.customName?.trim() || (locale === 'zh' ? '自訂項目' : 'Custom item');
      const price = a.options?.customPrice ?? 0;
      if (price > 0) return `${name} ($${price.toLocaleString()})`;
      return locale === 'zh' ? `${name}（免費）` : `${name} (FREE)`;
    }
    // 附加服務管理 custom add-on: current name, else the one stamped on it.
    if (isCustomAddOnId(a.id)) {
      const name = findAddOn(a.id)?.name[locale] || a.options?.customName || a.id;
      const unit = customAddOnUnit(a);
      return unit === 'item' ? `${name} ×${a.quantity}` : name;
    }
    if (a.id !== 'shisha') {
      // Per-head packages (BBQ / hotpot / drinks) charge against the
      // booking's full guest count — the stored quantity is just a
      // presence flag, so rendering "×1" was misleading. Look up the
      // catalog entry (module-level `addOns`, shadowed by the
      // parameter — hence the alias) to know which unit type this is.
      const cfg = addOns.find((x) => x.id === a.id);
      // Hotpot packages carry the soup-base picks the supplier order
      // needs; a package with none picked is flagged so CS follows up.
      if (isHotpotPackage(a.id)) {
        const soups = hotpotSoupSummary(a.options?.soupBases, locale);
        const tag = soups
          ? (locale === 'zh' ? `湯底：${soups}` : `Soup: ${soups}`)
          : (locale === 'zh' ? '未揀湯底' : 'soup base not chosen');
        const part = addOnPartialPax(a);
        const count = part ? (locale === 'zh' ? `${part}位，` : `${part} pax, `) : '';
        return `${getAddOnLabel(a.id, locale)} (${count}${tag})`;
      }
      if (cfg?.unit === 'person') {
        // Only part of the group — the cleaner and the supplier need the number.
        const part = addOnPartialPax(a);
        return part
          ? `${getAddOnLabel(a.id, locale)} ×${part}${locale === 'zh' ? '位' : ' pax'}`
          : getAddOnLabel(a.id, locale);
      }
      return `${getAddOnLabel(a.id, locale)} ×${a.quantity}`;
    }
    // Shisha: pipes/heads + flavor breakdown + setup flag.
    const heads = a.quantity;
    const pipes = a.options?.pipes ?? Math.min(2, heads);
    const headerZh = `${pipes}支/${heads}頭`;
    const headerEn = `${pipes} pipe${pipes > 1 ? 's' : ''} / ${heads} head${heads > 1 ? 's' : ''}`;
    const counts: Record<string, number> = {};
    for (const f of a.options?.flavors || []) counts[f] = (counts[f] || 0) + 1;
    const flavorParts = Object.entries(counts)
      .map(([id, n]) => `${getShishaFlavorLabel(id, locale)}${n > 1 ? `×${n}` : ''}`);
    const setupTag = a.options?.staffSetup
      ? (locale === 'zh' ? '+人手setup' : '+staff setup')
      : '';
    const detail = [locale === 'zh' ? headerZh : headerEn, ...flavorParts, setupTag]
      .filter(Boolean)
      .join(', ');
    return `${getAddOnLabel(a.id, locale)} (${detail})`;
  }).join(', ');
}

// Early setup access (提早入場佈置) — per-hour price by venue.
export const earlySetupPriceByVenue: Record<string, number> = {
  wanchai: 500,
  tst: 800,
  cwb: 1000,
  'sw-a': 800,
  'sw-b': 1200,
  'sw-ab': 2000,
};

/** "HH:MM" minus N hours (clamped at 00:00). Used to derive the early
 *  setup window start from the booking startTime. */
export function subtractHours(time: string, hoursBack: number): string {
  const [h, m] = time.split(':').map(Number);
  const total = Math.max(0, h * 60 + (m || 0) - Math.round(hoursBack * 60));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

// BBQ Standard package prices differ by venue
export const bbqStandardPriceByVenue: Record<string, number> = {
  cwb: 158,
  'sw-a': 158,
  'sw-b': 158,
  'sw-ab': 158,
  tst: 138,
  // wanchai: no BBQ available
};

// BBQ Standard menu items
export const bbqStandardMenu = {
  zh: [
    '香茅豬扒', '五花肉叉燒', '香草蜜糖金沙骨', '黑椒西冷牛扒',
    '韓式牛柳條', 'BBQ 雞中翼', '奧爾良雞中翼', 'BBQ 雞扒',
    '蜜汁雞扒', '咖喱魷焦', '雜丸', '香腸', '土匪雞中翼',
  ],
  en: [
    'Lemongrass Pork Chop', 'Char Siu Pork Belly', 'Honey Herb Ribs', 'Black Pepper Sirloin',
    'Korean Beef Strips', 'BBQ Chicken Wings', 'Orleans Chicken Wings', 'BBQ Chicken Steak',
    'Honey Chicken Steak', 'Curry Squid', 'Assorted Balls', 'Sausages', 'Bandit Chicken Wings',
  ],
  notes: {
    zh: [
      '食物有機會因應供應商貨源而有所調整及更改',
      '餐單不包括提供蔬菜、菇類、番薯、麵包、棉花糖',
      '食物份量按預訂人數提供',
      '食物均由合作供應商提供，本公司幫客人代訂',
      '選購 BBQ 套餐免收租爐費',
    ],
    en: [
      'Menu items may be adjusted based on supplier availability',
      'Menu does not include vegetables, mushrooms, sweet potatoes, bread or marshmallows',
      'Food portions are based on the number of guests booked',
      'All food is provided by our partner suppliers and ordered on your behalf',
      'BBQ grill rental fee is waived when ordering a BBQ package',
    ],
  },
};

// BBQ Premium menu items
export const bbqPremiumMenu = {
  zh: [
    '香茅豬扒', '五花肉叉燒', '香草蜜糖金沙骨', '黑椒西冷牛扒',
    '韓式牛柳條', 'BBQ 雞中翼', '土匪雞中翼', '奧爾良雞中翼',
    'BBQ 雞扒', '蜜汁雞扒', '咖喱魷魚', '雜丸', '香腸',
    '大扇貝（每人1隻）', '活鮑魚（每人2隻）', '新鮮海蝦',
    '青口', '蟶子（每人1隻）', '金菇蔬菜包',
  ],
  en: [
    'Lemongrass Pork Chop', 'Char Siu Pork Belly', 'Honey Herb Ribs', 'Black Pepper Sirloin',
    'Korean Beef Strips', 'BBQ Chicken Wings', 'Bandit Chicken Wings', 'Orleans Chicken Wings',
    'BBQ Chicken Steak', 'Honey Chicken Steak', 'Curry Squid', 'Assorted Balls', 'Sausages',
    'Scallop (1 per person)', 'Live Abalone (2 per person)', 'Fresh Prawns',
    'Mussels', 'Razor Clam (1 per person)', 'Enoki Mushroom & Veggie Wrap',
  ],
  notes: {
    zh: [
      '食物有機會因應供應商貨源而有所調整及更改',
      '餐單不包括提供蔬菜、菇類、番薯、麵包、棉花糖',
      '食物份量按預訂人數提供',
      '食物均由合作供應商提供，本公司幫客人代訂',
      '選購 BBQ 套餐免收租爐費',
    ],
    en: [
      'Menu items may be adjusted based on supplier availability',
      'Menu does not include vegetables, mushrooms, sweet potatoes, bread or marshmallows',
      'Food portions are based on the number of guests booked',
      'All food is provided by our partner suppliers and ordered on your behalf',
      'BBQ grill rental fee is waived when ordering a BBQ package',
    ],
  },
};

// Venues that do NOT offer BBQ
export const noBBQVenues = ['wanchai'];

// Venues that include free non-alcoholic drinks — built-in fallback only;
// 分店管理's `drinksIncluded` is the source (venueDrinksIncluded).
export const freeDrinksVenues = ['tst'];

/** Whether the venue bundles unlimited soft drinks: the 分店管理 setting
 *  when the venue carries one, else the built-in list. Every consumer
 *  (promo drinks cost, receipts, forms) must use this rather than the
 *  list, so a branch set up in 分店管理 behaves as configured
 *  (site review 2026-11-13, phase 2). */
export function venueDrinksIncluded(venue: { id?: string; drinksIncluded?: boolean } | null | undefined, venueId?: string): boolean {
  if (venue && typeof venue.drinksIncluded === 'boolean') return venue.drinksIncluded;
  return freeDrinksVenues.includes(venue?.id ?? venueId ?? '');
}

/** 提早入場佈置 price per hour: the venue's own setting, else the built-in
 *  map, else $500. */
export function earlySetupPricePerHour(venue: { id?: string; earlySetupPricePerHour?: number } | null | undefined, venueId?: string): number {
  if (venue && typeof venue.earlySetupPricePerHour === 'number' && venue.earlySetupPricePerHour >= 0) return venue.earlySetupPricePerHour;
  return earlySetupPriceByVenue[venue?.id ?? venueId ?? ''] ?? 500;
}

// Hotpot packages can be ordered at EVERY venue (Heidi 2026-11-10 — the
// old `hotpotVenues` list hid them everywhere except 銅鑼灣 / 上環 Room B /
// 上環全層). Soup-base options and the 15-guest rule live in lib/hotpot.ts.

// Hotpot Standard menu
export const hotpotStandardMenu = {
  zh: [
    '牛肩胛火鍋片', '牛頸脊火鍋片', '去皮豬腩火鍋片',
    '全殼藍青口', '蟹棒', '芝士腸',
    '花枝丸/牛筋丸/豬肉丸/炸魚旦/香菇丸',
    '娃娃菜', '油麥菜', '粟米', '金菇',
    '白蘿蔔', '素生根', '響鈴', '稻庭烏冬',
  ],
  en: [
    'Beef Chuck Slices', 'Beef Neck Slices', 'Skinless Pork Belly Slices',
    'Blue Mussels (Whole Shell)', 'Crab Sticks', 'Cheese Sausage',
    'Assorted Balls (Cuttlefish/Beef Tendon/Pork/Fish/Mushroom)',
    'Baby Cabbage', 'Romaine Lettuce', 'Corn', 'Enoki Mushroom',
    'White Radish', 'Bean Curd Sticks', 'Fried Tofu Skin', 'Inaniwa Udon',
  ],
  notes: {
    zh: [
      '所有食物由合作之食物供應商提供，本公司只負責代訂',
      '食物份量由供應商按人數安排及提供',
      '部分食材為當日新鮮選購，或會因應市場供應問題更換食材，但其價值不會低於原先食材',
      '須最少三日前預訂',
    ],
    en: [
      'All food is provided by our partner suppliers and ordered on your behalf',
      'Food portions are arranged by the supplier based on guest count',
      'Some ingredients are freshly sourced daily and may be substituted due to availability, but value will not be lower',
      'Must be ordered at least 3 days in advance',
    ],
  },
};

// Hotpot Seafood menu (includes everything in standard + seafood)
export const hotpotSeafoodMenu = {
  zh: [
    '牛肩胛火鍋片', '牛頸脊火鍋片', '去皮豬腩火鍋片',
    '全殼藍青口', '蟹棒', '芝士腸',
    '花枝丸/牛筋丸/豬肉丸/炸魚旦/香菇丸',
    '娃娃菜', '油麥菜', '粟米', '金菇',
    '白蘿蔔', '素生根', '響鈴', '稻庭烏冬',
    '扇貝（每人1隻）', '九節蝦', '蟶子皇（每人1隻）',
    '大花甲', '鮑魚（每人1隻）', '脆肉鯇',
  ],
  en: [
    'Beef Chuck Slices', 'Beef Neck Slices', 'Skinless Pork Belly Slices',
    'Blue Mussels (Whole Shell)', 'Crab Sticks', 'Cheese Sausage',
    'Assorted Balls (Cuttlefish/Beef Tendon/Pork/Fish/Mushroom)',
    'Baby Cabbage', 'Romaine Lettuce', 'Corn', 'Enoki Mushroom',
    'White Radish', 'Bean Curd Sticks', 'Fried Tofu Skin', 'Inaniwa Udon',
    'Scallop (1 per person)', 'Tiger Prawns', 'Razor Clam (1 per person)',
    'Clams', 'Abalone (1 per person)', 'Crispy Grass Carp',
  ],
  notes: {
    zh: [
      '所有食物由合作之食物供應商提供，本公司只負責代訂',
      '食物份量由供應商按人數安排及提供',
      '部分食材為當日新鮮選購，或會因應市場供應問題更換食材，但其價值不會低於原先食材',
      '須最少三日前預訂',
    ],
    en: [
      'All food is provided by our partner suppliers and ordered on your behalf',
      'Food portions are arranged by the supplier based on guest count',
      'Some ingredients are freshly sourced daily and may be substituted due to availability, but value will not be lower',
      'Must be ordered at least 3 days in advance',
    ],
  },
};

/** " · 湯底：蕃茄湯、麻辣湯" for a hotpot package's breakdown line —
 *  empty until a soup base is picked. */
function soupSuffix(entry: { options?: AddOnOptions }, locale: 'zh' | 'en'): string {
  const soups = hotpotSoupSummary(entry.options?.soupBases, locale);
  if (!soups) return '';
  return locale === 'zh' ? ` · 湯底：${soups}` : ` · Soup: ${soups}`;
}

export interface PricingCalculation {
  baseCharge: number;
  addOnTotal: number;
  /** rental + add-ons (excluding security deposit). */
  subtotal: number;
  /** Refundable security deposit (按金) — returned ≤24h after event,
   *  tiered: ≤$4k → $1000, ≤$10k → $2000, >$10k → $4000. */
  securityDeposit: number;
  /** subtotal + securityDeposit — the total amount the customer owes. */
  grandTotal: number;
  /** Amount payable upfront to confirm:
   *   - grandTotal ≤ HK$10,000 → grandTotal (full payment)
   *   - grandTotal >  HK$10,000 → grandTotal × 0.5 (deposit only,
   *     remaining 50 % due 2 days before the event) */
  deposit: number;
  /** True when grandTotal exceeds the installment threshold. */
  canInstallment: boolean;
  breakdown: { label: { zh: string; en: string }; amount: number }[];
}

/** Compute the adult-equivalent guest count: each child counts as 0.5.
 *  Used for both minimum-charge enforcement and per-head pricing
 *  (venue rental, BBQ, hotpot, drinks). Children pay half on these. */
export function adultEquivalent(adults: number, children: number): number {
  return adults + 0.5 * Math.max(0, children);
}

/** 特別日子附加費 override as stored on a booking / draft. `{ perHead }`
 *  is the CS-agreed PER-HEAD rate (Heidi 2026-11-30); a bare number is
 *  the legacy TOTAL override older bookings carry. */
export type PeakSurchargeOverride = number | { perHead: number } | null | undefined;

/** The override to hand calculatePricing for a booking or draft: the
 *  per-head rate when one was set, else the legacy total, else null
 *  (follow the rule). Accepts undefined so `peakSurchargeOverrideOf(b)`
 *  is safe before the record loads. */
export function peakSurchargeOverrideOf(
  b: PeakLockBooking | null | undefined,
): PeakSurchargeOverride {
  if (!b) return null;
  if (typeof b.peakSurchargePerHeadOverride === 'number') return { perHead: Math.max(0, b.peakSurchargePerHeadOverride) };
  if (typeof b.peakSurchargeOverride === 'number') return b.peakSurchargeOverride;
  // The rate stamped when the booking was made (Heidi 2026-12-12): a later
  // change to that date's 特別日子 setting is for NEW bookings only.
  if (typeof b.peakSurchargePerHeadApplied === 'number') return { perHead: Math.max(0, b.peakSurchargePerHeadApplied) };
  return null;
}

/** The booking fields the 特別日子附加費 lock reads. */
export interface PeakLockBooking {
  peakSurchargePerHeadOverride?: number | null;
  peakSurchargeOverride?: number | null;
  /** $/位 特別日子附加費 in force when the booking was created. */
  peakSurchargePerHeadApplied?: number | null;
  pricing?: { baseCharge?: number } | null;
  isWeekend?: boolean;
  hours?: number;
  guestCount?: number;
  childCount?: number | null;
  packageSlug?: string | null;
  isCommercial?: boolean;
}

/**
 * The $/位 特別日子附加費 a booking made BEFORE the stamp existed was priced
 * with, read back out of its own stored rent: baseCharge = round(perHead
 * × equiv × hours) + round(S × equiv), so S = (baseCharge − rent) / equiv.
 *
 * #D8v6SymJ (2026-12-10): the 26 Dec surcharge was lowered $100 → $80 on
 * 30 Nov; adding one adult to a booking made on 26 Nov re-priced all 10.5
 * existing heads at $80, so the new adult appeared to cost $185 instead of
 * $395. null when the booking carries no rent of its own (package /
 * 商業租場), the venue tier is missing, or the figure does not come out as
 * a clean half-dollar rate (venue rate changed since) — the caller then
 * follows the rule as before.
 */
export function inferPeakSurchargePerHead(
  b: PeakLockBooking | null | undefined,
  venue: { pricing: { weekday: { perHead: number }; weekend: { perHead: number } } } | null | undefined,
): number | null {
  if (!b || !venue || b.packageSlug || b.isCommercial) return null;
  const baseCharge = b.pricing?.baseCharge;
  const hours = b.hours;
  const guests = b.guestCount;
  if (typeof baseCharge !== 'number' || typeof hours !== 'number' || typeof guests !== 'number' || hours <= 0 || guests <= 0) return null;
  const tier = b.isWeekend ? venue.pricing.weekend : venue.pricing.weekday;
  if (!tier || typeof tier.perHead !== 'number') return null;
  const children = Math.max(0, b.childCount ?? 0);
  const equiv = adultEquivalent(Math.max(0, guests - children), children);
  if (equiv <= 0) return null;
  const rent = Math.round(tier.perHead * equiv * hours);
  const diff = baseCharge - rent;
  if (diff < 0) return null;
  const perHead = diff / equiv;
  if (!Number.isFinite(perHead) || perHead > 1000) return null;
  // Accept whole or half dollars only; anything else means the stored rent
  // was not produced by this formula at this venue rate.
  if (Math.abs(perHead * 2 - Math.round(perHead * 2)) > 1e-6) return null;
  return Math.round(perHead * 2) / 2;
}

/**
 * The surcharge to hand calculatePricing when RE-PRICING an existing
 * booking (edit, pax change, admin recalc, breakdown display): the CS
 * override, else the rate stamped at creation, else the rate inferred
 * from the stored rent, else null (follow today's rule — legacy bookings
 * whose rent cannot be read back). Every re-pricing of an EXISTING booking
 * must use this, never peakSurchargeOverrideOf alone, or a later
 * 特別日子 edit silently re-prices heads the customer already paid for.
 */
export function peakSurchargeLockOf(
  b: PeakLockBooking | null | undefined,
  venue: { pricing: { weekday: { perHead: number }; weekend: { perHead: number } } } | null | undefined,
): PeakSurchargeOverride {
  const explicit = peakSurchargeOverrideOf(b);
  if (explicit !== null) return explicit;
  const inferred = inferPeakSurchargePerHead(b, venue);
  return inferred === null ? null : { perHead: inferred };
}

/** The typed rent of a 商業租場 booking, to pass as calculatePricing's
 *  `fixedRent`; undefined for every other booking (formula applies).
 *  Every re-pricing of an EXISTING booking must pass this, or an edit
 *  would replace the agreed rent with the per-head formula. */
export function fixedRentOf(
  booking: { isCommercial?: boolean; pricing?: { baseCharge?: number } } | null | undefined,
): number | undefined {
  return booking?.isCommercial ? (booking.pricing?.baseCharge || 0) : undefined;
}

export function calculatePricing(
  venue: Venue,
  isWeekend: boolean,
  hours: number,
  guests: number,
  selectedAddOns: { id: string; quantity: number; options?: AddOnOptions }[],
  /** Optional adult/child split. If omitted, the entire `guests` count
   *  is treated as adults (legacy bookings) and full price applies. */
  childCount: number = 0,
  /** 特別日子 per-head holiday surcharge (peak days). Charged once per
   *  head (adult full / child half, like all per-head pricing), NOT per
   *  hour. Folded into baseCharge so finance rent categories, deposits
   *  and commission bases all see it without special-casing. */
  peakSurchargePerHead: number = 0,
  /** CS-adjusted surcharge (admin link/direct flow — e.g. a
   *  WhatsApp-negotiated discount). `{ perHead }` = the agreed PER-HEAD
   *  rate (Heidi 2026-11-30; the total is re-derived from the headcount,
   *  adult full / child half); a bare number = legacy TOTAL override,
   *  replaced outright. null/undefined follows the rule. Build it with
   *  peakSurchargeOverrideOf(booking). */
  peakSurchargeOverride?: PeakSurchargeOverride,
  /** 商業租場使用: the rent staff typed (see fixedRentOf). When a number it
   *  IS the venue charge — no per-head formula and no peak surcharge;
   *  add-ons are priced as usual. */
  fixedRent?: number | null,
  /** The booking's date (YYYY-MM-DD). Decides the 美食到會 按送貨日期折扣
   *  for a catering entry that has no soldTotal stamped yet (a live
   *  preview); a stamped entry keeps its total regardless. */
  bookingDate?: string | null,
): PricingCalculation {
  const tier = isWeekend ? venue.pricing.weekend : venue.pricing.weekday;
  const adults = Math.max(0, guests - childCount);
  const equiv = adultEquivalent(adults, childCount);
  const hasFixedRent = typeof fixedRent === 'number';
  const overridePerHead = peakSurchargeOverride && typeof peakSurchargeOverride === 'object' && typeof peakSurchargeOverride.perHead === 'number'
    ? Math.max(0, peakSurchargeOverride.perHead)
    : null;
  const peakSurcharge = hasFixedRent ? 0
    : overridePerHead !== null
      ? Math.round(overridePerHead * equiv)
    : typeof peakSurchargeOverride === 'number'
      ? Math.max(0, Math.round(peakSurchargeOverride))
      : peakSurchargePerHead > 0 ? Math.round(peakSurchargePerHead * equiv) : 0;
  const baseCharge = hasFixedRent
    ? Math.max(0, Math.round(fixedRent as number))
    : Math.round(tier.perHead * equiv * hours) + peakSurcharge;
  const guestLabel = childCount > 0
    ? `${adults}成人 + ${childCount}小童`
    : `${guests}人`;
  const guestLabelEn = childCount > 0
    ? `${adults} adults + ${childCount} kids`
    : `${guests} pax`;
  const breakdown: { label: { zh: string; en: string }; amount: number }[] = [
    {
      label: hasFixedRent
        ? { zh: `場租（商業租場，${hours}小時）`, en: `Venue hire (commercial, ${hours}hrs)` }
        : {
            zh: `場地費 (${guestLabel} x ${hours}小時 x $${tier.perHead})`,
            en: `Venue (${guestLabelEn} x ${hours}hrs x $${tier.perHead})`,
          },
      amount: baseCharge - peakSurcharge,
    },
  ];

  let addOnTotal = 0;
  const hasBBQPackage = selectedAddOns.some(
    (a) => a.id === 'bbq-standard' || a.id === 'bbq-premium'
  );

  for (const selected of selectedAddOns) {
    // Per-person food packages: the whole group (children at half rate)
    // unless staff set the number of guests it is for (options.pax).
    const partPax = addOnPartialPax(selected);
    const heads = partPax ?? equiv;
    const headsZh = partPax ? `${partPax}位` : guestLabel;
    const headsEn = partPax ? `${partPax} pax` : guestLabelEn;
    if (selected.id === 'bbq-standard') {
      // Venue-specific price (staff setting, else the venue's own).
      const price = addOnEntryUnitPrice(selected, venue);
      const cost = Math.round(price * heads);
      addOnTotal += cost;
      breakdown.push({
        label: {
          zh: `BBQ 標準套餐 (${headsZh} x $${price})`,
          en: `BBQ Standard (${headsEn} x $${price})`,
        },
        amount: cost,
      });
      continue;
    }

    if (selected.id === 'bbq-premium') {
      const price = addOnEntryUnitPrice(selected, venue);
      const cost = Math.round(price * heads);
      addOnTotal += cost;
      breakdown.push({
        label: {
          zh: `BBQ 豪華套餐 (${headsZh} x $${price})`,
          en: `BBQ Premium (${headsEn} x $${price})`,
        },
        amount: cost,
      });
      continue;
    }

    if (selected.id === 'bbq-grill') {
      // Skip BBQ grill fee if a BBQ package is selected
      if (hasBBQPackage) continue;
      const price = addOnEntryUnitPrice(selected, venue);
      const cost = price * selected.quantity;
      addOnTotal += cost;
      breakdown.push({
        label: {
          zh: `BBQ 爐租用 (${selected.quantity}個 x $${price})`,
          en: `BBQ Grill Rental (${selected.quantity} x $${price})`,
        },
        amount: cost,
      });
      continue;
    }

    if (selected.id === 'catering') {
      // Catering total derives from options (tier + dishes + delivery
      // + cutlery). Imported lazily to keep the data file
      // dependency-direction clean.
      const opts = selected.options as {
        tierId?: string;
        dishCodes?: string[];
        deliveryZoneId?: string;
        doorstepDelivery?: boolean;
        noCutlery?: boolean;
        extraCutlerySets?: number;
        extraFoodTongs?: number;
      } | undefined;
      // The total this selection was sold at, else today's prices for
      // the booking's date.
      const cost = addOnEntryTotal(selected, bookingDate);
      if (cost > 0) {
        addOnTotal += cost;
        const tierLbl = opts?.tierId ? ` (${opts.tierId})` : '';
        // 按送貨日期折扣: the pct the total was sold with, else the date's.
        const pct = typeof selected.options?.cateringDiscountPct === 'number'
          ? selected.options.cateringDiscountPct
          : cateringDiscountPctOn(bookingDate);
        const discountLbl = pct < NO_CATERING_DISCOUNT_PCT
          ? { zh: `（${formatCateringDiscount(pct, 'zh')}）`, en: ` (${formatCateringDiscount(pct, 'en')})` }
          : { zh: '', en: '' };
        breakdown.push({
          label: {
            zh: `美食到會服務${tierLbl}${discountLbl.zh}`,
            en: `Catering Service${tierLbl}${discountLbl.en}`,
          },
          amount: cost,
        });
      }
      continue;
    }

    if (selected.id === 'bbq-helper') {
      // Helper chef = \$300/hr × num_chefs × booked_hours.
      // Min-5-hour + 7-day-advance constraints are enforced at the
      // venue-page UI layer (block submit + tell customer); pricing
      // just multiplies what came in, so an admin-issued booking
      // with shorter hours still prices correctly.
      const numChefs = selected.quantity;
      const price = addOnEntryUnitPrice(selected, venue);
      const cost = price * numChefs * hours;
      addOnTotal += cost;
      breakdown.push({
        label: {
          zh: `代燒員 (${numChefs} 位 × ${hours} 小時 × $${price})`,
          en: `BBQ Helper Chef (${numChefs} × ${hours} hr × $${price})`,
        },
        amount: cost,
      });
      continue;
    }

    if (selected.id === 'hotpot-standard') {
      const price = addOnEntryUnitPrice(selected, venue);
      const cost = Math.round(price * heads);
      addOnTotal += cost;
      breakdown.push({
        label: {
          zh: `火鍋標準套餐 (${headsZh} x $${price})${soupSuffix(selected, 'zh')}`,
          en: `Hotpot Standard (${headsEn} x $${price})${soupSuffix(selected, 'en')}`,
        },
        amount: cost,
      });
      continue;
    }

    if (selected.id === 'hotpot-seafood') {
      const price = addOnEntryUnitPrice(selected, venue);
      const cost = Math.round(price * heads);
      addOnTotal += cost;
      breakdown.push({
        label: {
          zh: `海鮮火鍋套餐 (${headsZh} x $${price})${soupSuffix(selected, 'zh')}`,
          en: `Seafood Hotpot (${headsEn} x $${price})${soupSuffix(selected, 'en')}`,
        },
        amount: cost,
      });
      continue;
    }

    if (selected.id === 'hotpot-extra-soup') {
      const price = addOnEntryUnitPrice(selected, venue);
      const cost = price * selected.quantity;
      addOnTotal += cost;
      breakdown.push({
        label: {
          zh: `加購額外湯底 (${selected.quantity}個 x $${price})`,
          en: `Extra Soup Base (${selected.quantity} x $${price})`,
        },
        amount: cost,
      });
      continue;
    }

    if (selected.id === 'early-setup') {
      // Per-hour venue-specific price; quantity = hours of early access.
      const price = addOnEntryUnitPrice(selected, venue);
      const cost = price * selected.quantity;
      addOnTotal += cost;
      breakdown.push({
        label: {
          zh: `提早入場佈置 (${selected.quantity}小時 x $${price})`,
          en: `Early Setup Access (${selected.quantity} hr x $${price})`,
        },
        amount: cost,
      });
      continue;
    }

    if (selected.id === 'drinks') {
      // Skip if venue includes free drinks (TST)
      if (venue.drinksIncluded ?? freeDrinksVenues.includes(venue.id)) continue;
      const price = addOnEntryUnitPrice(selected, venue);
      const cost = Math.round(price * equiv);
      addOnTotal += cost;
      breakdown.push({
        label: {
          zh: `無酒精飲品任飲 (${guestLabel} x $${price})`,
          en: `Unlimited Drinks (${guestLabelEn} x $${price})`,
        },
        amount: cost,
      });
      continue;
    }

    // Admin-only "custom" add-on. Id prefix `custom-` lets the booking
    // hold multiple custom items in parallel; each carries its own
    // name + flat price in `options.customName` / `options.customPrice`.
    // Customer-facing pages never render these (the catalog has no
    // `custom-…` entries), so this branch is exclusively driven by
    // admin's manual additions in the booking-link / booking-manage
    // flows.
    // 附加服務管理 custom add-on (id `x-…`): per person, per item or flat,
    // at the price it was sold at (else today's setting).
    if (isCustomAddOnId(selected.id)) {
      const def = findAddOn(selected.id);
      const stamped = selected.options?.customName || selected.id;
      const name = def?.name ?? { zh: stamped, en: stamped };
      const unit = customAddOnUnit(selected);
      const price = addOnEntryUnitPrice(selected, venue);
      const cost = customAddOnEntryCost(selected, equiv, venue);
      const detail = unit === 'person'
        ? { zh: ` (${guestLabel} x $${price})`, en: ` (${guestLabelEn} x $${price})` }
        : unit === 'item'
          ? { zh: ` (${selected.quantity} x $${price})`, en: ` (${selected.quantity} x $${price})` }
          : { zh: '', en: '' };
      addOnTotal += cost;
      breakdown.push({ label: { zh: `${name.zh}${detail.zh}`, en: `${name.en}${detail.en}` }, amount: cost });
      continue;
    }

    if (selected.id.startsWith('custom-')) {
      const customName = selected.options?.customName?.trim() || '自訂項目';
      const customPrice = Math.max(0, Math.floor(selected.options?.customPrice ?? 0));
      addOnTotal += customPrice;
      // Render the breakdown line even for free items so admin/customer
      // see CS-promised freebies on the receipt + emails. Label gets a
      // 「(免費)」 / 「(FREE)」 suffix so it reads correctly when the
      // amount is 0.
      breakdown.push({
        label: customPrice > 0
          ? { zh: customName, en: customName }
          : { zh: `${customName}（免費）`, en: `${customName} (FREE)` },
        amount: customPrice,
      });
      continue;
    }

    if (selected.id === 'shisha') {
      const heads = selected.quantity;
      // Default pipes to min(2, heads) for any legacy entry without it,
      // so old test data keeps producing a sensible total.
      const pipes = Math.min(SHISHA_MAX_PIPES, Math.max(1, selected.options?.pipes ?? Math.min(2, heads)));
      const staffSetup = !!selected.options?.staffSetup;
      // The total this selection was sold at, else today's prices.
      const cost = addOnEntryTotal(selected);
      addOnTotal += cost;
      breakdown.push({
        label: {
          zh: `Shisha 水煙 (${pipes} 支水煙 / ${heads} 個煙頭${staffSetup ? ' + 人手 setup' : ''})`,
          en: `Shisha (${pipes} pipe${pipes > 1 ? 's' : ''} / ${heads} head${heads > 1 ? 's' : ''}${staffSetup ? ' + staff setup' : ''})`,
        },
        amount: cost,
      });
      continue;
    }
  }

  // BBQ grill fee waiver note
  if (hasBBQPackage) {
    breakdown.push({
      label: { zh: 'BBQ 爐租用費（已豁免）', en: 'BBQ Grill Fee (Waived)' },
      amount: 0,
    });
  }

  // Free drinks note for venues with drinks included (e.g. TST)
  if (venue.drinksIncluded ?? freeDrinksVenues.includes(venue.id)) {
    breakdown.push({
      label: { zh: '無酒精飲品任飲（已包含）', en: 'Non-Alcoholic Drinks (Included)' },
      amount: 0,
    });
  }

  // Peak surcharge appended LAST so surfaces that index-align
  // breakdown.slice(1) with the addOns array stay aligned (they already
  // tolerate trailing note rows like the waived BBQ fee).
  if (peakSurcharge > 0) {
    const adjusted = overridePerHead !== null || typeof peakSurchargeOverride === 'number';
    breakdown.push({
      label: {
        zh: adjusted
          ? (overridePerHead !== null ? `🎉 特別日子附加費（已調整：${guestLabel} x $${overridePerHead}）` : '🎉 特別日子附加費（已調整）')
          : `🎉 特別日子附加費 (${guestLabel} x $${peakSurchargePerHead})`,
        en: adjusted
          ? (overridePerHead !== null ? `Special-day surcharge (adjusted: ${guestLabelEn} x $${overridePerHead})` : 'Special-day surcharge (adjusted)')
          : `Special-day surcharge (${guestLabelEn} x $${peakSurchargePerHead})`,
      },
      amount: peakSurcharge,
    });
  }

  const subtotal = baseCharge + addOnTotal;
  const securityDeposit = calculateSecurityDeposit(subtotal);
  const grandTotal = subtotal + securityDeposit;
  const deposit = calculateDeposit(grandTotal);

  return {
    baseCharge,
    addOnTotal,
    subtotal,
    securityDeposit,
    grandTotal,
    deposit,
    canInstallment: getBookingRules().installmentThreshold > 0 && getBookingRules().installmentPct < 100 && grandTotal > getBookingRules().installmentThreshold,
    breakdown,
  };
}

/**
 * Refundable security deposit (按金), returned to the customer within 24h
 * after the event (less any deductions). Tiered against the rental subtotal
 * (rental + add-ons, excluding the security deposit itself):
 *   ≤ HK$4,000  → HK$1,000
 *   ≤ HK$10,000 → HK$2,000
 *   >  HK$10,000 → HK$4,000
 */
export function calculateSecurityDeposit(rentalSubtotal: number): number {
  // Tiers from 預訂規則 (lib/bookingRules); the coded default is the
  // 1,000 / 2,000 / 4,000 ladder above.
  return securityDepositFor(rentalSubtotal);
}

/**
 * Amount the customer must pay UPFRONT to confirm a booking. Computed
 * against the GRAND TOTAL (subtotal + security deposit):
 *   grandTotal ≤ HK$10,000 → full payment (deposit = grandTotal, no balance)
 *   grandTotal >  HK$10,000 → 50% deposit; remaining 50% due 2 days before event.
 *   grandTotal >  HK$10,000 AND event is within 2 calendar days → full payment
 *     (balance due date has already passed, so installment is not offered).
 */
export function calculateDeposit(grandTotal: number, bookingDateStr?: string): number {
  // Threshold, share and window from 預訂規則 (lib/bookingRules).
  const rules = getBookingRules();
  if (!(rules.installmentThreshold > 0) || rules.installmentPct >= 100 || grandTotal <= rules.installmentThreshold) return grandTotal;
  if (bookingDateStr) {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const eventDate = new Date(bookingDateStr);
    eventDate.setHours(0, 0, 0, 0);
    const daysUntil = Math.round((eventDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
    if (daysUntil <= rules.balanceDueDaysBefore) return grandTotal;
  }
  return Math.round(grandTotal * (rules.installmentPct / 100));
}

/** Returns true when a booking date is within 2 calendar days of today,
 *  meaning the installment window has passed and full payment is required. */
export function isWithin2Days(bookingDateStr: string): boolean {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const eventDate = new Date(bookingDateStr);
  eventDate.setHours(0, 0, 0, 0);
  const daysUntil = Math.round((eventDate.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
  return daysUntil <= 2;
}
