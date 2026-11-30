/**
 * 群發訊息「收件人條件」查詢 builder
 *
 * 條件結構（JSON）：
 * {
 *   prizeFilter: {
 *     mode: 'any' | 'all' | 'none',     // 中過任一 / 中過全部 / 從未中過這些獎
 *     prizeNames: string[]               // 用 prize_name 字串比對（與 draw_logs 一致）
 *   } | null,
 *   inviteCompletedMin: number | null,  // 舊春日活動：line_invites rewarded 數 ≥ N（舊批次相容）
 *   activityReferralMin: number | null, // 新版 CRM 活動：成功邀請新好友數 ≥ N
 *   activityReferralActivityId: number | null,
 *                                          // 指定活動；null 代表全部新版 CRM 活動
 *   drewInCampaign: boolean | null,     // true = 活動期間刮過; false = 從未刮過
 *   joinedWithinDays: number | null,    // 最近 N 天內加入（舊設定與快捷選項）
 *   joinedFromDate: string | null,      // 自訂加入開始日 YYYY-MM-DD（台灣時間）
 *   joinedToDate: string | null,        // 自訂加入結束日 YYYY-MM-DD，包含當天（台灣時間）
 *   activityParticipation: 'any' | 'none' | null,
 *                                          // 包含玩過的人 / 排除玩過的人
 *   activityParticipationActivityId: number | null,
 *                                          // 指定 CRM 活動；null 代表任一活動（舊批次相容）
 *
 *   // 活動頁（好康地圖／擲骰子）行為條件
 *   playedLiffWithinDays: number | null,     // 最近 N 天內開過活動頁、或在裡面做過任何動作
 *   clickedBookingWithinDays: number | null, // 最近 N 天內點過訂位
 *   liffInactiveDays: number | null,         // 以前玩過活動頁、但最近 N 天都沒再來（沉睡玩家）
 *
 *   // 訂位來源（用戶在官方帳號選單回答「透過 OpenRice 訂位」「透過 Google 預訂」）
 *   bookingSource: string | null,            // 只發給最新一次回答是這個來源的人（例：'openrice'、'google'）
 *   bookingSourceAnswered: boolean | null    // true = 回答過的人; false = 從來沒回答過的人（可以再問一次）
 * }
 *
 * 共用過濾：line_user_id 非空、非管理員。
 */

const { normalizeExcludedBroadcastIds, loadExcludedTestRecipients, audienceRevision, sampleRecipients } = require('./broadcastAudienceExclusions');

const MAX_RECIPIENTS_PER_BROADCAST = 5000;
const PREVIEW_SAMPLE_LIMIT = 10;
const LINE_USER_ID_RE = /^U[0-9a-f]{32}$/i;

/**
 * 正規化「這次實際要發幾人」。
 * - all：沿用既有行為，最多 MAX_RECIPIENTS_PER_BROADCAST
 * - random：從完整符合名單中隨機抽出精確人數
 */
function normalizeRecipientSelection(raw) {
  const safe = raw && typeof raw === 'object' ? raw : {};
  if (safe.mode !== 'random') {
    return { ok: true, value: { mode: 'all', count: null }, error: null };
  }
  const count = Number(safe.count);
  if (!Number.isInteger(count) || count < 1 || count > MAX_RECIPIENTS_PER_BROADCAST) {
    return {
      ok: false,
      value: null,
      error: '指定發送人數請填 1 到 ' + MAX_RECIPIENTS_PER_BROADCAST + ' 的整數。'
    };
  }
  return { ok: true, value: { mode: 'random', count }, error: null };
}

function resolveRecipientSelection(raw, eligibleTotal) {
  const normalized = normalizeRecipientSelection(raw);
  if (!normalized.ok) return normalized;
  const total = Math.max(0, Number(eligibleTotal) || 0);
  if (normalized.value.mode === 'random' && normalized.value.count > total) {
    return {
      ok: false,
      value: null,
      error: '目前只有 ' + total + ' 位符合條件，不能指定發送給 ' + normalized.value.count + ' 人。'
    };
  }
  return {
    ok: true,
    value: {
      ...normalized.value,
      eligibleTotal: total,
      sendTotal: normalized.value.mode === 'random'
        ? normalized.value.count
        : Math.min(total, MAX_RECIPIENTS_PER_BROADCAST)
    },
    error: null
  };
}

/**
 * 管理員直接貼上的 LINE user ID。接受陣列或以空白／逗號／分號分隔的文字，
 * 格式錯誤的值不進入發送；大小寫視為同一個 ID，保留第一筆原字串。
 */
