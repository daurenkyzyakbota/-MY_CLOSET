// Detailed search, filters and sorting for the wardrobe and saved outfits.
// Everything here is pure, so the same rules run in the browser and in tests.
import {
  CATEGORIES,
  COLORS,
  RAINPROOF_OPTIONS,
  SEASONS,
  SUBCATEGORIES,
  WARMTH_OPTIONS,
} from './model.js';

export const STALE_DAYS = 30;
const DAY = 86400000;

export const WARDROBE_SORTS = Object.freeze({
  newest: 'Сначала новые',
  oldest: 'Сначала добавленные',
  name: 'По названию: А–Я',
  'name-desc': 'По названию: Я–А',
  favorites: 'Сначала любимые',
  'most-worn': 'Чаще надеваются',
  'least-worn': 'Давно не надевались',
  category: 'По категориям',
  color: 'По цвету',
  brand: 'По бренду',
  'purchase-new': 'Недавно купленные',
  'purchase-old': 'Давно купленные',
});

export const WEAR_FILTERS = Object.freeze({
  recent: `Надевали за ${STALE_DAYS} дней`,
  stale: `Не надевали больше ${STALE_DAYS} дней`,
  never: 'Ни разу не надевали',
});
export const PHOTO_FILTERS = Object.freeze({ with: 'С фото', without: 'Без фото' });
export const WARMTH_FILTERS = Object.freeze(
  Object.fromEntries(Object.entries(WARMTH_OPTIONS).filter(([key]) => key !== 'unknown')),
);
export const RAINPROOF_FILTERS = Object.freeze({ yes: 'Не промокает', no: 'Боится дождя' });

export const OUTFIT_SORTS = Object.freeze({
  newest: 'Сначала новые',
  oldest: 'Сначала добавленные',
  name: 'По названию',
  favorite: 'Сначала любимые',
  'most-worn': 'Чаще надеваются',
  'least-worn': 'Давно не надевались',
  'most-items': 'Больше вещей',
  'fewest-items': 'Меньше вещей',
});

export const normalizeText = (value) =>
  String(value ?? '')
    .normalize('NFKC')
    .toLocaleLowerCase('ru')
    .replace(/ё/g, 'е');

/**
 * Split a query into words and drop short Russian endings, so «синие джинсы»
 * finds «Синий» and «Джинсы», and «белую рубашку» finds «Белая рубашка».
 */
