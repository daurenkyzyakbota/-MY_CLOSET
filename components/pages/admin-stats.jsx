'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useSocial } from '@/components/providers/social-provider.jsx';
import { SocialNotice } from '@/components/social/social-common.jsx';
import { AppButton } from '@/components/ui/app-button.jsx';
import { Icon, Loading } from '@/components/ui/ui.jsx';

const PERIODS = [
  [7, '7 дней'],
  [30, '30 дней'],
  [90, '90 дней'],
];
const KPIS = [
  ['newUsers', 'Новых пользователей', 'users'],
  ['activeUsers', 'Активных пользователей', 'sparkle'],
  ['posts', 'Публикаций', 'outfits'],
  ['comments', 'Комментариев', 'message'],
  ['likes', 'Лайков', 'heart'],
  ['messages', 'Сообщений в чатах', 'send'],
];
const CHARTS = [
  ['users', 'Регистрации'],
  ['posts', 'Публикации'],
  ['comments', 'Комментарии'],
  ['likes', 'Лайки'],
];

const dayLabel = (day, long = false) =>
  new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric',
    month: long ? 'long' : 'short',
    timeZone: 'UTC',
  }).format(new Date(`${day}T00:00:00Z`));
const number = (value) => new Intl.NumberFormat('ru-RU').format(value);
const plural = (n, one, few, many) =>
  n % 10 === 1 && n % 100 !== 11
    ? one
    : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14)
      ? few
      : many;

function browserTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function Trend({ value, previous, days }) {
  if (!previous && !value) return <small className="admin-trend">без изменений</small>;
  if (!previous) return <small className="admin-trend is-up">новое за {days} дн.</small>;
  const change = Math.round(((value - previous) / previous) * 100);
  const direction = change > 0 ? 'is-up' : change < 0 ? 'is-down' : '';
  return (
    <small className={`admin-trend ${direction}`}>
      <span aria-hidden="true">{change > 0 ? '▲' : change < 0 ? '▼' : '•'}</span>{' '}
      {change > 0 ? '+' : ''}
      {change}% к прошлым {days} дн.
    </small>
  );
}

/** One metric per chart, so every bar shares the same scale and needs no legend. */
function DailyBars({ data, field, title }) {
  const [hover, setHover] = useState(null);
  const width = 600;
  const height = 150;
  const top = 16;
  const bottom = 22;
  const left = 4;
  const plot = height - top - bottom;
  const max = Math.max(1, ...data.map((row) => row[field]));
  const slot = (width - left) / Math.max(1, data.length);
  const gap = data.length > 40 ? 1 : 2;
  const barWidth = Math.max(1, slot - gap);
  const radius = Math.min(4, barWidth / 2);
  const total = data.reduce((sum, row) => sum + row[field], 0);
  const bar = (value, index) => {
    const h = value ? Math.max(2, (value / max) * plot) : 0;
    const x = left + index * slot + gap / 2;
    const y = top + plot - h;
    if (!h) return null;
    const r = Math.min(radius, h);
    return `M${x},${top + plot}V${y + r}Q${x},${y} ${x + r},${y}H${x + barWidth - r}Q${x + barWidth},${y} ${x + barWidth},${y + r}V${top + plot}Z`;
  };
  const ticks = data.length
    ? [0, Math.floor((data.length - 1) / 2), data.length - 1].filter(
        (value, index, list) => list.indexOf(value) === index,
      )
    : [];
  const hovered = hover === null ? null : data[hover];
  return (
    <section className="admin-card admin-chart" aria-label={title}>
      <div className="admin-chart-head">
        <h3>{title}</h3>
        <strong>{number(total)}</strong>
      </div>
      <div className="admin-chart-plot" onMouseLeave={() => setHover(null)}>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`${title}: всего ${number(total)}, максимум за день ${number(max)}`}
        >
          <line className="admin-chart-grid" x1={left} x2={width} y1={top} y2={top} />
          <line className="admin-chart-axis" x1={left} x2={width} y1={top + plot} y2={top + plot} />
          {data.map((row, index) => {
            const path = bar(row[field], index);
            return path ? (
              <path
                key={row.day}
                d={path}
                className={`admin-chart-bar${hover === index ? ' is-hovered' : ''}`}
              />
            ) : null;
          })}
          {data.map((row, index) => (
            <rect
              key={`hit-${row.day}`}
              x={left + index * slot}
              y={0}
              width={slot}
              height={height}
              fill="transparent"
              onMouseEnter={() => setHover(index)}
              onTouchStart={() => setHover(index)}
            />
          ))}
        </svg>
        <span className="admin-chart-max">{number(max)}</span>
        <div className="admin-chart-ticks" aria-hidden="true">
          {ticks.map((index) => (
            <span
              key={index}
              style={{ left: `${((index + 0.5) / data.length) * 100}%` }}
              className={index === 0 ? 'is-first' : index === data.length - 1 ? 'is-last' : ''}
            >
              {dayLabel(data[index].day)}
            </span>
          ))}
        </div>
        {hovered && (
          <div
            className="admin-chart-tooltip"
            style={{ left: `${((hover + 0.5) / data.length) * 100}%` }}
            role="status"
          >
            <span>{dayLabel(hovered.day, true)}</span>
            <strong>{number(hovered[field])}</strong>
          </div>
        )}
      </div>
    </section>
  );
}