function parseExplicitLineUserIds(raw) {
  const input = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[\s,;，；、]+/) : []);
  const values = [];
  const seen = new Set();
  let invalid = 0;
  let duplicates = 0;
  for (const item of input) {
    const value = String(item || '').trim().replace(/^["']|["']$/g, '');
    if (!value) continue;
    if (!LINE_USER_ID_RE.test(value)) {
      invalid++;
      continue;
    }
    const key = value.toLowerCase();
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    values.push(value);
  }
  return {
    values,
    invalid,
    duplicates,
    tooMany: values.length > MAX_RECIPIENTS_PER_BROADCAST
  };
}

// 活動頁行為資料來源：已把行為紀錄對應到會員的檢視（明碼與雜湊兩種 line_id 都涵蓋），
// 直接用它就好，不要自己去接原始行為表。
const LIFF_EVENTS_SOURCE = 'member_liff_events';
// 「點過訂位」對應的行為代號。
const LIFF_EVENT_BOOKING_CLICK = 'map_booking_click';

// 訂位來源資料來源：每個人只留「最新一次回答」的檢視，
// 所以一個人不會因為回答很多次而重複出現，也不必自己排序取最新。
const BOOKING_SOURCE_VIEW = 'member_booking_source';
// 來源代號的長度上限（與官方帳號那邊記錄時的上限一致）。
const BOOKING_SOURCE_MAX_LEN = 40;

// 訂位來源代號的共用寫法：去頭尾空白、轉小寫、拿掉中間所有空白，
// 太長或空白一律視為沒填（和記錄回答時的處理方式一致，才對得起來）。
function parseBookingSource(value) {
  if (value == null) return null;
  const key = String(value).trim().toLowerCase().replace(/\s+/g, '');
  if (!key || key.length > BOOKING_SOURCE_MAX_LEN) return null;
  return key;
}

// 天數輸入的共用檢查：必須是 1 ~ 3650 的整數，否則視為沒填。
function parseDays(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n <= 3650 ? n : null;
}

// 嚴格接受真實存在的 YYYY-MM-DD，避免讓 PostgreSQL 收到 2026-02-31 之類的值。
function parseIsoDate(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const [year, month, day] = raw.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) return null;
  return raw;
}

function validateJoinedDateRange(raw) {
  const safe = raw && typeof raw === 'object' ? raw : {};
  const fromRaw = String(safe.joinedFromDate == null ? '' : safe.joinedFromDate).trim();
  const toRaw = String(safe.joinedToDate == null ? '' : safe.joinedToDate).trim();
  const from = parseIsoDate(fromRaw);
  const to = parseIsoDate(toRaw);
  if (safe.joinedDateMode === 'custom' && !fromRaw && !toRaw) {
    return '自訂加入日期請至少選擇開始日或結束日。';
  }
  if (fromRaw && !from) return '加入日期的開始日格式錯誤。';
  if (toRaw && !to) return '加入日期的結束日格式錯誤。';
  if (from && to && from > to) return '加入日期的開始日不能晚於結束日。';
  return null;
}

// 生命週期階段門檻（天）— 與 flowEngine.runInactivityTriggers 的 last_activity 口徑一致。
const LIFECYCLE_NEW_DAYS = 14;       // 新客：加入 <= 14 天（優先判定）
const LIFECYCLE_ACTIVE_DAYS = 30;    // 活躍：last_activity <= 30 天（且非新客）
const LIFECYCLE_LOST_DAYS = 90;      // 流失：last_activity > 90 天；沉睡 = 30~90 天
const LIFECYCLE_STAGES = ['new', 'active', 'sleeping', 'lost'];

// 可重用的 last_activity SQL 片段（子查詢，以 u 為 alias，需可取得 u.id 與 u.line_user_id）。
// 口徑：GREATEST(加好友時間, 各互動表最後時間) — 與 flowEngine 完全相同。
// 活動頁那一項用 member_liff_events 以會員編號比對：舊寫法只比對明碼的 LINE 識別碼，
// 07-17 之後改成雜湊型態的紀錄會全部漏掉，導致這些人的最後活動時間偏舊、被誤判成沉睡。
const LAST_ACTIVITY_SQL = `GREATEST(
  u.created_at,
  (SELECT MAX(w.event_timestamp) FROM line_webhook_events w WHERE w.line_user_id = u.line_user_id),
  (SELECT MAX(p.played_at) FROM activity_plays p WHERE p.line_user_id = u.line_user_id),
  (SELECT MAX(b.clicked_at) FROM admin_broadcast_clicks b WHERE b.line_user_id = u.line_user_id),
  (SELECT MAX(rc.clicked_at) FROM user_restaurant_clicks rc WHERE rc.line_user_id = u.line_user_id),
  (SELECT MAX(mle.created_at) FROM ${LIFF_EVENTS_SOURCE} mle WHERE mle.user_id = u.id)
)`;

// 階段判定 SQL（回傳 'new' | 'active' | 'sleeping' | 'lost'），給 profile 查詢與篩選共用。
// 以 u 為 alias、需可取得 u.created_at。
const LIFECYCLE_STAGE_SQL = `CASE
  WHEN u.created_at >= now() - (${LIFECYCLE_NEW_DAYS} * interval '1 day') THEN 'new'
  WHEN ${LAST_ACTIVITY_SQL} >= now() - (${LIFECYCLE_ACTIVE_DAYS} * interval '1 day') THEN 'active'
  WHEN ${LAST_ACTIVITY_SQL} >= now() - (${LIFECYCLE_LOST_DAYS} * interval '1 day') THEN 'sleeping'
  ELSE 'lost'
END`;

