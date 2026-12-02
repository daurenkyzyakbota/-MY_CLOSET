'use client';

import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { AppButton } from '@/components/ui/app-button.jsx';
import { useCloset } from '@/components/providers/closet-provider.jsx';
import { localDate, outfitStatus, SEASONS } from '@/lib/data/model.js';
import {
  OUTFIT_FILTERS,
  OUTFIT_SORTS,
  WEAR_FILTERS,
  searchOutfits,
  wearIndex,
} from '@/lib/data/closet-search.js';
import { OCCASIONS, STYLE_OPTIONS } from '@/lib/styling/stylist.js';
import { EmptyState, Icon, Loading, PageHeader } from '@/components/ui/ui.jsx';
import OutfitCard from '@/components/cards/outfit-card.jsx';
import OutfitForm from '@/components/forms/outfit-form.jsx';

const defaults = OUTFIT_FILTERS;

export default function OutfitsPage({ create = false }) {
  return (
    <Suspense fallback={<Loading />}>
      <OutfitsContent create={create} />
    </Suspense>
  );
}

function OutfitsContent({ create = false }) {
  const urlQuery = useSearchParams().get('q');
  const { state, ready } = useCloset();
  const [editing, setEditing] = useState(create ? {} : null);
  const [filters, setFilters] = useState(defaults);
  useEffect(() => {
    if (urlQuery !== null)
      setFilters((current) => ({
        ...current,
        query: urlQuery.slice(0, 200),
        occasion: '',
        status: '',
        season: '',
        style: '',
        favorites: '',
        worn: '',
      }));
  }, [urlQuery]);
  function clearQueryUrl() {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('q')) {
        url.searchParams.delete('q');
        window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
      }
    } catch {
      /* Local filters still work if history is restricted. */
    }
  }
  function resetFilters() {
    clearQueryUrl();
    setFilters(defaults);
  }
  const search = useRef(null);
  const outfits = state.outfits;
  const wear = useMemo(() => wearIndex(state.wearLog, localDate()), [state.wearLog]);
  const styles = useMemo(
    () =>
      [...new Set(outfits.map((outfit) => outfit.style?.trim()).filter(Boolean))].sort((a, b) =>
        (STYLE_OPTIONS[a] || a).localeCompare(STYLE_OPTIONS[b] || b, 'ru'),
      ),
    [outfits],
  );
  const results = useMemo(() => {
    const byId = new Map(state.items.map((item) => [item.id, item]));
    const text = (outfit) => {
      const garments = outfit.itemIds.map((id) => byId.get(id)).filter(Boolean);
      return [
          outfit.name,
          outfit.description,
          OCCASIONS[outfit.occasion],
          STYLE_OPTIONS[outfit.style],
          outfit.style,
          SEASONS[outfit.season],
          ...garments.flatMap((item) => [item.name, item.brand]),
          ...(outfit.missingItems || []).map((item) => item.name),
      ]
        .filter(Boolean)
        .join(' ');
    };
    return searchOutfits(outfits, filters, {
      complete: (outfit) => outfitStatus(outfit, state.items).complete,
      text,
      wear,
    });
  }, [outfits, state.items, filters, wear]);
  const active = Object.entries(filters).some(([key, value]) =>
    key === 'sort' ? value !== 'newest' : Boolean(String(value).trim()),
  );
  const update = (key, value) => {
    if (key === 'query') clearQueryUrl();
    setFilters((current) => ({ ...current, [key]: value }));
  };
  if (!ready) return <Loading />;
  return (
    <section className="outfits-page">
      <PageHeader title="Мои образы" description="Сочетания, к которым хочется возвращаться.">
        <AppButton className="button button-primary" onClick={() => setEditing({})}>
          <Icon name="plus" />
          Собрать образ
        </AppButton>
      </PageHeader>
      <div className="section-header">
        <p className="subtitle">{outfits.length} сохранённых образов</p>
        <div className="outfits-tools">
          <Link href="/trash" className="btn btn-ghost">Корзина</Link>
          <Link href="/favorites" className="button button-ghost">
            <Icon name="heart" />
            Избранное
          </Link>
          <Link href="/stylist" className="button button-secondary">
            <Icon name="sparkle" />
            Подобрать образ
          </Link>
        </div>
      </div>
      {outfits.length > 0 && (
        <>
          <div className="filters outfit-filters">
            <label className="search-field">
              <Icon name="search" />
              <input
                ref={search}
                id="outfit-search"
                className="search-input"
                type="search"
                maxLength={200}
                placeholder="Название, вещь, повод или сезон"
                aria-label="Поиск образов"
                value={filters.query}
                onChange={(event) => update('query', event.target.value)}
              />
              {filters.query && (
                <AppButton
                  type="button"
                  className="search-clear"
                  aria-label="Очистить поиск образов"
                  onClick={() => {
                    update('query', '');
                    search.current?.focus();
                  }}
                >
                  <Icon name="close" />
                </AppButton>
              )}
            </label>
            <select
              aria-label="Повод образа"
              value={filters.occasion}
              onChange={(event) => update('occasion', event.target.value)}
            >
              <option value="">Все поводы</option>
              {Object.entries(OCCASIONS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <select
              aria-label="Готовность образов"
              value={filters.status}
              onChange={(event) => update('status', event.target.value)}
            >
              <option value="">Все образы</option>
              <option value="ready">Готовы к выходу</option>
              <option value="attention">Нужно дополнить</option>
            </select>
            <select
              aria-label="Сезон образа"
              value={filters.season}
              onChange={(event) => update('season', event.target.value)}
            >
              <option value="">Все сезоны</option>
              {Object.entries(SEASONS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            {styles.length > 0 && (
              <select
                aria-label="Стиль образа"
                value={filters.style}
                onChange={(event) => update('style', event.target.value)}
              >
                <option value="">Все стили</option>
                {styles.map((style) => (
                  <option key={style} value={style}>
                    {STYLE_OPTIONS[style] || style}
                  </option>
                ))}
              </select>
            )}
            <select
              aria-label="Как часто надевали"
              value={filters.worn}
              onChange={(event) => update('worn', event.target.value)}
            >
              <option value="">Любая носка</option>
              {Object.entries(WEAR_FILTERS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <label className="outfit-favorite-filter">
              <input
                type="checkbox"
                checked={filters.favorites === 'yes'}
                onChange={(event) => update('favorites', event.target.checked ? 'yes' : '')}
              />
              Только любимые
            </label>
            <select
              aria-label="Порядок образов"
              value={filters.sort}
              onChange={(event) => update('sort', event.target.value)}
            >
              {Object.entries(OUTFIT_SORTS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <div className="results-line outfit-filter-summary">
            <span role="status">
              Найдено: {results.length} из {outfits.length}
            </span>
            {active && (
              <AppButton className="button button-ghost" type="button" onClick={resetFilters}>
                Сбросить фильтры образов
              </AppButton>
            )}
          </div>
        </>
      )}
      {results.length ? (
        <div className="card-grid outfit-grid">
          {results.map((outfit) => (
            <OutfitCard key={outfit.id} outfit={outfit} onEdit={setEditing} />
          ))}
        </div>
      ) : outfits.length ? (
        <EmptyState
          icon="search"
          title="Образы не найдены"
          description="Попробуйте другие слова или снимите часть фильтров."
        >
          <AppButton className="button button-primary" onClick={resetFilters}>
            Сбросить фильтры образов
          </AppButton>
        </EmptyState>
      ) : (
        <EmptyState
          icon="outfits"
          title="Что наденем сегодня?"
          description="Выберите вещи из гардероба, дайте образу название и сохраните его."
        >
          <AppButton className="button button-primary" onClick={() => setEditing({})}>
            <Icon name="plus" />
            Собрать первый образ
          </AppButton>
        </EmptyState>
      )}
      <p className="footnote">
        Стилист учитывает повод, стиль, цвета и погоду. Каждый предложенный образ можно изменить и
        сохранить.
      </p>
      {editing && (
        <OutfitForm
          key={editing.id || 'new-outfit'}
          outfit={editing}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}
