import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OUTFIT_FILTERS,
  searchOutfits,
  searchWardrobe,
  searchWords,
  sortWardrobe,
  wardrobeFilterChips,
  wearIndex,
  distinctValues,
  sanitizeOutfitFilters,
} from '../lib/data/closet-search.js';
import { sanitizeWardrobePreferences, WARDROBE_PREFERENCES } from '../lib/data/list-preferences.js';

const item = (id, extra = {}) => ({
  id,
  name: id,
  category: 'top',
  subcategory: '',
  colors: ['white'],
  seasons: ['summer'],
  style: '',
  size: '',
  brand: '',
  material: '',
  notes: '',
  favorite: false,
  available: true,
  photo: '',
  warmth: 'unknown',
  rainproof: 'unknown',
  purchaseDate: '',
  createdAt: '2026-11-01T00:00:00.000Z',
  ...extra,
});
const items = [
  item('jeans', {
    name: 'Джинсы прямые',
    category: 'bottom',
    subcategory: 'jeans',
    colors: ['blue'],
    brand: 'Zara',
    material: 'Хлопок',
    createdAt: '2026-11-03T00:00:00.000Z',
    purchaseDate: '2026-05-01',
  }),
  item('shirt', {
    name: 'Белая рубашка',
    subcategory: 'shirt',
    brand: 'zara ',
    favorite: true,
    photo: 'data:image/png;base64,AA',
    createdAt: '2026-11-02T00:00:00.000Z',
    purchaseDate: '2026-09-01',
  }),
  item('coat', {
    name: 'Пальто',
    category: 'outerwear',
    colors: ['beige'],
    seasons: ['autumn', 'winter'],
    warmth: 'warm',
    rainproof: 'yes',
    material: 'Шерсть',
  }),
];
const wear = wearIndex(
  [
    { date: '2026-11-30', itemIds: ['jeans', 'shirt'], outfitId: 'o1' },
    { date: '2026-11-29', itemIds: ['jeans'], outfitId: '' },
    { date: '2026-09-01', itemIds: ['coat'], outfitId: 'o2' },
    { date: '2026-12-31', itemIds: ['coat'], outfitId: '' },
  ],
  '2026-12-02',
);

test('search words match in any order and across Russian word endings', () => {
  assert.deepEqual(searchWords('  Синие ДЖИНСЫ, zara '), ['син', 'джин', 'zar']);
  const ids = (query) => searchWardrobe(items, { query }, wear).map((row) => row.id);
  assert.deepEqual(ids('синие джинсы'), ['jeans']);
  assert.deepEqual(ids('рубашку белую'), ['shirt']);
  assert.deepEqual(ids('зима тёплая'), ['coat']);
  assert.deepEqual(ids('zara'), ['jeans', 'shirt']);
  assert.deepEqual(ids('любимые'), ['shirt']);
  assert.deepEqual(ids('платье'), []);
});

test('detailed wardrobe filters narrow by brand, material, weather, photo and wear', () => {
  const ids = (filters) => searchWardrobe(items, filters, wear).map((row) => row.id);
  assert.deepEqual(ids({ brand: 'ZARA' }), ['jeans', 'shirt']);
  assert.deepEqual(ids({ material: 'шерсть' }), ['coat']);
  assert.deepEqual(ids({ warmth: 'warm', rainproof: 'yes' }), ['coat']);
  assert.deepEqual(ids({ category: 'top', subcategory: 'shirt' }), ['shirt']);
  assert.deepEqual(ids({ photo: 'with' }), ['shirt']);
  assert.deepEqual(ids({ photo: 'without' }), ['jeans', 'coat']);
  assert.deepEqual(ids({ favorites: 'yes' }), ['shirt']);
  assert.deepEqual(ids({ worn: 'recent' }), ['jeans', 'shirt']);
  // The future wear record is ignored, so the coat was last worn three months ago.
  assert.deepEqual(ids({ worn: 'stale' }), ['coat']);
  assert.deepEqual(ids({ worn: 'never' }), []);
});

