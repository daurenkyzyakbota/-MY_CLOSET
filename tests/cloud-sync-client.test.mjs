import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { emptyState, demoState } from '../lib/data/model.js';
import {
  createEmailDomainValidator,
  normalizeEmailAddress,
  validateRegistrationInput,
} from '../lib/cloud/email-validation.js';
import {
  canonicalSnapshotJson,
  hashSnapshot,
  planCloudSync,
  authErrorMessage,
  cloudRequiresHttps,
  assertCloudChoice,
  CLOUD_OWNER_KEY,
  CLOUD_CONNECTION_PREFIX,
  readCloudConnection,
  writeCloudConnection,
  fetchCloudStatus,
  fetchCloudWardrobe,
  uploadCloudWardrobe,
  wardrobeSummary,
  wardrobeHasContent,
  accountCloudSetup,
  cloudSaveStatus,
} from '../lib/cloud/cloud-sync-client.js';

const updatedAt = '2026-10-30T12:00:00.000Z';
const hash = (character) => character.repeat(64);
const base = { userId: 'user-a', connected: true, revision: 3, lastHash: hash('a') };
const cloud = (changes) => ({
  snapshot: emptyState(),
  revision: 3,
  hash: hash('a'),
  updatedAt,
  ...changes,
});
const response = (data, status = 200) => Response.json(data, { status });
function memoryStorage() {
  const values = new Map();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}

test('canonical hashes survive JSONB object-key reordering and preserve ordered lists', async () => {
  const state = demoState();
  state.profile.name = 'Бота 👗';
  const reordered = JSON.parse(JSON.stringify(state), (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .reverse()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
  const expected = createHash('sha256').update(canonicalSnapshotJson(state), 'utf8').digest('hex');
  assert.equal(await hashSnapshot(state), expected);
  assert.equal(await hashSnapshot(reordered), expected);
  reordered.items.reverse();
  assert.notEqual(await hashSnapshot(reordered), expected);
});

test('LAN HTTP fallback hashes exactly like Web Crypto without a secure context', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const state = emptyState();
  state.profile.name = 'Кызылорда 👗';
  const expected = await hashSnapshot(state);
  try {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
    assert.equal(await hashSnapshot(state), expected);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor);
    else delete globalThis.crypto;
  }
});

test('sync planning never replaces simultaneous local and remote changes', () => {
  assert.equal(planCloudSync(null, cloud(), hash('a')), 'disconnected');
  assert.equal(planCloudSync(base, cloud(), hash('a')), 'acknowledge');
  assert.equal(planCloudSync(base, cloud(), hash('b')), 'upload');
  assert.equal(planCloudSync(base, cloud({ revision: 4, hash: hash('c') }), hash('a')), 'download');
  assert.equal(planCloudSync(base, cloud({ revision: 4, hash: hash('c') }), hash('b')), 'conflict');
  assert.equal(
    planCloudSync(base, cloud({ revision: 4, hash: hash('b') }), hash('b')),
    'acknowledge',
  );
  assert.equal(
    planCloudSync(base, cloud({ snapshot: null, revision: 0, hash: '' }), hash('a')),
    'conflict',
  );
  assert.equal(planCloudSync(base, cloud({ revision: 2 }), hash('b')), 'conflict');
});

test('metadata-only polls avoid photo downloads while still recognizing dirty local changes', () => {
  const unchanged = { notModified: true, revision: 3, hash: hash('a'), updatedAt };
  assert.equal(planCloudSync(base, unchanged, hash('a')), 'acknowledge');
  assert.equal(planCloudSync(base, unchanged, hash('b')), 'upload');
});