// 產生「某用戶屬於指定階段集合」的 WHERE 片段（不含參數，門檻是常數）。
// stages：已驗證過的階段字串陣列（new/active/sleeping/lost）。
function lifecycleWhereSql(stages) {
  const clauses = [];
  if (stages.includes('new')) {
    clauses.push(`u.created_at >= now() - (${LIFECYCLE_NEW_DAYS} * interval '1 day')`);
  }
  if (stages.includes('active')) {
    clauses.push(`(u.created_at < now() - (${LIFECYCLE_NEW_DAYS} * interval '1 day')
      AND ${LAST_ACTIVITY_SQL} >= now() - (${LIFECYCLE_ACTIVE_DAYS} * interval '1 day'))`);
  }
  if (stages.includes('sleeping')) {
    clauses.push(`(u.created_at < now() - (${LIFECYCLE_NEW_DAYS} * interval '1 day')
      AND ${LAST_ACTIVITY_SQL} < now() - (${LIFECYCLE_ACTIVE_DAYS} * interval '1 day')
      AND ${LAST_ACTIVITY_SQL} >= now() - (${LIFECYCLE_LOST_DAYS} * interval '1 day'))`);
  }
  if (stages.includes('lost')) {
    clauses.push(`(u.created_at < now() - (${LIFECYCLE_NEW_DAYS} * interval '1 day')
      AND ${LAST_ACTIVITY_SQL} < now() - (${LIFECYCLE_LOST_DAYS} * interval '1 day'))`);
  }
  if (clauses.length === 0) return null;
  return '(' + clauses.join(' OR ') + ')';
}

function normalizeConditions(raw) {
  const safe = raw && typeof raw === 'object' ? raw : {};
  const out = {
    excludeLineUserIds: parseExplicitLineUserIds(safe.excludeLineUserIds).values,
    excludeBroadcastIds: normalizeExcludedBroadcastIds(safe.excludeBroadcastIds),
    allMembers: false,
    joinedWithinDays: null,
    joinedFromDate: null,
    joinedToDate: null,
    activityParticipation: null,
    activityParticipationActivityId: null,
    lifecycleStages: null,
    prizeFilter: null,
    inviteCompletedMin: null,
    activityReferralMin: null,
    activityReferralActivityId: null,
    drewInCampaign: null,
    playedLiffWithinDays: null,
    clickedBookingWithinDays: null,
    liffInactiveDays: null,
    bookingSource: null,
    bookingSourceAnswered: null,
    savedListId: null,
    lineUserIds: null
  };

  if (safe.allMembers === true || safe.allMembers === 'true') {
    out.allMembers = true;
  }

  // 生命週期階段（多選）：接受陣列或單一字串，過濾成合法集合
  if (safe.lifecycleStages != null) {
    const rawStages = Array.isArray(safe.lifecycleStages)
      ? safe.lifecycleStages
      : [safe.lifecycleStages];
    const stages = [...new Set(
      rawStages.map(s => String(s || '').trim().toLowerCase()).filter(s => LIFECYCLE_STAGES.includes(s))
    )];
    // 全選 4 個 = 等同不限，不套用條件
    if (stages.length > 0 && stages.length < LIFECYCLE_STAGES.length) {
      out.lifecycleStages = stages;
    }
  }

  out.joinedFromDate = parseIsoDate(safe.joinedFromDate);
  out.joinedToDate = parseIsoDate(safe.joinedToDate);
  // 自訂日期優先，避免舊快捷天數殘值與日期範圍被意外交集。
  if (!out.joinedFromDate && !out.joinedToDate) {
    out.joinedWithinDays = parseDays(safe.joinedWithinDays);
  }

  if (safe.activityParticipation === 'any' || safe.activityParticipation === 'none') {
    out.activityParticipation = safe.activityParticipation;
    const activityId = Number(safe.activityParticipationActivityId);
    if (Number.isSafeInteger(activityId) && activityId > 0) {
      out.activityParticipationActivityId = activityId;
    }
  }

  // 活動頁行為條件（都是天數，沒填就維持 null、完全不影響原本的篩選結果）
  out.playedLiffWithinDays = parseDays(safe.playedLiffWithinDays);
  out.clickedBookingWithinDays = parseDays(safe.clickedBookingWithinDays);
  out.liffInactiveDays = parseDays(safe.liffInactiveDays);

  // 訂位來源（沒填或填了怪東西就維持 null，完全不影響原本的篩選結果）
  out.bookingSource = parseBookingSource(safe.bookingSource);
  if (safe.bookingSourceAnswered === true || safe.bookingSourceAnswered === 'true') {
    out.bookingSourceAnswered = true;
  } else if (safe.bookingSourceAnswered === false || safe.bookingSourceAnswered === 'false') {
    out.bookingSourceAnswered = false;
  }

  if (safe.prizeFilter && typeof safe.prizeFilter === 'object') {
    const mode = ['any', 'all', 'none'].includes(safe.prizeFilter.mode) ? safe.prizeFilter.mode : 'any';
    const prizeNames = Array.isArray(safe.prizeFilter.prizeNames)
      ? [...new Set(safe.prizeFilter.prizeNames.map(n => String(n || '').trim()).filter(Boolean))]
      : [];
    if (prizeNames.length > 0) {
      out.prizeFilter = { mode, prizeNames };
    }
  }

  const n = Number(safe.inviteCompletedMin);
  if (Number.isInteger(n) && n > 0 && n <= 1000) {
    out.inviteCompletedMin = n;
  }

  const activityReferralMin = Number(safe.activityReferralMin);
  if (Number.isInteger(activityReferralMin) && activityReferralMin > 0 && activityReferralMin <= 1000) {
    out.activityReferralMin = activityReferralMin;
    const activityId = Number(safe.activityReferralActivityId);
    if (Number.isSafeInteger(activityId) && activityId > 0) {
      out.activityReferralActivityId = activityId;
    }
  }

  if (safe.drewInCampaign === true || safe.drewInCampaign === false) {
    out.drewInCampaign = safe.drewInCampaign;
  }

  const listId = Number(safe.savedListId);
  if (Number.isInteger(listId) && listId > 0) {
    out.savedListId = listId;
  }

  const directIds = parseExplicitLineUserIds(safe.lineUserIds);
  if (directIds.values.length > 0) {
    out.lineUserIds = directIds.values.slice(0, MAX_RECIPIENTS_PER_BROADCAST);
  }

  return out;
}