function RankList({ title, items, empty, render }) {
  const max = Math.max(1, ...items.map((item) => item.value));
  return (
    <section className="admin-card admin-rank" aria-label={title}>
      <h3>{title}</h3>
      {items.length ? (
        <ol>
          {items.map((item) => (
            <li key={item.key}>
              <span className="admin-rank-label">{render(item)}</span>
              <span className="admin-rank-value">{number(item.value)}</span>
              <span className="admin-rank-bar" aria-hidden="true">
                <span style={{ width: `${(item.value / max) * 100}%` }} />
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="admin-muted">{empty}</p>
      )}
    </section>
  );
}

export default function AdminStats() {
  const { request } = useSocial();
  const requestRef = useRef(request);
  requestRef.current = request;
  const [days, setDays] = useState(30);
  const [state, setState] = useState({ data: null, error: '', loading: true });
  const load = useCallback(
    async (signal) => {
      setState((current) => ({ ...current, loading: true, error: '' }));
      try {
        const data = await requestRef.current(
          'admin.stats',
          { days, timeZone: browserTimeZone() },
          { signal },
        );
        if (!signal?.aborted) setState({ data, error: '', loading: false });
      } catch (cause) {
        if (cause.name !== 'AbortError' && !signal?.aborted)
          setState((current) => ({ ...current, error: cause.message, loading: false }));
      }
    },
    [days],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);
  const { data } = state;

  return (
    <div className="admin-stats-page" aria-busy={state.loading}>
      <div className="admin-stats-toolbar">
        <div className="social-segmented" role="group" aria-label="Период статистики">
          {PERIODS.map(([value, label]) => (
            <AppButton
              key={value}
              className={`btn btn-ghost${days === value ? ' is-selected' : ''}`}
              aria-pressed={days === value}
              onClick={() => setDays(value)}
            >
              {label}
            </AppButton>
          ))}
        </div>
        {data && (
          <small className="admin-muted">
            С {dayLabel(data.daily[0]?.day || data.since.slice(0, 10), true)} по сегодня
          </small>
        )}
      </div>
      <SocialNotice error onRetry={() => load()}>
        {state.error}
      </SocialNotice>
      {!data ? (
        state.error ? null : (
          <Loading />
        )
      ) : (
        <>
          <div className="admin-kpis">
            {KPIS.map(([key, label, icon]) => (
              <div className="stat-card admin-kpi" key={key}>
                <span className="stat-icon">
                  <Icon name={icon} />
                </span>
                <strong>{number(data.period[key].value)}</strong>
                <span>{label}</span>
                <Trend {...data.period[key]} days={data.days} />
              </div>
            ))}
          </div>

          <h2 className="admin-stats-heading">По дням</h2>
          <div className="admin-charts">
            {CHARTS.map(([field, title]) => (
              <DailyBars key={field} data={data.daily} field={field} title={title} />
            ))}
          </div>
          <details className="admin-card admin-stats-table">
            <summary>Показать таблицей</summary>
            <div className="admin-table-scroll">
              <table>
                <thead>
                  <tr>
                    <th scope="col">День</th>
                    {CHARTS.map(([field, title]) => (
                      <th scope="col" key={field}>
                        {title}
                      </th>
                    ))}
                    <th scope="col">Сообщения</th>
                  </tr>
                </thead>
                <tbody>
                  {[...data.daily].reverse().map((row) => (
                    <tr key={row.day}>
                      <th scope="row">{dayLabel(row.day, true)}</th>
                      {CHARTS.map(([field]) => (
                        <td key={field}>{number(row[field])}</td>
                      ))}
                      <td>{number(row.messages)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>

          <h2 className="admin-stats-heading">Что популярно</h2>
          <div className="admin-ranks">
            <RankList
              title="Популярные теги"
              empty="За этот период тегов не было."
              items={data.topTags.map((row) => ({ key: row.tag, value: row.count, ...row }))}
              render={(row) => (
                <Link href={`/community?tab=feed&tag=${encodeURIComponent(row.tag)}`}>
                  #{row.tag}
                </Link>
              )}
            />
            <RankList
              title="Авторы с большим числом лайков"
              empty="За этот период лайков не было."
              items={data.topAuthors.map((row) => ({
                key: row.username,
                value: row.likes,
                ...row,
              }))}
              render={(row) => (
                <>
                  <Link href={`/people/${encodeURIComponent(row.username)}`}>@{row.username}</Link>
                  <small className="admin-muted">
                    {' '}
                    · {row.posts} {plural(row.posts, 'публикация', 'публикации', 'публикаций')}
                  </small>
                </>
              )}
            />
            <RankList
              title="Популярные публикации"
              empty="За этот период публикаций не было."
              items={data.topPosts.map((row) => ({ key: row.id, value: row.likes, ...row }))}
              render={(row) => (
                <>
                  <Link href={`/community?tab=feed&post=${encodeURIComponent(row.id)}`}>
                    {row.title || 'Без названия'}
                  </Link>
                  <small className="admin-muted">
                    {' '}
                    · @{row.username} · {row.comments}{' '}
                    {plural(row.comments, 'комментарий', 'комментария', 'комментариев')}
                  </small>
                </>
              )}
            />
            <RankList
              title="Города участников"
              empty="Пока никто не указал город."
              items={data.cities.map((row) => ({ key: row.city, value: row.count, ...row }))}
              render={(row) => row.city}
            />
          </div>

          <h2 className="admin-stats-heading">Порядок и всего</h2>
          <div className="admin-ranks">
            <section className="admin-card admin-facts" aria-label="Жалобы">
              <h3>Жалобы за {data.days} дн.</h3>
              <dl>
                <div>
                  <dt>Поступило</dt>
                  <dd>{number(data.period.reports.value)}</dd>
                </div>
                <div>
                  <dt>На публикации / на профили</dt>
                  <dd>
                    {number(data.reports.posts)} / {number(data.reports.profiles)}
                  </dd>
                </div>
                <div>
                  <dt>Скрыто или заблокировано</dt>
                  <dd>{number(data.reports.removed)}</dd>
                </div>
                <div>
                  <dt>Отклонено</dt>
                  <dd>{number(data.reports.dismissed)}</dd>
                </div>
                <div>
                  <dt>Ждут решения сейчас</dt>
                  <dd>
                    <Link href="/admin/reports">{number(data.totals.openReports)}</Link>
                  </dd>
                </div>
              </dl>
            </section>
            <section className="admin-card admin-facts" aria-label="Всего в сообществе">
              <h3>Всего в сообществе</h3>
              <dl>
                <div>
                  <dt>Пользователей</dt>
                  <dd>{number(data.totals.users)}</dd>
                </div>
                <div>
                  <dt>Публикаций / из них опросов</dt>
                  <dd>
                    {number(data.totals.posts)} / {number(data.totals.polls)}
                  </dd>
                </div>
                <div>
                  <dt>Комментариев / лайков</dt>
                  <dd>
                    {number(data.totals.comments)} / {number(data.totals.likes)}
                  </dd>
                </div>
                <div>
                  <dt>Историй сейчас</dt>
                  <dd>{number(data.totals.liveStories)}</dd>
                </div>
                <div>
                  <dt>Голосов в опросах за период</dt>
                  <dd>{number(data.period.votes.value)}</dd>
                </div>
                <div>
                  <dt>Новых подписок за период</dt>
                  <dd>{number(data.period.follows.value)}</dd>
                </div>
                <div>
                  <dt>Администраторов / заблокировано</dt>
                  <dd>
                    {number(data.totals.admins)} / {number(data.totals.banned)}
                  </dd>
                </div>
              </dl>
            </section>
          </div>
        </>
      )}
    </div>
  );
}