test('connection preferences contain only metadata and cannot bind another account to local data', () => {
  const storage = memoryStorage();
  assert.equal(writeCloudConnection(storage, base), true);
  assert.deepEqual(readCloudConnection(storage, 'user-a'), base);
  assert.equal(readCloudConnection(storage, 'user-b'), null);
  const saved = JSON.parse(storage.getItem(CLOUD_CONNECTION_PREFIX + 'user-a'));
  assert.deepEqual(Object.keys(saved).sort(), ['connected', 'lastHash', 'revision', 'userId']);
  writeCloudConnection(storage, { ...base, userId: 'user-b' });
  assert.equal(readCloudConnection(storage, 'user-a'), null);
  assert.equal(readCloudConnection(storage, 'user-b').userId, 'user-b');
  writeCloudConnection(storage, { ...base, userId: 'user-b', connected: false });
  assert.equal(storage.getItem(CLOUD_OWNER_KEY), null);
  assert.equal(readCloudConnection(storage, 'user-b'), null);
});

test('blocked or malformed browser preferences require consent again without crashing', () => {
  const blocked = {
    getItem() {
      throw new Error('SecurityError');
    },
    setItem() {
      throw new Error('QuotaExceededError');
    },
  };
  assert.equal(readCloudConnection(blocked, 'user-a'), null);
  assert.equal(writeCloudConnection(blocked, base), false);
  for (const raw of [
    '{bad',
    '[]',
    'null',
    JSON.stringify({ ...base, revision: -1 }),
    JSON.stringify({ ...base, lastHash: 'bad' }),
    JSON.stringify({ ...base, userId: 'user-b' }),
  ]) {
    const storage = memoryStorage();
    storage.setItem(CLOUD_OWNER_KEY, 'user-a');
    storage.setItem(CLOUD_CONNECTION_PREFIX + 'user-a', raw);
    assert.equal(readCloudConnection(storage, 'user-a'), null);
  }
});

test('verified GET uses same-origin credentials and the account race guard, and validates the returned snapshot', async () => {
  const snapshot = demoState();
  const serverHash = await hashSnapshot(snapshot);
  const requests = [];
  const result = await fetchCloudWardrobe({
    userId: 'user-a',
    fetcher: async (path, options) => {
      requests.push({ path, options });
      return response({ snapshot, revision: 1, hash: serverHash, updatedAt });
    },
  });
  assert.deepEqual(result.snapshot, snapshot);
  assert.equal(requests[0].path, '/api/cloud/wardrobe');
  assert.equal(requests[0].options.headers['X-MyCloset-Account'], 'user-a');
  assert.equal(requests[0].options.credentials, 'same-origin');
  assert.equal(requests[0].options.cache, 'no-store');
  await assert.rejects(
    fetchCloudWardrobe({
      userId: 'user-a',
      fetcher: async () => response({ snapshot, revision: 1, hash: hash('f'), updatedAt }),
    }),
    /целостность/,
  );
});

test('unchanged revision responses require the exact requested revision and do not include a snapshot', async () => {
  const result = await fetchCloudWardrobe({
    userId: 'user-a',
    knownRevision: 3,
    fetcher: async (path) => {
      assert.equal(path, '/api/cloud/wardrobe?revision=3');
      return response({ notModified: true, revision: 3, hash: hash('a'), updatedAt });
    },
  });
  assert.deepEqual(result, { notModified: true, revision: 3, hash: hash('a'), updatedAt });
  assert.equal(Object.hasOwn(result, 'snapshot'), false);
  await assert.rejects(
    fetchCloudWardrobe({
      knownRevision: 3,
      fetcher: async () => response({ notModified: true, revision: 4, hash: hash('a'), updatedAt }),
    }),
    /версию/,
  );
});

test('uploads carry only optimistic revision and validated wardrobe; response hash and revision must match', async () => {
  const snapshot = demoState();
  const before = structuredClone(snapshot);
  const serverHash = await hashSnapshot(snapshot);
  const result = await uploadCloudWardrobe(snapshot, 3, {
    userId: 'user-a',
    fetcher: async (path, options) => {
      assert.equal(path, '/api/cloud/wardrobe');
      assert.equal(options.method, 'POST');
      const body = JSON.parse(options.body);
      assert.deepEqual(Object.keys(body).sort(), ['revision', 'snapshot']);
      assert.equal(body.revision, 3);
      assert.deepEqual(body.snapshot, snapshot);
      assert.equal(options.headers['X-MyCloset-Account'], 'user-a');
      return response({ revision: 4, hash: serverHash, updatedAt });
    },
  });
  assert.equal(result.revision, 4);
  assert.deepEqual(snapshot, before);
  await assert.rejects(
    uploadCloudWardrobe(snapshot, 3, {
      fetcher: async () => response({ revision: 3, hash: serverHash, updatedAt }),
    }),
    /подтвердить/,
  );
});

