'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useCloset } from '@/components/providers/closet-provider.jsx';
import { useCloudSync } from '@/components/providers/cloud-sync-provider.jsx';
import { AppButton } from '@/components/ui/app-button.jsx';
import { Field, Icon, Loading, PageHeader } from '@/components/ui/ui.jsx';
import AccountSocialPanel from '@/components/social/account-social-panel.jsx';
import AccountDetails from '@/components/account/account-details.jsx';
import CloudConflictResolver from '@/components/account/cloud-conflict-resolver.jsx';
import AccountSessions from '@/components/account/account-sessions.jsx';
import CloudPhotoStorage from '@/components/account/cloud-photo-storage.jsx';

const titles = {
  signin: 'С возвращением',
  signup: 'Создайте свой аккаунт',
  forgot: 'Восстановить пароль',
  reset: 'Новый пароль',
  verify: 'Подтвердите почту',
};

export default function AccountPage() {
  const closet = useCloset();
  const cloud = useCloudSync();
  const [mode, setMode] = useState('signin');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [repeatPassword, setRepeatPassword] = useState('');
  const [code, setCode] = useState('');
  const [token, setToken] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [working, setWorking] = useState(false);
  const [formError, setFormError] = useState('');
  const [success, setSuccess] = useState('');

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const resetToken = params.get('token');
    if (resetToken && resetToken.length <= 2048) {
      setToken(resetToken);
      setMode('reset');
    } else if (params.get('mode') === 'signup') setMode('signup');
    if (params.get('error') === 'INVALID_TOKEN')
      setFormError('Ссылка восстановления устарела. Запросите новое письмо.');
  }, []);
  useEffect(() => {
    setPassword('');
    setRepeatPassword('');
    setShowPassword(false);
  }, [mode]);
  useEffect(() => {
    setPassword('');
    setRepeatPassword('');
  }, [cloud.user?.id]);
  const busy = working || cloud.busy;
  function switchMode(value) {
    setMode(value);
    setFormError('');
    setSuccess('');
  }

  async function action(work) {
    if (busy || cloud.requiresHttps) return;
    setWorking(true);
    setFormError('');
    setSuccess('');
    try {
      return await work();
    } catch (cause) {
      if (cause.name !== 'AbortError') {
        if (
          mode === 'signin' &&
          ['EMAIL_NOT_VERIFIED', 'email_not_confirmed'].includes(cause.code)
        ) {
          setMode('verify');
          setCode('');
          setSuccess('Для входа нужно подтвердить почту. Запросите код кнопкой ниже.');
        } else setFormError(cause.message || 'Не удалось выполнить действие.');
      }
    } finally {
      setWorking(false);
    }
  }

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    if (['signup', 'reset'].includes(mode) && password !== repeatPassword) {
      setFormError('Пароли не совпадают. Проверьте оба поля.');
      return;
    }
    await action(async () => {
      if (mode === 'signin') {
        await cloud.signIn({ email: email.trim(), password });
        setPassword('');
      } else if (mode === 'signup') {
        const result = await cloud.signUp({ name: name.trim(), email: email.trim(), password });
        setPassword('');
        setRepeatPassword('');
        if (result.needsVerification) {
          setMode('verify');
          setSuccess('Аккаунт создан. Для подтверждения почты запросите код кнопкой ниже.');
        } else setSuccess('Аккаунт создан. Гардероб будет сохраняться в нём автоматически.');
      } else if (mode === 'forgot') {
        await cloud.requestPasswordReset(email.trim());
        setSuccess(
          'Если аккаунт с этой почтой существует, на неё придёт письмо для восстановления пароля. Проверьте также папку «Спам».',
        );
      } else if (mode === 'verify') {
        await cloud.verifyEmailCode(email.trim(), code.trim());
        setCode('');
        setMode('signin');
        setSuccess('Почта подтверждена. Теперь можно войти в аккаунт.');
      } else if (mode === 'reset') {
        await cloud.resetPassword(token, password);
        setToken('');
        setMode('signin');
        setSuccess('Пароль обновлён. Войдите с новым паролем.');
        const url = new URL(window.location.href);
        url.searchParams.delete('token');
        url.searchParams.delete('error');
        window.history.replaceState(
          window.history.state,
          '',
          `${url.pathname}${url.search}${url.hash}`,
        );
      }
    });
  }

  if (!closet.ready || cloud.configured === null || cloud.sessionLoading) return <Loading />;
  const signedIn = cloud.user && !cloud.requiresHttps && !['verify', 'reset'].includes(mode);

  return (
    <section className="account-page">
      <PageHeader
        title="Мой аккаунт"
        description="Ваши вещи, фотографии, образы и общение — в одном аккаунте на ваших устройствах."
      />
      {cloud.requiresHttps && (
        <section className="settings-card account-https-notice" role="note">
          <Icon name="lock" />
          <h2>Для входа нужна защищённая ссылка</h2>
          <p>
            Для входа с телефона нужна HTTPS-ссылка; здесь можно работать с локальным гардеробом без
            аккаунта.
          </p>
          <div className="account-actions">
            <Link className="btn btn-secondary" href="/wardrobe">
              Открыть гардероб
            </Link>
            <Link className="btn btn-ghost" href="/devices">
              Подключить устройство
            </Link>
          </div>
        </section>
      )}
      {cloud.configured === false ? (
        <div className="settings-card account-unavailable">
          <Icon name="cloud" size={32} />
          <h2>Облако пока недоступно</h2>
          <p>
            {cloud.configError
              ? 'Не удалось проверить подключение к сервису аккаунтов. Повторите проверку, когда появится сеть.'
              : 'Этот сервер ещё не подключён к сервису аккаунтов.'}{' '}
            Гардероб и все изменения продолжают сохраняться на этом устройстве.
          </p>
          {cloud.configError && <p className="footnote">{cloud.configError}</p>}
          {!cloud.configError && (
            <p className="footnote">
              Чтобы включить вход на этом компьютере, откройте папку сайта, запустите «Настроить
              аккаунт.cmd», вставьте ссылку на базу из Neon и перезапустите сайт.
            </p>
          )}
          <AppButton className="btn btn-primary" onClick={cloud.refreshConfiguration} disabled={!cloud.online}>
            <Icon name="refresh" />
            Проверить подключение
          </AppButton>
          <AppButton className="btn btn-secondary" onClick={closet.exportBackup}>
            <Icon name="download" />
            Скачать резервную копию
          </AppButton>
        </div>
      ) : signedIn ? (
        <>
          <section className="settings-card account-summary" aria-label="Ваш аккаунт">
            <div className="account-identity">
              <span className="account-avatar">
                <Icon name="user" size={26} />
              </span>
              <div>
                <h2>{cloud.user.name || 'Мой аккаунт'}</h2>
                <p className="account-email">{cloud.user.email}</p>
              </div>
            </div>
            <div className="account-summary-side">
              <span
                className={`account-save-pill is-${cloud.saveStatus}`}
                role="status"
                aria-live="polite"
                data-cloud-status={cloud.status}
                data-save-status={cloud.saveStatus}
                title="Вещи, фотографии, образы и настройки хранятся в аккаунте и открываются на любом устройстве после входа."
              >
                <Icon
                  name={
                    cloud.saveStatus === 'saved'
                      ? 'check'
                      : ['conflict', 'error'].includes(cloud.saveStatus)
                        ? 'warning'
                        : 'cloud'
                  }
                  size={16}
                />
                {cloud.saveMessage}
              </span>
              <AppButton
                className="btn btn-secondary"
                disabled={busy}
                onClick={() => action(cloud.signOut)}
              >
                Выйти
              </AppButton>
            </div>
            {cloud.user.emailVerified === false && (
              <p className="footnote account-summary-note">
                Почта ещё не подтверждена.{' '}
                <AppButton
                  className="btn btn-ghost"
                  disabled={busy}
                  onClick={() => {
                    setEmail(cloud.user.email);
                    switchMode('verify');
                  }}
                >
                  Подтвердить почту
                </AppButton>
              </p>
            )}
            {cloud.error && cloud.status === 'error' && (
              <p className="notice notice-error account-summary-note" role="alert">
                {cloud.error} Мы повторим сохранение автоматически.
              </p>
            )}
            {cloud.status === 'conflict' && (
              <div className="account-summary-note" id="cloud-sync">
                <CloudConflictResolver />
              </div>
            )}
          </section>
          <AccountDetails />
          <AccountSocialPanel />
          <AccountSessions />
          <CloudPhotoStorage />
          <details className="settings-card account-backup">
            <summary>Резервная копия</summary>
            <p className="footnote">
              Гардероб и так хранится в аккаунте. При желании можно скачать его копию в файл.
            </p>
            <AppButton className="btn btn-secondary" onClick={closet.exportBackup}>
              <Icon name="download" />
              Скачать копию
            </AppButton>
          </details>
        </>
      ) : (
        <div className="row g-4 account-layout">
          <div className="col-12 col-lg-6">
            <section className="settings-card account-card">
              {['signin', 'signup'].includes(mode) && (
                <div className="account-tabs" role="group" aria-label="Действие с аккаунтом">
                  {[
                    ['signin', 'Войти'],
                    ['signup', 'Регистрация'],
                  ].map(([value, label]) => (
                    <AppButton
                      key={value}
                      aria-pressed={mode === value}
                      className={`btn ${mode === value ? 'btn-primary' : 'btn-ghost'}`}
                      disabled={busy}
                      onClick={() => {
                        switchMode(value);
                      }}
                    >
                      {label}
                    </AppButton>
                  ))}
                </div>
              )}
              <h2>{titles[mode]}</h2>
              {mode === 'signup' && (
                <p className="footnote">
                  Укажите имя, почту и придумайте пароль, затем нажмите «Создать аккаунт». После
                  создания аккаунта вы сможете подтвердить почту в его настройках.
                </p>
              )}
              {mode === 'verify' && (
                <p className="footnote">
                  Код подтверждает почту уже созданного аккаунта. Если вы ещё не регистрировались,
                  сначала создайте аккаунт. Затем запросите код кнопкой ниже.
                </p>
              )}
              <form id="account-form" onSubmit={submit}>
                <fieldset className="form-fieldset" disabled={busy || cloud.requiresHttps}>
                  <div className="form-grid">
                    {mode === 'signup' && (
                      <Field label="Как к вам обращаться?" className="field-full">
                        <input
                          name="name"
                          required
                          maxLength={80}
                          autoComplete="name"
                          value={name}
                          onChange={(event) => setName(event.target.value)}
                        />
                      </Field>
                    )}
                    {mode !== 'reset' && (
                      <Field label="Электронная почта" className="field-full">
                        <input
                          name="email"
                          type="email"
                          required
                          maxLength={254}
                          autoComplete="email"
                          readOnly={mode === 'verify' && !!cloud.user}
                          value={email}
                          onChange={(event) => setEmail(event.target.value)}
                        />
                      </Field>
                    )}
                    {['signin', 'signup', 'reset'].includes(mode) && (
                      <Field
                        label={mode === 'reset' ? 'Новый пароль' : 'Пароль'}
                        className="field-full"
                        hint={mode === 'signin' ? undefined : 'Не менее 8 символов.'}
                      >
                        <input
                          name="password"
                          type={showPassword ? 'text' : 'password'}
                          required
                          minLength={8}
                          maxLength={128}
                          autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
                          value={password}
                          onChange={(event) => setPassword(event.target.value)}
                        />
                      </Field>
                    )}
                    {['signup', 'reset'].includes(mode) && (
                      <Field label="Повторите пароль" className="field-full">
                        <input
                          name="repeatPassword"
                          type={showPassword ? 'text' : 'password'}
                          required
                          minLength={8}
                          maxLength={128}
                          autoComplete="new-password"
                          value={repeatPassword}
                          onChange={(event) => setRepeatPassword(event.target.value)}
                        />
                      </Field>
                    )}
                    {mode === 'verify' && (
                      <Field label="Код из письма" className="field-full">
                        <input
                          name="code"
                          inputMode="numeric"
                          autoComplete="one-time-code"
                          required
                          minLength={4}
                          maxLength={12}
                          value={code}
                          onChange={(event) => setCode(event.target.value)}
                        />
                      </Field>
                    )}
                  </div>
                  {['signin', 'signup', 'reset'].includes(mode) && (
                    <label className="account-show-password">
                      <input
                        type="checkbox"
                        checked={showPassword}
                        onChange={(event) => setShowPassword(event.target.checked)}
                      />
                      Показать пароль
                    </label>
                  )}
                </fieldset>
                {formError && (
                  <p className="notice notice-error" role="alert">
                    {formError}
                  </p>
                )}
                {cloud.authError && (
                  <p className="notice notice-error" role="alert">
                    {cloud.authError}
                    <AppButton
                      className="btn btn-ghost"
                      disabled={busy}
                      onClick={() => action(cloud.refreshSession)}
                    >
                      Проверить вход ещё раз
                    </AppButton>
                  </p>
                )}
                {success && (
                  <p className="notice notice-success" role="status">
                    {success}
                  </p>
                )}
                <div className="form-actions">
                  <AppButton
                    className="btn btn-primary"
                    type="submit"
                    disabled={busy || cloud.requiresHttps}
                  >
                    {working
                      ? 'Подождите…'
                      : {
                          signin: 'Войти в аккаунт',
                          signup: 'Создать аккаунт',
                          forgot: 'Отправить письмо',
                          verify: 'Подтвердить почту',
                          reset: 'Сохранить новый пароль',
                        }[mode]}
                  </AppButton>
                </div>
              </form>
              <div className="account-auth-links">
                {mode === 'signin' && (
                  <>
                    <AppButton
                      className="btn btn-ghost"
                      disabled={busy}
                      onClick={() => {
                        switchMode('forgot');
                      }}
                    >
                      Забыли пароль?
                    </AppButton>
                  </>
                )}
                {mode === 'verify' && (
                  <AppButton
                    className="btn btn-secondary"
                    disabled={busy || cloud.requiresHttps || !email.trim()}
                    onClick={() =>
                      action(async () => {
                        await cloud.sendVerificationCode(email.trim());
                        setSuccess(
                          'Запрос принят. Проверьте «Входящие» и «Спам». Код отправляется только для уже зарегистрированного адреса.',
                        );
                      })
                    }
                  >
                    Запросить код
                  </AppButton>
                )}
                {mode === 'verify' && (
                  <AppButton
                    className="btn btn-ghost"
                    disabled={busy}
                    onClick={() => switchMode('signup')}
                  >
                    Сначала создать аккаунт
                  </AppButton>
                )}
                {!['signin', 'signup'].includes(mode) && (
                  <AppButton
                    className="btn btn-ghost"
                    disabled={busy}
                    onClick={() => {
                      switchMode('signin');
                    }}
                  >
                    Вернуться ко входу
                  </AppButton>
                )}
              </div>
            </section>
          </div>
          <div className="col-12 col-lg-6">
            <section className="settings-card account-card account-intro">
              <span className="account-avatar">
                <Icon name="devices" size={28} />
              </span>
              <h2>Ваш гардероб рядом</h2>
              <p>Войдите с одной почтой на телефоне и компьютере — вещи, фото и образы откроются сами.</p>
              <ul>
                <li>Всё сохраняется в аккаунте автоматически, ничего нажимать не нужно.</li>
                <li>Изменения с разных устройств объединяются сами.</li>
                <li>Без интернета можно продолжать работу: изменения сохранятся, когда сеть вернётся.</li>
              </ul>
              <p className="footnote">
                Аккаунт MyCloset отдельный от ChatGPT. Для работы с сайтом аккаунт ChatGPT не нужен.
              </p>
              <AppButton className="btn btn-secondary" onClick={closet.exportBackup}>
                <Icon name="download" />
                Скачать резервную копию
              </AppButton>
            </section>
          </div>
        </div>
      )}
      {signedIn && formError && (
        <p className="notice notice-error" role="alert">
          {formError}
        </p>
      )}
      {signedIn && success && (
        <p className="notice notice-success" role="status">
          {success}
        </p>
      )}
    </section>
  );
}