test('wardrobe sorts by wear, brand, purchase date and name', () => {
  const ids = (sort) => sortWardrobe(items, sort, wear).map((row) => row.id);
  assert.deepEqual(ids('newest'), ['jeans', 'shirt', 'coat']);
  assert.deepEqual(ids('most-worn'), ['jeans', 'shirt', 'coat']);
  assert.deepEqual(ids('least-worn'), ['coat', 'shirt', 'jeans']);
  assert.deepEqual(ids('brand'), ['shirt', 'jeans', 'coat']);
  assert.deepEqual(ids('purchase-new'), ['shirt', 'jeans', 'coat']);
  assert.deepEqual(ids('purchase-old'), ['jeans', 'shirt', 'coat']);
  assert.deepEqual(ids('name'), ['shirt', 'jeans', 'coat']);
  assert.deepEqual(ids('name-desc'), ['coat', 'jeans', 'shirt']);
  assert.deepEqual(ids('category'), ['shirt', 'jeans', 'coat']);
  assert.deepEqual(ids('unknown'), ids('newest'));
});

test('saved wardrobe filters keep only values that still exist', () => {
  const options = { brands: distinctValues(items, 'brand'), materials: ['Хлопок'] };
  assert.deepEqual(options.brands, ['Zara']);
  const value = sanitizeWardrobePreferences(
    {
      category: 'top',
      subcategory: 'jeans',
      brand: 'zara',
      material: 'Шёлк',
      warmth: 'hot',
      favorites: 'yes',
      photo: 'with',
      worn: 'stale',
      sort: 'most-worn',
    },
    [],
    options,
  );
  assert.deepEqual(value, {
    ...WARDROBE_PREFERENCES,
    category: 'top',
    brand: 'Zara',
    favorites: 'yes',
    photo: 'with',
    worn: 'stale',
    sort: 'most-worn',
  });
  assert.equal(sanitizeWardrobePreferences({ sort: 'drop table' }).sort, 'newest');
  assert.deepEqual(
    wardrobeFilterChips({ ...value, query: ' пальто ' }).map((chip) => chip.key),
    ['query', 'category', 'brand', 'favorites', 'photo', 'worn'],
  );
});

test('outfits filter by season, style, favorites and wear and sort by wear or size', () => {
  const outfits = [
    {
      id: 'o1',
      name: 'Учёба',
      occasion: 'study',
      season: 'autumn',
      style: 'casual',
      favorite: true,
      itemIds: ['a', 'b'],
      createdAt: '2026-11-01T00:00:00Z',
    },
    {
      id: 'o2',
      name: 'Вечер',
      occasion: 'party',
      season: 'winter',
      style: 'elegant',
      favorite: false,
      itemIds: ['a', 'b', 'c'],
      createdAt: '2026-11-02T00:00:00Z',
    },
    {
      id: 'o3',
      name: 'Прогулка',
      occasion: 'walk',
      season: 'autumn',
      style: ' casual ',
      favorite: false,
      itemIds: ['a'],
      createdAt: '2026-11-03T00:00:00Z',
    },
  ];
  const run = (filters) =>
    searchOutfits(
      outfits,
      { ...OUTFIT_FILTERS, ...filters },
      {
        complete: (outfit) => outfit.id !== 'o2',
        text: (outfit) => outfit.name,
        wear,
      },
    ).map((row) => row.id);
  assert.deepEqual(run({}), ['o3', 'o2', 'o1']);
  assert.deepEqual(run({ season: 'autumn', style: 'casual' }), ['o3', 'o1']);
  assert.deepEqual(run({ favorites: 'yes' }), ['o1']);
  assert.deepEqual(run({ worn: 'never' }), ['o3']);
  assert.deepEqual(run({ status: 'attention' }), ['o2']);
  assert.deepEqual(run({ sort: 'most-worn' }), ['o1', 'o2', 'o3']);
  assert.deepEqual(run({ sort: 'least-worn' }), ['o3', 'o2', 'o1']);
  assert.deepEqual(run({ sort: 'most-items' }), ['o2', 'o1', 'o3']);
  assert.deepEqual(run({ query: 'учёбу' }), ['o1']);
  assert.deepEqual(
    sanitizeOutfitFilters(
      { season: 'winter', style: 'x', sort: 'most-items', worn: 'bad' },
      { styles: ['casual'] },
    ),
    { ...OUTFIT_FILTERS, season: 'winter', sort: 'most-items' },
  );
});
