'use client';

import { AppButton } from '@/components/ui/app-button.jsx';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useCloset } from '@/components/providers/closet-provider.jsx';
import { useCloudSync } from '@/components/providers/cloud-sync-provider.jsx';
import { useSocial } from '@/components/providers/social-provider.jsx';
import ItemForm from '@/components/forms/item-form.jsx';
import ThemePicker from '@/components/ui/theme-picker.jsx';
import QuickSearch from '@/components/layout/quick-search.jsx';
import SaveIndicator from '@/components/layout/save-indicator.jsx';
import { Icon, Loading, Modal } from '@/components/ui/ui.jsx';

const navigation = [
  { href: '/', key: 'home', label: 'Обзор', icon: 'home' },
  { href: '/wardrobe', key: 'wardrobe', label: 'Мой гардероб', icon: 'wardrobe' },
  { href: '/stylist', key: 'stylist', label: 'Стилист', icon: 'sparkle' },
  { href: '/outfits', key: 'outfits', label: 'Мои образы', icon: 'outfits' },
  { href: '/calendar', key: 'calendar', label: 'Календарь', icon: 'calendar' },
  { href: '/community', key: 'community', label: 'Сообщество', icon: 'users' },
  { href: '/messages', key: 'messages', label: 'Сообщения', icon: 'message' },
];
// Less frequent sections live under «Ещё» so the sidebar fits on a laptop screen.
const extraNavigation = [
  { href: '/shopping-list', key: 'shopping', label: 'Покупки', icon: 'shopping' },
  { href: '/favorites', key: 'favorites', label: 'Избранное', icon: 'heart' },
  { href: '/insights', key: 'insights', label: 'История и статистика', icon: 'chart' },
  { href: '/notifications', key: 'notifications', label: 'Уведомления', icon: 'bell' },
  { href: '/devices', key: 'devices', label: 'На ваших устройствах', icon: 'phone' },
  { href: '/trash', key: 'trash', label: 'Корзина', icon: 'trash' },
];
const secondary = [
  { href: '/account', key: 'account', label: 'Аккаунт', icon: 'user' },
  { href: '/settings', key: 'settings', label: 'Настройки', icon: 'settings' },
];
// Shown only to administrators; the server checks the role on every admin action.
const adminItem = {
  href: '/admin',
  key: 'admin',
  label: 'Админ-панель',
  icon: 'lock',
  description: 'Жалобы, пользователи и статистика',
};
// Inside the admin panel the menu shows only its sections.
const adminNavigation = [
  { href: '/admin', key: 'admin-home', label: 'Главное', icon: 'home', exact: true },
  { href: '/admin/reports', key: 'admin-reports', label: 'Жалобы', icon: 'warning' },
  { href: '/admin/users', key: 'admin-users', label: 'Пользователи', icon: 'users' },
  { href: '/admin/stats', key: 'admin-stats', label: 'Статистика', icon: 'chart' },
];
const mobile = [
  { href: '/', key: 'home', label: 'Главная', icon: 'home' },
  { href: '/wardrobe', key: 'wardrobe', label: 'Гардероб', icon: 'wardrobe' },
  { href: '/outfits', key: 'outfits', label: 'Образы', icon: 'outfits' },
  { href: '/stylist', key: 'stylist', label: 'Стилист', icon: 'sparkle' },
  { href: '/calendar', key: 'calendar', label: 'Календарь', icon: 'calendar' },
];
const moreItems = [
  {
    href: '/trash',
    key: 'trash',
    label: 'Корзина',
    icon: 'trash',
    description: 'Восстановить вещи и образы',
  },
  {
    href: '/community',
    key: 'community',
    label: 'Сообщество',
    icon: 'users',
    description: 'Лента, профили и друзья',
  },
  {
    href: '/messages',
    key: 'messages',
    label: 'Сообщения',
    icon: 'message',
    description: 'Личная переписка и образы',
  },
  {
    href: '/notifications',
    key: 'notifications',
    label: 'Уведомления',
    icon: 'bell',
    description: 'Заявки, комментарии и новые сообщения',
  },
  {
    href: '/account',
    key: 'account',
    label: 'Аккаунт',
    icon: 'user',
    description: 'Вход и облачный гардероб',
  },
  {
    href: '/insights',
    key: 'insights',
    label: 'История и статистика',
    icon: 'chart',
    description: 'Что вы носите и что давно ждёт выхода',
  },
  {
    href: '/shopping-list',
    key: 'shopping',
    label: 'Покупки',
    icon: 'shopping',
    description: 'Желания и продуманный бюджет',
  },
  {
    href: '/favorites',
    key: 'favorites',
    label: 'Избранное',
    icon: 'heart',
    description: 'Любимые вещи и образы',
  },
  {
    href: '/devices',
    key: 'devices',
    label: 'На ваших устройствах',
    icon: 'phone',
    description: 'Ссылка, QR-код и установка',
  },
  {
    href: '/settings',
    key: 'settings',
    label: 'Настройки',
    icon: 'settings',
    description: 'Профиль и резервные копии',
  },
];