test('authentication loss, account changes, CAS conflicts and network failures stay explicit', async () => {
  for (const [status, code, match] of [
    [401, '', /Войдите/],
    [409, 'ACCOUNT_CHANGED', /Аккаунт изменился/],
    [409, 'REVISION_CONFLICT', /уже есть изменения/],
    [413, '', /размер/],
  ]) {
    await assert.rejects(
      fetchCloudWardrobe({ fetcher: async () => response({ code }, status) }),
      (error) => error.status === status && error.code === code && match.test(error.message),
    );
  }
  await assert.rejects(
    fetchCloudWardrobe({
      fetcher: async () => {
        throw new TypeError('Failed to fetch');
      },
    }),
    /Изменения остаются/,
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    fetchCloudWardrobe({
      signal: controller.signal,
      fetcher: async () => {
        throw new DOMException('Cancelled', 'AbortError');
      },
    }),
    { name: 'AbortError' },
  );
});

test('malformed JSON envelopes preserve authorization errors instead of losing HTTP status to a TypeError', async () => {
  for (const value of [null, [], 'unexpected', 42]) {
    await assert.rejects(
      fetchCloudWardrobe({ fetcher: async () => response(value, 401) }),
      (error) => error.name === 'CloudSyncError' && error.status === 401 && /Войдите/.test(error.message),
    );
    for (const operation of [fetchCloudStatus, fetchCloudWardrobe])
      await assert.rejects(
        operation({ fetcher: async () => response(value) }),
        (error) => error.name === 'CloudSyncError' && error.code === 'INVALID_RESPONSE',
      );
  }
  await assert.rejects(
    uploadCloudWardrobe(emptyState(), 0, { fetcher: async () => response(null) }),
    (error) => error.name === 'CloudSyncError' && error.code === 'INVALID_RESPONSE',
  );
});

test('configuration and consent summaries describe every persisted collection without fake counts', async () => {
  assert.deepEqual(
    await fetchCloudStatus({ fetcher: async () => response({ configured: true }) }),
    { configured: true },
  );
  await assert.rejects(
    fetchCloudStatus({ fetcher: async () => response({ configured: 'yes' }) }),
    /доступность/,
  );
  assert.match(wardrobeSummary(null), /пока нет/);
  const state = emptyState();
  assert.equal(
    wardrobeSummary(state),
    'Вещей: 0, образов: 0, планов: 0, покупок: 0. Отметок носки: 0.',
  );
});

test('real Neon normalized auth codes and upstream Better Auth codes receive the same useful Russian errors', () => {
  assert.equal(authErrorMessage({ code: 'invalid_credentials' }), 'Неверная почта или пароль.');
  assert.equal(
    authErrorMessage({ code: 'INVALID_EMAIL_OR_PASSWORD' }),
    'Неверная почта или пароль.',
  );
  assert.match(authErrorMessage({ code: 'email_exists' }), /уже существует/);
  assert.match(authErrorMessage({ code: 'email_not_confirmed' }), /Подтвердите почту/);
  assert.match(authErrorMessage({ code: 'over_request_rate_limit' }), /Слишком много/);
  assert.match(authErrorMessage({ code: 'INVALID_OTP' }), /Неверный код/);
});