function hasAnyCondition(conds) {
  return Boolean(
    conds.allMembers ||
    conds.joinedWithinDays !== null ||
    conds.joinedFromDate !== null ||
    conds.joinedToDate !== null ||
    conds.activityParticipation !== null ||
    conds.lifecycleStages ||
    conds.savedListId ||
    conds.lineUserIds ||
    conds.prizeFilter ||
    conds.inviteCompletedMin !== null ||
    conds.activityReferralMin !== null ||
    conds.drewInCampaign !== null ||
    conds.playedLiffWithinDays !== null ||
    conds.clickedBookingWithinDays !== null ||
    conds.liffInactiveDays !== null ||
    conds.bookingSource !== null ||
    conds.bookingSourceAnswered !== null
  );
}

function buildWhere(conds) {
  const params = [];
  const where = [
    'u.line_user_id IS NOT NULL',
    "BTRIM(u.line_user_id) <> ''",
    "u.is_admin = false",
    'u.blocked_at IS NULL',
    // 已封存＝屬於已停用的舊 OA，其 line_user_id 對現行 OA 無效（跨 provider 不通用），
    // 推播必定失敗，故一律排除於受眾之外。資料本身保留可查。
    'u.archived_at IS NULL'
  ];

  // allMembers = 全部會員（不套用其他行為條件，但加入時間仍可疊加）
  if (conds.joinedWithinDays !== null) {
    params.push(conds.joinedWithinDays);
    where.push(`u.created_at >= now() - ($${params.length}::int * interval '1 day')`);
  }
  if (conds.joinedFromDate !== null) {
    params.push(conds.joinedFromDate);
    where.push(`u.created_at >= ($${params.length}::date::timestamp AT TIME ZONE 'Asia/Taipei')`);
  }
  if (conds.joinedToDate !== null) {
    params.push(conds.joinedToDate);
    where.push(`u.created_at < ((($${params.length}::date + 1)::timestamp) AT TIME ZONE 'Asia/Taipei')`);
  }
  // allMembers 為 true 時，跳過後面的行為條件（生命週期/prize/invite/drew）
  if (conds.allMembers) {
    return { whereSql: where.join(' AND '), params };
  }

  if (conds.lifecycleStages) {
    const lcSql = lifecycleWhereSql(conds.lifecycleStages);
    if (lcSql) where.push(lcSql);
  }

  // CRM 活動參與以 activity_plays 為準。指定活動時仍用參數綁定，並加 activities
  // 存在性防線：即使有人繞過畫面送入不存在的活動 ID，也只會得到空名單，不會因
  // NOT EXISTS 意外選中全部會員。production 的 activity_plays(line_user_id) 索引支援反查。
  if (conds.activityParticipation === 'any' || conds.activityParticipation === 'none') {
    let activityClause = '';
    if (conds.activityParticipationActivityId !== null) {
      params.push(conds.activityParticipationActivityId);
      const activityIdParam = `$${params.length}::bigint`;
      where.push(`EXISTS (SELECT 1 FROM activities af WHERE af.id = ${activityIdParam})`);
      activityClause = `\n        AND ap.activity_id = ${activityIdParam}`;
    }
    const existsKeyword = conds.activityParticipation === 'none' ? 'NOT EXISTS' : 'EXISTS';
    where.push(`${existsKeyword} (
      SELECT 1 FROM activity_plays ap
      WHERE ap.line_user_id = u.line_user_id${activityClause}
    )`);
  }

  if (conds.prizeFilter) {
    params.push(conds.prizeFilter.prizeNames);
    const p = `$${params.length}::text[]`;
    if (conds.prizeFilter.mode === 'any') {
      where.push(`EXISTS (
        SELECT 1 FROM draw_logs d
        WHERE d.user_id = u.id AND d.is_win = true AND d.prize_name = ANY(${p})
      )`);
    } else if (conds.prizeFilter.mode === 'all') {
      where.push(`(
        SELECT COUNT(DISTINCT d.prize_name) FROM draw_logs d
        WHERE d.user_id = u.id AND d.is_win = true AND d.prize_name = ANY(${p})
      ) = ${conds.prizeFilter.prizeNames.length}`);
    } else if (conds.prizeFilter.mode === 'none') {
      where.push(`NOT EXISTS (
        SELECT 1 FROM draw_logs d
        WHERE d.user_id = u.id AND d.is_win = true AND d.prize_name = ANY(${p})
      )`);
    }
  }

  if (conds.inviteCompletedMin !== null) {
    params.push(conds.inviteCompletedMin);
    where.push(`(
      SELECT COUNT(*) FROM line_invites li
      WHERE li.inviter_user_id = u.id AND li.status = 'rewarded'
    ) >= $${params.length}`);
  }

  // 新版 CRM 活動以 activity_referrals 為準，只計算邀請到原本不是 OA 好友的紀錄。
  // 舊的 inviteCompletedMin 保留上方語意，避免改掉已建立批次／排程的收件人條件。
  if (conds.activityReferralMin !== null) {
    let activityClause = '';
    if (conds.activityReferralActivityId !== null) {
      params.push(conds.activityReferralActivityId);
      const activityIdParam = `$${params.length}::bigint`;
      where.push(`EXISTS (SELECT 1 FROM activities arf WHERE arf.id = ${activityIdParam})`);
      activityClause = `\n        AND ar.activity_id = ${activityIdParam}`;
    }
    params.push(conds.activityReferralMin);
    where.push(`(
      SELECT COUNT(*) FROM activity_referrals ar
      WHERE ar.inviter_line_user_id = u.line_user_id
        AND ar.invitee_was_existing IS FALSE${activityClause}
    ) >= $${params.length}`);
  }

  if (conds.drewInCampaign === true) {
    where.push(`EXISTS (SELECT 1 FROM draw_logs d WHERE d.user_id = u.id)`);
  } else if (conds.drewInCampaign === false) {
    where.push(`NOT EXISTS (SELECT 1 FROM draw_logs d WHERE d.user_id = u.id)`);
  }

  // 以下三個都用 EXISTS／NOT EXISTS 子查詢，一個人只會算一次，不會因為玩很多次就重複出現。

  // 最近 N 天內開過活動頁、或在活動頁裡做過任何動作
  if (conds.playedLiffWithinDays !== null) {
    params.push(conds.playedLiffWithinDays);
    where.push(`EXISTS (
      SELECT 1 FROM ${LIFF_EVENTS_SOURCE} le
      WHERE le.user_id = u.id
        AND le.created_at >= now() - ($${params.length}::int * interval '1 day')
    )`);
  }

  // 最近 N 天內點過訂位
  if (conds.clickedBookingWithinDays !== null) {
    params.push(LIFF_EVENT_BOOKING_CLICK);
    const bookingParam = `$${params.length}::text`;
    params.push(conds.clickedBookingWithinDays);
    where.push(`EXISTS (
      SELECT 1 FROM ${LIFF_EVENTS_SOURCE} le
      WHERE le.user_id = u.id
        AND le.event_name = ${bookingParam}
        AND le.created_at >= now() - ($${params.length}::int * interval '1 day')
    )`);
  }

  // 沉睡玩家：以前玩過活動頁，但最近 N 天都沒再來
  if (conds.liffInactiveDays !== null) {
    params.push(conds.liffInactiveDays);
    where.push(`(
      EXISTS (
        SELECT 1 FROM ${LIFF_EVENTS_SOURCE} le
        WHERE le.user_id = u.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${LIFF_EVENTS_SOURCE} le
        WHERE le.user_id = u.id
          AND le.created_at >= now() - ($${params.length}::int * interval '1 day')
      )
    )`);
  }

  // 訂位來源：只看每個人「最新一次」的回答（member_booking_source 每人只留最新一筆，
  // 所以同一個人不會因為回答過很多次而重複出現）。
  if (conds.bookingSource !== null) {
    params.push(conds.bookingSource);
    where.push(`EXISTS (
      SELECT 1 FROM ${BOOKING_SOURCE_VIEW} bs
      WHERE bs.line_user_id = u.line_user_id
        AND bs.source_key = $${params.length}::text
    )`);
  }

  // 有沒有回答過訂位來源：true = 回答過任何一種; false = 從來沒回答過（可以再問一次）
  if (conds.bookingSourceAnswered === true) {
    where.push(`EXISTS (
      SELECT 1 FROM ${BOOKING_SOURCE_VIEW} bs
      WHERE bs.line_user_id = u.line_user_id
    )`);
  } else if (conds.bookingSourceAnswered === false) {
    where.push(`NOT EXISTS (
      SELECT 1 FROM ${BOOKING_SOURCE_VIEW} bs
      WHERE bs.line_user_id = u.line_user_id
    )`);
  }

  return { whereSql: where.join(' AND '), params };
}