export function searchWords(query) {
  return normalizeText(query)
    .split(/[\s,.;:!?«»"'()/\\]+/u)
    .filter(Boolean)
    .slice(0, 12)
    .map((word) => {
      if (!/^\p{L}+$/u.test(word)) return word;
      if (word.length >= 5) return word.slice(0, Math.max(3, word.length - 2));
      if (word.length === 4) return word.slice(0, 3);
      return word;
    });
}

export function matchesWords(text, words) {
  if (!words.length) return true;
  const haystack = normalizeText(text);
  return words.every((word) => haystack.includes(word));
}

const dayNumber = (date) => Math.floor(Date.parse(`${date}T00:00:00.000Z`) / DAY);

/** Map of item or outfit id → { count, last } built from the wear log. */
export function wearIndex(wearLog = [], today = '') {
  const items = new Map();
  const outfits = new Map();
  const add = (map, id, date) => {
    const current = map.get(id) || { count: 0, last: '' };
    current.count += 1;
    if (date > current.last) current.last = date;
    map.set(id, current);
  };
  for (const entry of wearLog) {
    if (today && entry.date > today) continue;
    for (const id of new Set(entry.itemIds || [])) add(items, id, entry.date);
    if (entry.outfitId) add(outfits, entry.outfitId, entry.date);
  }
  return { items, outfits, today };
}

function daysSince(record, today) {
  if (!record?.last || !today) return null;
  return dayNumber(today) - dayNumber(record.last);
}

export function itemSearchText(item) {
  return [
    item.name,
    item.style,
    item.size,
    CATEGORIES[item.category],
    SUBCATEGORIES[item.category]?.[item.subcategory],
    item.brand,
    item.material,
    item.notes,
    ...(item.colors || []).map((color) => COLORS[color]?.[0]),
    ...(item.seasons || []).map((season) => SEASONS[season]),
    item.warmth && item.warmth !== 'unknown' ? WARMTH_OPTIONS[item.warmth] : '',
    item.favorite ? 'любимая любимое избранное' : '',
    item.available === false ? 'в стирке' : '',
  ]
    .filter(Boolean)
    .join(' ');
}

const same = (a, b) => normalizeText(a).trim() === normalizeText(b).trim();

export function wearMatches(filter, record, today) {
  if (!filter) return true;
  const days = daysSince(record, today);
  if (filter === 'never') return !record?.count;
  if (filter === 'recent') return days !== null && days <= STALE_DAYS;
  if (filter === 'stale') return days === null || days > STALE_DAYS;
  return true;
}

export function searchWardrobe(items, filters = {}, wear = wearIndex()) {
  const words = searchWords(filters.query);
  const style = normalizeText(filters.style).trim();
  return items.filter((item) => {
    if (filters.category && item.category !== filters.category) return false;
    if (filters.subcategory && item.subcategory !== filters.subcategory) return false;
    if (filters.color && !(item.colors || []).includes(filters.color)) return false;
    if (filters.season && !(item.seasons || []).includes(filters.season)) return false;
    if (style && !normalizeText(item.style).includes(style)) return false;
    if (filters.availability === 'available' && !item.available) return false;
    if (filters.availability === 'laundry' && item.available) return false;
    if (filters.brand && !same(item.brand, filters.brand)) return false;
    if (filters.material && !same(item.material, filters.material)) return false;
    if (filters.warmth && item.warmth !== filters.warmth) return false;
    if (filters.rainproof && item.rainproof !== filters.rainproof) return false;
    if (filters.favorites === 'yes' && !item.favorite) return false;
    if (filters.photo === 'with' && !item.photo) return false;
    if (filters.photo === 'without' && item.photo) return false;
    if (!wearMatches(filters.worn, wear.items.get(item.id), wear.today)) return false;
    return matchesWords(itemSearchText(item), words);
  });
}

const created = (record) => Date.parse(record.createdAt) || 0;
const byName = (a, b) => a.name.localeCompare(b.name, 'ru', { sensitivity: 'base', numeric: true });
const newestFirst = (a, b) => created(b) - created(a);
const categoryOrder = Object.keys(CATEGORIES);
const colorOrder = Object.keys(COLORS);
const blankLast = (a, b, compare) => (!a && !b ? 0 : !a ? 1 : !b ? -1 : compare(a, b));

export function sortWardrobe(items, sort = 'newest', wear = wearIndex()) {
  const count = (item) => wear.items.get(item.id)?.count || 0;
  const last = (item) => wear.items.get(item.id)?.last || '';
  const compare =
    {
      oldest: (a, b) => -newestFirst(a, b),
      name: byName,
      'name-desc': (a, b) => -byName(a, b),
      favorites: (a, b) => Number(b.favorite) - Number(a.favorite) || newestFirst(a, b),
      'most-worn': (a, b) => count(b) - count(a) || last(b).localeCompare(last(a)) || byName(a, b),
      // Never-worn garments first, then the ones that waited longest.
      'least-worn': (a, b) => last(a).localeCompare(last(b)) || count(a) - count(b) || byName(a, b),
      category: (a, b) =>
        categoryOrder.indexOf(a.category) - categoryOrder.indexOf(b.category) || byName(a, b),
      color: (a, b) =>
        colorOrder.indexOf(a.colors?.[0]) - colorOrder.indexOf(b.colors?.[0]) || byName(a, b),
      brand: (a, b) =>
        blankLast(a.brand?.trim(), b.brand?.trim(), (x, y) =>
          x.localeCompare(y, 'ru', { sensitivity: 'base' }),
        ) || byName(a, b),
      'purchase-new': (a, b) =>
        blankLast(a.purchaseDate, b.purchaseDate, (x, y) => y.localeCompare(x)) ||
        newestFirst(a, b),
      'purchase-old': (a, b) =>
        blankLast(a.purchaseDate, b.purchaseDate, (x, y) => x.localeCompare(y)) ||
        newestFirst(a, b),
    }[sort] || newestFirst;
  return [...items].sort((a, b) => compare(a, b) || a.id.localeCompare(b.id, 'en'));
}

/** Distinct non-empty values, case-insensitive, in Russian alphabetical order. */
export function distinctValues(items, field) {
  const values = new Map();
  for (const item of items) {
    const value = String(item[field] || '').trim();
    if (value && !values.has(normalizeText(value))) values.set(normalizeText(value), value);
  }
  return [...values.values()].sort((a, b) => a.localeCompare(b, 'ru', { sensitivity: 'base' }));
}

/** Human-readable list of active wardrobe filters for removable chips. */
export function wardrobeFilterChips(filters, styleLabels = {}) {
  const chips = [];
  const push = (key, label) => label && chips.push({ key, label });
  push('query', filters.query?.trim() && `«${filters.query.trim()}»`);
  push('category', CATEGORIES[filters.category]);
  push('subcategory', SUBCATEGORIES[filters.category]?.[filters.subcategory]);
  push('color', COLORS[filters.color]?.[0]);
  push('season', SEASONS[filters.season]);
  push('style', filters.style && (styleLabels[filters.style] || filters.style));
  push('availability', { available: 'Готовы к выходу', laundry: 'В стирке' }[filters.availability]);
  push('brand', filters.brand && `Бренд: ${filters.brand}`);
  push('material', filters.material && `Материал: ${filters.material}`);
  push('warmth', WARMTH_FILTERS[filters.warmth]);
  push('rainproof', RAINPROOF_FILTERS[filters.rainproof]);
  push('favorites', filters.favorites === 'yes' && 'Только любимые');
  push('photo', PHOTO_FILTERS[filters.photo]);
  push('worn', WEAR_FILTERS[filters.worn]);
  return chips;
}

export const OUTFIT_FILTERS = Object.freeze({
  query: '',
  occasion: '',
  status: '',
  season: '',
  style: '',
  favorites: '',
  worn: '',
  sort: 'newest',
});

/**
 * Outfits: `complete(outfit)` and `text(outfit)` come from the page, which
 * already knows the garments and labels.
 */
export function searchOutfits(outfits, filters, { complete, text, wear = wearIndex() }) {
  const words = searchWords(filters.query);
  const result = outfits.filter((outfit) => {
    if (filters.occasion && outfit.occasion !== filters.occasion) return false;
    if (filters.season && outfit.season !== filters.season) return false;
    if (filters.style && normalizeText(outfit.style).trim() !== normalizeText(filters.style).trim())
      return false;
    if (filters.favorites === 'yes' && !outfit.favorite) return false;
    if (filters.status) {
      const ready = complete(outfit);
      if ((filters.status === 'ready' && !ready) || (filters.status === 'attention' && ready))
        return false;
    }
    if (!wearMatches(filters.worn, wear.outfits.get(outfit.id), wear.today)) return false;
    return matchesWords(text(outfit), words);
  });
  const count = (outfit) => wear.outfits.get(outfit.id)?.count || 0;
  const last = (outfit) => wear.outfits.get(outfit.id)?.last || '';
  const size = (outfit) => outfit.itemIds.length + (outfit.missingItems || []).length;
  const compare =
    {
      oldest: (a, b) => -newestFirst(a, b),
      name: (a, b) => byName(a, b) || newestFirst(a, b),
      favorite: (a, b) => Number(b.favorite) - Number(a.favorite) || newestFirst(a, b),
      'most-worn': (a, b) => count(b) - count(a) || last(b).localeCompare(last(a)) || byName(a, b),
      'least-worn': (a, b) => last(a).localeCompare(last(b)) || byName(a, b),
      'most-items': (a, b) => size(b) - size(a) || newestFirst(a, b),
      'fewest-items': (a, b) => size(a) - size(b) || newestFirst(a, b),
    }[filters.sort] || newestFirst;
  return result.sort((a, b) => compare(a, b) || a.id.localeCompare(b.id, 'en'));
}

export function sanitizeOutfitFilters(value = {}, { occasions = {}, styles = [] } = {}) {
  const source = value && typeof value === 'object' ? value : {};
  const pick = (options, key) =>
    typeof source[key] === 'string' && Object.hasOwn(options, source[key]) ? source[key] : '';
  return {
    query: typeof source.query === 'string' ? source.query.slice(0, 200) : '',
    occasion: pick(occasions, 'occasion'),
    status: ['ready', 'attention'].includes(source.status) ? source.status : '',
    season: pick(SEASONS, 'season'),
    style: typeof source.style === 'string' && styles.includes(source.style) ? source.style : '',
    favorites: source.favorites === 'yes' ? 'yes' : '',
    worn: pick(WEAR_FILTERS, 'worn'),
    sort: pick(OUTFIT_SORTS, 'sort') || 'newest',
  };
}

export { RAINPROOF_OPTIONS };