test('signup validation reasons survive SDK normalization while unknown internals remain hidden', async () => {
  const failures = [];
  for (const operation of [
    () => normalizeEmailAddress('not-an-email'),
    () => normalizeEmailAddress('person@example.com'),
    () => validateRegistrationInput({ email: 'person@gmail.com', name: '', password: 'password123' }),
  ]) {
    try { operation(); } catch (error) { failures.push(error); }
  }
  for (const resolveMx of [
    async () => { throw Object.assign(new Error('Internal DNS path'), { code: 'ENOTFOUND' }); },
    async () => [{ exchange: '.', priority: 0 }],
    async () => { throw Object.assign(new Error('Internal DNS timeout'), { code: 'ETIMEOUT' }); },
  ]) {
    const validateDomain = createEmailDomainValidator({ resolveMx });
    try { await validateDomain('mail-provider.com'); } catch (error) { failures.push(error); }
  }
  assert.equal(failures.length, 6);
  assert.deepEqual(new Set(failures.map((error) => error.code)), new Set([
    'INVALID_EMAIL', 'RESERVED_EMAIL_DOMAIN', 'INVALID_NAME',
    'EMAIL_DOMAIN_NOT_FOUND', 'EMAIL_DOMAIN_NO_MAIL', 'EMAIL_DNS_UNAVAILABLE',
  ]));
  for (const failure of failures) {
    assert.equal(authErrorMessage(failure), failure.message);
    assert.equal(authErrorMessage({ code: 'validation_failed', message: failure.message }), failure.message);
    assert.equal(authErrorMessage({ code: 'feature_not_supported', message: failure.message }), failure.message);
  }
  const internal = 'Postgres password=private-value at internal-host';
  assert.equal(authErrorMessage({ code: 'validation_failed', message: internal }).includes(internal), false);
  assert.equal(authErrorMessage({ code: 'EMAIL_DOMAIN_NOT_FOUND', message: internal }).includes(internal), false);
  assert.equal(authErrorMessage({ code: 'constructor', message: internal }).includes(internal), false);
});

test('LAN HTTP clearly requires HTTPS while localhost development and genuine HTTPS remain enabled', () => {
  assert.equal(cloudRequiresHttps(new URL('http://192.168.10.3:3007/account'), false), true);
  assert.equal(cloudRequiresHttps(new URL('http://wardrobe.local/account'), false), true);
  for (const url of [
    'http://localhost:3007/account',
    'http://127.0.0.1:3007/account',
    'http://[::1]:3007/account',
    'http://dev.localhost:3007/account',
  ])
    assert.equal(cloudRequiresHttps(new URL(url), false), false);
  assert.equal(cloudRequiresHttps(new URL('https://mycloset.example/account'), true), false);
  assert.equal(cloudRequiresHttps(new URL('http://192.168.10.3:3007/account'), true), false);
});

test('cloud replacement consent rejects another account and changed local data, including photos', async () => {
  const snapshot = demoState();
  const choice = { userId: 'user-a', snapshot: structuredClone(snapshot) };
  const expectedHash = await hashSnapshot(snapshot);
  assert.equal(await assertCloudChoice(choice, 'user-a', snapshot), expectedHash);
  for (const userId of ['', 'user-b'])
    await assert.rejects(
      assertCloudChoice(choice, userId, snapshot),
      (error) => error.code === 'ACCOUNT_CHANGED' && error.status === 409,
    );
  await assert.rejects(
    assertCloudChoice(null, 'user-a', snapshot),
    (error) => error.code === 'ACCOUNT_CHANGED',
  );
  for (const change of [
    (state) => {
      state.profile.name = 'Изменённое имя';
    },
    (state) => {
      state.items[0].notes = 'Изменено после подтверждения';
    },
    (state) => {
      state.items[0].photo = 'data:image/png;base64,YWJj';
    },
    (state) => {
      state.outfits = [];
    },
  ]) {
    const changed = structuredClone(snapshot);
    change(changed);
    await assert.rejects(
      assertCloudChoice(choice, 'user-a', changed),
      (error) => error.code === 'LOCAL_CHANGED' && /подтверждения/.test(error.message),
    );
  }
  assert.deepEqual(choice.snapshot, snapshot);
});