async function excludedAudience(query, rawConditions, channel) {
  const conds = normalizeConditions(rawConditions);
  if (channel !== 'line') throw new Error('exclusion_line_only');
  const dateError = validateJoinedDateRange(rawConditions);
  if (dateError) throw new Error(dateError);
  if (!hasAnyCondition(conds)) throw new Error('audience_conditions_required');
  if (parseExplicitLineUserIds(rawConditions.lineUserIds).tooMany) throw new Error('too_many_explicit_recipients');
  const manual = parseExplicitLineUserIds(rawConditions.excludeLineUserIds);
  if (manual.invalid || manual.tooMany) {
    const error = manual.invalid
      ? '排除名單有格式錯誤的 LINE user ID，請確認後重新預覽。'
      : '排除名單最多可輸入 ' + MAX_RECIPIENTS_PER_BROADCAST + ' 個 LINE user ID。';
    return { conditions: conds, rows: [], total: 0, error };
  }
  const excluded = conds.excludeBroadcastIds.length
    ? await loadExcludedTestRecipients(query, conds.excludeBroadcastIds)
    : new Set();
  for (const id of manual.values) excluded.add(id.toLowerCase());
  let rs;
  if (conds.lineUserIds) {
    rs = await query(`SELECT u.id AS user_id, i.line_user_id FROM unnest($1::text[]) i(line_user_id)
      LEFT JOIN LATERAL (SELECT id, blocked_at, archived_at FROM users WHERE line_user_id=i.line_user_id ORDER BY id DESC LIMIT 1) u ON true
      WHERE u.id IS NULL OR (u.blocked_at IS NULL AND u.archived_at IS NULL)`, [conds.lineUserIds]);
  } else if (conds.savedListId) {
    rs = await query(`SELECT u.id AS user_id, m.line_user_id FROM admin_recipient_list_members m
      LEFT JOIN LATERAL (SELECT id,blocked_at,archived_at FROM users WHERE line_user_id=m.line_user_id ORDER BY id DESC LIMIT 1) u ON true
      WHERE m.list_id=$1 AND m.line_user_id IS NOT NULL AND BTRIM(m.line_user_id)<>''
      AND (u.id IS NULL OR (u.blocked_at IS NULL AND u.archived_at IS NULL))`, [conds.savedListId]);
  } else {
    const {whereSql,params} = buildWhere(conds);
    rs = await query(`SELECT u.id AS user_id,u.line_user_id FROM users u WHERE ${whereSql}`,params);
  }
  const unique = new Map(rs.rows.filter(r=>r.line_user_id).map(r=>[r.line_user_id.trim().toLowerCase(),r]));
  const rows = [...unique].filter(([id])=>!excluded.has(id)).map(([,r])=>r);
  return { conditions:conds,rows,total:rows.length,excludedTotal:unique.size-rows.length,revision:audienceRevision(rows),error:null };
}