export default function MyClosetShell({ children }) {
  const { ready: closetReady, ownerId, storageMode, error } = useCloset();
  const cloud = useCloudSync();
  const social = useSocial();
  const ready = closetReady && !cloud.sessionLoading && ownerId === (cloud.user?.id || '');
  const pathname = usePathname();
  const [adding, setAdding] = useState(false);
  const [more, setMore] = useState(false);
  const [extraOpen, setExtraOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  useEffect(() => {
    setAdding(false);
    setSearching(false);
    setMore(false);
  }, [ready, ownerId]);
  useEffect(() => {
    const shortcut = (event) => {
      if (
        !ready ||
        event.isComposing ||
        !(event.ctrlKey || event.metaKey) ||
        event.key.toLowerCase() !== 'k'
      )
        return;
      if (document.querySelector('[role="dialog"]') && !searching) return;
      event.preventDefault();
      setSearching(true);
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [ready, searching]);
  const active = (href) =>
    href === '/admin'
      ? pathname === '/admin'
      : href === '/'
        ? pathname === '/'
        : pathname === href ||
          pathname.startsWith(`${href}/`) ||
          (href === '/settings' && pathname === '/profile') ||
          (href === '/community' && pathname.startsWith('/people/'));
  const isAdmin = !!social.profile?.isAdmin;
  const adminMode = isAdmin && (pathname === '/admin' || pathname.startsWith('/admin/'));
  const secondaryItems = isAdmin ? [adminItem, ...secondary] : secondary;
  const moreMenuItems = isAdmin ? [...moreItems, adminItem] : moreItems;
  const current = [
    ...(adminMode ? adminNavigation : []),
    ...navigation,
    ...extraNavigation,
    ...secondaryItems,
  ].find((item) => active(item.href));
  const extraActive = extraNavigation.some((item) => active(item.href));
  const showExtra = extraOpen || extraActive;
  useEffect(() => {
    setMore(false);
  }, [pathname]);
  function navLink(item) {
    return (
      <Link
        key={item.key}
        href={item.href}
        data-nav={item.key}
        className={`nav-item${active(item.href) ? ' is-active' : ''}`}
        aria-current={active(item.href) ? 'page' : undefined}
      >
        <Icon name={item.icon} />
        <span>{item.label}</span>
        {social.counts[item.key] > 0 && (
          <span className="social-nav-count">{Math.min(social.counts[item.key], 99)}</span>
        )}
        {item.key === 'home' && <span className="nav-dot" />}
      </Link>
    );
  }
  return (
    <>
      <a className="skip-link" href="#main">
        Перейти к содержимому
      </a>
      <div className="app-shell">
        <aside className="sidebar" aria-label="Основная навигация">
          <Link className="brand" href="/" data-nav="home" aria-label="MyCloset — главная">
            <span className="brand-mark">
              <Icon name="hanger" />
            </span>
            <span>
              My<span className="brand-accent">Closet</span>
              <small>ВАШ ЛИЧНЫЙ СТИЛЬ</small>
            </span>
          </Link>
          <div className="nav-caption">{adminMode ? 'АДМИН-ПАНЕЛЬ' : 'МОЁ ПРОСТРАНСТВО'}</div>
          {adminMode ? (
            <nav className="desktop-nav">{adminNavigation.map(navLink)}</nav>
          ) : (
            <nav className="desktop-nav">
              {navigation.map(navLink)}
              <button
                type="button"
                className={`nav-item nav-more-toggle${showExtra ? ' is-open' : ''}`}
                aria-expanded={showExtra}
                aria-controls="nav-extra"
                onClick={() => setExtraOpen((open) => !open)}
              >
                <Icon name="more" />
                <span>Ещё</span>
                <Icon name="chevron-down" size={16} />
              </button>
              {showExtra && (
                <div id="nav-extra" className="nav-extra">
                  {extraNavigation.map(navLink)}
                </div>
              )}
            </nav>
          )}
          <div className="sidebar-style-note">
            <Icon name="sparkle" />
            <strong>Место для вашего стиля</strong>
            <p>Любимые вещи. Новые сочетания. Немного вдохновения каждый день.</p>
          </div>
          <div className="sidebar-bottom">
            {adminMode ? (
              <Link className="nav-item admin-exit" href="/">
                <Icon name="chevron-left" />
                <span>В мой гардероб</span>
              </Link>
            ) : (
              secondaryItems.map(navLink)
            )}
            <SaveIndicator />
          </div>
        </aside>
        <div className="workspace">
          <header className="app-header">
            <div className="header-breadcrumb">
              <span>MyCloset</span>
              <span aria-hidden="true">/</span>
              <strong id="current-page">{current?.label || 'MyCloset'}</strong>
            </div>
            <div className="header-actions">
              <AppButton
                className="icon-btn header-quick-search"
                disabled={!ready}
                aria-label="Поиск по сайту, Ctrl+K"
                aria-keyshortcuts="Control+K Meta+K"
                onClick={() => setSearching(true)}
              >
                <Icon name="search" />
              </AppButton>
              <Link
                className="icon-btn header-device"
                href="/devices"
                data-nav="devices"
                aria-label="Открыть MyCloset на телефоне"
              >
                <Icon name="phone" />
              </Link>
              <ThemePicker compact />
              <Link
                className="icon-btn social-header-link"
                href="/notifications"
                aria-label={`Уведомления${social.counts.notifications ? `: ${social.counts.notifications} непрочитанных` : ''}`}
              >
                <Icon name="bell" />
                {social.counts.notifications > 0 && <span className="social-header-dot" />}
              </Link>
              <div id="add-item-root">
                <AppButton
                  id="add-item"
                  className="btn btn-primary"
                  type="button"
                  disabled={!ready}
                  onClick={() => setAdding(true)}
                >
                  <Icon name="plus" />
                  <span>Добавить вещь</span>
                </AppButton>
              </div>
              <Link
                className="header-profile icon-btn"
                href="/account"
                data-nav="account"
                aria-label={cloud.user ? 'Открыть мой аккаунт' : 'Войти в аккаунт'}
              >
                <Icon name="user" />
              </Link>
            </div>
          </header>
          <main id="main" tabIndex={-1}>
            {ready && storageMode === 'memory' && (
              <div className="notice error-notice" role="status">
                <Icon name="image" />
                <div>
                  <strong>Сейчас данные хранятся только до закрытия страницы.</strong>
                  <br />
                  {error} Сохраните резервную копию в настройках.
                </div>
              </div>
            )}
            {ready ? children : <Loading />}
          </main>
          <footer className="app-footer">
            <span>
              MyCloset <span aria-hidden="true">·</span> Ваш личный гардероб
            </span>
            <span>Больше любимых сочетаний каждый день.</span>
          </footer>
        </div>
      </div>
      <nav className="mobile-nav" aria-label="Основная навигация на телефоне">
        {(adminMode ? adminNavigation : mobile).map((item) => (
          <Link
            key={item.key}
            href={item.href}
            data-nav={item.key}
            className={active(item.href) ? 'is-active' : ''}
            aria-current={active(item.href) ? 'page' : undefined}
          >
            <Icon name={item.icon} />
            <span>{item.label}</span>
          </Link>
        ))}
        <AppButton
          type="button"
          data-action="open-more"
          className={moreMenuItems.some((item) => active(item.href)) ? 'is-active' : ''}
          onClick={() => setMore(true)}
          aria-label="Открыть все разделы"
        >
          <Icon name="more" />
          <span>Ещё</span>
        </AppButton>
      </nav>
      {more && (
        <Modal title="Ещё для вашего стиля" onClose={() => setMore(false)}>
          <nav className="more-menu">
            <AppButton
              className="more-menu-link"
              disabled={!ready}
              onClick={() => {
                setMore(false);
                setSearching(true);
              }}
            >
              <Icon name="search" />
              <span>
                <strong>Найти в MyCloset</strong>
                <small>Вещи, образы и покупки</small>
              </span>
              <Icon name="arrow-right" />
            </AppButton>
            {moreMenuItems.map((item) => (
              <Link
                className="more-menu-link"
                key={item.key}
                href={item.href}
                data-nav={item.key}
                onClick={() => setMore(false)}
              >
                <Icon name={item.icon} />
                <span>
                  <strong>{item.label}</strong>
                  <small>{item.description}</small>
                </span>
                <Icon name="arrow-right" />
              </Link>
            ))}
            <SaveIndicator onClick={() => setMore(false)} />
          </nav>
        </Modal>
      )}
      {adding && ready && <ItemForm key={ownerId || 'guest'} onClose={() => setAdding(false)} />}
      {searching && ready && (
        <QuickSearch key={ownerId || 'guest'} onClose={() => setSearching(false)} />
      )}
    </>
  );
}