test('first account setup opens a remote wardrobe in one action but never treats profile-only local data as disposable', () => {
  const remote = cloud({ snapshot: demoState() });
  assert.equal(accountCloudSetup(emptyState(), null), 'loading');
  assert.equal(accountCloudSetup(demoState(), { snapshot: null, revision: 0 }), 'create');
  assert.equal(accountCloudSetup(emptyState(), remote), 'open');
  assert.equal(accountCloudSetup(demoState(), remote), 'choose');
  assert.equal(wardrobeHasContent(emptyState()), false);
  for (const [field, value] of [
    ['name', 'Бота'], ['city', 'Алматы'], ['styles', 'casual'],
    ['colors', ['white']], ['location', { latitude: 0, longitude: 0 }],
  ]) {
    const local = emptyState();
    local.profile[field] = value;
    assert.equal(wardrobeHasContent(local), true, field);
    assert.equal(accountCloudSetup(local, remote), 'choose', field);
  }
  for (const collection of ['items', 'outfits', 'plans', 'shoppingList', 'wearLog', 'capsules', 'trips']) {
    const local = emptyState();
    local[collection] = [{ id: 'record' }];
    assert.equal(accountCloudSetup(local, remote), 'choose', collection);
  }
});

test('save indicator remains pending through debounce, upload and edits during a request, and reports failure honestly', () => {
  const saved = { ...base, lastHash: hash('a') };
  assert.equal(cloudSaveStatus(null, 'ready', hash('a')), 'disconnected');
  assert.equal(cloudSaveStatus(saved, 'ready', ''), 'saving');
  assert.equal(cloudSaveStatus(saved, 'ready', hash('b')), 'saving');
  assert.equal(cloudSaveStatus(saved, 'syncing', hash('a')), 'saving');
  assert.equal(cloudSaveStatus(saved, 'ready', hash('a'), { busy: true }), 'saving');
  const uploaded = { ...saved, lastHash: hash('b') };
  assert.equal(cloudSaveStatus(uploaded, 'ready', hash('c')), 'saving');
  assert.equal(cloudSaveStatus(uploaded, 'ready', hash('b')), 'saved');
  assert.equal(cloudSaveStatus(uploaded, 'ready', hash('c'), { online: false }), 'offline');
  assert.equal(cloudSaveStatus(uploaded, 'error', hash('b')), 'error');
  assert.equal(cloudSaveStatus(uploaded, 'conflict', hash('c')), 'conflict');
});

test('a service 503 keeps an honest message after the SDK normalizes it as an unsupported feature', () => {
  const message = 'Не удалось проверить аккаунт. Проверьте подключение и повторите попытку.';
  for (const error of [
    { code: 'AUTH_UNAVAILABLE', status: 503, message },
    { code: 'feature_not_supported', status: 403, message },
  ]) {
    assert.equal(
      authErrorMessage(error),
      'Сервис аккаунтов временно недоступен. Повторите попытку позже.',
    );
  }
  assert.equal(
    authErrorMessage({ code: 'feature_not_supported', message: 'Private infrastructure details' }),
    'Это действие пока недоступно в сервисе аккаунтов.',
  );
});

test('a signed-in device joins the account wardrobe without asking the user', async () => {
  const { planAutoConnect } = await import('../lib/cloud/cloud-sync-client.js');
  const empty = { version: 5, items: [], outfits: [] };
  const filled = { version: 5, items: [{ id: 'a', name: 'Платье' }], outfits: [] };
  assert.equal(planAutoConnect(empty, 'h1', null), 'wait');
  assert.equal(planAutoConnect(filled, 'h1', { revision: 0, hash: '', snapshot: null }), 'upload');
  assert.equal(planAutoConnect(empty, 'h1', { revision: 3, hash: 'h2', snapshot: filled }), 'download');
  assert.equal(planAutoConnect(filled, 'h2', { revision: 3, hash: 'h2', snapshot: filled }), 'acknowledge');
  assert.equal(planAutoConnect(filled, 'h1', { revision: 3, hash: 'h2', snapshot: empty }), 'upload');
  assert.equal(planAutoConnect(filled, 'h1', { revision: 3, hash: 'h2', snapshot: { ...filled, items: [{ id: 'b' }] } }), 'merge');
  assert.equal(planAutoConnect(filled, 'h1', { revision: 3, hash: 'h2', snapshot: { ...filled, items: [{ id: 'b' }] } }, 'local'), 'upload');
});