async function previewAudience(query, rawConditions, { channel = 'line' } = {}) {
  const manual = parseExplicitLineUserIds(rawConditions?.excludeLineUserIds);
  if (normalizeExcludedBroadcastIds(rawConditions?.excludeBroadcastIds).length ||
      (channel === 'line' && (manual.values.length || manual.invalid))) {
    const result = await excludedAudience(query,rawConditions,channel);
    return {...result,sample:result.rows.slice(0,PREVIEW_SAMPLE_LIMIT)};
  }
  const directInput = parseExplicitLineUserIds(rawConditions && rawConditions.lineUserIds);
  const conds = normalizeConditions(rawConditions);
  // channel=email 時：條件式 audience 不適用（users 表沒 email），只能用 savedListId
  if (channel === 'email') {
    if (!conds.savedListId) {
      return { total: 0, sample: [], conditions: conds, error: 'Email 通道請選一份名單（需含 email 欄位）。' };
    }
    const UNSUB = `AND NOT EXISTS (SELECT 1 FROM admin_email_unsubscribes ue WHERE LOWER(ue.email) = LOWER(BTRIM(m.email)))`;
    const total = await query(
      `SELECT COUNT(*)::int AS n FROM admin_recipient_list_members m
       WHERE m.list_id = $1 AND m.email IS NOT NULL AND BTRIM(m.email) <> '' ${UNSUB}`,
      [conds.savedListId]
    );
    const sampleRs = await query(
      `SELECT m.id, m.email, m.display_name
       FROM admin_recipient_list_members m
       WHERE m.list_id = $1 AND m.email IS NOT NULL AND BTRIM(m.email) <> '' ${UNSUB}
       ORDER BY m.id ASC
       LIMIT $2`,
      [conds.savedListId, PREVIEW_SAMPLE_LIMIT]
    );
    return {
      total: Number(total.rows[0]?.n || 0),
      sample: sampleRs.rows,
      conditions: conds,
      error: null
    };
  }
  const joinedDateError = validateJoinedDateRange(rawConditions);
  if (joinedDateError) {
    return { total: 0, sample: [], conditions: conds, error: joinedDateError };
  }
  if (!hasAnyCondition(conds)) {
    return { total: 0, sample: [], conditions: conds, error: '請至少選一個條件或選擇一份名單。' };
  }
  if (directInput.tooMany) {
    return {
      total: 0,
      sample: [],
      conditions: conds,
      error: '一次最多可推播 ' + MAX_RECIPIENTS_PER_BROADCAST + ' 個 LINE user ID。',
      inputStats: {
        valid: directInput.values.length,
        invalid: directInput.invalid,
        duplicates: directInput.duplicates,
        excludedKnownUnavailable: 0
      }
    };
  }
  // 來源：管理員直接貼 LINE user ID。未知於 CRM 的 ID 仍保留，交由 LINE 官方 API
  // 判斷是否能收訊；已知已封鎖或屬於封存舊 OA 的 ID 先排除，避免浪費額度。
  if (conds.lineUserIds) {
    const availableSql = `(u.id IS NULL OR (u.blocked_at IS NULL AND u.archived_at IS NULL))`;
    const totalRs = await query(
      `WITH input(line_user_id, ord) AS (
         SELECT * FROM unnest($1::text[]) WITH ORDINALITY
       )
       SELECT COUNT(*)::int AS n
       FROM input i
       LEFT JOIN LATERAL (
         SELECT id, blocked_at, archived_at
         FROM users WHERE line_user_id = i.line_user_id
         ORDER BY id DESC LIMIT 1
       ) u ON true
       WHERE ${availableSql}`,
      [conds.lineUserIds]
    );
    const sampleRs = await query(
      `WITH input(line_user_id, ord) AS (
         SELECT * FROM unnest($1::text[]) WITH ORDINALITY
       )
       SELECT i.ord::bigint AS id, i.line_user_id, u.line_display_name, u.username
       FROM input i
       LEFT JOIN LATERAL (
         SELECT id, line_display_name, username, blocked_at, archived_at
         FROM users WHERE line_user_id = i.line_user_id
         ORDER BY id DESC LIMIT 1
       ) u ON true
       WHERE ${availableSql}
       ORDER BY i.ord ASC
       LIMIT $2`,
      [conds.lineUserIds, PREVIEW_SAMPLE_LIMIT]
    );
    const total = Number(totalRs.rows[0] && totalRs.rows[0].n) || 0;
    return {
      total,
      sample: sampleRs.rows,
      conditions: conds,
      error: null,
      inputStats: {
        valid: directInput.values.length,
        invalid: directInput.invalid,
        duplicates: directInput.duplicates,
        excludedKnownUnavailable: Math.max(directInput.values.length - total, 0)
      }
    };
  }
  // 來源：已儲存名單
  if (conds.savedListId) {
    // LINE 通道：只算有 line_user_id 的成員（email-only 成員不能用 LINE 發），並排除已封鎖
    const LINE_FILTER = `AND m.line_user_id IS NOT NULL AND BTRIM(m.line_user_id) <> '' AND (u.blocked_at IS NULL OR u.id IS NULL) AND (u.archived_at IS NULL OR u.id IS NULL)`;
    const total = await query(
      `SELECT COUNT(*)::int AS n FROM admin_recipient_list_members m
       LEFT JOIN users u ON u.line_user_id = m.line_user_id
       WHERE m.list_id = $1 ${LINE_FILTER}`,
      [conds.savedListId]
    );
    const sampleRs = await query(
      `SELECT m.id, m.line_user_id, u.line_display_name, u.username
       FROM admin_recipient_list_members m
       LEFT JOIN users u ON u.line_user_id = m.line_user_id
       WHERE m.list_id = $1 ${LINE_FILTER}
       ORDER BY m.id ASC
       LIMIT $2`,
      [conds.savedListId, PREVIEW_SAMPLE_LIMIT]
    );
    return {
      total: Number(total.rows[0]?.n || 0),
      sample: sampleRs.rows,
      conditions: conds,
      error: null
    };
  }
  // 來源：條件篩選
  const { whereSql, params } = buildWhere(conds);
  const countSql = `SELECT COUNT(DISTINCT u.id) AS total FROM users u WHERE ${whereSql}`;
  const sampleParams = params.slice();
  sampleParams.push(PREVIEW_SAMPLE_LIMIT);
  const sampleSql = `
    SELECT u.id, u.line_user_id, u.line_display_name, u.username
    FROM users u
    WHERE ${whereSql}
    ORDER BY u.id ASC
    LIMIT $${sampleParams.length}
  `;
  const [c, s] = await Promise.all([query(countSql, params), query(sampleSql, sampleParams)]);
  return {
    total: Number(c.rows[0]?.total || 0),
    sample: s.rows,
    conditions: conds,
    error: null
  };
}

