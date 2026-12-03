import { createHash, randomUUID } from 'node:crypto';
import { consumeWriteQuota } from './quotas.js';
import { ADMIN_WRITE_ACTIONS, BANNED_ALLOWED_ACTIONS, adminDispatch, bannedError } from './admin.js';
import {
  SocialError,
  PAGE_SIZE,
  PUBLIC_ACTIONS,
  READ_ACTIONS,
  object,
  text,
  id,
  boolean,
  choice,
  username,
  profilePatch,
  postInput,
  feedFilters,
  FEED_PERIOD_DAYS,
  messageSearch,
  idempotencyKey,
  encodeCursor,
  decodeCursor,
  photo,
} from './validation.js';

const iso = (value) =>
  value instanceof Date ? value.toISOString() : new Date(value).toISOString();
const missing = () => new SocialError('Запись не найдена или больше недоступна.', 404, 'NOT_FOUND');
const forbidden = () => new SocialError('Это действие недоступно.', 403, 'FORBIDDEN');
const pair = (a, b) => [a, b].sort();
const cursorTime = (column) =>
  `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const friend = (a, b) =>
  `EXISTS (SELECT 1 FROM public.mycloset_relationships r WHERE r.user_a=LEAST(${a},${b}) AND r.user_b=GREATEST(${a},${b}) AND r.status='accepted')`;
const follows = (a, b) =>
  `EXISTS (SELECT 1 FROM public.mycloset_follows f WHERE f.follower_id=${a} AND f.followee_id=${b} AND f.status='accepted')`;
const blocked = (a, b) =>
  `EXISTS (SELECT 1 FROM public.mycloset_blocks b WHERE (b.blocker_id=${a} AND b.target_id=${b}) OR (b.blocker_id=${b} AND b.target_id=${a}))`;
const visiblePost = (viewer = '$1', post = 's', author = 'p') => `(
  NOT ${blocked(viewer, `${post}.user_id`)} AND (
    ${post}.user_id=${viewer} OR (
      ${author}.banned_at IS NULL AND
      (${post}.visibility='public' OR (${post}.visibility='friends' AND ${friend(viewer, `${post}.user_id`)}))
      AND (NOT ${author}.private OR ${friend(viewer, `${post}.user_id`)} OR ${follows(viewer, `${post}.user_id`)})
    )
  )
)`;
const profileProjection = `p.user_id,p.username,p.name,p.bio,p.city,p.styles,p.private,
  p.allow_messages,p.notifications,p.created_at,p.updated_at,(p.avatar<>'') AS has_avatar,
  p.role,p.banned_at,
  (SELECT count(*) FROM public.mycloset_relationships r WHERE r.status='accepted' AND (r.user_a=p.user_id OR r.user_b=p.user_id)) AS friend_count,
  (SELECT count(*) FROM public.mycloset_posts s WHERE s.user_id=p.user_id AND ${visiblePost()}) AS post_count,
  ${friend('$1', 'p.user_id')} AS is_friend,
  EXISTS(SELECT 1 FROM public.mycloset_blocks b WHERE b.blocker_id=$1 AND b.target_id=p.user_id) AS blocked_me,
  EXISTS(SELECT 1 FROM public.mycloset_blocks b WHERE b.blocker_id=p.user_id AND b.target_id=$1) AS blocked_other,
  (SELECT r.requester_id FROM public.mycloset_relationships r WHERE r.user_a=LEAST($1,p.user_id) AND r.user_b=GREATEST($1,p.user_id) AND r.status='pending') AS requester_id,
  (SELECT count(*) FROM public.mycloset_follows f WHERE f.followee_id=p.user_id AND f.status='accepted') AS follower_count,
  (SELECT count(*) FROM public.mycloset_follows f WHERE f.follower_id=p.user_id AND f.status='accepted') AS following_count,
  (SELECT f.status FROM public.mycloset_follows f WHERE f.follower_id=$1 AND f.followee_id=p.user_id) AS follow_status,
  ${follows('p.user_id', '$1')} AS follows_me`;

// Photos remain in the database and are read separately through permission-checked media routes.
const postProjection = `s.id,s.user_id,s.title,s.description,s.tags,s.visibility,s.created_at,s.updated_at,${cursorTime('s.created_at')} AS cursor_at,
  jsonb_set(s.snapshot,'{items}',COALESCE((
    SELECT jsonb_agg((item-'photo') || jsonb_build_object('hasPhoto',COALESCE(item->>'photo','')<>''))
    FROM jsonb_array_elements(s.snapshot->'items') item
  ),'[]'::jsonb)) AS snapshot,
  (SELECT count(*) FROM public.mycloset_likes l WHERE l.post_id=s.id) AS likes_count,
  (SELECT count(*) FROM public.mycloset_comments c WHERE c.post_id=s.id) AS comments_count,
  EXISTS(SELECT 1 FROM public.mycloset_likes l WHERE l.post_id=s.id AND l.user_id=$1) AS liked,
  EXISTS(SELECT 1 FROM public.mycloset_saved_posts v WHERE v.post_id=s.id AND v.user_id=$1) AS saved,
  (SELECT jsonb_build_array(count(*) FILTER (WHERE pv.option=0),count(*) FILTER (WHERE pv.option=1))
    FROM public.mycloset_poll_votes pv WHERE pv.post_id=s.id) AS poll_counts,
  (SELECT pv.option FROM public.mycloset_poll_votes pv WHERE pv.post_id=s.id AND pv.user_id=$1) AS poll_vote`;

const notificationText = {
  friend_request: 'Хочет добавить вас в друзья',
  friend_accepted: 'Принял(а) вашу заявку в друзья',
  message: 'Отправил(а) сообщение',
  like: 'Оценил(а) ваш образ',
  comment: 'Оставил(а) комментарий к образу',
  follow: 'Подписался(-ась) на вас',
  follow_request: 'Хочет подписаться на вас',
  reply: 'Ответил(а) на ваш комментарий',
  mention: 'Упомянул(а) вас в комментарии',
};
// Who sees someone's stories: themselves, their followers and friends, never across a block.
const visibleStory = (viewer = '$1', story = 'st') => `(
  NOT ${blocked(viewer, `${story}.user_id`)} AND (
    ${story}.user_id=${viewer} OR ${follows(viewer, `${story}.user_id`)} OR ${friend(viewer, `${story}.user_id`)}
  )
)`;
const STORY_HOURS = 24;
// How many stories one person keeps in their archive.
const STORY_ARCHIVE_LIMIT = 300;

// «А или Б»: results are shown to the author and to people who already voted.
function pollDto(row, owned) {
  const poll = row.snapshot?.poll;
  if (!poll?.options?.length) return null;
  const counts = Array.isArray(row.poll_counts) ? row.poll_counts.map(Number) : [0, 0];
  const myVote = row.poll_vote === null || row.poll_vote === undefined ? null : Number(row.poll_vote);
  const showResults = owned || myVote !== null;
  const total = counts.reduce((sum, value) => sum + value, 0);
  return {
    options: poll.options.map((option, index) => ({
      label: option.label,
      itemIds: option.itemIds,
      votes: showResults ? counts[index] || 0 : null,
    })),
    total: showResults ? total : null,
    myVote,
  };
}

// Message rows never carry the photo itself (up to 1.5 MB): the media route serves it.
const MESSAGE_FIELDS = [
  'id',
  'conversation_id',
  'sender_id',
  'text',
  'post_id',
  'had_post',
  'client_id',
  'created_at',
  'reply_to_id',
];
const messageColumns = (alias = '') =>
  `${MESSAGE_FIELDS.map((field) => alias + field).join(',')},(${alias}photo<>'') AS has_photo`;
export const MESSAGE_REACTIONS = ['❤️', '👍', '😂', '😮', '😢', '🔥'];

class SocialSession {
  constructor(db, user) {
    this.db = db;
    this.user = user;
    this.viewer = user?.id || '';
    this.profiles = new Map();
  }

  async rows(sql, values = []) {
    return (await this.db.query(sql, values)).rows;
  }

  async activeProfile() {
    if (!this.viewer) throw new SocialError('Войдите в аккаунт.', 401, 'AUTH_REQUIRED');
    const profile = await this.getProfile(this.viewer);
    if (!profile) throw new SocialError('Сначала создайте свой профиль.', 409, 'PROFILE_REQUIRED');
    return profile;
  }

  profileDto(row) {
    const own = row.user_id === this.viewer;
    const hidden = !!(row.blocked_me || row.blocked_other);
    const following = row.follow_status || 'none';
    const canViewPosts =
      !hidden && (own || !row.private || !!row.is_friend || following === 'accepted');
    let relationship = 'none';
    if (own) relationship = 'self';
    else if (hidden) relationship = 'blocked';
    else if (row.is_friend) relationship = 'friends';
    else if (row.requester_id)
      relationship = row.requester_id === this.viewer ? 'outgoing' : 'incoming';
    return {
      id: row.user_id,
      username: row.username,
      name: row.name,
      bio: canViewPosts ? row.bio : '',
      city: canViewPosts ? row.city : '',
      styles: canViewPosts ? row.styles : '',
      avatar:
        row.has_avatar && !hidden
          ? `/api/social/media?type=avatar&id=${encodeURIComponent(row.user_id)}&v=${encodeURIComponent(iso(row.updated_at || row.created_at))}`
          : '',
      private: row.private,
      allowMessages: row.allow_messages,
      notifications: own ? row.notifications : {},
      // Role and block state are private: only the account itself sees them here.
      isAdmin: own && row.role === 'admin' && !row.banned_at,
      banned: own && !!row.banned_at,
      friendCount: Number(row.friend_count),
      postCount: Number(row.post_count),
      followerCount: Number(row.follower_count || 0),
      followingCount: Number(row.following_count || 0),
      // 'none' | 'pending' (request to a private profile) | 'accepted'
      following: hidden || own ? 'none' : following,
      followsMe: !hidden && !own && !!row.follows_me,
      relationship,
      blockedByMe: !!row.blocked_me,
      canViewPosts,
      createdAt: iso(row.created_at),
    };
  }

  async getProfile(userId, allowBlocked = false) {
    const key = `${userId}:${allowBlocked}`;
    if (this.profiles.has(key)) return this.profiles.get(key);
    const [row] = await this.rows(
      `SELECT ${profileProjection} FROM public.mycloset_profiles p WHERE p.user_id=$2`,
      [this.viewer, userId],
    );
    const result =
      !row || (!allowBlocked && (row.blocked_me || row.blocked_other))
        ? null
        : this.profileDto(row);
    this.profiles.set(key, result);
    return result;
  }

  async requireTarget(userId) {
    const target = await this.getProfile(userId);
    if (!target) throw missing();
    return target;
  }

  async notify(recipientId, kind, { postId = null, conversationId = null, messageId = null } = {}) {
    if (recipientId === this.viewer) return;
    const setting =
      kind === 'like'
        ? 'likes'
        : kind === 'comment' || kind === 'reply' || kind === 'mention'
          ? 'comments'
          : kind === 'message'
            ? 'messages'
            : 'friends';
    await this.db.query(
      `
      INSERT INTO public.mycloset_notifications(id,recipient_id,actor_id,kind,post_id,conversation_id,created_at)
      SELECT $1,p.user_id,$2,$3,$4,$5,COALESCE((SELECT created_at FROM public.mycloset_messages WHERE id=$8),clock_timestamp()) FROM public.mycloset_profiles p
      WHERE p.user_id=$6 AND COALESCE((p.notifications->>$7)::boolean,true)
        AND NOT ${blocked('$2', 'p.user_id')}
    `,
      [randomUUID(), this.viewer, kind, postId, conversationId, recipientId, setting, messageId],
    );
  }

  // Re-read from the database for every request, so a revoked role stops working at once.
  async viewerIsAdmin() {
    if (!this.viewer) return false;
    return !!(await this.getProfile(this.viewer))?.isAdmin;
  }

  async postDto(row) {
    const author = await this.getProfile(row.user_id);
    if (!author) throw missing();
    const owned = row.user_id === this.viewer;
    return {
      id: row.id,
      author,
      title: row.title,
      description: row.description,
      tags: row.tags,
      visibility: row.visibility,
      snapshot: {
        ...row.snapshot,
        items: row.snapshot.items.map(({ hasPhoto, ...item }) => ({
          ...item,
          photo: hasPhoto
            ? `/api/social/media?type=post&id=${encodeURIComponent(row.id)}&item=${encodeURIComponent(item.id)}&v=${encodeURIComponent(iso(row.updated_at))}`
            : '',
        })),
      },
      poll: pollDto(row, owned),
      likesCount: Number(row.likes_count),
      commentsCount: Number(row.comments_count),
      liked: !!row.liked,
      saved: !!row.saved,
      owned,
      canModerate: !owned && (await this.viewerIsAdmin()),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    };
  }

  async getPost(postId, viewer = this.viewer) {
    const [row] = await this.rows(
      `SELECT ${postProjection} FROM public.mycloset_posts s JOIN public.mycloset_profiles p ON p.user_id=s.user_id WHERE s.id=$2 AND ${visiblePost()}`,
      [viewer, postId],
    );
    if (!row) throw missing();
    if (viewer !== this.viewer) return row;
    return this.postDto(row);
  }

  async bootstrap(input) {
    object(input, []);
    const profile = await this.getProfile(this.viewer);
    if (!profile) return { profile: null, counts: { messages: 0, notifications: 0, requests: 0 } };
    const [counts] = await this.rows(
      `SELECT
      (SELECT count(*) FROM public.mycloset_messages m JOIN public.mycloset_conversations c ON c.id=m.conversation_id
        WHERE (c.user_a=$1 OR c.user_b=$1) AND m.sender_id<>$1
          AND m.created_at>CASE WHEN c.user_a=$1 THEN c.read_a_at ELSE c.read_b_at END
          AND NOT ${blocked('$1', 'm.sender_id')}) AS messages,
      (SELECT count(*) FROM public.mycloset_notifications n WHERE n.recipient_id=$1 AND n.read_at IS NULL
        AND NOT ${blocked('$1', 'n.actor_id')}) AS notifications,
      (SELECT count(*) FROM public.mycloset_relationships r WHERE (r.user_a=$1 OR r.user_b=$1)
        AND r.status='pending' AND r.requester_id<>$1) AS requests`,
      [this.viewer],
    );
    return {
      profile,
      counts: {
        messages: Number(counts.messages),
        notifications: Number(counts.notifications),
        requests: Number(counts.requests),
      },
    };
  }

  async saveProfile(input) {
    const patch = profilePatch(input);
    const [existing] = await this.rows('SELECT * FROM public.mycloset_profiles WHERE user_id=$1', [
      this.viewer,
    ]);
    if (!existing && (!patch.username || !patch.name))
      throw new SocialError('Укажите имя и уникальный ник профиля.');
    const values = {
      username: existing?.username,
      name: existing?.name,
      bio: existing?.bio || '',
      city: existing?.city || '',
      styles: existing?.styles || '',
      avatar: existing?.avatar || '',
      private: existing?.private || false,
      allowMessages: existing?.allow_messages || 'friends',
      ...patch,
      notifications: {
        likes: true,
        comments: true,
        friends: true,
        messages: true,
        ...existing?.notifications,
        ...patch.notifications,
      },
    };
    await this.db.query(
      `INSERT INTO public.mycloset_profiles(user_id,username,name,bio,city,styles,avatar,private,allow_messages,notifications,auth_user_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::uuid)
      ON CONFLICT(user_id) DO UPDATE SET username=EXCLUDED.username,name=EXCLUDED.name,bio=EXCLUDED.bio,
        city=EXCLUDED.city,styles=EXCLUDED.styles,avatar=EXCLUDED.avatar,private=EXCLUDED.private,
        allow_messages=EXCLUDED.allow_messages,notifications=EXCLUDED.notifications,updated_at=now()`,
      [
        this.viewer,
        values.username,
        values.name,
        values.bio,
        values.city,
        values.styles,
        values.avatar,
        values.private,
        values.allowMessages,
        JSON.stringify(values.notifications),
        this.viewer,
      ],
    );
    this.profiles.clear();
    return { profile: await this.getProfile(this.viewer) };
  }

  async saveNotificationPreferences(input) {
    object(input, ['notifications']);
    const { notifications } = profilePatch(input);
    if (!notifications || !Object.keys(notifications).length)
      throw new SocialError('Выберите, какие уведомления изменить.');
    const updated = await this.rows(
      `UPDATE public.mycloset_profiles SET notifications=notifications || $2::jsonb
      WHERE user_id=$1 RETURNING user_id`,
      [this.viewer, JSON.stringify(notifications)],
    );
    if (!updated.length)
      throw new SocialError('Сначала создайте свой профиль.', 409, 'PROFILE_REQUIRED');
    return { profile: await this.getProfile(this.viewer) };
  }

  async profileByUsername(input) {
    object(input, ['username']);
    const [row] = await this.rows(
      `SELECT ${profileProjection} FROM public.mycloset_profiles p WHERE p.username=$2`,
      [this.viewer, username(input.username)],
    );
    if (!row || row.blocked_me || row.blocked_other) throw missing();
    return { profile: this.profileDto(row) };
  }

  async searchPeople(input) {
    object(input, ['query', 'cursor']);
    const query = text(input.query || '', 'Поиск', 80).replace(/^@/, '');
    const cursor = decodeCursor(input.cursor, 'people');
    const rows = await this.rows(
      `SELECT ${profileProjection} FROM public.mycloset_profiles p
      WHERE NOT ${blocked('$1', 'p.user_id')} AND ($2='' OR position(lower($2) in lower(p.username))>0 OR position(lower($2) in lower(p.name))>0)
      AND ($3::text IS NULL OR (p.username,p.user_id)>($3,$4))
      ORDER BY p.username,p.user_id LIMIT $5`,
      [this.viewer, query, cursor?.username || null, cursor?.id || '', PAGE_SIZE + 1],
    );
    const more = rows.length > PAGE_SIZE;
    const people = rows.slice(0, PAGE_SIZE).map((row) => this.profileDto(row));
    const last = people.at(-1);
    return {
      people,
      nextCursor: more ? encodeCursor('people', { username: last.username, id: last.id }) : null,
    };
  }

  async listPosts(input) {
    object(input, [
      'scope',
      'username',
      'cursor',
      'query',
      'tag',
      'style',
      'occasion',
      'sort',
      'period',
      'kind',
    ]);
    const filters = feedFilters(input);
    const scope = choice(
      input.scope || 'public',
      ['public', 'following', 'friends', 'saved', 'profile'],
      'Лента',
    );
    if (['following', 'friends', 'saved'].includes(scope)) await this.activeProfile();
    let target = null;
    if (scope === 'profile') {
      const result = await this.profileByUsername({ username: input.username });
      if (!result.profile.canViewPosts) return { posts: [], nextCursor: null };
      target = result.profile.id;
    }
    const baseKind = `posts:${scope}:${target || ''}`;
    const cursorKind = Object.values(filters).some(Boolean)
      ? `${baseKind}:filters:${createHash('sha256').update(JSON.stringify(filters)).digest('hex')}`
      : baseKind;
    const cursor = decodeCursor(input.cursor, cursorKind);
    // «Популярные» and «Обсуждаемые» page by (score, date, id), so new likes
    // between pages never repeat or skip a post more than once.
    const scoreSql = {
      '': '0',
      popular: '(SELECT count(*) FROM public.mycloset_likes l WHERE l.post_id=s.id)',
      discussed: '(SELECT count(*) FROM public.mycloset_comments c WHERE c.post_id=s.id)',
    }[filters.sort];
    if (
      cursor &&
      filters.sort &&
      !(Number.isSafeInteger(cursor.n) && cursor.n >= 0)
    )
      throw new SocialError('Некорректная страница списка.');
    const pageSql = filters.sort
      ? `($2::timestamptz IS NULL OR (${scoreSql},s.created_at,s.id)<($12::bigint,$2,$3))`
      : '($2::timestamptz IS NULL OR (s.created_at,s.id)<($2,$3))';
    const orderSql = filters.sort
      ? `${scoreSql} DESC,s.created_at DESC,s.id DESC`
      : 's.created_at DESC,s.id DESC';
    const scopeSql = {
      public: "s.visibility='public'",
      // «Подписки»: own posts plus people you follow or are friends with.
      following: `(s.user_id=$1 OR ${follows('$1', 's.user_id')} OR ${friend('$1', 's.user_id')})`,
      friends: `${friend('$1', 's.user_id')}`,
      saved:
        'EXISTS(SELECT 1 FROM public.mycloset_saved_posts v WHERE v.user_id=$1 AND v.post_id=s.id)',
      profile: 'true',
    }[scope];
    const rows = await this.rows(
      `SELECT ${postProjection},${scoreSql} AS rank_score FROM public.mycloset_posts s JOIN public.mycloset_profiles p ON p.user_id=s.user_id
      WHERE ${visiblePost()} AND (${scopeSql})
        AND ${pageSql}
        AND ($5::text IS NULL OR s.user_id=$5)
        AND ($6::text='' OR position($6 in lower(concat_ws(' ',s.title,s.description,
          COALESCE((SELECT string_agg(t.value,' ') FROM jsonb_array_elements_text(s.tags) AS t(value)),''))))>0)
        AND ($7::text='' OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(s.tags) AS t(value) WHERE lower(btrim(t.value))=$7))
        AND ($8::text='' OR lower(COALESCE(s.snapshot->>'occasion',''))=$8)
        AND ($9::text='' OR lower(COALESCE(s.snapshot->>'style',''))=$9)
        AND ($10::int=0 OR s.created_at>now()-make_interval(days=>$10::int))
        AND ($11::boolean=false OR jsonb_typeof(s.snapshot->'poll')='object')
      ORDER BY ${orderSql} LIMIT $4`,
      [
        this.viewer,
        cursor?.at || null,
        cursor?.id || '',
        PAGE_SIZE + 1,
        target,
        filters.query,
        filters.tag,
        filters.occasion,
        filters.style,
        FEED_PERIOD_DAYS[filters.period],
        filters.kind === 'poll',
        // $12 is referenced only by the ranked orders.
        ...(filters.sort ? [cursor?.n ?? 0] : []),
      ],
    );
    const more = rows.length > PAGE_SIZE;
    const posts = [];
    for (const row of rows.slice(0, PAGE_SIZE)) posts.push(await this.postDto(row));
    const last = rows.slice(0, PAGE_SIZE).at(-1);
    return {
      posts,
      nextCursor: more
        ? encodeCursor(cursorKind, {
            at: last.cursor_at,
            id: last.id,
            ...(filters.sort ? { n: Number(last.rank_score) || 0 } : {}),
          })
        : null,
    };
  }

  async savePost(input) {
    await this.activeProfile();
    const draft = postInput(input);
    if (draft.postId && draft.clientId)
      throw new SocialError('Ключ повторной отправки используется только для новой публикации.');
    const postId = draft.postId || randomUUID();
    if (draft.postId) {
      const previous = await this.getPost(postId);
      if (!previous.owned) throw forbidden();
      await this.db.query(
        `UPDATE public.mycloset_posts SET title=$3,description=$4,tags=$5::jsonb,visibility=$6,
        snapshot=COALESCE($7::jsonb,snapshot),updated_at=now() WHERE id=$1 AND user_id=$2`,
        [
          postId,
          this.viewer,
          draft.title,
          draft.description,
          JSON.stringify(draft.tags),
          draft.visibility,
          draft.snapshot ? JSON.stringify(draft.snapshot) : null,
        ],
      );
      // New outfits in a poll make old votes meaningless.
      if (draft.snapshot)
        await this.db.query('DELETE FROM public.mycloset_poll_votes WHERE post_id=$1', [postId]);
    } else {
      if (!draft.snapshot) throw new SocialError('Выберите образ для публикации.');
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify({
            title: draft.title,
            description: draft.description,
            tags: draft.tags,
            visibility: draft.visibility,
            snapshot: draft.snapshot,
          }),
        )
        .digest('hex');
      if (draft.clientId) {
        const [existing] = await this.rows(
          'SELECT id,client_fingerprint FROM public.mycloset_posts WHERE user_id=$1 AND client_id=$2',
          [this.viewer, draft.clientId],
        );
        if (existing) {
          if (existing.client_fingerprint !== fingerprint)
            throw new SocialError(
              'Публикация с этим ключом уже отличается. Обновите ленту перед новой отправкой.',
              409,
              'POST_CHANGED',
            );
          return { post: await this.getPost(existing.id) };
        }
      }
      await consumeWriteQuota(this.db, this.viewer, 'posts');
      await this.db.query(
        `INSERT INTO public.mycloset_posts(id,user_id,title,description,tags,visibility,snapshot,client_id,client_fingerprint)
        VALUES($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8,$9)`,
        [
          postId,
          this.viewer,
          draft.title,
          draft.description,
          JSON.stringify(draft.tags),
          draft.visibility,
          JSON.stringify(draft.snapshot),
          draft.clientId || null,
          draft.clientId ? fingerprint : null,
        ],
      );
    }
    this.profiles.clear();
    return { post: await this.getPost(postId) };
  }

  async deletePost(input) {
    object(input, ['postId']);
    await this.activeProfile();
    const post = await this.getPost(id(input.postId));
    if (!post.owned && !post.canModerate) throw forbidden();
    await this.db.query('DELETE FROM public.mycloset_posts WHERE id=$1 AND user_id=$2', [
      post.id,
      post.author.id,
    ]);
    if (!post.owned)
      // An admin removal also settles every open report about this post.
      await this.db.query(
        `UPDATE public.mycloset_reports SET status='reviewed',decision='remove',resolved_by=$2,resolved_at=now()
        WHERE target_type='post' AND target_id=$1 AND status='open'`,
        [post.id, this.viewer],
      );
    return { ok: true };
  }

  async setPostReaction(input, saved) {
    object(input, ['postId', saved ? 'saved' : 'liked']);
    await this.activeProfile();
    const postId = id(input.postId);
    const enabled = boolean(input[saved ? 'saved' : 'liked'], saved ? 'Сохранено' : 'Нравится');
    const post = await this.getPost(postId);
    const table = saved ? 'mycloset_saved_posts' : 'mycloset_likes';
    if (enabled) {
      const inserted = await this.rows(
        `INSERT INTO public.${table}(post_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING user_id`,
        [postId, this.viewer],
      );
      if (!saved && inserted.length) await this.notify(post.author.id, 'like', { postId });
    } else {
      await this.db.query(`DELETE FROM public.${table} WHERE post_id=$1 AND user_id=$2`, [
        postId,
        this.viewer,
      ]);
      if (!saved)
        await this.db.query(
          "DELETE FROM public.mycloset_notifications WHERE actor_id=$1 AND post_id=$2 AND kind='like'",
          [this.viewer, postId],
        );
    }
    return { post: await this.getPost(postId) };
  }

  async votePoll(input) {
    object(input, ['postId', 'option']);
    await this.activeProfile();
    const postId = id(input.postId);
    const option = input.option;
    if (option !== 0 && option !== 1) throw new SocialError('Выберите вариант «А» или «Б».');
    const post = await this.getPost(postId);
    if (!post.poll) throw new SocialError('В этой публикации нет опроса.', 409, 'NO_POLL');
    await this.db.query(
      `INSERT INTO public.mycloset_poll_votes(post_id,user_id,option) VALUES($1,$2,$3)
      ON CONFLICT(post_id,user_id) DO UPDATE SET option=EXCLUDED.option,created_at=now()`,
      [postId, this.viewer, option],
    );
    return { post: await this.getPost(postId) };
  }

  async commentDto(row, post) {
    const author = await this.getProfile(row.user_id);
    if (!author) return null;
    return {
      id: row.id,
      parentId: row.parent_id || null,
      likesCount: Number(row.likes_count || 0),
      liked: !!row.liked,
      author,
      text: row.text,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      owned: row.user_id === this.viewer,
      canDelete: row.user_id === this.viewer || post.owned || !!post.canModerate,
    };
  }

  async listComments(input) {
    object(input, ['postId', 'cursor']);
    const postId = id(input.postId);
    const post = await this.getPost(postId);
    const cursor = decodeCursor(input.cursor, `comments:${postId}`);
    const projection = `c.*,${cursorTime('c.created_at')} AS cursor_at,
      (SELECT count(*) FROM public.mycloset_comment_likes cl WHERE cl.comment_id=c.id) AS likes_count,
      EXISTS(SELECT 1 FROM public.mycloset_comment_likes cl WHERE cl.comment_id=c.id AND cl.user_id=$1) AS liked`;
    // Pages are made of top-level comments; their replies come along, oldest first.
    const rows = await this.rows(
      `SELECT ${projection} FROM public.mycloset_comments c WHERE c.post_id=$2 AND c.parent_id IS NULL
      AND NOT ${blocked('$1', 'c.user_id')} AND ($3::timestamptz IS NULL OR (c.created_at,c.id)<($3,$4))
      ORDER BY c.created_at DESC,c.id DESC LIMIT 31`,
      [this.viewer, postId, cursor?.at || null, cursor?.id || ''],
    );
    const roots = rows.slice(0, 30);
    const replies = roots.length
      ? await this.rows(
          `SELECT ${projection} FROM public.mycloset_comments c WHERE c.post_id=$2 AND c.parent_id=ANY($3::text[])
          AND NOT ${blocked('$1', 'c.user_id')} ORDER BY c.created_at,c.id`,
          [this.viewer, postId, roots.map((row) => row.id)],
        )
      : [];
    const comments = [];
    for (const row of roots) {
      const comment = await this.commentDto(row, post);
      if (!comment) continue;
      comment.replies = [];
      for (const reply of replies.filter((item) => item.parent_id === row.id)) {
        const dto = await this.commentDto(reply, post);
        if (dto) comment.replies.push(dto);
      }
      comments.push(comment);
    }
    const last = roots.at(-1);
    return {
      comments,
      nextCursor:
        rows.length > 30
          ? encodeCursor(`comments:${postId}`, { at: last.cursor_at, id: last.id })
          : null,
    };
  }

  async saveComment(input) {
    object(input, ['postId', 'commentId', 'parentId', 'text']);
    await this.activeProfile();
    const post = await this.getPost(id(input.postId));
    if (input.commentId && input.parentId)
      throw new SocialError('Ответ можно выбрать только для нового комментария.');
    let parent = null;
    if (input.parentId) {
      [parent] = await this.rows(
        'SELECT id,user_id,parent_id FROM public.mycloset_comments WHERE id=$1 AND post_id=$2',
        [id(input.parentId), post.id],
      );
      if (!parent || !(await this.getProfile(parent.user_id))) throw missing();
    }
    const value = text(input.text, 'Комментарий', 1000, { required: true });
    const commentId = input.commentId ? id(input.commentId) : randomUUID();
    let row;
    if (input.commentId) {
      [row] = await this.rows(
        'UPDATE public.mycloset_comments SET text=$4,updated_at=now() WHERE id=$1 AND post_id=$2 AND user_id=$3 RETURNING *',
        [commentId, post.id, this.viewer, value],
      );
      if (!row) throw missing();
    } else {
      await consumeWriteQuota(this.db, this.viewer, 'comments');
      // A reply to a reply stays in the same thread, under the top-level comment.
      const parentId = parent ? parent.parent_id || parent.id : null;
      [row] = await this.rows(
        'INSERT INTO public.mycloset_comments(id,post_id,user_id,text,parent_id) VALUES($1,$2,$3,$4,$5) RETURNING *',
        [commentId, post.id, this.viewer, value, parentId],
      );
      if (parent && parent.user_id !== post.author.id)
        await this.notify(parent.user_id, 'reply', { postId: post.id });
      await this.notify(post.author.id, parent ? 'reply' : 'comment', { postId: post.id });
      await this.notifyMentions(value, post, [post.author.id, parent?.user_id]);
    }
    return { comment: await this.commentDto(row, post) };
  }

  // @username in a comment notifies up to five people, only if they can see the post.
  async notifyMentions(value, post, alreadyNotified = []) {
    const names = [
      ...new Set([...value.matchAll(/(?:^|[^\w@])@([a-z0-9_]{3,30})\b/gi)].map((match) => match[1].toLowerCase())),
    ].slice(0, 5);
    if (!names.length) return;
    const people = await this.rows(
      'SELECT user_id FROM public.mycloset_profiles WHERE username=ANY($1::text[]) AND banned_at IS NULL',
      [names],
    );
    for (const { user_id: userId } of people) {
      if (userId === this.viewer || alreadyNotified.includes(userId)) continue;
      try {
        await this.getPost(post.id, userId);
      } catch (error) {
        if (error.status === 404) continue;
        throw error;
      }
      await this.notify(userId, 'mention', { postId: post.id });
    }
  }

  async likeComment(input) {
    object(input, ['commentId', 'liked']);
    await this.activeProfile();
    const liked = boolean(input.liked, 'Нравится');
    const [row] = await this.rows('SELECT * FROM public.mycloset_comments WHERE id=$1', [
      id(input.commentId),
    ]);
    if (!row) throw missing();
    const post = await this.getPost(row.post_id);
    if (!(await this.getProfile(row.user_id))) throw missing();
    if (liked)
      await this.db.query(
        'INSERT INTO public.mycloset_comment_likes(comment_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [row.id, this.viewer],
      );
    else
      await this.db.query(
        'DELETE FROM public.mycloset_comment_likes WHERE comment_id=$1 AND user_id=$2',
        [row.id, this.viewer],
      );
    const [counts] = await this.rows(
      `SELECT (SELECT count(*) FROM public.mycloset_comment_likes WHERE comment_id=$1) AS likes_count,
      EXISTS(SELECT 1 FROM public.mycloset_comment_likes WHERE comment_id=$1 AND user_id=$2) AS liked`,
      [row.id, this.viewer],
    );
    return { comment: await this.commentDto({ ...row, ...counts }, post) };
  }

  async deleteComment(input) {
    object(input, ['commentId']);
    await this.activeProfile();
    const [row] = await this.rows('SELECT * FROM public.mycloset_comments WHERE id=$1', [
      id(input.commentId),
    ]);
    if (!row) throw missing();
    const post = await this.getPost(row.post_id);
    if (row.user_id !== this.viewer && !post.owned && !post.canModerate) throw forbidden();
    await this.db.query('DELETE FROM public.mycloset_comments WHERE id=$1', [row.id]);
    return { ok: true };
  }

  async listFriends(input) {
    object(input, []);
    await this.activeProfile();
    const rows = await this.rows(
      `SELECT ${profileProjection} FROM public.mycloset_profiles p
      WHERE p.user_id<>$1 AND (
        EXISTS(SELECT 1 FROM public.mycloset_relationships r WHERE r.user_a=LEAST($1,p.user_id) AND r.user_b=GREATEST($1,p.user_id))
        OR EXISTS(SELECT 1 FROM public.mycloset_blocks b WHERE b.blocker_id=$1 AND b.target_id=p.user_id)
      ) ORDER BY p.name,p.user_id LIMIT 1001`,
      [this.viewer],
    );
    if (rows.length > 1000)
      throw new SocialError(
        'Слишком много связей для одного списка. Свяжитесь с поддержкой.',
        422,
        'LIST_LIMIT',
      );
    const result = { friends: [], incoming: [], outgoing: [], blocked: [] };
    for (const row of rows) {
      const profile = this.profileDto(row);
      if (row.blocked_me) result.blocked.push(profile);
      else if (!row.blocked_other) {
        if (profile.relationship === 'friends') result.friends.push(profile);
        else if (profile.relationship === 'incoming') result.incoming.push(profile);
        else if (profile.relationship === 'outgoing') result.outgoing.push(profile);
      }
    }
    return result;
  }

  async relationship(input, operation) {
    object(input, ['userId']);
    await this.activeProfile();
    const userId = id(input.userId);
    if (userId === this.viewer) throw new SocialError('Выберите другого пользователя.');
    await this.requireTarget(userId);
    const [a, b] = pair(this.viewer, userId);
    const [existing] = await this.rows(
      'SELECT * FROM public.mycloset_relationships WHERE user_a=$1 AND user_b=$2',
      [a, b],
    );
    if (operation === 'request') {
      if (existing?.status === 'accepted' || existing?.requester_id === this.viewer)
        return { ok: true };
      if (existing)
        throw new SocialError(
          'У вас уже есть входящая заявка. Примите её в разделе друзей.',
          409,
          'INCOMING_REQUEST',
        );
      await consumeWriteQuota(this.db, this.viewer, 'friend_requests');
      await this.db.query(
        "INSERT INTO public.mycloset_relationships(user_a,user_b,requester_id,status) VALUES($1,$2,$3,'pending')",
        [a, b, this.viewer],
      );
      await this.notify(userId, 'friend_request');
    } else if (operation === 'accept') {
      if (existing?.status === 'accepted') return { ok: true };
      if (!existing || existing.requester_id === this.viewer)
        throw new SocialError('Входящая заявка больше недоступна.', 409, 'REQUEST_CHANGED');
      await this.db.query(
        "UPDATE public.mycloset_relationships SET status='accepted',updated_at=now() WHERE user_a=$1 AND user_b=$2",
        [a, b],
      );
      await this.db.query(
        "DELETE FROM public.mycloset_notifications WHERE recipient_id=$1 AND actor_id=$2 AND kind='friend_request'",
        [this.viewer, userId],
      );
      await this.notify(userId, 'friend_accepted');
    } else {
      const allowed =
        operation === 'remove'
          ? existing?.status === 'accepted'
          : existing?.status === 'pending' &&
            (operation === 'cancel'
              ? existing.requester_id === this.viewer
              : existing.requester_id === userId);
      if (existing && !allowed)
        throw new SocialError(
          'Состояние дружбы изменилось. Обновите список.',
          409,
          'REQUEST_CHANGED',
        );
      if (existing)
        await this.db.query(
          'DELETE FROM public.mycloset_relationships WHERE user_a=$1 AND user_b=$2',
          [a, b],
        );
      await this.db.query(
        "DELETE FROM public.mycloset_notifications WHERE kind IN ('friend_request','friend_accepted') AND ((recipient_id=$1 AND actor_id=$2) OR (recipient_id=$2 AND actor_id=$1))",
        [this.viewer, userId],
      );
    }
    return { ok: true };
  }

  async setFollow(input) {
    object(input, ['userId', 'following']);
    await this.activeProfile();
    const userId = id(input.userId);
    const value = boolean(input.following, 'Подписка');
    if (userId === this.viewer) throw new SocialError('Нельзя подписаться на себя.');
    const target = await this.requireTarget(userId);
    if (value) {
      if (target.following !== 'none') return { profile: target };
      // Open profiles are followed at once; a private one gets a request first.
      const status = target.private && target.relationship !== 'friends' ? 'pending' : 'accepted';
      await consumeWriteQuota(this.db, this.viewer, 'follows');
      await this.db.query(
        'INSERT INTO public.mycloset_follows(follower_id,followee_id,status) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        [this.viewer, userId, status],
      );
      await this.notify(userId, status === 'pending' ? 'follow_request' : 'follow');
    } else {
      await this.db.query(
        'DELETE FROM public.mycloset_follows WHERE follower_id=$1 AND followee_id=$2',
        [this.viewer, userId],
      );
      await this.db.query(
        "DELETE FROM public.mycloset_notifications WHERE recipient_id=$1 AND actor_id=$2 AND kind IN ('follow','follow_request')",
        [userId, this.viewer],
      );
    }
    this.profiles.clear();
    return { profile: await this.getProfile(userId) };
  }

  async respondFollow(input) {
    object(input, ['userId', 'accept']);
    await this.activeProfile();
    const userId = id(input.userId);
    const accept = boolean(input.accept, 'Решение');
    const updated = accept
      ? await this.rows(
          "UPDATE public.mycloset_follows SET status='accepted' WHERE follower_id=$1 AND followee_id=$2 AND status='pending' RETURNING follower_id",
          [userId, this.viewer],
        )
      : await this.rows(
          'DELETE FROM public.mycloset_follows WHERE follower_id=$1 AND followee_id=$2 RETURNING follower_id',
          [userId, this.viewer],
        );
    if (!updated.length && accept)
      throw new SocialError('Заявка на подписку больше недоступна.', 409, 'REQUEST_CHANGED');
    await this.db.query(
      "DELETE FROM public.mycloset_notifications WHERE recipient_id=$1 AND actor_id=$2 AND kind='follow_request'",
      [this.viewer, userId],
    );
    return { ok: true };
  }

  async listFollows(input) {
    object(input, ['username', 'type']);
    const type = choice(input.type, ['followers', 'following', 'requests'], 'Список');
    let ownerId = this.viewer;
    if (type === 'requests') await this.activeProfile();
    else {
      const { profile } = await this.profileByUsername({ username: input.username });
      if (!profile.canViewPosts) return { people: [] };
      ownerId = profile.id;
    }
    const condition = {
      followers: "f.followee_id=$2 AND f.status='accepted' AND f.follower_id=p.user_id",
      following: "f.follower_id=$2 AND f.status='accepted' AND f.followee_id=p.user_id",
      requests: "f.followee_id=$2 AND f.status='pending' AND f.follower_id=p.user_id",
    }[type];
    const rows = await this.rows(
      `SELECT ${profileProjection} FROM public.mycloset_profiles p JOIN public.mycloset_follows f ON ${condition}
      WHERE NOT ${blocked('$1', 'p.user_id')} ORDER BY f.created_at DESC LIMIT 200`,
      [this.viewer, ownerId],
    );
    return { people: rows.map((row) => this.profileDto(row)) };
  }

  async blockUser(input) {
    object(input, ['userId', 'blocked']);
    await this.activeProfile();
    const userId = id(input.userId);
    const value = boolean(input.blocked, 'Блокировка');
    if (userId === this.viewer) throw new SocialError('Нельзя заблокировать свой профиль.');
    const target = await this.getProfile(userId, true);
    if (!target) throw missing();
    if (value) {
      await this.db.query(
        'INSERT INTO public.mycloset_blocks(blocker_id,target_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [this.viewer, userId],
      );
      const [a, b] = pair(this.viewer, userId);
      await this.db.query(
        'DELETE FROM public.mycloset_relationships WHERE user_a=$1 AND user_b=$2',
        [a, b],
      );
      await this.db.query(
        'DELETE FROM public.mycloset_notifications WHERE (recipient_id=$1 AND actor_id=$2) OR (recipient_id=$2 AND actor_id=$1)',
        [this.viewer, userId],
      );
      await this.db.query(
        'DELETE FROM public.mycloset_follows WHERE (follower_id=$1 AND followee_id=$2) OR (follower_id=$2 AND followee_id=$1)',
        [this.viewer, userId],
      );
    } else
      await this.db.query(
        'DELETE FROM public.mycloset_blocks WHERE blocker_id=$1 AND target_id=$2',
        [this.viewer, userId],
      );
    return { ok: true };
  }

  async report(input) {
    object(input, ['targetType', 'targetId', 'reason']);
    await this.activeProfile();
    const type = choice(input.targetType, ['post', 'profile'], 'Тип жалобы');
    const targetId = id(input.targetId);
    if (type === 'post') await this.getPost(targetId);
    else await this.requireTarget(targetId);
    const reason = text(input.reason, 'Причина жалобы', 2000, { required: true });
    await consumeWriteQuota(this.db, this.viewer, 'reports');
    const reportId = randomUUID();
    await this.db.query(
      'INSERT INTO public.mycloset_reports(id,reporter_id,target_type,target_id,reason) VALUES($1,$2,$3,$4,$5)',
      [reportId, this.viewer, type, targetId, reason],
    );
    return { id: reportId };
  }

  async conversationRow(conversationId) {
    const [row] = await this.rows(
      `SELECT c.* FROM public.mycloset_conversations c WHERE c.id=$2 AND (c.user_a=$1 OR c.user_b=$1)
      AND NOT ${blocked('c.user_a', 'c.user_b')}`,
      [this.viewer, conversationId],
    );
    if (!row) throw missing();
    return row;
  }

  async conversationDto(row) {
    const peerId = row.user_a === this.viewer ? row.user_b : row.user_a;
    const peer = await this.requireTarget(peerId);
    const readAt = row.user_a === this.viewer ? row.read_a_at : row.read_b_at;
    const [lastMessage] = await this.rows(
      `SELECT text,created_at,(photo<>'') AS has_photo FROM public.mycloset_messages WHERE conversation_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1`,
      [row.id],
    );
    const [count] = await this.rows(
      'SELECT count(*) AS total FROM public.mycloset_messages WHERE conversation_id=$1 AND sender_id<>$2 AND created_at>$3',
      [row.id, this.viewer, readAt],
    );
    return {
      id: row.id,
      peer,
      lastMessage: lastMessage
        ? {
            text: lastMessage.text,
            photo: !!lastMessage.has_photo,
            createdAt: iso(lastMessage.created_at),
          }
        : null,
      unreadCount: Number(count.total),
      canMessage: peer.allowMessages === 'everyone' || peer.relationship === 'friends',
    };
  }

  async listConversations(input) {
    object(input, []);
    await this.activeProfile();
    const rows = await this.rows(
      `SELECT c.* FROM public.mycloset_conversations c
      WHERE (c.user_a=$1 OR c.user_b=$1) AND NOT ${blocked('c.user_a', 'c.user_b')}
      ORDER BY COALESCE((SELECT max(m.created_at) FROM public.mycloset_messages m WHERE m.conversation_id=c.id),c.created_at) DESC,c.id DESC LIMIT 101`,
      [this.viewer],
    );
    if (rows.length > 100)
      throw new SocialError('Слишком много диалогов для одного списка.', 422, 'LIST_LIMIT');
    const conversations = [];
    for (const row of rows) conversations.push(await this.conversationDto(row));
    return { conversations };
  }

  async openConversation(input) {
    object(input, ['userId']);
    await this.activeProfile();
    const userId = id(input.userId);
    if (userId === this.viewer) throw new SocialError('Выберите другого пользователя.');
    const peer = await this.requireTarget(userId);
    if (peer.allowMessages !== 'everyone' && peer.relationship !== 'friends')
      throw new SocialError(
        'Этот пользователь принимает сообщения только от друзей.',
        403,
        'FRIENDS_ONLY',
      );
    const [a, b] = pair(this.viewer, userId);
    await this.db.query(
      'INSERT INTO public.mycloset_conversations(id,user_a,user_b) VALUES($1,$2,$3) ON CONFLICT(user_a,user_b) DO NOTHING',
      [randomUUID(), a, b],
    );
    const [row] = await this.rows(
      'SELECT * FROM public.mycloset_conversations WHERE user_a=$1 AND user_b=$2',
      [a, b],
    );
    return { conversation: await this.conversationDto(row) };
  }

  // Reply previews and reactions for a page of messages, two queries for the whole page.
  async messageDtos(rows) {
    const replyIds = [...new Set(rows.map((row) => row.reply_to_id).filter(Boolean))];
    const replies = new Map();
    if (replyIds.length)
      for (const reply of await this.rows(
        `SELECT id,conversation_id,sender_id,text,had_post,(photo<>'') AS has_photo
        FROM public.mycloset_messages WHERE id=ANY($1::text[])`,
        [replyIds],
      ))
        replies.set(reply.id, reply);
    const reactions = new Map();
    const ids = rows.map((row) => row.id);
    if (ids.length)
      for (const reaction of await this.rows(
        `SELECT message_id,emoji,count(*) AS total,bool_or(user_id=$2) AS mine
        FROM public.mycloset_message_reactions WHERE message_id=ANY($1::text[])
        GROUP BY message_id,emoji ORDER BY min(created_at)`,
        [ids, this.viewer],
      )) {
        const list = reactions.get(reaction.message_id) || [];
        list.push({ emoji: reaction.emoji, count: Number(reaction.total), mine: !!reaction.mine });
        reactions.set(reaction.message_id, list);
      }
    const result = [];
    for (const row of rows) {
      const reply = row.reply_to_id ? replies.get(row.reply_to_id) : null;
      result.push({
        ...(await this.messageDto(row)),
        replyTo: !row.reply_to_id
          ? null
          : reply && reply.conversation_id === row.conversation_id
            ? {
                id: reply.id,
                senderId: reply.sender_id,
                text: reply.text.slice(0, 140),
                photo: !!reply.has_photo,
                post: !!reply.had_post,
              }
            : { id: row.reply_to_id, unavailable: true },
        reactions: reactions.get(row.id) || [],
      });
    }
    return result;
  }

  async messageDto(row) {
    let post = null;
    if (row.had_post) {
      if (!row.post_id) post = { id: '', unavailable: true };
      else {
        try {
          const visible = await this.getPost(row.post_id);
          post = { id: visible.id, title: visible.title };
        } catch (error) {
          if (error.status !== 404) throw error;
          post = { id: row.post_id, unavailable: true };
        }
      }
    }
    return {
      id: row.id,
      conversationId: row.conversation_id,
      senderId: row.sender_id,
      text: row.text,
      createdAt: row.cursor_at || iso(row.created_at),
      post,
      photo: row.has_photo
        ? `/api/social/media?type=message&id=${encodeURIComponent(row.id)}`
        : '',
      replyTo: null,
      reactions: [],
    };
  }

  async listMessages(input) {
    object(input, ['conversationId', 'before', 'after', 'refreshIds']);
    await this.activeProfile();
    const conversationId = id(input.conversationId);
    await this.conversationRow(conversationId);
    if (input.before && input.after)
      throw new SocialError('Выберите одно направление загрузки переписки.');
    const cursorKind = `messages:${conversationId}`;
    const cursor = decodeCursor(input.before, cursorKind);
    const after = decodeCursor(input.after, cursorKind);
    if (input.refreshIds !== undefined && (!Array.isArray(input.refreshIds) || input.refreshIds.length > 30))
      throw new SocialError('Обновите не более 30 сообщений за один запрос.');
    const refreshIds = [...new Set((input.refreshIds || []).map((value) => id(value)))];
    const direction = after ? 'ASC' : 'DESC';
    const rows = await this.rows(
      `SELECT ${messageColumns('m.')},${cursorTime('m.created_at')} AS cursor_at
      FROM public.mycloset_messages m JOIN public.mycloset_conversations c ON c.id=m.conversation_id
      WHERE m.conversation_id=$1 AND (c.user_a=$6 OR c.user_b=$6)
      AND NOT ${blocked('c.user_a', 'c.user_b')}
      AND ($2::timestamptz IS NULL OR (m.created_at,m.id)<($2,$3))
      AND ($4::timestamptz IS NULL OR (m.created_at,m.id)>($4,$5))
      ORDER BY m.created_at ${direction},m.id ${direction} LIMIT 31`,
      [conversationId, cursor?.at || null, cursor?.id || '', after?.at || null, after?.id || '', this.viewer],
    );
    const visible = rows.slice(0, 30);
    const oldest = visible.at(-1);
    const latest = after ? visible.at(-1) : visible[0];
    const messages = await this.messageDtos(after ? visible : visible.reverse());
    let refreshedMessages = [];
    if (refreshIds.length) {
      const refreshRows = await this.rows(
        `SELECT ${messageColumns('m.')},${cursorTime('m.created_at')} AS cursor_at
        FROM public.mycloset_messages m JOIN public.mycloset_conversations c ON c.id=m.conversation_id
        WHERE m.conversation_id=$1 AND m.id=ANY($2::text[]) AND (c.user_a=$3 OR c.user_b=$3)
        AND NOT ${blocked('c.user_a', 'c.user_b')}
        ORDER BY m.created_at ASC,m.id ASC`,
        [conversationId, refreshIds, this.viewer],
      );
      refreshedMessages = await this.messageDtos(refreshRows);
    }
    return {
      messages,
      ...(refreshIds.length ? { refreshedMessages } : {}),
      latestCursor: latest
        ? encodeCursor(cursorKind, { at: latest.cursor_at, id: latest.id })
        : input.after || encodeCursor(cursorKind, { at: '1970-01-01T00:00:00.000000Z', id: '0' }),
      hasMore: !!after && rows.length > 30,
      nextCursor:
        !after && rows.length > 30
          ? encodeCursor(cursorKind, { at: oldest.cursor_at, id: oldest.id })
          : null,
    };
  }

  async searchMessages(input) {
    const search = messageSearch(input);
    await this.activeProfile();
    await this.conversationRow(search.conversationId);
    const cursorKind = `messages-search:${search.conversationId}:${createHash('sha256').update(search.query).digest('hex')}`;
    const cursor = decodeCursor(search.cursor, cursorKind);
    const rows = await this.rows(
      `SELECT ${messageColumns('m.')},${cursorTime('m.created_at')} AS cursor_at
      FROM public.mycloset_messages m JOIN public.mycloset_conversations c ON c.id=m.conversation_id
      WHERE m.conversation_id=$1 AND (c.user_a=$2 OR c.user_b=$2)
        AND NOT ${blocked('c.user_a', 'c.user_b')}
        AND position($3::text in lower(m.text))>0
        AND ($4::timestamptz IS NULL OR (m.created_at,m.id)<($4,$5))
      ORDER BY m.created_at DESC,m.id DESC LIMIT 31`,
      [search.conversationId, this.viewer, search.query, cursor?.at || null, cursor?.id || ''],
    );
    const messages = await this.messageDtos(rows.slice(0, 30));
    const last = rows.slice(0, 30).at(-1);
    return {
      messages,
      nextCursor:
        rows.length > 30 ? encodeCursor(cursorKind, { at: last.cursor_at, id: last.id }) : null,
    };
  }

  async sendMessage(input) {
    object(input, ['conversationId', 'text', 'postId', 'clientId', 'photo', 'replyToId']);
    await this.activeProfile();
    const conversationId = id(input.conversationId);
    const conversation = await this.conversationRow(conversationId);
    const value = text(input.text === undefined ? '' : input.text, 'Сообщение', 2000);
    const postId = input.postId ? id(input.postId) : null;
    const picture = input.photo ? photo(input.photo, 1_400_000) : '';
    const replyToId = input.replyToId ? id(input.replyToId) : null;
    const clientId = input.clientId === undefined ? null : idempotencyKey(input.clientId);
    if (!value && !postId && !picture)
      throw new SocialError('Напишите сообщение, добавьте фото или выберите образ.');
    if (replyToId) {
      const [target] = await this.rows(
        'SELECT id FROM public.mycloset_messages WHERE id=$1 AND conversation_id=$2',
        [replyToId, conversationId],
      );
      if (!target) throw new SocialError('Сообщение для ответа не найдено.', 404, 'NOT_FOUND');
    }
    const previousMessage = async () => {
      const [existing] = await this.rows(
        `SELECT ${messageColumns()},${cursorTime('created_at')} AS cursor_at FROM public.mycloset_messages WHERE sender_id=$1 AND client_id=$2`,
        [this.viewer, clientId],
      );
      if (!existing) return null;
      // A deleted attachment is nulled by its FK. Without the original post ID
      // the exact request cannot be proven identical, so keep the safe 409.
      if (
        existing.conversation_id !== conversationId ||
        existing.text !== value ||
        existing.post_id !== postId ||
        (existing.reply_to_id || null) !== replyToId ||
        !!existing.has_photo !== !!picture
      )
        throw new SocialError(
          'Сообщение с этим ключом уже отличается. Обновите переписку.',
          409,
          'MESSAGE_CHANGED',
        );
      return { message: (await this.messageDtos([existing]))[0] };
    };
    // A successful retry acknowledges the existing message, even if the peer
    // subsequently restricted new messages or the shared post became private.
    // Membership and both-way blocking are still checked before this lookup.
    if (clientId) {
      const previous = await previousMessage();
      if (previous) return previous;
    }
    const peerId = conversation.user_a === this.viewer ? conversation.user_b : conversation.user_a;
    const peer = await this.requireTarget(peerId);
    if (peer.allowMessages !== 'everyone' && peer.relationship !== 'friends')
      throw new SocialError(
        'Сообщения доступны только друзьям этого пользователя.',
        403,
        'FRIENDS_ONLY',
      );
    if (postId) {
      await this.getPost(postId);
      await this.getPost(postId, peerId);
    }
    const [row] = await this.rows(
      `INSERT INTO public.mycloset_messages(id,conversation_id,sender_id,text,post_id,had_post,client_id,photo,reply_to_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(sender_id,client_id) WHERE client_id IS NOT NULL DO NOTHING
      RETURNING ${messageColumns()},${cursorTime('created_at')} AS cursor_at`,
      [randomUUID(), conversationId, this.viewer, value, postId, !!postId, clientId, picture, replyToId],
    );
    if (!row) {
      const previous = await previousMessage();
      if (previous) return previous;
      throw missing();
    }
    await consumeWriteQuota(this.db, this.viewer, 'messages');
    await this.notify(peerId, 'message', { conversationId, messageId: row.id });
    return { message: (await this.messageDtos([row]))[0] };
  }

  // One reaction per person per message, as in Instagram: a new emoji replaces the old one.
  async reactMessage(input) {
    object(input, ['messageId', 'emoji']);
    await this.activeProfile();
    const messageId = id(input.messageId);
    if (input.emoji !== null && !MESSAGE_REACTIONS.includes(input.emoji))
      throw new SocialError('Выберите реакцию из списка.');
    const [row] = await this.rows(
      `SELECT ${messageColumns('m.')},${cursorTime('m.created_at')} AS cursor_at
      FROM public.mycloset_messages m JOIN public.mycloset_conversations c ON c.id=m.conversation_id
      WHERE m.id=$1 AND (c.user_a=$2 OR c.user_b=$2) AND NOT ${blocked('c.user_a', 'c.user_b')}`,
      [messageId, this.viewer],
    );
    if (!row) throw missing();
    if (input.emoji === null)
      await this.db.query(
        'DELETE FROM public.mycloset_message_reactions WHERE message_id=$1 AND user_id=$2',
        [messageId, this.viewer],
      );
    else
      await this.db.query(
        `INSERT INTO public.mycloset_message_reactions(message_id,user_id,emoji) VALUES($1,$2,$3)
        ON CONFLICT(message_id,user_id) DO UPDATE SET emoji=EXCLUDED.emoji,created_at=now()`,
        [messageId, this.viewer, input.emoji],
      );
    return { message: (await this.messageDtos([row]))[0] };
  }

  async readMessages(input) {
    object(input, ['conversationId', 'lastMessageId']);
    await this.activeProfile();
    const conversation = await this.conversationRow(id(input.conversationId));
    let readThrough;
    if (input.lastMessageId) {
      const [row] = await this.rows(
        `SELECT ${cursorTime('created_at')} AS created_at FROM public.mycloset_messages WHERE id=$1 AND conversation_id=$2`,
        [id(input.lastMessageId), conversation.id],
      );
      if (!row) throw missing();
      readThrough = row.created_at;
    } else {
      const [row] = await this.rows(
        `SELECT ${cursorTime('max(created_at)')} AS latest FROM public.mycloset_messages WHERE conversation_id=$1`,
        [conversation.id],
      );
      readThrough = row.latest;
    }
    if (readThrough) {
      const column = conversation.user_a === this.viewer ? 'read_a_at' : 'read_b_at';
      await this.db.query(
        `UPDATE public.mycloset_conversations SET ${column}=GREATEST(${column},$2::timestamptz) WHERE id=$1`,
        [conversation.id, readThrough],
      );
      await this.db.query(
        "UPDATE public.mycloset_notifications SET read_at=now() WHERE recipient_id=$1 AND conversation_id=$2 AND kind='message' AND created_at<=$3",
        [this.viewer, conversation.id, readThrough],
      );
    }
    return { ok: true };
  }

  async listNotifications(input) {
    object(input, ['cursor']);
    await this.activeProfile();
    const cursor = decodeCursor(input.cursor, 'notifications');
    const rows = await this.rows(
      `SELECT n.*,${cursorTime('n.created_at')} AS cursor_at FROM public.mycloset_notifications n WHERE n.recipient_id=$1
      AND NOT ${blocked('$1', 'n.actor_id')} AND ($2::timestamptz IS NULL OR (n.created_at,n.id)<($2,$3))
      ORDER BY n.created_at DESC,n.id DESC LIMIT 31`,
      [this.viewer, cursor?.at || null, cursor?.id || ''],
    );
    const notifications = [];
    for (const row of rows.slice(0, 30)) {
      const actor = await this.getProfile(row.actor_id);
      if (!actor) continue;
      let postId = row.post_id;
      if (postId) {
        try {
          await this.getPost(postId);
        } catch (error) {
          if (error.status !== 404) throw error;
          postId = null;
        }
      }
      notifications.push({
        id: row.id,
        type: row.kind,
        actor,
        postId,
        conversationId: row.conversation_id,
        text: notificationText[row.kind],
        createdAt: iso(row.created_at),
        read: !!row.read_at,
      });
    }
    const last = rows.slice(0, 30).at(-1);
    return {
      notifications,
      nextCursor:
        rows.length > 30
          ? encodeCursor('notifications', { at: last.cursor_at, id: last.id })
          : null,
    };
  }

  async readNotifications(input) {
    object(input, ['ids']);
    await this.activeProfile();
    if ('ids' in input) {
      if (!Array.isArray(input.ids) || input.ids.length > 100)
        throw new SocialError('Выберите не более 100 уведомлений.');
      const ids = [...new Set(input.ids.map((value) => id(value)))];
      await this.db.query(
        'UPDATE public.mycloset_notifications SET read_at=now() WHERE recipient_id=$1 AND id=ANY($2::text[])',
        [this.viewer, ids],
      );
    } else
      await this.db.query(
        'UPDATE public.mycloset_notifications SET read_at=now() WHERE recipient_id=$1 AND read_at IS NULL',
        [this.viewer],
      );
    return { ok: true };
  }

  // Stories of the last 24 hours, grouped by person: your own first, then unseen-first order is left to the app.
  async listStories(input) {
    object(input, ['username']);
    await this.activeProfile();
    const only = input.username ? username(input.username) : null;
    const rows = await this.rows(
      `SELECT st.id,st.user_id,st.caption,${cursorTime('st.created_at')} AS created_at
      FROM public.mycloset_stories st JOIN public.mycloset_profiles p ON p.user_id=st.user_id
      WHERE st.created_at>now()-interval '${STORY_HOURS} hours' AND p.banned_at IS NULL AND ${visibleStory()}
        AND ($2::text IS NULL OR p.username=$2)
      ORDER BY (st.user_id=$1) DESC,st.created_at ASC LIMIT 300`,
      [this.viewer, only],
    );
    const groups = new Map();
    for (const row of rows) {
      if (!groups.has(row.user_id)) {
        const author = await this.getProfile(row.user_id);
        if (!author) continue;
        groups.set(row.user_id, { author, stories: [] });
      }
      groups.get(row.user_id).stories.push({
        id: row.id,
        caption: row.caption,
        photo: `/api/social/media?type=story&id=${encodeURIComponent(row.id)}`,
        createdAt: row.created_at,
        owned: row.user_id === this.viewer,
      });
    }
    const people = [...groups.values()];
    // The newest story decides the order of other people, as in Instagram.
    const latest = (group) => group.stories.at(-1).createdAt;
    people.sort((a, b) =>
      a.author.id === this.viewer ? -1 : b.author.id === this.viewer ? 1 : latest(b).localeCompare(latest(a)),
    );
    return { people };
  }

  async createStory(input) {
    object(input, ['photo', 'caption']);
    await this.activeProfile();
    const picture = photo(input.photo || '', 1_400_000);
    if (!picture) throw new SocialError('Добавьте фото для истории.');
    const caption = text(input.caption || '', 'Подпись', 200);
    await consumeWriteQuota(this.db, this.viewer, 'stories');
    // Old stories stay in the owner's archive; only the oldest beyond the archive size are removed.
    await this.db.query(
      `DELETE FROM public.mycloset_stories WHERE user_id=$1 AND id IN (
        SELECT id FROM public.mycloset_stories WHERE user_id=$1 ORDER BY created_at DESC OFFSET ${STORY_ARCHIVE_LIMIT - 1}
      )`,
      [this.viewer],
    );
    const storyId = randomUUID();
    await this.db.query(
      'INSERT INTO public.mycloset_stories(id,user_id,photo,caption) VALUES($1,$2,$3,$4)',
      [storyId, this.viewer, picture, caption],
    );
    return { story: { id: storyId } };
  }

  // The owner's story archive: every story they posted, newest first; older than 24 hours ones only they see.
  async storyArchive(input) {
    object(input, []);
    const profile = await this.activeProfile();
    const rows = await this.rows(
      `SELECT st.id,st.caption,${cursorTime('st.created_at')} AS created_at,
        (st.created_at>now()-interval '${STORY_HOURS} hours') AS live
      FROM public.mycloset_stories st WHERE st.user_id=$1
      ORDER BY st.created_at DESC LIMIT ${STORY_ARCHIVE_LIMIT}`,
      [this.viewer],
    );
    return {
      author: profile,
      stories: rows.map((row) => ({
        id: row.id,
        caption: row.caption,
        photo: `/api/social/media?type=story&id=${encodeURIComponent(row.id)}`,
        createdAt: row.created_at,
        live: !!row.live,
        owned: true,
      })),
    };
  }

  async deleteStory(input) {
    object(input, ['storyId']);
    await this.activeProfile();
    const result = await this.db.query(
      'DELETE FROM public.mycloset_stories WHERE id=$1 AND user_id=$2',
      [id(input.storyId), this.viewer],
    );
    if (!result.rowCount) throw missing();
    return { ok: true };
  }

  async media(input) {
    object(input, ['type', 'id', 'item']);
    const type = choice(input.type, ['avatar', 'post', 'message', 'story'], 'Фото');
    const targetId = id(input.id);
    if (type === 'story') {
      const [row] = await this.rows(
        `SELECT st.photo FROM public.mycloset_stories st JOIN public.mycloset_profiles p ON p.user_id=st.user_id
        WHERE st.id=$2 AND (st.user_id=$1 OR (st.created_at>now()-interval '${STORY_HOURS} hours' AND p.banned_at IS NULL AND ${visibleStory()}))`,
        [this.viewer, targetId],
      );
      if (!row?.photo) throw missing();
      return { photo: row.photo };
    }
    if (type === 'message') {
      const [row] = await this.rows(
        `SELECT m.photo FROM public.mycloset_messages m
        JOIN public.mycloset_conversations c ON c.id=m.conversation_id
        WHERE m.id=$2 AND (c.user_a=$1 OR c.user_b=$1) AND NOT ${blocked('c.user_a', 'c.user_b')}`,
        [this.viewer, targetId],
      );
      if (!row?.photo) throw missing();
      return { photo: row.photo };
    }
    if (type === 'avatar') {
      const [row] = await this.rows(
        `SELECT p.avatar FROM public.mycloset_profiles p WHERE p.user_id=$2 AND NOT ${blocked('$1', 'p.user_id')}`,
        [this.viewer, targetId],
      );
      if (!row?.avatar) throw missing();
      return { photo: row.avatar };
    }
    const itemId = id(input.item);
    const [row] = await this.rows(
      `SELECT item->>'photo' AS photo FROM public.mycloset_posts s
      JOIN public.mycloset_profiles p ON p.user_id=s.user_id,
      LATERAL jsonb_array_elements(s.snapshot->'items') item WHERE s.id=$2 AND item->>'id'=$3 AND ${visiblePost()}`,
      [this.viewer, targetId, itemId],
    );
    if (!row?.photo) throw missing();
    return { photo: row.photo };
  }

  async deleteAccount(input) {
    object(input, []);
    await this.db.query('DELETE FROM public.mycloset_profiles WHERE user_id=$1', [this.viewer]);
    await this.db.query('DELETE FROM public.mycloset_wardrobes WHERE user_id=$1', [this.viewer]);
    return { ok: true };
  }

  async dispatch(action, input) {
    if (action.startsWith('admin.')) return adminDispatch(this, action, input);
    if (!READ_ACTIONS.has(action) && !BANNED_ALLOWED_ACTIONS.has(action) && this.viewer) {
      const own = await this.getProfile(this.viewer);
      if (own?.banned) throw bannedError();
    }
    switch (action) {
      case 'bootstrap':
        return this.bootstrap(input);
      case 'profile.get':
        return this.profileByUsername(input);
      case 'profile.save':
        return this.saveProfile(input);
      case 'people.search':
        return this.searchPeople(input);
      case 'posts.list':
        return this.listPosts(input);
      case 'posts.get':
        object(input, ['postId']);
        return { post: await this.getPost(id(input.postId)) };
      case 'posts.save':
        return this.savePost(input);
      case 'posts.delete':
        return this.deletePost(input);
      case 'posts.like':
        return this.setPostReaction(input, false);
      case 'posts.saveToCollection':
        return this.setPostReaction(input, true);
      case 'comments.list':
        return this.listComments(input);
      case 'comments.save':
        return this.saveComment(input);
      case 'comments.delete':
        return this.deleteComment(input);
      case 'comments.like':
        return this.likeComment(input);
      case 'posts.vote':
        return this.votePoll(input);
      case 'follows.set':
        return this.setFollow(input);
      case 'follows.respond':
        return this.respondFollow(input);
      case 'follows.list':
        return this.listFollows(input);
      case 'friends.list':
        return this.listFriends(input);
      case 'friends.request':
        return this.relationship(input, 'request');
      case 'friends.accept':
        return this.relationship(input, 'accept');
      case 'friends.reject':
        return this.relationship(input, 'reject');
      case 'friends.cancel':
        return this.relationship(input, 'cancel');
      case 'friends.remove':
        return this.relationship(input, 'remove');
      case 'users.block':
        return this.blockUser(input);
      case 'reports.create':
        return this.report(input);
      case 'conversations.list':
        return this.listConversations(input);
      case 'conversations.open':
        return this.openConversation(input);
      case 'messages.list':
        return this.listMessages(input);
      case 'messages.search':
        return this.searchMessages(input);
      case 'messages.send':
        return this.sendMessage(input);
      case 'messages.read':
        return this.readMessages(input);
      case 'messages.react':
        return this.reactMessage(input);
      case 'stories.list':
        return this.listStories(input);
      case 'stories.archive':
        return this.storyArchive(input);
      case 'stories.create':
        return this.createStory(input);
      case 'stories.delete':
        return this.deleteStory(input);
      case 'notifications.list':
        return this.listNotifications(input);
      case 'notifications.preferences.save':
        return this.saveNotificationPreferences(input);
      case 'notifications.read':
        return this.readNotifications(input);
      case 'media.get':
        return this.media(input);
      case 'account.delete':
        return this.deleteAccount(input);
      default:
        throw new SocialError('Неизвестное действие.', 400, 'UNKNOWN_ACTION');
    }
  }
}

const ACTIONS = new Set([
  ...READ_ACTIONS,
  'profile.save',
  'posts.save',
  'posts.delete',
  'posts.like',
  'posts.saveToCollection',
  'comments.save',
  'comments.delete',
  'comments.like',
  'posts.vote',
  'follows.set',
  'follows.respond',
  'friends.request',
  'friends.accept',
  'friends.reject',
  'friends.cancel',
  'friends.remove',
  'users.block',
  'reports.create',
  'conversations.open',
  'messages.send',
  'messages.read',
  'messages.react',
  'stories.create',
  'stories.delete',
  'notifications.preferences.save',
  'notifications.read',
  'account.delete',
  ...ADMIN_WRITE_ACTIONS,
]);

export function createSocialService({ pool, afterCommit = null, report = () => {} }) {
  return {
    async execute(action, input = {}, user = null) {
      if (!ACTIONS.has(action))
        throw new SocialError('Неизвестное действие.', 400, 'UNKNOWN_ACTION');
      if (!PUBLIC_ACTIONS.has(action) && !user?.id)
        throw new SocialError('Войдите в аккаунт.', 401, 'AUTH_REQUIRED');
      if (user?.id) id(user.id, 'идентификатор аккаунта');
      if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new SocialError('Проверьте переданные данные.');
      if (READ_ACTIONS.has(action)) return new SocialSession(pool, user).dispatch(action, input);
      const connection = await pool.connect();
      let result;
      try {
        await connection.query('BEGIN');
        await connection.query("SET LOCAL lock_timeout='8s'");
        // Serializing social mutations makes a block/privacy change atomic with a send,
        // friend acceptance, publication or deletion even when two devices race.
        await connection.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('mycloset:social:writes',0))",
        );
        result = await new SocialSession(connection, user).dispatch(action, input);
        await connection.query('COMMIT');
      } catch (error) {
        await connection.query('ROLLBACK');
        if (error.code === '23505')
          throw new SocialError(
            'Этот ник уже занят или запись уже существует.',
            409,
            'ALREADY_EXISTS',
          );
        if (error.code === '23503')
          throw new SocialError(
            'Связанная запись изменилась. Обновите страницу.',
            409,
            'RECORD_CHANGED',
          );
        if (['55P03', '40P01', '40001'].includes(error.code))
          throw new SocialError(
            'Данные сейчас изменяются. Повторите действие.',
            409,
            'RETRY_REQUIRED',
          );
        throw error;
      } finally {
        connection.release();
      }
      // Notification transport is outside the transaction and after releasing
      // its connection. A failed push must never undo a delivered message.
      if (afterCommit) {
        try { await afterCommit({ action, input, user, result }); }
        catch {
          try { report('SOCIAL_NOTIFICATION_FAILED'); }
          catch { /* Reporting cannot change the committed response either. */ }
        }
      }
      return result;
    },
  };
}
