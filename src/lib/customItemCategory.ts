// 自訂項目 (admin free-form add-on, id `custom-…`) → which Sales column
// of her Financial Master it belongs to. Heidi 2026-12-05: a CS-added
// 「BBQ package補差額」 must land in BBQ/Hotpot, not vanish; items differ
// every time, so staff pick the column (pre-filled from the name).

export type CustomItemCategory = 'rent' | 'bbqHotpot' | 'shisha' | 'cater' | 'drinks' | 'other';

export const CUSTOM_ITEM_CATEGORIES: Array<{ key: CustomItemCategory; zh: string; en: string }> = [
  { key: 'other', zh: '其他（加時/罰款欄）', en: 'Other (加時/罰款 column)' },
  { key: 'rent', zh: '場租 Rent', en: 'Rent' },
  { key: 'bbqHotpot', zh: 'BBQ / 火鍋', en: 'BBQ / Hotpot' },
  { key: 'shisha', zh: 'Shisha', en: 'Shisha' },
  { key: 'cater', zh: '到會', en: 'Catering' },
  { key: 'drinks', zh: '飲品 Drinks', en: 'Drinks' },
];

export function isCustomItemCategory(v: unknown): v is CustomItemCategory {
  return CUSTOM_ITEM_CATEGORIES.some((c) => c.key === v);
}

/** Best guess from the item name; staff can change it. */
export function guessCustomItemCategory(name: string): CustomItemCategory {
  const n = (name || '').toLowerCase();
  if (/bbq|燒烤|烧烤|火鍋|火锅|hotpot|hot pot|代燒|炭/.test(n)) return 'bbqHotpot';
  if (/shisha|水煙|水烟|hookah/.test(n)) return 'shisha';
  if (/到會|到会|cater|外賣|外卖|食物|餐/.test(n)) return 'cater';
  if (/drink|飲品|饮品|酒|beer|wine|汽水|水/.test(n)) return 'drinks';
  if (/場租|场租|rent|加時|加时|時數|hour|包場|包场|租/.test(n)) return 'rent';
  return 'other';
}