async function fetchAudienceRecipients(query, rawConditions, {
  limit = MAX_RECIPIENTS_PER_BROADCAST,
  channel = 'line',
  randomize = false
} = {}) {
  const manual = parseExplicitLineUserIds(rawConditions?.excludeLineUserIds);
  if (normalizeExcludedBroadcastIds(rawConditions?.excludeBroadcastIds).length ||
      (channel === 'line' && (manual.values.length || manual.invalid))) {
    const result = await excludedAudience(query,rawConditions,channel);
    return {...result, rows:sampleRecipients(result.rows,Math.min(Number(limit)||MAX_RECIPIENTS_PER_BROADCAST,MAX_RECIPIENTS_PER_BROADCAST),randomize)};
  }
  const directInput = parseExplicitLineUserIds(rawConditions && rawConditions.lineUserIds);
  const conds = normalizeConditions(rawConditions);
  const cappedLimit = Math.min(Math.max(1, Number(limit) || MAX_RECIPIENTS_PER_BROADCAST), MAX_RECIPIENTS_PER_BROADCAST);
  // channel=email：只能從 list 拿 email
  if (channel === 'email') {
    if (!conds.savedListId) return { conditions: conds, rows: [] };
    const rs = await query(
      `SELECT u.id AS user_id, m.line_user_id, m.email, m.display_name
       FROM admin_recipient_list_members m
       LEFT JOIN users u ON u.line_user_id = m.line_user_id
       WHERE m.list_id = $1 AND m.email IS NOT NULL AND BTRIM(m.email) <> ''
         AND NOT EXISTS (SELECT 1 FROM admin_email_unsubscribes ue WHERE LOWER(ue.email) = LOWER(BTRIM(m.email)))
       ORDER BY ${randomize ? 'RANDOM(), m.id ASC' : 'm.id ASC'}
       LIMIT $2`,
      [conds.savedListId, cappedLimit]
    );
    return { conditions: conds, rows: rs.rows };
  }
  const joinedDateError = validateJoinedDateRange(rawConditions);
  if (joinedDateError) return { conditions: conds, rows: [], error: joinedDateError };
  if (!hasAnyCondition(conds)) return { conditions: conds, rows: [] };
  if (directInput.tooMany) {
    return {
      conditions: conds,
      rows: [],
      error: '一次最多可推播 ' + MAX_RECIPIENTS_PER_BROADCAST + ' 個 LINE user ID。'
    };
  }
  if (conds.lineUserIds) {
    const rs = await query(
      `WITH input(line_user_id, ord) AS (
         SELECT * FROM unnest($1::text[]) WITH ORDINALITY
       )
       SELECT u.id AS user_id, i.line_user_id
       FROM input i
       LEFT JOIN LATERAL (
         SELECT id, blocked_at, archived_at
         FROM users WHERE line_user_id = i.line_user_id
         ORDER BY id DESC LIMIT 1
       ) u ON true
       WHERE u.id IS NULL OR (u.blocked_at IS NULL AND u.archived_at IS NULL)
       ORDER BY ${randomize ? 'RANDOM(), i.ord ASC' : 'i.ord ASC'}
       LIMIT $2`,
      [conds.lineUserIds, cappedLimit]
    );
    return { conditions: conds, rows: rs.rows };
  }
  // 來源：已儲存名單
  if (conds.savedListId) {
    // LINE 通道：只送有 line_user_id 的成員、排除已封鎖（與預覽一致，避免灌水+漏發）
    const rs = await query(
      `SELECT u.id AS user_id, m.line_user_id
       FROM admin_recipient_list_members m
       LEFT JOIN users u ON u.line_user_id = m.line_user_id
       WHERE m.list_id = $1 AND m.line_user_id IS NOT NULL AND BTRIM(m.line_user_id) <> ''
         AND (u.blocked_at IS NULL OR u.id IS NULL)
         AND (u.archived_at IS NULL OR u.id IS NULL)
       ORDER BY ${randomize ? 'RANDOM(), m.id ASC' : 'm.id ASC'}
       LIMIT $2`,
      [conds.savedListId, cappedLimit]
    );
    return { conditions: conds, rows: rs.rows };
  }
  // 來源：條件篩選
  const { whereSql, params } = buildWhere(conds);
  params.push(cappedLimit);
  const sql = `
    SELECT u.id AS user_id, u.line_user_id
    FROM users u
    WHERE ${whereSql}
    ORDER BY ${randomize ? 'RANDOM(), u.id ASC' : 'u.id ASC'}
    LIMIT $${params.length}
  `;
  const rs = await query(sql, params);
  return { conditions: conds, rows: rs.rows };
}

module.exports = {
  MAX_RECIPIENTS_PER_BROADCAST,
  PREVIEW_SAMPLE_LIMIT,
  normalizeRecipientSelection,
  resolveRecipientSelection,
  LIFECYCLE_STAGES,
  LIFECYCLE_NEW_DAYS,
  LIFECYCLE_ACTIVE_DAYS,
  LIFECYCLE_LOST_DAYS,
  LIFF_EVENTS_SOURCE,
  LIFF_EVENT_BOOKING_CLICK,
  BOOKING_SOURCE_VIEW,
  BOOKING_SOURCE_MAX_LEN,
  LAST_ACTIVITY_SQL,
  LIFECYCLE_STAGE_SQL,
  parseExplicitLineUserIds,
  parseIsoDate,
  validateJoinedDateRange,
  lifecycleWhereSql,
  normalizeConditions,
  hasAnyCondition,
  previewAudience,
  fetchAudienceRecipients
};
