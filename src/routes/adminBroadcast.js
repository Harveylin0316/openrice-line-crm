const { buildDraftFromBroadcast } = require('../core/broadcastDraft');
const { signAudiencePreview, verifyAudiencePreview, sampleRecipients } = require('../core/broadcastAudienceExclusions');
/**
 * 後台「群發訊息」功能 routes
 *
 * 流程：
 * 1. GET  /admin/broadcast                       → 後台單頁（條件 + 訊息 + 預覽 + 送出）
 * 2. POST /admin/broadcast/audience/preview      → JSON: 收件人數 + sample
 * 3. POST /admin/broadcast/hero/upload           → multer 上傳 → 存 line_push_media
 * 4. POST /admin/broadcast/preview-message       → JSON: 渲染好的 LINE Flex
 * 5. POST /admin/broadcast/create                → 建批次 + 寫 recipients（status=running）
 * 6. POST /admin/broadcast/:id/process-chunk     → 處理 N 筆 pending（前端輪詢直到 done）
 * 7. POST /admin/broadcast/:id/cancel            → 取消未發完的批次
 *
 * 為什麼用「前端輪詢 chunk」：Netlify Functions 預設 10 秒 timeout，500-5000 人
 * 同步迴圈會超時。改成前端每次送 50 個收件人，直到後端回 done=true。
 */

const crypto = require('crypto');
const multer = require('multer');

const {
  buildLineMessages,
  validateMessageConfig,
  normalizeTemplateInput,
  resolveBroadcastButtonTarget,
  listBroadcastButtons,
  FIELD_LIMITS
} = require('../core/broadcastTemplates');
const {
  buildEmailMessage,
  validateEmailTemplateInput,
  buildEmailHtml,
  normalizeEmailTemplateInput
} = require('../core/emailTemplates');
const {
  normalizeConditions,
  parseExplicitLineUserIds,
  validateJoinedDateRange,
  hasAnyCondition,
  previewAudience,
  fetchAudienceRecipients,
  resolveRecipientSelection,
  MAX_RECIPIENTS_PER_BROADCAST
} = require('../core/broadcastAudience');
const { recordRestaurantClick } = require('../core/restaurantLinkParse');
const {
  buildFollowupConfig,
  buildBroadcastMessageSnapshots,
  getBroadcastMessageIdentity
} = require('../core/broadcastMessageSnapshot');
const {
  activeVariants,
  normalizeCampaignExperiment,
  startObservationWindow,
  assignExperimentVariants,
  pickCtrWinner,
  canReleaseExperiment,
  resolveCampaignWinner,
  resolveAbCtrWinner
} = require('../core/campaignExperiment');
const { syncDynamicList, filterAudienceLineUserIds } = require('../core/audienceSegments');
const {
  normalizePlayGrant, resolvePlayGrant, getPlayGrant, applyExclusiveMode,
  grantPlaysForRecipient, loadPlayGrantSummary
} = require('../core/broadcastPlayGrant');

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const CHUNK_SIZE_DEFAULT = 50;
const CHUNK_SIZE_MAX = 100;

function isPositiveIntegerString(s) {
  return typeof s === 'string' && /^\d+$/.test(s) && Number(s) > 0;
}

function safeJsonError(res, status, error, extra = {}) {
  return res.status(status).json({ ok: false, error, ...extra });
}

function csvCell(value) {
  let text = String(value == null ? '' : value);
  // 防止從 Excel／Google Sheets 開啟時，把陌生人暱稱或錯誤訊息當公式執行。
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

function tpeCsvTimestamp(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('sv-SE', { timeZone: 'Asia/Taipei' }).replace(' ', 'T');
}

function isTestVariant(value) {
  return value === 'a' || value === 'b' || value === 'c';
}

function humanizeLineApiDetail(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  try {
    const parsed = JSON.parse(text);
    const details = Array.isArray(parsed.details)
      ? parsed.details.map((d) => {
          const property = String((d && d.property) || '').trim();
          const message = String((d && d.message) || '').trim();
          return [property, message].filter(Boolean).join('：');
        }).filter(Boolean)
      : [];
    return details.length
      ? details.join('；')
      : String(parsed.message || text).slice(0, 500);
  } catch (_err) {
    return text.slice(0, 500);
  }
}

function registerAdminBroadcastRoutes(app, deps) {
  const {
    query,
    pool,
    authCore,
    linePush,
    emailProvider,
    lineChannelAccessToken,
    resolvePublicSiteOrigin = () => ''
  } = deps;

  const { requireAdmin } = authCore;

  // 動態名單在預覽與建立批次前都強制同步一次。排程只是備援，不能讓管理員
  // 因為剛好在兩次排程之間送出，就拿到五分鐘前的舊名單。
  async function refreshSavedDynamicList(rawConditions) {
    const listId = Number(rawConditions && rawConditions.savedListId);
    if (!Number.isInteger(listId) || listId < 1) return null;
    const rs = await query(
      `SELECT list_type FROM admin_recipient_lists WHERE id = $1 LIMIT 1`,
      [listId]
    );
    if (!rs.rows[0] || rs.rows[0].list_type !== 'dynamic') return null;
    if (!pool || typeof pool.connect !== 'function') throw new Error('動態名單同步服務尚未設定');
    return syncDynamicList(pool, listId);
  }

  const uploadHero = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 2 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      if (file.mimetype === 'image/png' || file.mimetype === 'image/jpeg') {
        cb(null, true);
      } else {
        cb(new Error('INVALID_HERO_IMAGE_TYPE'));
      }
    }
  });

  // 滿版圖文訊息（imagemap）原圖：LINE 允許 10 MB，但 Netlify 函式請求實際約 4.5 MB → 限 4 MB
  const uploadImagemap = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: require('../core/imagemapMedia').MAX_UPLOAD_BYTES },
    fileFilter: (_req, file, cb) => {
      if (file.mimetype === 'image/png' || file.mimetype === 'image/jpeg') cb(null, true);
      else cb(new Error('INVALID_IMAGEMAP_IMAGE_TYPE'));
    }
  });

  // ---------- helpers ----------

  function publicOriginOrEmpty(req) {
    const origin = String(resolvePublicSiteOrigin(req) || '').replace(/\/+$/, '');
    return /^https:\/\//i.test(origin) ? origin : '';
  }

  async function loadPrizes() {
    const rs = await query(
      `SELECT id, name, quantity FROM prizes
       WHERE NOT (LOWER(BTRIM(name)) LIKE 'test%')
       ORDER BY id ASC`
    );
    return rs.rows;
  }

  async function loadActivities() {
    const rs = await query(
      `SELECT id, name, status, slug, game_type, liff_id_override, base_plays_per_user
       FROM activities
       ORDER BY created_at DESC, id DESC`
    );
    return rs.rows;
  }

  async function loadRecentBroadcasts(limit = 10) {
    const rs = await query(
      `SELECT id, created_at, status, admin_username, recipient_total, recipient_ok, recipient_fail, recipient_skip,
              audience_config, message_config, started_at, finished_at
       FROM admin_broadcasts
       ORDER BY id DESC
       LIMIT $1`,
      [limit]
    );
    return rs.rows;
  }

  async function loadBroadcast(id) {
    const rs = await query(`SELECT * FROM admin_broadcasts WHERE id = $1`, [id]);
    return rs.rowCount === 0 ? null : rs.rows[0];
  }

  function getCampaignExperiment(broadcast) {
    const config = broadcast && broadcast.audience_config && broadcast.audience_config.experiment;
    return config && config.enabled === true ? config : null;
  }

  function startExperimentObservation(broadcast, now = new Date()) {
    const experiment = getCampaignExperiment(broadcast);
    if (!experiment) return null;
    return {
      ...(broadcast.audience_config || {}),
      experiment: startObservationWindow(experiment, now)
    };
  }

  function getBroadcastVariants(broadcast) {
    const experiment = getCampaignExperiment(broadcast);
    if (experiment) return activeVariants(Number(experiment.variantCount));
    return broadcast && broadcast.is_ab_test ? ['a', 'b'] : ['a'];
  }

  function getVariantConfig(broadcast, variant) {
    if (variant === 'b') return broadcast.variant_b_message_config;
    if (variant === 'c') {
      const experiment = getCampaignExperiment(broadcast);
      return experiment && experiment.variantCMessageConfig;
    }
    return broadcast.message_config;
  }

  /**
   * 對單一收件人發送（dispatch by channel）
   * @returns {Promise<{ result: 'sent'|'failed'|'skipped', error?: string, providerMessageId?: string }>}
   */
  async function sendOneRecipient(broadcast, recipient, { origin } = {}) {
    const usesVariants = Boolean(broadcast.is_ab_test || getCampaignExperiment(broadcast));
    const useVariant = (usesVariants && isTestVariant(recipient.variant)) ? recipient.variant : 'a';
    const cfg = getVariantConfig(broadcast, useVariant);
    const channel = broadcast.channel === 'email' ? 'email' : 'line';

    if (channel === 'email') {
      if (!emailProvider || !emailProvider.isConfigured()) {
        return { result: 'failed', error: 'email_provider_not_configured' };
      }
      const target = String(recipient.email || '').trim();
      if (!target) return { result: 'skipped', error: 'missing_email' };
      // 退訂保險：名單物化後才退訂的人也要擋（上游 audience 已先排除，這裡兜底）
      const unsub = await query(`SELECT 1 FROM admin_email_unsubscribes WHERE LOWER(email) = LOWER($1) LIMIT 1`, [target]);
      if (unsub.rowCount > 0) return { result: 'skipped', error: 'unsubscribed' };
      const built = buildEmailMessage(cfg, broadcast.email_subject, {
        heroImageBaseUrl: origin,
        broadcastId: broadcast.id,
        recipientId: recipient.id,
        variant: usesVariants ? useVariant : undefined,
        origin
      });
      if (!built.ok) return { result: 'failed', error: 'build_failed:' + (built.error || 'unknown') };
      const sent = await emailProvider.sendEmail({
        to: target,
        toName: recipient.display_name || undefined,
        subject: built.subject,
        html: built.html,
        text: built.text,
        senderEmail: broadcast.email_from_address || undefined,
        senderName: broadcast.email_from_name || undefined,
        customMetadata: {
          broadcast_id: Number(broadcast.id),
          recipient_id: Number(recipient.id),
          variant: usesVariants ? useVariant : null
        }
      });
      return sent.ok
        ? { result: 'sent', providerMessageId: sent.messageId || null }
        : { result: 'failed', error: 'send_failed:' + (sent.error || 'unknown') };
    }

    // line channel
    const target = String(recipient.line_user_id || '').trim();
    if (!target) return { result: 'skipped', error: 'missing_line_user_id' };
    // 一次查到「是否封鎖」與「顯示名稱」（顯示名稱給個人化 {暱稱} 用）。
    // recipient.display_name 若已由上游帶入（名單成員自填）優先，否則用 users.line_display_name。
    const urow = await query(
      `SELECT line_display_name, blocked_at FROM users WHERE line_user_id = $1 LIMIT 1`,
      [target]
    );
    // 封鎖兜底：名單物化後才封鎖的人也要擋（audience 已先排除，這裡保險）
    if (urow.rowCount > 0 && urow.rows[0].blocked_at != null) {
      return { result: 'skipped', error: 'blocked' };
    }
    // 一律傳字串（即使空字串）→ buildLineMessages 會把空名稱 fallback 成「饕客」，
    // 不會把 {暱稱} 原樣送出。
    const recipientName = String(
      (recipient.display_name && String(recipient.display_name).trim()) ||
      (urow.rowCount > 0 && urow.rows[0].line_display_name) ||
      ''
    );
    const built = buildLineMessages(cfg, {
      heroImageBaseUrl: origin,
      broadcastId: broadcast.id,
      variant: usesVariants ? useVariant : undefined,
      recipientId: recipient.id,
      recipientName
    });
    if (!built.ok) return { result: 'failed', error: 'build_failed' };
    const pushed = await linePush.pushLineMessages(target, built.messages, {
      userId: recipient.user_id,
      pushType: 'admin_broadcast',
      broadcastId: broadcast.id,
      recipientId: recipient.id,
      variant: useVariant,
      // 冪等鍵：sweep 退回 pending 重送時 LINE 端去重，避免對真用戶重複投遞
      retryKey: `bc-${broadcast.id}-${recipient.id}`
    });
    return pushed
      ? { result: 'sent' }
      : { result: 'failed', error: 'push_failed' };
  }

  /**
   * 將已固定的保留名單交給實驗勝出版。這個動作使用 row lock，重複的 cron 或
   * 管理員手動按鈕只會有第一個成功，不能把同一位使用者送兩次。
   */
  async function releaseExperimentWinner(sourceId, { winnerChoice = 'auto', adminUsername = 'scheduler' } = {}) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const sourceRs = await client.query(
        `SELECT * FROM admin_broadcasts WHERE id = $1 FOR UPDATE`,
        [sourceId]
      );
      if (sourceRs.rowCount === 0) throw new Error('broadcast_not_found');
      const source = sourceRs.rows[0];
      const experiment = getCampaignExperiment(source);
      if (!experiment) throw new Error('not_campaign_experiment');
      if (source.status === 'winner_released') {
        await client.query('COMMIT');
        return { alreadyReleased: true, winnerVariant: experiment.winnerVariant, broadcastId: experiment.releasedBroadcastId };
      }
      if (source.status !== 'awaiting_winner') throw new Error(`broadcast_status_${source.status}`);

      const readiness = canReleaseExperiment(experiment);
      if (!readiness.ok) throw new Error(readiness.error);
      if (adminUsername === 'scheduler' && experiment.winnerMode === 'manual') throw new Error('experiment_manual_approval_required');
      const variants = activeVariants(Number(experiment.variantCount));
      let winnerVariant = winnerChoice;
      let stats = [];
      {
        const statRs = await client.query(
          `SELECT r.variant,
                  COUNT(DISTINCT r.id) FILTER (WHERE r.status = 'sent')::int AS sent_ok,
                  COUNT(DISTINCT c.recipient_id) FILTER (WHERE c.recipient_id IS NOT NULL AND r.status = 'sent')::int AS clickers
           FROM admin_broadcast_recipients r
           LEFT JOIN admin_broadcast_clicks c ON c.broadcast_id = r.broadcast_id AND c.recipient_id = r.id
           WHERE r.broadcast_id = $1 AND r.variant = ANY($2::text[])
           GROUP BY r.variant`,
          [sourceId, variants]
        );
        stats = statRs.rows;
        if (winnerChoice === 'auto') {
          const decision = resolveCampaignWinner(stats, variants);
          if (!decision.winner) {
            const paused = { ...(source.audience_config || {}), experiment: { ...experiment, winnerMode: 'manual', decisionReason: decision.reason } };
            await client.query('UPDATE admin_broadcasts SET audience_config = $2::jsonb, updated_at = NOW() WHERE id = $1', [sourceId, JSON.stringify(paused)]);
            await client.query('COMMIT');
            return { awaitingApproval: true, reason: decision.reason, stats };
          }
          winnerVariant = decision.winner;
        }
      }
      if (!variants.includes(winnerVariant)) throw new Error('winner_variant_invalid');
      const winnerConfig = getVariantConfig(source, winnerVariant);
      if (!winnerConfig || typeof winnerConfig !== 'object') throw new Error('winner_config_missing');

      const holdoutRs = await client.query(
        `SELECT user_id, line_user_id, email
         FROM admin_broadcast_recipients
         WHERE broadcast_id = $1 AND status = 'waiting_winner'
         ORDER BY id ASC
         FOR UPDATE`,
        [sourceId]
      );
      const recipients = holdoutRs.rows;
      if (recipients.length === 0) throw new Error('no_holdout_recipients');

      const insRs = await client.query(
        `INSERT INTO admin_broadcasts
          (status, started_at, admin_username, audience_config, message_config,
           variant_b_message_config, is_ab_test, recipient_total, channel)
         VALUES ('running', NOW(), $1, $2::jsonb, $3::jsonb, NULL, false, $4, 'line')
         RETURNING id`,
        [
          adminUsername,
          JSON.stringify(Object.assign(
            { experimentWinnerOf: sourceId, winnerVariant, metric: 'ctr' },
            // 保留名單此時才第一次收到訊息，派送次數要跟著勝出版一起給
            getPlayGrant(source) ? { playGrant: (source.audience_config || {}).playGrant } : {}
          )),
          JSON.stringify(winnerConfig),
          recipients.length
        ]
      );
      const newBroadcastId = insRs.rows[0].id;
      const BATCH = 500;
      for (let i = 0; i < recipients.length; i += BATCH) {
        const slice = recipients.slice(i, i + BATCH);
        const values = [];
        const params = [];
        slice.forEach((recipient, idx) => {
          const base = idx * 4;
          values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, 'a')`);
          params.push(newBroadcastId, recipient.user_id, recipient.line_user_id || null, recipient.email || null);
        });
        await client.query(
          `INSERT INTO admin_broadcast_recipients (broadcast_id, user_id, line_user_id, email, variant)
           VALUES ${values.join(', ')}`,
          params
        );
      }

      const nextAudienceConfig = {
        ...(source.audience_config || {}),
        experiment: {
          ...experiment,
          winnerVariant,
          selectionMethod: winnerChoice === 'auto' ? 'ctr' : 'manual',
          selectedBy: adminUsername,
          selectionStats: stats,
          releasedBroadcastId: newBroadcastId,
          releasedAt: new Date().toISOString()
        }
      };
      await client.query(
        `UPDATE admin_broadcast_recipients SET status = 'released'
         WHERE broadcast_id = $1 AND status = 'waiting_winner'`,
        [sourceId]
      );
      await client.query(
        `UPDATE admin_broadcasts
         SET status = 'winner_released', audience_config = $2::jsonb, updated_at = NOW()
         WHERE id = $1`,
        [sourceId, JSON.stringify(nextAudienceConfig)]
      );
      await client.query('COMMIT');
      return { broadcastId: newBroadcastId, winnerVariant, holdoutCount: recipients.length, stats };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_rollback) {}
      throw err;
    } finally {
      client.release();
    }
  }

  // ---------- 0a-new. /v/b/:broadcastId/:recipientId/:mediaId（含 recipient 追蹤）----------
  // 新版含 recipient_id；JOIN admin_broadcast_recipients 取 line_user_id 寫入 views
  app.get('/v/b/:broadcastId(\\d+)/:recipientId(\\d+)/:mediaId([0-9a-fA-F-]{36})', async (req, res) => {
    const broadcastId = Number(req.params.broadcastId);
    const recipientId = Number(req.params.recipientId);
    const mediaId = String(req.params.mediaId).trim();
    const variant = isTestVariant(req.query.v) ? req.query.v : null;
    try {
      const rs = await query('SELECT mime_type, body FROM line_push_media WHERE id = $1', [mediaId]);
      if (rs.rowCount === 0) return res.status(404).type('text/plain').send('Not found');
      // view log 必須寫完才回 image：serverless 回應後凍結，沒 await 的寫入會蒸發
      try {
        await query(
          `WITH tracked AS (
             INSERT INTO admin_broadcast_views (broadcast_id, recipient_id, line_user_id, user_agent, variant)
             SELECT $1, $2, m.line_user_id, $3, $4
             FROM admin_broadcast_recipients m
             WHERE m.id = $2 AND m.broadcast_id = $1
             ON CONFLICT DO NOTHING
           )
           UPDATE admin_broadcast_recipients
              SET opened_at = COALESCE(opened_at, NOW())
            WHERE id = $2 AND broadcast_id = $1`,
          [broadcastId, recipientId, (req.get('user-agent') || '').slice(0, 500), variant]
        );
      } catch (err) { console.error('view log (rid) failed:', err.message); }
      const row = rs.rows[0];
      const buf = Buffer.isBuffer(row.body) ? row.body : Buffer.from(row.body);
      res.setHeader('Content-Type', row.mime_type);
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.setHeader('Content-Length', String(buf.length));
      return res.send(buf);
    } catch (err) {
      console.error('view tracker (rid) error:', err.message);
      return res.status(500).type('text/plain').send('Server error');
    }
  });

  // ---------- 0a. public view tracking: /v/b/:broadcastId/:mediaId（舊版 backward compat）----------
  // LINE app render hero 圖時會 fetch 這個 URL，server 寫一筆 view log + 回 image bytes。
  // 注意：開信率 proxy，非精確的「已讀」— LINE app cache 可能少報、prefetch 可能多報。
  app.get('/v/b/:broadcastId/:mediaId', async (req, res) => {
    const bIdStr = String(req.params.broadcastId || '').trim();
    const mediaId = String(req.params.mediaId || '').trim();
    if (!isPositiveIntegerString(bIdStr)) return res.status(404).type('text/plain').send('Not found');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(mediaId)) {
      return res.status(404).type('text/plain').send('Not found');
    }
    const broadcastId = Number(bIdStr);
    const variant = isTestVariant(req.query.v) ? req.query.v : null;
    try {
      const rs = await query(
        'SELECT mime_type, body FROM line_push_media WHERE id = $1',
        [mediaId]
      );
      if (rs.rowCount === 0) return res.status(404).type('text/plain').send('Not found');
      try {
        await query(
          `INSERT INTO admin_broadcast_views (broadcast_id, user_agent, variant) VALUES ($1, $2, $3)`,
          [broadcastId, (req.get('user-agent') || '').slice(0, 500), variant]
        );
      } catch (err) { console.error('view log failed:', err.message); }
      const row = rs.rows[0];
      const buf = Buffer.isBuffer(row.body) ? row.body : Buffer.from(row.body);
      res.setHeader('Content-Type', row.mime_type);
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.setHeader('Content-Length', String(buf.length));
      return res.send(buf);
    } catch (err) {
      console.error('view tracker error:', err.message);
      return res.status(500).type('text/plain').send('Server error');
    }
  });

  // ---------- 0-newest. /r/b/:broadcastId/:recipientId/:buttonIndex（自訂 Flex／多段訊息的每一顆按鈕）----------
  // 目的網址一律回 DB 用同一份訊息設定與同一個走訪器反查（不從網址帶，避免 open redirect）。
  app.get('/r/b/:broadcastId(\\d+)/:recipientId(\\d+)/:buttonIndex(\\d+)', async (req, res) => {
    const broadcastId = Number(req.params.broadcastId);
    const recipientId = Number(req.params.recipientId);
    const buttonIndex = Number(req.params.buttonIndex);
    const variant = isTestVariant(req.query.v) ? req.query.v : null;
    try {
      const rs = await query(
        `SELECT message_config, variant_b_message_config, audience_config FROM admin_broadcasts WHERE id = $1`,
        [broadcastId]
      );
      if (rs.rowCount === 0) return res.status(404).type('text/plain').send('Not found');
      const cfg = getVariantConfig(rs.rows[0], variant || 'a') || {};
      const hit = resolveBroadcastButtonTarget(cfg, buttonIndex, { heroImageBaseUrl: publicOriginOrEmpty(req) });
      const targetUrl = hit ? String(hit.uri || '').trim() : '';
      if (!/^https?:\/\//i.test(targetUrl)) {
        return res.status(404).type('text/plain').send('Not found');
      }
      // click log 必須寫完才 302：這筆決定 A/B 勝出與「沒點擊」重發名單
      try {
        await query(
          `WITH tracked AS (
             INSERT INTO admin_broadcast_clicks (broadcast_id, recipient_id, line_user_id, target_url, user_agent, referer, variant, button_index)
             SELECT $1, $2, m.line_user_id, $3, $4, $5, $6, $7
             FROM admin_broadcast_recipients m
             WHERE m.id = $2 AND m.broadcast_id = $1
             ON CONFLICT DO NOTHING
           )
           UPDATE admin_broadcast_recipients
              SET first_clicked_at = COALESCE(first_clicked_at, NOW())
            WHERE id = $2 AND broadcast_id = $1`,
          [
            broadcastId, recipientId, targetUrl,
            (req.get('user-agent') || '').slice(0, 500),
            (req.get('referer') || '').slice(0, 500),
            variant, buttonIndex
          ]
        );
      } catch (err) { console.error('click log (button) failed:', err.message); }
      try {
        const r = await query(`SELECT line_user_id FROM admin_broadcast_recipients WHERE id = $1 AND broadcast_id = $2`, [recipientId, broadcastId]);
        const luid = r.rows[0] && r.rows[0].line_user_id;
        if (luid) await recordRestaurantClick(query, { lineUserId: luid, url: targetUrl, source: 'broadcast' });
      } catch (err) { console.error('restaurant click (button) failed:', err.message); }
      return res.redirect(302, targetUrl);
    } catch (err) {
      console.error('redirect (button) error:', err.message);
      return res.status(500).type('text/plain').send('Server error');
    }
  });

  // ---------- 0-new. /r/b/:broadcastId/:recipientId（含 recipient 追蹤）----------
  app.get('/r/b/:broadcastId(\\d+)/:recipientId(\\d+)', async (req, res) => {
    const broadcastId = Number(req.params.broadcastId);
    const recipientId = Number(req.params.recipientId);
    const variant = isTestVariant(req.query.v) ? req.query.v : null;
    try {
      const rs = await query(
        `SELECT message_config, variant_b_message_config, audience_config FROM admin_broadcasts WHERE id = $1`,
        [broadcastId]
      );
      if (rs.rowCount === 0) return res.status(404).type('text/plain').send('Not found');
      const cfg = getVariantConfig(rs.rows[0], variant || 'a') || {};
      let targetUrl = '';
      if (cfg.mode === 'template' && cfg.template && typeof cfg.template.ctaUrl === 'string') {
        targetUrl = cfg.template.ctaUrl.trim();
      }
      if (!/^https?:\/\//i.test(targetUrl)) {
        return res.status(404).type('text/plain').send('Not found');
      }
      // click log 必須寫完才 302：這筆決定 A/B 勝出與「沒點擊」重發名單
      try {
        await query(
          `WITH tracked AS (
             INSERT INTO admin_broadcast_clicks (broadcast_id, recipient_id, line_user_id, target_url, user_agent, referer, variant, button_index)
             SELECT $1, $2, m.line_user_id, $3, $4, $5, $6, 0
             FROM admin_broadcast_recipients m
             WHERE m.id = $2 AND m.broadcast_id = $1
             ON CONFLICT DO NOTHING
           )
           UPDATE admin_broadcast_recipients
              SET first_clicked_at = COALESCE(first_clicked_at, NOW())
            WHERE id = $2 AND broadcast_id = $1`,
          [
            broadcastId, recipientId, targetUrl,
            (req.get('user-agent') || '').slice(0, 500),
            (req.get('referer') || '').slice(0, 500),
            variant
          ]
        );
      } catch (err) { console.error('click log (rid) failed:', err.message); }
      try {
        const r = await query(`SELECT line_user_id FROM admin_broadcast_recipients WHERE id = $1 AND broadcast_id = $2`, [recipientId, broadcastId]);
        const luid = r.rows[0] && r.rows[0].line_user_id;
        if (luid) await recordRestaurantClick(query, { lineUserId: luid, url: targetUrl, source: 'broadcast' });
      } catch (err) { console.error('restaurant click (broadcast) failed:', err.message); }
      return res.redirect(302, targetUrl);
    } catch (err) {
      console.error('redirect (rid) error:', err.message);
      return res.status(500).type('text/plain').send('Server error');
    }
  });

  // ---------- 0. public redirect: /r/b/:broadcastId（舊版 backward compat）----------
  // 從 DB 撈該批次的 template.ctaUrl，寫一筆 click log，302 redirect。
  // 用 broadcast_id 作為授權邊界（不允許 query string 傳目標 URL，避免 open redirect）。
  app.get('/r/b/:broadcastId', async (req, res) => {
    const idStr = String(req.params.broadcastId || '').trim();
    if (!isPositiveIntegerString(idStr)) return res.status(404).type('text/plain').send('Not found');
    const broadcastId = Number(idStr);
    const variant = isTestVariant(req.query.v) ? req.query.v : null;
    try {
      const rs = await query(
        `SELECT message_config, variant_b_message_config, audience_config FROM admin_broadcasts WHERE id = $1`,
        [broadcastId]
      );
      if (rs.rowCount === 0) return res.status(404).type('text/plain').send('Not found');
      const cfg = getVariantConfig(rs.rows[0], variant || 'a') || {};
      let targetUrl = '';
      if (cfg.mode === 'template' && cfg.template && typeof cfg.template.ctaUrl === 'string') {
        targetUrl = cfg.template.ctaUrl.trim();
      }
      // 防呆：必須 http(s)
      if (!/^https?:\/\//i.test(targetUrl)) {
        return res.status(404).type('text/plain').send('Not found');
      }
      try {
        await query(
          `INSERT INTO admin_broadcast_clicks (broadcast_id, target_url, user_agent, referer, variant)
           VALUES ($1, $2, $3, $4, $5)`,
          [
            broadcastId,
            targetUrl,
            (req.get('user-agent') || '').slice(0, 500),
            (req.get('referer') || '').slice(0, 500),
            variant
          ]
        );
      } catch (err) { console.error('click log failed:', err.message); }
      return res.redirect(302, targetUrl);
    } catch (err) {
      console.error('redirect error:', err.message);
      return res.status(500).type('text/plain').send('Server error');
    }
  });

  // ---------- 1. main page ----------
  app.get('/admin/broadcast', requireAdmin, async (req, res, next) => {
    try {
      const [prizes, activities, recent, scheduledRs, runningRs] = await Promise.all([
        loadPrizes(),
        loadActivities(),
        loadRecentBroadcasts(10),
        query(
          `SELECT id, scheduled_at, admin_username, recipient_total, created_at
           FROM admin_broadcasts
           WHERE status = 'scheduled'
           ORDER BY scheduled_at ASC NULLS LAST, id DESC`
        ),
        query(
          `SELECT id, scheduled_at, admin_username, recipient_total,
                  recipient_ok, recipient_fail, recipient_skip,
                  started_at, created_at,
                  (SELECT COUNT(*)::int FROM admin_broadcast_recipients
                   WHERE broadcast_id = b.id AND status IN ('pending','sending')) AS pending_count
           FROM admin_broadcasts b
           WHERE status = 'running'
           ORDER BY started_at ASC NULLS LAST, id ASC`
        )
      ]);
      // 訊息庫模式：?msglib=1 [&mid=<訊息id>] [&dup=1]
      // 開啟時藏收件人/送出，只保留訊息編輯器，存到訊息庫
      const msgLibMode = String(req.query.msglib || '') === '1';
      const midRaw = String(req.query.mid || '').trim();
      const msgLibId = /^\d+$/.test(midRaw) ? midRaw : null;
      const msgLibDup = String(req.query.dup || '') === '1';

      return res.render('admin_broadcast', {
        // prizes / activities / recent 一定要傳：頁面直接用它們（獎品與活動篩選、最近發送紀錄），
        // 漏傳會讓整頁或對應選單壞掉。
        prizes,
        activities,
        recent,
        title: msgLibMode ? '訊息編輯' : '群發訊息',
        bodyClass: 'admin-shell broadcast-shell' + (msgLibMode ? ' msglib-mode' : ''),
        user: req.authUser && req.authUser.un ? req.authUser.un : '',
        isAdmin: true,
        scheduled: scheduledRs.rows,
        running: runningRs.rows,
        hasLineToken: Boolean(lineChannelAccessToken),
        gamesLiffId: process.env.GAMES_LIFF_ID || process.env.WHEEL_LIFF_ID || process.env.LIFF_ID || '',
        prefillActivityId: /^\d+$/.test(String(req.query.activity_id || '')) ? Number(req.query.activity_id) : null,
        prefillListId: /^\d+$/.test(String(req.query.list_id || '')) ? Number(req.query.list_id) : null,
        maxRecipients: MAX_RECIPIENTS_PER_BROADCAST,
        chunkSize: CHUNK_SIZE_DEFAULT,
        fieldLimits: FIELD_LIMITS,
        msgLibMode,
        msgLibId,
        msgLibDup
      });
    } catch (err) {
      next(err);
    }
  });

  // ---------- 2. audience preview ----------
  app.post('/admin/broadcast/audience/preview', requireAdmin, async (req, res) => {
    try {
      const conditions = req.body && req.body.conditions;
      const channel = (req.body && req.body.channel === 'email') ? 'email' : 'line';
      await refreshSavedDynamicList(conditions);
      const result = await previewAudience(query, conditions, { channel });
      const selection = result.error
        ? { ok: false, value: null, error: result.error }
        : resolveRecipientSelection(req.body && req.body.recipient_selection, result.total);
      return res.json({
        ok: true,
        total: result.total,
        eligibleTotal: result.total,
        sendTotal: selection.ok ? selection.value.sendTotal : 0,
        recipientSelection: selection.ok ? selection.value : null,
        sample: result.sample,
        conditions: result.conditions,
        channel,
        error: result.error || selection.error || null,
        inputStats: result.inputStats || null,
        excludedTotal: result.excludedTotal || 0,
        previewedAt: new Date().toISOString(),
        audiencePreviewToken: result.revision && selection.ok ? signAudiencePreview({revision:result.revision,conditions:result.conditions,selection:{mode:selection.value.mode,count:selection.value.count}}, process.env.JWT_SECRET) : null
      });
    } catch (err) {
      console.error('audience preview error:', err.message);
      return safeJsonError(res, 500, 'preview_failed');
    }
  });

  // ---------- 3. hero image upload ----------
  app.post(
    '/admin/broadcast/hero/upload',
    requireAdmin,
    (req, res, next) => {
      uploadHero.single('hero')(req, res, err => {
        if (err) {
          if (err.code === 'LIMIT_FILE_SIZE') {
            return safeJsonError(res, 400, 'file_too_large_max_2mb');
          }
          if (err.message === 'INVALID_HERO_IMAGE_TYPE') {
            return safeJsonError(res, 400, 'only_png_or_jpeg');
          }
          return next(err);
        }
        next();
      });
    },
    async (req, res) => {
      try {
        const file = req.file;
        if (!file || !file.buffer || !file.mimetype) {
          return safeJsonError(res, 400, 'no_file');
        }
        const newId = crypto.randomUUID();
        await query(`INSERT INTO line_push_media (id, mime_type, body) VALUES ($1, $2, $3)`, [
          newId,
          file.mimetype,
          file.buffer
        ]);
        const origin = publicOriginOrEmpty(req);
        const url = origin ? `${origin}/p/line-media/${newId}` : null;
        return res.json({ ok: true, mediaId: newId, url });
      } catch (err) {
        console.error('hero upload error:', err.message);
        return safeJsonError(res, 500, 'upload_failed');
      }
    }
  );

  // ---------- 3b. 滿版圖文訊息（imagemap）圖片上傳 ----------
  // 上傳一次原圖 → 產生 1040/700/460/300/240 五種寬度 → 存進 line_push_media（id 由 assetId 推導）。
  // 回傳 baseUrl 給前端預覽；真正送出時 buildLineMessages 會用當下的公開網址重組 baseUrl。
  app.post(
    '/admin/broadcast/imagemap/upload',
    requireAdmin,
    (req, res, next) => {
      uploadImagemap.single('image')(req, res, err => {
        if (err) {
          if (err.code === 'LIMIT_FILE_SIZE') return safeJsonError(res, 400, 'file_too_large_max_4mb');
          if (err.message === 'INVALID_IMAGEMAP_IMAGE_TYPE') return safeJsonError(res, 400, 'only_png_or_jpeg');
          return next(err);
        }
        next();
      });
    },
    async (req, res) => {
      try {
        const file = req.file;
        if (!file || !file.buffer) return safeJsonError(res, 400, 'no_file');
        const { processImagemapUpload, storeImagemapFiles, imagemapBaseUrl } = require('../core/imagemapMedia');
        const out = await processImagemapUpload(file.buffer, file.mimetype);
        if (!out.ok) return safeJsonError(res, 400, out.error);
        await storeImagemapFiles(query, out.assetId, out.files);
        const origin = publicOriginOrEmpty(req);
        return res.json({
          ok: true,
          assetId: out.assetId,
          baseWidth: out.baseWidth,
          baseHeight: out.baseHeight,
          sourceWidth: out.sourceWidth,
          sourceHeight: out.sourceHeight,
          warnings: out.warnings,
          baseUrl: origin ? imagemapBaseUrl(origin, out.assetId) : null,
          sizes: out.files.map(f => ({ width: f.width, height: f.height, bytes: f.buffer.length }))
        });
      } catch (err) {
        console.error('imagemap upload error:', err && err.message);
        return safeJsonError(res, 500, 'upload_failed');
      }
    }
  );

  // ---------- 2c. message templates CRUD ----------
  app.get('/admin/broadcast/templates', requireAdmin, async (_req, res) => {
    try {
      const rs = await query(
        `SELECT id, name, description, created_by, created_at, updated_at, message_config,
                COALESCE(message_config->>'mode', 'template') AS mode
         FROM admin_message_templates
         ORDER BY id DESC`
      );
      return res.json({ ok: true, templates: rs.rows });
    } catch (err) {
      console.error('list templates error:', err);
      return safeJsonError(res, 500, 'list_failed', { detail: err && err.message });
    }
  });

  app.get('/admin/broadcast/templates/:id', requireAdmin, async (req, res) => {
    const idStr = String(req.params.id || '').trim();
    if (!isPositiveIntegerString(idStr)) return safeJsonError(res, 400, 'invalid_id');
    try {
      const rs = await query(
        `SELECT id, name, description, message_config, created_by, created_at
         FROM admin_message_templates WHERE id = $1`,
        [Number(idStr)]
      );
      if (rs.rowCount === 0) return safeJsonError(res, 404, 'not_found');
      return res.json({ ok: true, template: rs.rows[0] });
    } catch (err) {
      console.error('get template error:', err);
      return safeJsonError(res, 500, 'get_failed', { detail: err && err.message });
    }
  });

  app.post('/admin/broadcast/templates', requireAdmin, async (req, res) => {
    try {
      const body = req.body || {};
      const name = String(body.name || '').trim().slice(0, 200);
      const description = String(body.description || '').trim().slice(0, 500);
      const messageConfig = body.message_config;
      if (!name) return safeJsonError(res, 400, 'name_required');
      if (!messageConfig || typeof messageConfig !== 'object') {
        return safeJsonError(res, 400, 'message_config_required');
      }
      // 存檔只驗內容是否完整（不需要公開網址；滿版圖文的 baseUrl 等真正送出時才組）
      const valid = validateMessageConfig(messageConfig);
      if (!valid.ok) return safeJsonError(res, 400, 'message_config_invalid:' + valid.error);

      const createdBy = (req.authUser && (req.authUser.un || req.authUser.username)) || 'admin';
      try {
        const insRs = await query(
          `INSERT INTO admin_message_templates (name, description, message_config, created_by)
           VALUES ($1, $2, $3::jsonb, $4)
           RETURNING id, name, description, created_by, created_at`,
          [name, description || null, JSON.stringify(messageConfig), createdBy]
        );
        return res.json({ ok: true, template: insRs.rows[0] });
      } catch (e) {
        if (e && e.code === '23505') {
          return safeJsonError(res, 400, 'duplicate_name', {
            detail: '已有同名模板，請改名或先刪除舊的'
          });
        }
        throw e;
      }
    } catch (err) {
      console.error('create template error:', err);
      return safeJsonError(res, 500, 'create_failed', { detail: err && err.message });
    }
  });

  app.delete('/admin/broadcast/templates/:id', requireAdmin, async (req, res) => {
    const idStr = String(req.params.id || '').trim();
    if (!isPositiveIntegerString(idStr)) return safeJsonError(res, 400, 'invalid_id');
    try {
      const rs = await query(
        'DELETE FROM admin_message_templates WHERE id = $1 RETURNING id',
        [Number(idStr)]
      );
      if (rs.rowCount === 0) return safeJsonError(res, 404, 'not_found');
      return res.json({ ok: true });
    } catch (err) {
      console.error('delete template error:', err);
      return safeJsonError(res, 500, 'delete_failed', { detail: err && err.message });
    }
  });

  // ---------- 2b. recipient-lists CRUD（已儲存名單） ----------
  app.get('/admin/broadcast/recipient-lists', requireAdmin, async (_req, res) => {
    try {
      const rs = await query(
        `SELECT id, name, description, total, list_type, definition, auto_refresh,
                last_synced_at, last_sync_status, last_sync_error, created_by, created_at, updated_at
         FROM admin_recipient_lists
         ORDER BY id DESC`
      );
      return res.json({ ok: true, lists: rs.rows });
    } catch (err) {
      console.error('list recipient lists error:', err);
      return safeJsonError(res, 500, 'list_failed', { detail: err && err.message });
    }
  });

  app.get('/admin/broadcast/recipient-lists/:id', requireAdmin, async (req, res) => {
    const idStr = String(req.params.id || '').trim();
    if (!isPositiveIntegerString(idStr)) return safeJsonError(res, 400, 'invalid_id');
    try {
      const listRs = await query(
        `SELECT id, name, description, total, created_by, created_at
         FROM admin_recipient_lists WHERE id = $1`,
        [Number(idStr)]
      );
      if (listRs.rowCount === 0) return safeJsonError(res, 404, 'not_found');
      const memRs = await query(
        `SELECT m.id, m.line_user_id, u.line_display_name, u.username
         FROM admin_recipient_list_members m
         LEFT JOIN users u ON u.line_user_id = m.line_user_id
         WHERE m.list_id = $1
         ORDER BY m.id ASC
         LIMIT 50`,
        [Number(idStr)]
      );
      return res.json({ ok: true, list: listRs.rows[0], sample: memRs.rows });
    } catch (err) {
      console.error('get recipient list error:', err);
      return safeJsonError(res, 500, 'get_failed', { detail: err && err.message });
    }
  });

  app.post('/admin/broadcast/recipient-lists', requireAdmin, async (req, res) => {
    try {
      const body = req.body || {};
      const name = String(body.name || '').trim().slice(0, 200);
      const description = String(body.description || '').trim().slice(0, 500);
      const rawIds = Array.isArray(body.lineUserIds) ? body.lineUserIds : [];

      if (!name) return safeJsonError(res, 400, 'name_required');
      // 清洗 / 去重 / 驗證
      const valid = [];
      const seen = new Set();
      const invalid = [];
      for (const raw of rawIds) {
        const s = String(raw || '').trim();
        if (!s) continue;
        if (!/^U[0-9a-f]{32}$/i.test(s)) {
          invalid.push(s.slice(0, 50));
          continue;
        }
        const key = s.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        valid.push(s);
      }
      // 允許建立空名單（建立後可再加入成員）；但若有提供 ID 卻全部格式錯誤，仍視為錯誤
      if (valid.length === 0 && invalid.length > 0) {
        return safeJsonError(res, 400, 'no_valid_line_user_ids', {
          detail: '所有提供的 ID 都格式錯誤（需 U + 32 hex）'
        });
      }
      if (valid.length > 5000) {
        return safeJsonError(res, 400, 'too_many_recipients', {
          detail: '單一名單上限 5000 人（提供了 ' + valid.length + '）'
        });
      }

      // 靜態名單可以選擇在建立當下套用一次條件。這不是動態名單：
      // 建立後不會自動增刪，但試算與實際寫入必須使用同一個「匯入 ID ∩ 條件」結果。
      let acceptedLineUserIds = valid;
      let appliedFilterDefinition = null;
      if (body.filterDefinition != null) {
        try {
          const filtered = await filterAudienceLineUserIds(query, body.filterDefinition, valid);
          acceptedLineUserIds = filtered.lineUserIds;
          appliedFilterDefinition = filtered.definition;
        } catch (filterErr) {
          return safeJsonError(res, 400, 'invalid_filter_definition', {
            detail: filterErr && filterErr.message
          });
        }
      }

      const createdBy = (req.authUser && (req.authUser.un || req.authUser.username)) || 'admin';

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const insListRs = await client.query(
          `INSERT INTO admin_recipient_lists
             (name, description, total, created_by, list_type, definition)
           VALUES ($1, $2, $3, $4, 'static', $5::jsonb)
           RETURNING id, name, description, total, created_by, created_at`,
          [name, description || null, acceptedLineUserIds.length, createdBy,
            valid.length > 0 ? JSON.stringify({
              kind: 'static_import',
              version: 1,
              sourceLineUserIds: valid,
              filterDefinition: appliedFilterDefinition,
              importedValid: valid.length,
              accepted: acceptedLineUserIds.length,
              filteredOut: valid.length - acceptedLineUserIds.length
            }) : null]
        );
        const listId = insListRs.rows[0].id;
        // 分批 INSERT members
        const BATCH = 500;
        for (let i = 0; i < acceptedLineUserIds.length; i += BATCH) {
          const slice = acceptedLineUserIds.slice(i, i + BATCH);
          const values = [];
          const params = [];
          slice.forEach((uid, idx) => {
            const base = idx * 2;
            values.push(`($${base + 1}, $${base + 2})`);
            params.push(listId, uid);
          });
          await client.query(
            `INSERT INTO admin_recipient_list_members (list_id, line_user_id)
             VALUES ${values.join(', ')}`,
            params
          );
        }
        await client.query('COMMIT');
        return res.json({
          ok: true,
          list: insListRs.rows[0],
          accepted: acceptedLineUserIds.length,
          importedValid: valid.length,
          filteredOut: valid.length - acceptedLineUserIds.length,
          rejectedInvalid: invalid.length,
          rejectedSample: invalid.slice(0, 5)
        });
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_rb) {}
        throw e;
      } finally {
        client.release();
      }
    } catch (err) {
      console.error('create recipient list error:', err);
      return safeJsonError(res, 500, 'create_failed', { detail: err && err.message });
    }
  });

  app.delete('/admin/broadcast/recipient-lists/:id', requireAdmin, async (req, res) => {
    const idStr = String(req.params.id || '').trim();
    if (!isPositiveIntegerString(idStr)) return safeJsonError(res, 400, 'invalid_id');
    try {
      // 引用檢查：被流程（list_join 觸發 / add_to_list 動作 / 排程受眾）引用時不可硬刪
      const refs = await query(
        `SELECT DISTINCT f.id, f.name, f.status FROM admin_flows f
         LEFT JOIN admin_flow_nodes n ON n.flow_id = f.id
         WHERE (n.type = 'add_to_list' AND (n.config->>'list_id')::int = $1)
            OR (f.trigger_type = 'list_join' AND (f.trigger_config->>'list_id')::int = $1)
            OR (f.trigger_type = 'schedule' AND (f.trigger_config->'audience'->>'list_id')::int = $1)`,
        [Number(idStr)]
      );
      if (refs.rowCount > 0) {
        return safeJsonError(res, 409, 'list_in_use', { detail: '此名單被自動化流程引用，請先移除引用再刪除', flows: refs.rows });
      }
      const richMenuRefs = await query(
        `SELECT id, name, status FROM rich_menus WHERE audience_list_id = $1 ORDER BY id DESC`,
        [Number(idStr)]
      );
      if (richMenuRefs.rowCount > 0) {
        return safeJsonError(res, 409, 'list_in_use', {
          detail: '此名單仍被圖文選單使用，請先到圖文選單移除名單設定再刪除',
          richMenus: richMenuRefs.rows
        });
      }
      const rs = await query(
        'DELETE FROM admin_recipient_lists WHERE id = $1 RETURNING id',
        [Number(idStr)]
      );
      if (rs.rowCount === 0) return safeJsonError(res, 404, 'not_found');
      return res.json({ ok: true });
    } catch (err) {
      console.error('delete recipient list error:', err);
      return safeJsonError(res, 500, 'delete_failed', { detail: err && err.message });
    }
  });

  // ---------- 3a. test-recipients CRUD ----------
  app.get('/admin/broadcast/test-recipients', requireAdmin, async (_req, res) => {
    try {
      const rs = await query(
        `SELECT id, label, line_user_id, added_by, created_at
         FROM admin_test_recipients ORDER BY id ASC`
      );
      return res.json({ ok: true, recipients: rs.rows });
    } catch (err) {
      console.error('list test recipients error:', err);
      return safeJsonError(res, 500, 'list_failed', { detail: err && err.message });
    }
  });

  app.post('/admin/broadcast/test-recipients', requireAdmin, async (req, res) => {
    try {
      const body = req.body || {};
      const label = String(body.label || '').trim().slice(0, 100);
      const lineUserId = String(body.lineUserId || '').trim();
      if (!label) return safeJsonError(res, 400, 'label_required');
      if (!/^U[0-9a-f]{32}$/i.test(lineUserId)) {
        return safeJsonError(res, 400, 'invalid_line_user_id');
      }
      const addedBy = (req.authUser && (req.authUser.un || req.authUser.username)) || 'admin';
      try {
        const rs = await query(
          `INSERT INTO admin_test_recipients (label, line_user_id, added_by)
           VALUES ($1, $2, $3)
           RETURNING id, label, line_user_id, added_by, created_at`,
          [label, lineUserId, addedBy]
        );
        return res.json({ ok: true, recipient: rs.rows[0] });
      } catch (e) {
        if (e && e.code === '23505') {
          return safeJsonError(res, 400, 'duplicate_line_user_id');
        }
        throw e;
      }
    } catch (err) {
      console.error('add test recipient error:', err);
      return safeJsonError(res, 500, 'add_failed', { detail: err && err.message });
    }
  });

  app.delete('/admin/broadcast/test-recipients/:id', requireAdmin, async (req, res) => {
    const idStr = String(req.params.id || '').trim();
    if (!isPositiveIntegerString(idStr)) return safeJsonError(res, 400, 'invalid_id');
    try {
      const rs = await query(
        'DELETE FROM admin_test_recipients WHERE id = $1 RETURNING id',
        [Number(idStr)]
      );
      if (rs.rowCount === 0) return safeJsonError(res, 404, 'not_found');
      return res.json({ ok: true });
    } catch (err) {
      console.error('delete test recipient error:', err);
      return safeJsonError(res, 500, 'delete_failed', { detail: err && err.message });
    }
  });

  // ---------- 3b. test push（單筆，真的打 LINE API 或 Email） ----------
  app.post('/admin/broadcast/test-push', requireAdmin, async (req, res) => {
    try {
      const body = req.body || {};
      const channel = body.channel === 'email' ? 'email' : 'line';

      // ===== Email test =====
      if (channel === 'email') {
        if (!(emailProvider && emailProvider.isConfigured && emailProvider.isConfigured())) {
          return safeJsonError(res, 400, 'email_provider_not_configured');
        }
        const targetEmail = String(body.test_email || '').trim();
        if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
          return safeJsonError(res, 400, 'invalid_email');
        }
        const subject = String(body.email_subject || '').trim();
        if (!subject) return safeJsonError(res, 400, 'email_subject_required');
        const cfg = body.message_config || {};
        const tplCheck = validateEmailTemplateInput({ ...(cfg.template || {}), subject });
        if (!tplCheck.ok) return safeJsonError(res, 400, tplCheck.error);

        const origin = publicOriginOrEmpty(req);
        const built = buildEmailMessage(cfg, subject, { heroImageBaseUrl: origin, origin });
        if (!built.ok) return safeJsonError(res, 400, built.error);

        const senderName = String(body.email_from_name || '').trim() || undefined;
        const senderEmail = String(body.email_from_address || '').trim() || undefined;
        const sent = await emailProvider.sendEmail({
          to: targetEmail,
          subject: built.subject,
          html: built.html,
          text: built.text,
          senderEmail,
          senderName,
          customMetadata: { test: true, admin: (req.authUser && req.authUser.un) || 'admin' },
          tags: ['admin_broadcast_test']
        });
        if (!sent.ok) return safeJsonError(res, 500, 'send_failed', { detail: sent.error });
        return res.json({ ok: true, sentTo: targetEmail, messageId: sent.messageId || null });
      }

      // ===== LINE test (原邏輯) =====
      if (!lineChannelAccessToken) {
        return safeJsonError(res, 400, 'no_line_channel_access_token');
      }
      const rawTestId = String(body.test_line_user_id || '').trim();
      const rawMember = String(body.test_member_name || '').trim().slice(0, 200);
      const messageConfig = body.message_config;

      const origin = publicOriginOrEmpty(req);
      const builtMsg = buildLineMessages(messageConfig, { heroImageBaseUrl: origin });
      if (!builtMsg.ok) return safeJsonError(res, 400, builtMsg.error);

      if (linePush && typeof linePush.validatePushMessages === 'function') {
        const valid = await linePush.validatePushMessages(builtMsg.messages);
        if (!valid.ok) {
          return safeJsonError(res, 400, 'invalid_line_message', {
            detail: humanizeLineApiDetail(valid.detail)
          });
        }
      }

      let lineTo = '';
      let targetUserId = null;

      if (rawTestId) {
        if (!/^U[0-9a-f]{32}$/i.test(rawTestId)) {
          return safeJsonError(res, 400, 'invalid_line_user_id');
        }
        lineTo = rawTestId;
      } else if (rawMember) {
        const nameRs = await query(
          `SELECT id, line_user_id FROM users
           WHERE COALESCE(BTRIM(line_user_id), '') <> ''
             AND (
               LOWER(TRIM(COALESCE(line_display_name, ''))) = LOWER(TRIM($1::text))
               OR LOWER(TRIM(username)) = LOWER(TRIM($1::text))
             )
           ORDER BY id ASC
           LIMIT 2`,
          [rawMember]
        );
        if (nameRs.rowCount === 0) return safeJsonError(res, 400, 'name_not_found');
        if (nameRs.rowCount > 1) return safeJsonError(res, 400, 'name_ambiguous');
        lineTo = String(nameRs.rows[0].line_user_id || '').trim();
        targetUserId = nameRs.rows[0].id;
      } else {
        // 預設送給自己
        const uRs = await query('SELECT line_user_id FROM users WHERE id = $1', [req.authUser.uid]);
        lineTo = String(uRs.rows[0]?.line_user_id || '').trim();
        targetUserId = req.authUser.uid;
      }

      if (!lineTo) return safeJsonError(res, 400, 'no_recipient');

      const pushed = await linePush.pushLineMessages(lineTo, builtMsg.messages, {
        userId: targetUserId,
        pushType: 'admin_broadcast_test',
        returnResult: true
      });
      if (!(pushed && typeof pushed === 'object' ? pushed.ok : pushed)) {
        return safeJsonError(res, 502, 'push_failed', {
          detail: humanizeLineApiDetail(pushed && typeof pushed === 'object' ? pushed.detail : '')
        });
      }
      return res.json({ ok: true, sentTo: lineTo });
    } catch (err) {
      console.error('test-push error:', err && (err.stack || err.message));
      return safeJsonError(res, 500, 'test_push_failed', {
        detail: err && err.message ? String(err.message).slice(0, 500) : ''
      });
    }
  });

  // ---------- 4. message preview ----------
  app.post('/admin/broadcast/preview-message', requireAdmin, async (req, res) => {
    try {
      const body = req.body || {};
      const channel = body.channel === 'email' ? 'email' : 'line';
      const messageConfig = body.message_config;
      const origin = publicOriginOrEmpty(req);

      if (channel === 'email') {
        const subject = String(body.email_subject || '').trim();
        if (!subject) return res.json({ ok: false, error: 'email_subject_required' });
        const built = buildEmailMessage(messageConfig, subject, { heroImageBaseUrl: origin, origin });
        if (!built.ok) return res.json({ ok: false, error: built.error });
        return res.json({ ok: true, channel: 'email', subject: built.subject, html: built.html, text: built.text });
      }

      // 預覽：把個人化 token {暱稱}/{name} 顯示成 fallback「饕客」（不改 message_config，
      // 真正逐人送出時才會換成每位收件人的名稱）。傳空字串 → buildLineMessages fallback。
      const built = buildLineMessages(messageConfig, { heroImageBaseUrl: origin, recipientName: '' });
      if (!built.ok) {
        return res.json({ ok: false, error: built.error });
      }
      return res.json({ ok: true, channel: 'line', messages: built.messages });
    } catch (err) {
      console.error('preview-message error:', err.message);
      return safeJsonError(res, 500, 'preview_failed');
    }
  });

  // 可排除的 A/B／Campaign 批次：帶訊息名稱、類型、日期與各版本測試人數，讓選的人認得出是哪一批
  app.get('/admin/broadcast/exclusion-sources', requireAdmin, async (req, res) => {
    try {
      const result = await query(
        `SELECT b.id, b.created_at, b.status, b.is_ab_test, b.message_config, b.variant_b_message_config, b.audience_config, b.channel,
                (SELECT COUNT(*) FILTER (WHERE r.variant IN ('a', 'b', 'c'))::int FROM admin_broadcast_recipients r WHERE r.broadcast_id = b.id) AS test_count,
                EXISTS (SELECT 1 FROM admin_broadcast_recipients r WHERE r.broadcast_id = b.id AND r.variant = 'c') AS has_c
           FROM admin_broadcasts b
          WHERE COALESCE(b.channel, 'line') = 'line'
            AND (b.is_ab_test OR b.audience_config->'experiment'->>'enabled' = 'true')
          ORDER BY b.id DESC LIMIT 200`
      );
      const sources = result.rows.map(row => {
        let identity = {};
        try { identity = getBroadcastMessageIdentity(row); } catch (e) { identity = {}; }
        const isCampaign = !!(row.audience_config && row.audience_config.experiment && row.audience_config.experiment.enabled === true);
        return {
          id: row.id,
          created_at: row.created_at,
          status: row.status,
          title: identity.title || '',
          notification: identity.notificationText || '',
          kind: isCampaign ? 'campaign' : 'ab',
          test_count: Number(row.test_count || 0),
          has_c: !!row.has_c
        };
      });
      return res.json({ ok: true, sources });
    } catch {
      return safeJsonError(res, 503, 'exclusion_sources_unavailable');
    }
  });

  app.get('/admin/broadcast/:id(\\d+)/followup-config', requireAdmin, async (req,res) => {
    try {
      const source = await loadBroadcast(Number(req.params.id));
      return res.json({ok:true,...buildFollowupConfig(source,String(req.query.variant || ''))});
    } catch(err) { return safeJsonError(res,400,err.message); }
  });

  // ---------- 4b. 排程退回草稿 ----------
  // 排程還沒開始送：停止這次排程（不會送出），把所有設定帶回群發頁重新編輯、預覽、設定時間。
  // 用 status='scheduled' 原子轉換，和排程器搶同一筆時只有一邊會成功，不會一邊送一邊退回。
  app.post('/admin/broadcast/:id(\\d+)/return-to-draft', requireAdmin, async (req, res) => {
    const broadcastId = Number(req.params.id);
    const by = (req.authUser && (req.authUser.un || req.authUser.username)) || 'admin';
    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      const upd = await client.query(
        `UPDATE admin_broadcasts
         SET status = 'cancelled', finished_at = NOW(), updated_at = NOW(),
             audience_config = audience_config || jsonb_build_object(
               'returnedToDraft', jsonb_build_object('at', NOW(), 'by', $2::text))
         WHERE id = $1 AND status = 'scheduled'
         RETURNING *`,
        [broadcastId, by]
      );
      if (upd.rowCount === 0) {
        await client.query('ROLLBACK');
        const cur = await query('SELECT status FROM admin_broadcasts WHERE id = $1', [broadcastId]);
        if (!cur.rowCount) return safeJsonError(res, 404, 'broadcast_not_found');
        const started = ['running', 'done', 'awaiting_winner', 'winner_released'].includes(cur.rows[0].status);
        return safeJsonError(res, 409, 'not_scheduled', {
          status: cur.rows[0].status,
          detail: started ? '這個批次已經開始發送，無法退回草稿。' : '這個批次已不是排程中，無法退回草稿。'
        });
      }
      await client.query(
        `UPDATE admin_broadcast_recipients
         SET status = 'cancelled', error = COALESCE(error, 'returned_to_draft')
         WHERE broadcast_id = $1 AND status IN ('pending', 'sending', 'waiting_winner')`,
        [broadcastId]
      );
      await client.query('COMMIT');
      return res.json({ ok: true, draft: buildDraftFromBroadcast(upd.rows[0]) });
    } catch (err) {
      if (client) { try { await client.query('ROLLBACK'); } catch (_) {} }
      console.error('broadcast return-to-draft error:', err.message);
      return safeJsonError(res, 500, 'return_to_draft_failed');
    } finally {
      if (client) client.release();
    }
  });

  // 群發頁 ?restore=<id> 帶回設定用（唯讀）。
  // 只接受確實透過「退回草稿」停止的批次：發送中、已發完或一般取消的批次一律拒絕，
  // 避免畫面顯示「原排程已停止、不會送出」誤導操作者再排一次。
  app.get('/admin/broadcast/:id(\\d+)/draft-config', requireAdmin, async (req, res) => {
    try {
      const row = await loadBroadcast(Number(req.params.id));
      if (!row) return safeJsonError(res, 404, 'broadcast_not_found');
      const returned = row.audience_config && row.audience_config.returnedToDraft;
      if (row.status !== 'cancelled' || !returned) {
        return safeJsonError(res, 409, 'not_returned_to_draft', {
          status: row.status,
          detail: '這個批次不是透過「退回草稿」停止的，無法帶回草稿。'
        });
      }
      return res.json({ ok: true, draft: buildDraftFromBroadcast(row) });
    } catch (err) {
      return safeJsonError(res, 500, 'draft_config_failed');
    }
  });

  // ---------- 5. create batch ----------
  app.post('/admin/broadcast/create', requireAdmin, async (req, res) => {
    const body = req.body || {};
    const channel = body.channel === 'email' ? 'email' : 'line';
    if (channel === 'line' && !lineChannelAccessToken) {
      return safeJsonError(res, 400, 'no_line_channel_access_token');
    }
    if (channel === 'email' && !(emailProvider && emailProvider.isConfigured && emailProvider.isConfigured())) {
      return safeJsonError(res, 400, 'email_provider_not_configured');
    }
    try {
      const rawConditions = body.conditions;
      const messageConfig = body.message_config;
      const sendMode = body.send_mode === 'scheduled' ? 'scheduled' : 'immediate';

      // Email 專屬欄位
      const emailSubject = String(body.email_subject || '').trim().slice(0, 200);
      const emailFromName = String(body.email_from_name || '').trim().slice(0, 100) || null;
      const emailFromAddress = String(body.email_from_address || '').trim().slice(0, 200) || null;

      let scheduledAt = null;
      if (sendMode === 'scheduled') {
        const rawScheduled = String((body && body.scheduled_at) || '').trim();
        if (!rawScheduled) return safeJsonError(res, 400, 'scheduled_at_required');
        // 接受 ISO 字串或 datetime-local "YYYY-MM-DDTHH:mm"（視為台灣時間）
        let dt;
        if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(rawScheduled)) {
          // datetime-local 視為台北時間。部分瀏覽器會帶秒（18:30:00），
          // 先切到分鐘再補秒與時區，否則會拼成 18:30:00:00+08:00 → Invalid Date
          dt = new Date(rawScheduled.slice(0, 16) + ':00+08:00');
        } else {
          dt = new Date(rawScheduled);
        }
        if (Number.isNaN(dt.getTime())) return safeJsonError(res, 400, 'invalid_scheduled_at');
        if (dt.getTime() < Date.now() - 60 * 1000) {
          return safeJsonError(res, 400, 'scheduled_at_in_past');
        }
        scheduledAt = dt;
      }

      const origin = publicOriginOrEmpty(req);

      // 驗證訊息 config（兩個 channel 各自驗）
      if (channel === 'line') {
        const builtMsg = buildLineMessages(messageConfig, { heroImageBaseUrl: origin });
        if (!builtMsg.ok) {
          return safeJsonError(res, 400, builtMsg.error);
        }
        if (linePush && typeof linePush.validatePushMessages === 'function') {
          const valid = await linePush.validatePushMessages(builtMsg.messages);
          if (!valid.ok) {
            return safeJsonError(res, 400, 'invalid_line_message', {
              detail: humanizeLineApiDetail(valid.detail)
            });
          }
        }
      } else {
        // email：驗證 template + subject 必填
        if (!emailSubject) return safeJsonError(res, 400, 'email_subject_required');
        const tplCheck = validateEmailTemplateInput({
          ...(messageConfig && messageConfig.template ? messageConfig.template : {}),
          subject: emailSubject
        });
        if (!tplCheck.ok) return safeJsonError(res, 400, tplCheck.error);
      }

      // Campaign Testing 是 A/B/C 小樣本 + 保留名單的獨立流程。舊 A/B 保持原樣。
      const rawExperiment = body.campaign_experiment;
      const experimentRequested = rawExperiment && rawExperiment.enabled === true;
      if (experimentRequested && channel !== 'line') {
        return safeJsonError(res, 400, 'campaign_experiment_line_only');
      }
      const normalizedExperiment = normalizeCampaignExperiment(rawExperiment);
      if (!normalizedExperiment.ok) return safeJsonError(res, 400, normalizedExperiment.error);
      const experiment = normalizedExperiment.value;
      // Campaign Testing 以 CTA 點擊率選勝出：一般模板與訊息庫多段訊息都會逐顆追蹤按鈕；
      // 每個版本至少要有一顆「開啟網址」按鈕，否則點擊率永遠是 0、勝出沒有意義。
      // 自訂 Flex 與原生 imagemap 共用逐顆 URI 追蹤與快照反查，不再沿用舊格式限制。
      const experimentModeOk = (cfg) => Boolean(cfg && ['template', 'sequence', 'flex_json', 'imagemap'].includes(cfg.mode));
      const hasTrackableButton = (cfg) => {
        try { return listBroadcastButtons(cfg, { heroImageBaseUrl: origin }).length > 0; } catch (e) { return false; }
      };
      if (experiment && !experimentModeOk(messageConfig)) {
        return safeJsonError(res, 400, 'campaign_experiment_requires_tracked_template');
      }
      if (experiment && !hasTrackableButton(messageConfig)) {
        return safeJsonError(res, 400, 'campaign_experiment_requires_cta_button');
      }

      // A/B test：可選的 variant B。Campaign Testing 一律需要 B。
      const isAbTest = experimentRequested || body.ab_test === true || body.ab_test === 'true';
      const variantBConfig = isAbTest ? body.variant_b_message_config : null;
      if (isAbTest) {
        if (!variantBConfig || typeof variantBConfig !== 'object') {
          return safeJsonError(res, 400, 'variant_b_message_config_required');
        }
        if (experiment && !experimentModeOk(variantBConfig)) {
          return safeJsonError(res, 400, 'campaign_experiment_requires_tracked_template');
        }
        if (experiment && !hasTrackableButton(variantBConfig)) {
          return safeJsonError(res, 400, 'campaign_experiment_requires_cta_button');
        }
        if (channel === 'line') {
          const builtB = buildLineMessages(variantBConfig, { heroImageBaseUrl: origin });
          if (!builtB.ok) return safeJsonError(res, 400, 'variant_b_invalid:' + builtB.error);
          if (linePush && typeof linePush.validatePushMessages === 'function') {
            const validB = await linePush.validatePushMessages(builtB.messages);
            if (!validB.ok) {
              return safeJsonError(res, 400, 'variant_b_invalid', {
                detail: humanizeLineApiDetail(validB.detail)
              });
            }
          }
        } else {
          const tplCheckB = validateEmailTemplateInput({
            ...(variantBConfig.template || {}),
            subject: emailSubject
          });
          if (!tplCheckB.ok) return safeJsonError(res, 400, 'variant_b_invalid:' + tplCheckB.error);
        }
      }

      let variantCConfig = null;
      if (experiment && experiment.variantCount === 3) {
        variantCConfig = body.variant_c_message_config;
        if (!variantCConfig || typeof variantCConfig !== 'object') {
          return safeJsonError(res, 400, 'variant_c_message_config_required');
        }
        if (!experimentModeOk(variantCConfig)) {
          return safeJsonError(res, 400, 'campaign_experiment_requires_tracked_template');
        }
        if (!hasTrackableButton(variantCConfig)) {
          return safeJsonError(res, 400, 'campaign_experiment_requires_cta_button');
        }
        const builtC = buildLineMessages(variantCConfig, { heroImageBaseUrl: origin });
        if (!builtC.ok) return safeJsonError(res, 400, 'variant_c_invalid:' + builtC.error);
        if (linePush && typeof linePush.validatePushMessages === 'function') {
          const validC = await linePush.validatePushMessages(builtC.messages);
          if (!validC.ok) {
            return safeJsonError(res, 400, 'variant_c_invalid', {
              detail: humanizeLineApiDetail(validC.detail)
            });
          }
        }
        experiment.variantCMessageConfig = variantCConfig;
      }

      // 派送遊玩機會：只有 LINE 群發能帶；活動必須存在且為通用遊戲。
      const playGrantNorm = normalizePlayGrant(body.play_grant);
      if (!playGrantNorm.ok) return safeJsonError(res, 400, playGrantNorm.error);
      if (playGrantNorm.value && channel !== 'line') {
        return safeJsonError(res, 400, 'play_grant_line_only');
      }
      const playGrantResolved = await resolvePlayGrant(query, playGrantNorm.value);
      if (!playGrantResolved.ok) return safeJsonError(res, 400, playGrantResolved.error);
      const playGrant = playGrantResolved.value;

      let followup = null;
      if (body.followup_of) {
        const id = body.followup_of.broadcastId;
        if (!Number.isSafeInteger(id) || id <= 0) return safeJsonError(res,400,'followup_source_invalid');
        followup = buildFollowupConfig(await loadBroadcast(id),body.followup_of.variant);
        if (JSON.stringify(body.message_config) !== JSON.stringify(followup.message_config)) return safeJsonError(res,409,'followup_snapshot_changed');
        if (body.is_ab_test || body.campaign_experiment?.enabled) return safeJsonError(res,400,'followup_single_version_only');
        const requested = normalizeConditions(rawConditions);
        if (!requested.excludeBroadcastIds.includes(id)) return safeJsonError(res,400,'followup_exclusion_required');
      }
      const conditions = normalizeConditions(rawConditions);
      // channel=email 時只允許 savedListId
      if (channel === 'email' && !conditions.savedListId) {
        return safeJsonError(res, 400, 'email_requires_saved_list');
      }
      if (channel === 'line') {
        const joinedDateError = validateJoinedDateRange(rawConditions);
        if (joinedDateError) {
          return safeJsonError(res, 400, 'invalid_audience', { detail: joinedDateError });
        }
      }
      if (channel === 'line' && !hasAnyCondition(conditions)) {
        return safeJsonError(res, 400, 'no_conditions_selected');
      }

      await refreshSavedDynamicList(rawConditions);

      // 後端重新計算完整符合人數，不能相信前端預覽數字。指定抽樣超過現有人數時
      // 整批擋下；不會偷偷改成「有幾人就發幾人」。
      const eligibleAudience = await previewAudience(query, rawConditions, { channel });
      if (eligibleAudience.error) {
        return safeJsonError(res, 400, 'invalid_audience', { detail: eligibleAudience.error });
      }
      const recipientSelectionResult = resolveRecipientSelection(
        body.recipient_selection,
        eligibleAudience.total
      );
      if (!recipientSelectionResult.ok) {
        return safeJsonError(res, 400, 'invalid_recipient_selection', {
          detail: recipientSelectionResult.error
        });
      }
      const recipientSelection = recipientSelectionResult.value;

      // 直接貼 ID 時仍保留原始輸入做「超過 5,000 人」檢查；條件／已存名單則可
      // 從完整符合母體隨機抽出精確人數。查出後再核對一次，防止預覽與建立之間資料改變。
      if (eligibleAudience.revision && !verifyAudiencePreview(body.audience_preview_token, {
        revision: eligibleAudience.revision, conditions: eligibleAudience.conditions,
        selection: {mode:recipientSelection.mode,count:recipientSelection.count}
      }, process.env.JWT_SECRET)) {
        return safeJsonError(res, 409, 'audience_preview_stale', {detail:'排除名單或符合條件者已改變，請重新預覽收件人。'});
      }
      // For exclusion audiences use the exact candidates just checked, never query a second moving pool.
      const audienceResult = eligibleAudience.revision
        ? {...eligibleAudience, rows:sampleRecipients(eligibleAudience.rows,recipientSelection.sendTotal,recipientSelection.mode === 'random')}
        : await fetchAudienceRecipients(query, rawConditions, {
          channel, limit: recipientSelection.sendTotal, randomize: recipientSelection.mode === 'random'
        });
      if (audienceResult.error) {
        return safeJsonError(res, 400, 'invalid_audience', { detail: audienceResult.error });
      }
      const recipients = audienceResult.rows;
      if (recipients.length !== recipientSelection.sendTotal) {
        return safeJsonError(res, 409, 'audience_changed_repreview', {
          detail: '收件名單在預覽後有變動，沒有建立或發送任何批次。請重新預覽後再送出。'
        });
      }
      if (recipients.length === 0) {
        return safeJsonError(res, 400, channel === 'email' ? 'no_email_recipients' : 'no_matching_recipients');
      }
      if (experiment && recipients.length < experiment.variantCount + 1) {
        return safeJsonError(res, 400, 'experiment_needs_min_recipients');
      }
      if (!experiment && isAbTest && recipients.length < 2) {
        return safeJsonError(res, 400, 'ab_test_needs_min_2_recipients');
      }

      // 名單在建立批次時就隨機物化；後續不會因受眾條件或資料更新而改變。
      let assignedVariants = null;
      let variantCounts = null;
      if (experiment) {
        const assignment = assignExperimentVariants(
          recipients.length,
          experiment.allocations,
          experiment.variantCount
        );
        assignedVariants = assignment.assignments;
        variantCounts = assignment.counts;
      } else if (isAbTest) {
        const indices = recipients.map((_, i) => i);
        for (let i = indices.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [indices[i], indices[j]] = [indices[j], indices[i]];
        }
        assignedVariants = new Array(recipients.length).fill('a');
        const halfIdx = Math.floor(recipients.length / 2);
        for (let k = 0; k < halfIdx; k++) {
          assignedVariants[indices[k]] = 'b';
        }
        variantCounts = assignedVariants.reduce((acc, v) => { acc[v] = (acc[v] || 0) + 1; return acc; }, {});
      }

      const audienceConfig = {
        conditions,
        recipientSelection: {
          mode: recipientSelection.mode,
          count: recipientSelection.count,
          eligibleTotal: recipientSelection.eligibleTotal,
          sendTotal: recipientSelection.sendTotal
        }
      };
      const rawMessageSource = body.message_source && typeof body.message_source === 'object'
        ? body.message_source
        : null;
      if (rawMessageSource) {
        const sourceId = Number(rawMessageSource.id);
        const sourceName = String(rawMessageSource.name || '').trim().slice(0, 200);
        if (Number.isInteger(sourceId) && sourceId > 0 && sourceName) {
          // 只做辨識用。真正送出的內容仍以 message_config 快照為準，日後訊息庫改名或改內容
          // 都不會回頭污染這筆歷史紀錄。
          audienceConfig.messageSource = { id: sourceId, name: sourceName };
        }
      }
      if (followup) audienceConfig.followupOf = {broadcastId:followup.sourceBroadcastId,variant:followup.sourceVariant};
      if (experiment) audienceConfig.experiment = experiment;
      if (playGrant) {
        audienceConfig.playGrant = {
          activityId: playGrant.activityId,
          activitySlug: playGrant.activitySlug,
          activityName: playGrant.activityName,
          gameType: playGrant.gameType,
          plays: playGrant.plays,
          mode: playGrant.mode,
          previousBasePlays: playGrant.previousBasePlays
        };
      }

      const adminUsername =
        (req.authUser && (req.authUser.un || req.authUser.username)) || 'admin';

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const insRs = scheduledAt
          ? await client.query(
              `INSERT INTO admin_broadcasts
                (status, scheduled_at, admin_username, audience_config, message_config,
                 variant_b_message_config, is_ab_test, recipient_total,
                 channel, email_subject, email_from_name, email_from_address)
               VALUES ('scheduled', $1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10, $11)
               RETURNING id`,
              [
                scheduledAt.toISOString(),
                adminUsername,
                JSON.stringify(audienceConfig),
                JSON.stringify(messageConfig || {}),
                isAbTest ? JSON.stringify(variantBConfig) : null,
                isAbTest,
                recipients.length,
                channel,
                channel === 'email' ? emailSubject : null,
                channel === 'email' ? emailFromName : null,
                channel === 'email' ? emailFromAddress : null
              ]
            )
          : await client.query(
              `INSERT INTO admin_broadcasts
                (status, started_at, admin_username, audience_config, message_config,
                 variant_b_message_config, is_ab_test, recipient_total,
                 channel, email_subject, email_from_name, email_from_address)
               VALUES ('running', NOW(), $1, $2::jsonb, $3::jsonb, $4::jsonb, $5, $6, $7, $8, $9, $10)
               RETURNING id`,
              [
                adminUsername,
                JSON.stringify(audienceConfig),
                JSON.stringify(messageConfig || {}),
                isAbTest ? JSON.stringify(variantBConfig) : null,
                isAbTest,
                recipients.length,
                channel,
                channel === 'email' ? emailSubject : null,
                channel === 'email' ? emailFromName : null,
                channel === 'email' ? emailFromAddress : null
              ]
            );
        const broadcastId = insRs.rows[0].id;
        // 「只有收到訊息的人能玩」：同一個交易裡把活動基礎次數改成 0；批次建立失敗就一起回滾。
        const exclusiveApplied = await applyExclusiveMode(client, playGrant);

        // 分批 INSERT recipients（避免單個 INSERT 太多參數）
        const BATCH = 500;
        for (let i = 0; i < recipients.length; i += BATCH) {
          const slice = recipients.slice(i, i + BATCH);
          const values = [];
          const params = [];
          slice.forEach((r, idx) => {
            const globalIdx = i + idx;
            const base = idx * 6;
            values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`);
            const variant = isAbTest ? assignedVariants[globalIdx] : 'a';
            params.push(
              broadcastId,
              r.user_id,
              r.line_user_id || null,
              r.email || null,
              variant,
              variant === 'holdout' ? 'waiting_winner' : 'pending'
            );
          });
          await client.query(
            `INSERT INTO admin_broadcast_recipients (broadcast_id, user_id, line_user_id, email, variant, status)
             VALUES ${values.join(', ')}`,
            params
          );
        }
        await client.query('COMMIT');
        return res.json({
          ok: true,
          broadcastId,
          total: recipients.length,
          scheduled: Boolean(scheduledAt),
          scheduledAt: scheduledAt ? scheduledAt.toISOString() : null,
          isAbTest,
          variantCounts,
          playGrant: playGrant ? {
            activityId: playGrant.activityId, activityName: playGrant.activityName,
            plays: playGrant.plays, mode: playGrant.mode, basePlaysSetToZero: exclusiveApplied
          } : null,
          experiment: experiment ? {
            metric: experiment.metric,
            winnerAt: experiment.winnerAt,
            observationStartsAfterTestSend: true,
            allocations: variantCounts
          } : null
        });
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_rb) {}
        console.error('create broadcast tx error:', e.message);
        return safeJsonError(res, 500, 'create_failed');
      } finally {
        client.release();
      }
    } catch (err) {
      console.error('broadcast create error:', err.message);
      return safeJsonError(res, 500, 'create_failed');
    }
  });

  // ---------- 6. process chunk ----------
  app.post('/admin/broadcast/:id/process-chunk', requireAdmin, async (req, res) => {
    const idStr = String(req.params.id || '').trim();
    if (!isPositiveIntegerString(idStr)) {
      return safeJsonError(res, 400, 'invalid_broadcast_id');
    }
    const broadcastId = Number(idStr);

    try {
      const b = await loadBroadcast(broadcastId);
      if (!b) return safeJsonError(res, 404, 'broadcast_not_found');
      const channel = b.channel === 'email' ? 'email' : 'line';
      if (channel === 'line' && !lineChannelAccessToken) {
        return safeJsonError(res, 400, 'no_line_channel_access_token');
      }
      if (channel === 'email' && !(emailProvider && emailProvider.isConfigured && emailProvider.isConfigured())) {
        return safeJsonError(res, 400, 'email_provider_not_configured');
      }
      if (b.status === 'cancelled' || b.status === 'done' || b.status === 'awaiting_winner' || b.status === 'winner_released') {
        return res.json({ ok: true, processed: 0, ok_count: 0, fail: 0, skip: 0, remaining: 0, done: true, status: b.status });
      }
      if (b.status !== 'running') {
        return safeJsonError(res, 400, `broadcast_status_${b.status}`);
      }

      const rawChunkSize = Number(req.body && req.body.chunkSize);
      const chunkSize = Math.min(
        CHUNK_SIZE_MAX,
        Math.max(1, Number.isFinite(rawChunkSize) ? rawChunkSize : CHUNK_SIZE_DEFAULT)
      );

      // 用 FOR UPDATE SKIP LOCKED 鎖 N 筆 pending，mark 為 sending
      const client = await pool.connect();
      let claimed = [];
      try {
        await client.query('BEGIN');
        const claimRs = await client.query(
          `UPDATE admin_broadcast_recipients
           SET status = 'sending', pushed_at = NOW()
           WHERE id IN (
             SELECT id FROM admin_broadcast_recipients
             WHERE broadcast_id = $1 AND status = 'pending'
             ORDER BY id ASC
             LIMIT $2
             FOR UPDATE SKIP LOCKED
           )
           RETURNING id, user_id, line_user_id, email, variant`,
          [broadcastId, chunkSize]
        );
        await client.query('COMMIT');
        claimed = claimRs.rows;
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_rb) {}
        client.release();
        console.error('claim chunk error:', e.message);
        return safeJsonError(res, 500, 'claim_failed');
      }
      client.release();

      const origin = publicOriginOrEmpty(req);
      const variants = getBroadcastVariants(b);

      // 預先驗證訊息設定（不帶 recipientId，用來檢查能否 build）
      let sanityErr = null;
      let sanityLineMessages = [];
      if (channel === 'line') {
        variants.forEach((variant) => {
          const built = buildLineMessages(getVariantConfig(b, variant), {
            heroImageBaseUrl: origin, broadcastId, variant: variants.length > 1 ? variant : undefined
          });
          if (!built.ok && !sanityErr) sanityErr = built.error;
          if (built.ok) sanityLineMessages.push(built.messages);
        });
      } else {
        variants.forEach((variant) => {
          const cfg = getVariantConfig(b, variant) || {};
          const valid = validateEmailTemplateInput({ ...(cfg.template || {}), subject: b.email_subject });
          if (!valid.ok && !sanityErr) sanityErr = valid.error;
        });
      }
      if (sanityErr) {
        if (claimed.length > 0) {
          await query(
            `UPDATE admin_broadcast_recipients SET status = 'pending'
             WHERE id = ANY($1::bigint[])`,
            [claimed.map(r => r.id)]
          );
        }
        return safeJsonError(res, 400, 'message_invalid:' + sanityErr);
      }
      if (channel === 'line' && linePush && typeof linePush.validatePushMessages === 'function') {
        for (const messages of sanityLineMessages) {
          const valid = await linePush.validatePushMessages(messages);
          if (!valid.ok) {
            if (claimed.length > 0) {
              await query(
                `UPDATE admin_broadcast_recipients SET status = 'pending'
                 WHERE id = ANY($1::bigint[])`,
                [claimed.map(r => r.id)]
              );
            }
            return safeJsonError(res, 400, 'invalid_line_message', {
              detail: humanizeLineApiDetail(valid.detail)
            });
          }
        }
      }

      let okCount = 0;
      let failCount = 0;
      let skipCount = 0;
      const playGrant = getPlayGrant(b);

      for (const r of claimed) {
        const out = await sendOneRecipient(b, r, { origin });
        if (out.result === 'sent') {
          await query(
            `UPDATE admin_broadcast_recipients
             SET status = 'sent', pushed_at = NOW(), error = NULL,
                 provider_message_id = COALESCE($2, provider_message_id)
             WHERE id = $1`,
            [r.id, out.providerMessageId || null]
          );
          okCount += 1;
          // 送達成功才入帳遊玩次數；必須 await，serverless 回應後不會再執行。
          if (playGrant) {
            await grantPlaysForRecipient(query, { broadcastId, grant: playGrant, lineUserId: r.line_user_id })
              .catch(e => console.error('play grant failed (chunk):', broadcastId, r.id, e && e.message));
          }
        } else if (out.result === 'skipped') {
          await query(
            `UPDATE admin_broadcast_recipients
             SET status = 'skipped', pushed_at = NOW(), error = $2
             WHERE id = $1`,
            [r.id, String(out.error || 'skipped').slice(0, 200)]
          );
          skipCount += 1;
        } else {
          await query(
            `UPDATE admin_broadcast_recipients
             SET status = 'failed', pushed_at = NOW(), error = $2
             WHERE id = $1`,
            [r.id, String(out.error || 'failed').slice(0, 200)]
          );
          failCount += 1;
        }
      }

      // 更新批次累計
      await query(
        `UPDATE admin_broadcasts
         SET recipient_ok = recipient_ok + $2,
             recipient_fail = recipient_fail + $3,
             recipient_skip = recipient_skip + $4,
             updated_at = NOW()
         WHERE id = $1`,
        [broadcastId, okCount, failCount, skipCount]
      );

      // 確認是否還有 pending
      const remainingRs = await query(
        `SELECT COUNT(*)::int AS n FROM admin_broadcast_recipients
         WHERE broadcast_id = $1 AND status IN ('pending', 'sending')`,
        [broadcastId]
      );
      const remaining = Number(remainingRs.rows[0]?.n || 0);
      let done = false;
      if (remaining === 0) {
        const experiment = getCampaignExperiment(b);
        const nextStatus = experiment ? 'awaiting_winner' : 'done';
        const nextAudienceConfig = experiment ? startExperimentObservation(b) : b.audience_config;
        await query(
          `UPDATE admin_broadcasts
              SET status = $2, finished_at = NOW(), audience_config = $3::jsonb, updated_at = NOW()
            WHERE id = $1`,
          [broadcastId, nextStatus, JSON.stringify(nextAudienceConfig || {})]
        );
        done = !experiment;
      }

      return res.json({
        ok: true,
        broadcastId,
        processed: claimed.length,
        ok_count: okCount,
        fail: failCount,
        skip: skipCount,
        remaining,
        done
      });
    } catch (err) {
      console.error('process-chunk error:', err.message);
      return safeJsonError(res, 500, 'process_chunk_failed');
    }
  });

  // ---------- 6a. scheduled runner（cron 內部呼叫，secret 驗證） ----------
  // 由 netlify/functions/scheduled-broadcast-runner.js 每 5 分鐘觸發一次。
  // 做兩件事：
  //   1. 把到期的 scheduled broadcasts 改成 running + started_at = NOW()
  //   2. 對所有 running broadcasts 各跑一輪 chunk（限 50 個 recipients）
  app.post('/admin/broadcast/run-scheduled', async (req, res) => {
    const expectedSecret = process.env.SCHEDULED_RUNNER_SECRET || '';
    const providedSecret = req.get('x-scheduler-secret') || '';
    if (!expectedSecret || providedSecret !== expectedSecret) {
      return res.status(403).json({ ok: false, error: 'forbidden' });
    }
    try {
      // Step 0: 回收卡住的 'sending'（前一輪送信中斷遺留），逾 10 分鐘退回 pending 重送
      // 避免 broadcast 因殘留 'sending' 永遠無法結案（remaining 永不為 0）
      await query(
        `UPDATE admin_broadcast_recipients
         SET status = 'pending', pushed_at = NULL
         WHERE status = 'sending' AND (pushed_at IS NULL OR pushed_at < NOW() - INTERVAL '10 minutes')`
      ).catch(e => console.error('sweep stuck sending failed:', e.message));

      // Step 1: 把到期的 scheduled 改 running
      const dueRs = await query(
        `UPDATE admin_broadcasts
         SET status = 'running', started_at = NOW(), updated_at = NOW()
         WHERE status = 'scheduled' AND scheduled_at <= NOW()
         RETURNING id`
      );
      const startedIds = dueRs.rows.map(r => r.id);

      // Step 1b: 觀察期結束的 Campaign Testing 自動依 CTR 選勝出版本，
      // 然後只對建立時就保留的名單建立新的發送批次。
      const dueExperimentRs = await query(
        `SELECT id FROM admin_broadcasts
         WHERE status = 'awaiting_winner'
           AND COALESCE(audience_config->'experiment'->>'winnerMode','auto') = 'auto'
           AND (audience_config->'experiment'->>'winnerAt')::timestamptz <= NOW()
         ORDER BY id ASC
         LIMIT 5`
      );
      const releasedExperiments = [];
      for (const row of dueExperimentRs.rows) {
        try {
          releasedExperiments.push({ sourceId: row.id, ...(await releaseExperimentWinner(row.id)) });
        } catch (releaseErr) {
          console.error('release experiment winner failed:', row.id, releaseErr.message);
          releasedExperiments.push({ sourceId: row.id, error: releaseErr.message });
        }
      }

      // Step 2: 撈所有 running broadcasts（含剛剛 start 的）
      // 上一輪如果在送到一半被砍（Lambda 超時），會留下 status='sending' 的殭屍列：
      // 之後永遠不會被撿（claim 只挑 pending），broadcast 也永遠結不了案。先回收。
      await query(
        `UPDATE admin_broadcast_recipients SET status = 'pending', error = NULL
          WHERE status = 'sending' AND pushed_at < now() - interval '10 minutes'`
      ).catch(e => console.error('reclaim stuck sending failed:', e.message));

      const runningRs = await query(
        `SELECT id, message_config, variant_b_message_config, is_ab_test, audience_config,
                channel, email_subject, email_from_name, email_from_address
         FROM admin_broadcasts
         WHERE status = 'running'
         ORDER BY id ASC
         LIMIT 10`
      );
      // Netlify function 只有 10 秒：一輪的實際發送工作要收在預算內，
      // 超過就先還沒送的還回 pending，下一輪（5 分鐘後）繼續
      const roundT0 = Date.now();
      const ROUND_BUDGET_MS = 7000;
      const origin = process.env.LINE_PUSH_PUBLIC_BASE_URL || process.env.URL || '';
      const cleanOrigin = String(origin).replace(/\/+$/, '');

      const results = [];
      for (const row of runningRs.rows) {
        const bId = row.id;
        const variants = getBroadcastVariants(row);
        const channel = row.channel === 'email' ? 'email' : 'line';

        if (channel === 'line' && !lineChannelAccessToken) {
          results.push({ broadcastId: bId, skipped: 'no_line_token' });
          continue;
        }
        if (channel === 'email' && !(emailProvider && emailProvider.isConfigured && emailProvider.isConfigured())) {
          results.push({ broadcastId: bId, skipped: 'email_provider_not_configured' });
          continue;
        }

        // sanity check 一次（不帶 recipientId）
        let sanityErr = null;
        if (channel === 'line') {
          variants.forEach((variant) => {
            const built = buildLineMessages(getVariantConfig(row, variant), {
              heroImageBaseUrl: cleanOrigin, broadcastId: bId, variant: variants.length > 1 ? variant : undefined
            });
            if (!built.ok && !sanityErr) sanityErr = built.error;
          });
        } else {
          variants.forEach((variant) => {
            const cfg = getVariantConfig(row, variant) || {};
            const valid = validateEmailTemplateInput({ ...(cfg.template || {}), subject: row.email_subject });
            if (!valid.ok && !sanityErr) sanityErr = valid.error;
          });
        }
        if (sanityErr) {
          results.push({ broadcastId: bId, skipped: 'message_invalid', detail: sanityErr });
          continue;
        }

        // 鎖最多 200 個 LINE 或 50 個 Email pending（FOR UPDATE SKIP LOCKED）
        const client = await pool.connect();
        let claimed = [];
        try {
          await client.query('BEGIN');
          const claimRs = await client.query(
            `UPDATE admin_broadcast_recipients
             SET status = 'sending', pushed_at = NOW()
             WHERE id IN (
               SELECT id FROM admin_broadcast_recipients
               WHERE broadcast_id = $1 AND status = 'pending'
               ORDER BY id ASC LIMIT $2 FOR UPDATE SKIP LOCKED
             )
             RETURNING id, user_id, line_user_id, email, variant`,
            [bId, channel === 'line' ? 200 : 50]
          );
          await client.query('COMMIT');
          claimed = claimRs.rows;
        } catch (e) {
          try { await client.query('ROLLBACK'); } catch (_rb) {}
          client.release();
          results.push({ broadcastId: bId, error: 'claim_failed', detail: e.message });
          continue;
        }
        client.release();

        let okCount = 0, failCount = 0, skipCount = 0;
        let cutoff = false;
        const concurrency = channel === 'line' ? 8 : 1;
        for (let offset = 0; offset < claimed.length; offset += concurrency) {
          if (Date.now() - roundT0 > ROUND_BUDGET_MS) {
            const restIds = claimed.slice(offset).map(x => x.id);
            await query(
              `UPDATE admin_broadcast_recipients SET status = 'pending', error = NULL
                WHERE status = 'sending' AND id = ANY($1::bigint[])`,
              [restIds]
            );
            cutoff = true;
            break;
          }
          const wave = claimed.slice(offset, offset + concurrency);
          const outcomes = await Promise.allSettled(wave.map(async r => {
            const out = await sendOneRecipient(row, r, { origin: cleanOrigin });
            if (out.result === 'sent') {
              await query(
                `UPDATE admin_broadcast_recipients
                 SET status = 'sent', pushed_at = NOW(), error = NULL,
                     provider_message_id = COALESCE($2, provider_message_id)
                 WHERE id = $1`,
                [r.id, out.providerMessageId || null]
              );
              okCount++;
              const rowGrant = getPlayGrant(row);
              if (rowGrant) {
                await grantPlaysForRecipient(query, { broadcastId: row.id, grant: rowGrant, lineUserId: r.line_user_id })
                  .catch(e => console.error('play grant failed (scheduled):', row.id, r.id, e && e.message));
              }
            } else if (out.result === 'skipped') {
              await query(
                `UPDATE admin_broadcast_recipients SET status = 'skipped', pushed_at = NOW(), error = $2 WHERE id = $1`,
                [r.id, String(out.error || 'skipped').slice(0, 200)]
              );
              skipCount++;
            } else {
              await query(
                `UPDATE admin_broadcast_recipients SET status = 'failed', pushed_at = NOW(), error = $2 WHERE id = $1`,
                [r.id, String(out.error || 'failed').slice(0, 200)]
              );
              failCount++;
            }
          }));
          const rejected = outcomes.find(outcome => outcome.status === 'rejected');
          if (rejected) {
            const restIds = claimed.slice(offset + wave.length).map(r => r.id);
            await query(
              `UPDATE admin_broadcast_recipients SET status = 'pending', error = NULL
                WHERE status = 'sending' AND id = ANY($1::bigint[])`,
              [restIds]
            );
            throw rejected.reason;
          }
        }

        await query(
          `UPDATE admin_broadcasts b
           SET recipient_ok   = (SELECT COUNT(*) FROM admin_broadcast_recipients WHERE broadcast_id = b.id AND status = 'sent'),
               recipient_fail = (SELECT COUNT(*) FROM admin_broadcast_recipients WHERE broadcast_id = b.id AND status = 'failed'),
               recipient_skip = (SELECT COUNT(*) FROM admin_broadcast_recipients WHERE broadcast_id = b.id AND status = 'skipped'),
               updated_at = NOW()
           WHERE b.id = $1`,
          [bId]
        );

        // 如果這個 broadcast 沒剩 pending → 結案
        const remRs = await query(
          `SELECT COUNT(*)::int AS n FROM admin_broadcast_recipients
           WHERE broadcast_id = $1 AND status IN ('pending', 'sending')`,
          [bId]
        );
        const remaining = Number(remRs.rows[0]?.n || 0);
        if (remaining === 0) {
          const experiment = getCampaignExperiment(row);
          const nextAudienceConfig = experiment ? startExperimentObservation(row) : row.audience_config;
          await query(
            `UPDATE admin_broadcasts
                SET status = $2, finished_at = NOW(), audience_config = $3::jsonb, updated_at = NOW()
              WHERE id = $1`,
            [bId, experiment ? 'awaiting_winner' : 'done', JSON.stringify(nextAudienceConfig || {})]
          );
        }

        results.push({ broadcastId: bId, processed: okCount + failCount + skipCount, ok: okCount, fail: failCount, skip: skipCount, remaining });
        if (cutoff) break; // 時間預算用完，剩下的 broadcasts 下一輪處理
      }

      return res.json({ ok: true, startedFromScheduled: startedIds, releasedExperiments, results });
    } catch (err) {
      console.error('run-scheduled error:', err && (err.stack || err.message));
      return res.status(500).json({ ok: false, error: 'run_scheduled_failed', detail: err && err.message });
    }
  });

  // ---------- 6b. history list page ----------
  app.get('/admin/broadcast/history', requireAdmin, async (req, res, next) => {
    try {
      const pageNum = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
      const perPage = 30;
      const offset = (pageNum - 1) * perPage;

      const countRs = await query(`SELECT COUNT(*)::int AS n FROM admin_broadcasts`);
      const total = Number(countRs.rows[0]?.n || 0);
      const totalPages = Math.max(1, Math.ceil(total / perPage));

      const listRs = await query(
        `SELECT b.id, b.created_at, b.status, b.admin_username, b.scheduled_at,
                b.recipient_total, b.recipient_ok, b.recipient_fail, b.recipient_skip,
                b.started_at, b.finished_at, b.channel, b.email_subject,
                b.message_config, b.variant_b_message_config, b.is_ab_test, b.audience_config,
                -- 算「幾個人點過」，跟詳情頁同一套口徑（沒有逐人紀錄的舊資料退回用瀏覽器指紋粗估）
                (SELECT COALESCE(NULLIF(COUNT(DISTINCT line_user_id), 0), COUNT(DISTINCT user_agent))
                   FROM admin_broadcast_clicks WHERE broadcast_id = b.id)::int AS click_count
         FROM admin_broadcasts b
         ORDER BY b.id DESC
         LIMIT $1 OFFSET $2`,
        [perPage, offset]
      );

      // 撈所有未發出的排程（不限 page，獨立區塊顯示）
      const scheduledRs = await query(
        `SELECT b.id, b.created_at, b.scheduled_at, b.admin_username, b.recipient_total,
                b.channel, b.email_subject, b.message_config, b.variant_b_message_config,
                b.is_ab_test, b.audience_config
         FROM admin_broadcasts b
         WHERE b.status = 'scheduled'
        ORDER BY b.scheduled_at ASC NULLS LAST, b.id DESC`
      );

      const runningIds = listRs.rows.filter(row => row.status === 'running').map(row => row.id);
      const progressById = new Map();
      const checkedAt = new Date();
      if (runningIds.length) {
        const progress = await query(
          `SELECT broadcast_id,
                  COUNT(*) FILTER (WHERE status IN ('sent','failed','skipped'))::int AS processed,
                  COUNT(*) FILTER (WHERE status IN ('pending','sending'))::int AS remaining,
                  MAX(pushed_at) FILTER (WHERE status = 'sent') AS last_sent,
                  MAX(pushed_at) FILTER (WHERE status IN ('sent','failed','skipped')) AS last_progress,
                  COUNT(*) FILTER (WHERE status IN ('sent','failed','skipped')
                    AND pushed_at >= $2::timestamptz - interval '15 minutes')::int AS recent
             FROM admin_broadcast_recipients
            WHERE broadcast_id = ANY($1::bigint[])
            GROUP BY broadcast_id`, [runningIds, checkedAt]
        );
        for (const row of progress.rows) progressById.set(String(row.broadcast_id), row);
      }

      const batches = listRs.rows.map((row) => ({
        ...row,
        progress: progressById.get(String(row.id)) || null,
        message_identity: getBroadcastMessageIdentity(row)
      }));
      const scheduled = scheduledRs.rows.map((row) => ({
        ...row,
        message_identity: getBroadcastMessageIdentity(row)
      }));

      return res.render('admin_broadcast_history', {
        title: '群發歷史',
        bodyClass: 'admin-shell broadcast-history-shell',
        user: (req.authUser && req.authUser.un) || '',
        isAdmin: true,
        batches,
        progressCheckedAt: checkedAt,
        scheduled,
        page: pageNum,
        totalPages,
        total
      });
    } catch (err) {
      next(err);
    }
  });

  // ---------- 6c. single broadcast detail ----------
  app.get('/admin/broadcast/:id(\\d+)', requireAdmin, async (req, res, next) => {
    try {
      const broadcastId = Number(req.params.id);
      const b = await loadBroadcast(broadcastId);
      if (!b) return res.status(404).type('text/plain').send('Not found');

      // 收件人狀態統計
      const statusRs = await query(
        `SELECT status, COUNT(*)::int AS n
         FROM admin_broadcast_recipients
         WHERE broadcast_id = $1
         GROUP BY status`,
        [broadcastId]
      );
      const statusCounts = {};
      statusRs.rows.forEach(r => { statusCounts[r.status] = r.n; });

      // 失敗收件人 sample（給「重發」用）
      const failedSampleRs = await query(
        `SELECT m.id, m.line_user_id, m.error, m.pushed_at,
                u.line_display_name, u.username
         FROM admin_broadcast_recipients m
         LEFT JOIN users u ON u.line_user_id = m.line_user_id
         WHERE m.broadcast_id = $1 AND m.status = 'failed'
         ORDER BY m.id ASC
         LIMIT 50`,
        [broadcastId]
      );

      // 完整收件人名單。單一批次已有 5,000 人上限，詳情頁可安全完整呈現，
      // 不再只顯示前 30 筆，避免營運無法對帳。
      const recentSampleRs = await query(
        `SELECT m.id, m.line_user_id, m.status, m.error, m.pushed_at,
                u.line_display_name, u.username
         FROM admin_broadcast_recipients m
         LEFT JOIN users u ON u.line_user_id = m.line_user_id
         WHERE m.broadcast_id = $1
         ORDER BY m.id ASC`,
        [broadcastId]
      );

      // 2026-09-22 起，靜態名單會在 definition 留下「原始匯入名單」快照，
      // 讓批次詳情可以還原誰在建單時被條件排除。舊名單沒有快照時，
      // 頁面仍提供貼上原始名單的即時比對工具。
      let recipientSourceAudit = null;
      const savedListId = Number(b.audience_config && b.audience_config.conditions &&
        b.audience_config.conditions.savedListId);
      if (Number.isInteger(savedListId) && savedListId > 0) {
        const sourceRs = await query(
          `SELECT id, name, definition FROM admin_recipient_lists WHERE id = $1 LIMIT 1`,
          [savedListId]
        );
        const source = sourceRs.rows[0];
        const definition = source && source.definition;
        if (definition && definition.kind === 'static_import' &&
            Array.isArray(definition.sourceLineUserIds)) {
          recipientSourceAudit = {
            listId: source.id,
            listName: source.name,
            lineUserIds: definition.sourceLineUserIds.slice(0, MAX_RECIPIENTS_PER_BROADCAST)
          };
        }
      }

      // click 統計
      const clickStatRs = await query(
        // people = 幾個人點過（算比率要用這個）；clicks = 總次數（只當參考）。
        // 舊資料沒有逐人紀錄時退回用瀏覽器指紋粗估，至少不會超過 100%。
        `SELECT COUNT(*)::int AS clicks,
                COALESCE(NULLIF(COUNT(DISTINCT line_user_id)::int, 0),
                         COUNT(DISTINCT user_agent)::int) AS people,
                COUNT(DISTINCT user_agent)::int AS unique_ua,
                COUNT(line_user_id)::int AS with_identity,
                BOOL_OR(user_agent ILIKE '%line-poker/%') AS preview_contaminated,
                MIN(clicked_at) AS first_click,
                MAX(clicked_at) AS last_click
         FROM admin_broadcast_clicks
         WHERE broadcast_id = $1`,
        [broadcastId]
      );

      // view 統計（hero 圖被 fetch — 開信率 proxy）
      const viewStatRs = await query(
        `SELECT COUNT(*)::int AS views,
                COALESCE(NULLIF(COUNT(DISTINCT line_user_id)::int, 0),
                         COUNT(DISTINCT user_agent)::int) AS people,
                COUNT(line_user_id)::int AS with_identity,
                MIN(viewed_at) AS first_view,
                MAX(viewed_at) AS last_view
         FROM admin_broadcast_views
         WHERE broadcast_id = $1`,
        [broadcastId]
      );

      // A/B 對比統計（舊流程）；Campaign Testing 另計 CTR 與保留名單。
      let abStat = null;
      let abComparison = null;
      const experiment = getCampaignExperiment(b);
      let experimentStat = null;
      if (experiment) {
        const variants = activeVariants(Number(experiment.variantCount));
        const expRs = await query(
          `SELECT r.variant,
                  COUNT(DISTINCT r.id)::int AS sent_total,
                  COUNT(DISTINCT r.id) FILTER (WHERE r.status = 'sent')::int AS sent_ok,
                  COUNT(DISTINCT r.id) FILTER (WHERE r.status = 'failed')::int AS sent_fail,
                  COUNT(DISTINCT c.recipient_id) FILTER (WHERE c.recipient_id IS NOT NULL AND r.status = 'sent')::int AS clickers
           FROM admin_broadcast_recipients r
           LEFT JOIN admin_broadcast_clicks c ON c.broadcast_id = r.broadcast_id AND c.recipient_id = r.id
           WHERE r.broadcast_id = $1 AND r.variant = ANY($2::text[])
           GROUP BY r.variant
           ORDER BY r.variant`,
          [broadcastId, variants]
        );
        const holdoutRs = await query(
          `SELECT COUNT(*)::int AS n FROM admin_broadcast_recipients
           WHERE broadcast_id = $1 AND variant = 'holdout'`,
          [broadcastId]
        );
        const byVariant = new Map(expRs.rows.map((row) => [row.variant, row]));
        const rows = variants.map((variant) => byVariant.get(variant) || {
          variant, sent_total: 0, sent_ok: 0, sent_fail: 0, clickers: 0
        });
        const holdout = Number(holdoutRs.rows[0]?.n || 0);
        experimentStat = {
          config: experiment,
          rows,
          holdout,
          selectedWinner: experiment.winnerVariant || resolveCampaignWinner(rows, variants).winner,
          canRelease: b.status === 'awaiting_winner' && canReleaseExperiment(experiment).ok,
          releasedBroadcastId: experiment.releasedBroadcastId || null
        };
      } else if (b.is_ab_test) {
        const abRs = await query(
          `SELECT
            variant,
            COUNT(*)::int AS sent_total,
            COUNT(*) FILTER (WHERE status = 'sent')::int AS sent_ok,
            COUNT(*) FILTER (WHERE status = 'failed')::int AS sent_fail
           FROM admin_broadcast_recipients
           WHERE broadcast_id = $1
           GROUP BY variant
           ORDER BY variant`,
          [broadcastId]
        );
        const viewByVariant = await query(
          `SELECT variant, COUNT(*)::int AS n FROM admin_broadcast_views
           WHERE broadcast_id = $1 GROUP BY variant`,
          [broadcastId]
        );
        const clickByVariant = await query(
          `SELECT r.variant,
                  COUNT(DISTINCT r.id) FILTER (WHERE c.id IS NOT NULL)::int AS n
           FROM admin_broadcast_recipients r
           LEFT JOIN admin_broadcast_clicks c
             ON c.broadcast_id = r.broadcast_id
            AND (c.recipient_id = r.id OR (c.recipient_id IS NULL AND c.line_user_id = r.line_user_id))
           WHERE r.broadcast_id = $1
           GROUP BY r.variant`,
          [broadcastId]
        );
        const viewMap = {};
        viewByVariant.rows.forEach(r => { viewMap[r.variant || ''] = r.n; });
        const clickMap = {};
        clickByVariant.rows.forEach(r => { clickMap[r.variant || ''] = r.n; });
        abStat = abRs.rows.map(r => ({
          variant: r.variant,
          sent_total: r.sent_total,
          sent_ok: r.sent_ok,
          sent_fail: r.sent_fail,
          views: viewMap[r.variant] || 0,
          clicks: clickMap[r.variant] || 0
        }));
        abComparison = clickStatRs.rows[0]?.preview_contaminated
          ? { winner: null, reason: 'preview_contaminated' }
          : resolveAbCtrWinner(abStat.map((row) => ({
          variant: row.variant,
          sent_ok: row.sent_ok,
          clickers: row.clicks
        })));
      }

      // 最近點擊 sample
      const clickRecentRs = await query(
        `SELECT clicked_at, user_agent
         FROM admin_broadcast_clicks
         WHERE broadcast_id = $1
         ORDER BY id DESC
         LIMIT 10`,
        [broadcastId]
      );

      // 各按鈕點擊：自訂 Flex／多段訊息可能有好幾顆（Carousel 每張卡一顆），
      // 用同一份訊息設定與同一個走訪器列出按鈕，再對上 clicks 的 button_index。
      let buttonStats = [];
      try {
        const variantsToShow = ['a'];
        if (b.is_ab_test || getCampaignExperiment(b)) variantsToShow.push('b');
        if (getCampaignExperiment(b) && getVariantConfig(b, 'c')) variantsToShow.push('c');
        const grouped = await query(
          `SELECT COALESCE(variant, 'a') AS variant, COALESCE(button_index, 0) AS button_index,
                  COUNT(*)::int AS clicks,
                  COUNT(DISTINCT COALESCE(recipient_id::text, id::text))::int AS people
             FROM admin_broadcast_clicks
            WHERE broadcast_id = $1
            GROUP BY 1, 2`,
          [broadcastId]
        );
        const clicksBy = {};
        grouped.rows.forEach(r => { clicksBy[r.variant + ':' + r.button_index] = r; });
        const originForButtons = publicOriginOrEmpty(req);
        variantsToShow.forEach(v => {
          const cfg = getVariantConfig(b, v);
          if (!cfg) return;
          const buttons = listBroadcastButtons(cfg, { heroImageBaseUrl: originForButtons });
          buttons.forEach(btn => {
            const hit = clicksBy[v + ':' + btn.index] || {};
            buttonStats.push({
              variant: v, index: btn.index, label: btn.label || ('按鈕 ' + (btn.index + 1)), uri: btn.uri,
              clicks: Number(hit.clicks || 0), people: Number(hit.people || 0)
            });
          });
        });
      } catch (err) {
        console.error('button stats failed:', err && err.message);
        buttonStats = [];
      }

      const playGrantForDetail = getPlayGrant(b);
      const playGrantSummary = playGrantForDetail
        ? await loadPlayGrantSummary(query, broadcastId, playGrantForDetail).catch(e => {
            console.error('play grant summary failed:', e && e.message);
            return { ...playGrantForDetail, grantedUsers: null, grantedPlays: null, usersPlayed: null, playsUsed: null };
          })
        : null;

      return res.render('admin_broadcast_detail', {
        title: `批次 #${broadcastId}`,
        playGrantSummary,
        buttonStats,
        bodyClass: 'admin-shell broadcast-detail-shell',
        user: (req.authUser && req.authUser.un) || '',
        isAdmin: true,
        broadcast: b,
        statusCounts,
        failedSample: failedSampleRs.rows,
        recentSample: recentSampleRs.rows,
        recipientSourceAudit,
        clickStat: clickStatRs.rows[0] || { clicks: 0, unique_ua: 0 },
        clickRecent: clickRecentRs.rows,
        viewStat: viewStatRs.rows[0] || { views: 0, first_view: null, last_view: null },
        abStat,
        abComparison,
        experimentStat,
        messageSnapshots: buildBroadcastMessageSnapshots(b, { origin: publicOriginOrEmpty(req) })
      });
    } catch (err) {
      next(err);
    }
  });

  // ---------- 6d. resend failed recipients ----------
  app.post('/admin/broadcast/:id(\\d+)/resend-failed', requireAdmin, async (req, res) => {
    if (!lineChannelAccessToken) {
      return safeJsonError(res, 400, 'no_line_channel_access_token');
    }
    const broadcastId = Number(req.params.id);
    try {
      const b = await loadBroadcast(broadcastId);
      if (!b) return safeJsonError(res, 404, 'broadcast_not_found');
      // cancelled 是終態，不可重發復活（否則被取消的收件人遭遺棄、批次語意錯亂）
      if (b.status === 'cancelled') return safeJsonError(res, 400, 'broadcast_cancelled_cannot_resend');

      // 把 failed 改回 pending，並把 broadcast status 改回 running
      const updRs = await query(
        `UPDATE admin_broadcast_recipients
         SET status = 'pending', pushed_at = NULL, error = NULL
         WHERE broadcast_id = $1 AND status = 'failed'
         RETURNING id`,
        [broadcastId]
      );
      const resetCount = updRs.rowCount;
      if (resetCount === 0) return safeJsonError(res, 400, 'no_failed_to_resend');

      // 重設 broadcast 為 running（如果之前是 done/cancelled）+ 扣除失敗計數
      await query(
        `UPDATE admin_broadcasts
         SET status = 'running',
             recipient_fail = GREATEST(0, recipient_fail - $2),
             finished_at = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [broadcastId, resetCount]
      );
      return res.json({ ok: true, resetCount, broadcastId });
    } catch (err) {
      console.error('resend-failed error:', err);
      return safeJsonError(res, 500, 'resend_failed', { detail: err && err.message });
    }
  });

  // Campaign Testing：觀察期後可手動選勝出版，或維持「依 CTR 自動選」。
  // 正式 cron 同樣走 releaseExperimentWinner，因此兩條路共用相同的去重鎖。
  app.post('/admin/broadcast/:id(\\d+)/release-experiment-winner', requireAdmin, async (req, res) => {
    if (!lineChannelAccessToken) return safeJsonError(res, 400, 'no_line_channel_access_token');
    const sourceId = Number(req.params.id);
    const requested = String((req.body && req.body.winner_variant) || 'auto').toLowerCase();
    if (requested !== 'auto' && !isTestVariant(requested)) {
      return safeJsonError(res, 400, 'winner_variant_invalid');
    }
    try {
      const adminUsername = (req.authUser && (req.authUser.un || req.authUser.username)) || 'admin';
      const released = await releaseExperimentWinner(sourceId, { winnerChoice: requested, adminUsername });
      return res.json({ ok: true, sourceBroadcastId: sourceId, ...released });
    } catch (err) {
      console.error('release-experiment-winner error:', err.message);
      return safeJsonError(res, /^experiment_observation|^experiment_manual/.test(err.message) ? 409 : 400, err.message || 'release_experiment_winner_failed');
    }
  });

  // ---------- 6e. A/B：以勝出版重發給「未點擊」的人 ----------
  // 受眾鎖定該批已送達但沒點 CTA 的人；訊息使用「不重複點擊率」確實較高的版本。
  // 平手、雙方皆 0 點擊或送達不足時不建立批次，避免把 A 當成不存在的勝出版。
  // 直接建立一個新的 running broadcast（非 A/B），複用既有 chunk loop 送出。
  app.post('/admin/broadcast/:id(\\d+)/resend-winner-to-nonclickers', requireAdmin, async (req, res) => {
    if (!lineChannelAccessToken) {
      return safeJsonError(res, 400, 'no_line_channel_access_token');
    }
    const sourceId = Number(req.params.id);
    try {
      const b = await loadBroadcast(sourceId);
      if (!b) return safeJsonError(res, 404, 'broadcast_not_found');
      if (!b.is_ab_test) return safeJsonError(res, 400, 'not_ab_test');
      if (getCampaignExperiment(b)) return safeJsonError(res, 400, 'campaign_experiment_uses_reserved_audience');
      // 個人化／勝出版重發目前只支援 LINE 通道（email A/B 重發另議）
      if (b.channel === 'email') return safeJsonError(res, 400, 'email_ab_resend_not_supported');

      const preview = await query(
        `SELECT EXISTS (SELECT 1 FROM admin_broadcast_clicks
          WHERE broadcast_id = $1 AND user_agent ILIKE '%line-poker/%') AS contaminated`, [sourceId]
      );
      if (preview.rows[0]?.contaminated) {
        return safeJsonError(res, 409, 'preview_contaminated', { detail: '此批次含 LINE 連結預覽，不能依點擊率選勝出版。' });
      }

      // 1. 用兩版的「不重複點擊人數 ÷ 成功送達人數」判定勝出版。
      const ctrByVariant = await query(
        `SELECT r.variant,
                COUNT(DISTINCT r.id) FILTER (WHERE r.status = 'sent')::int AS sent_ok,
                COUNT(DISTINCT r.id) FILTER (WHERE c.id IS NOT NULL)::int AS clickers
         FROM admin_broadcast_recipients r
         LEFT JOIN admin_broadcast_clicks c
           ON c.broadcast_id = r.broadcast_id
          AND (c.recipient_id = r.id OR (c.recipient_id IS NULL AND c.line_user_id = r.line_user_id))
         WHERE r.broadcast_id = $1 AND r.variant IN ('a', 'b')
         GROUP BY r.variant`,
        [sourceId]
      );
      const comparison = resolveAbCtrWinner(ctrByVariant.rows);
      if (!comparison.winner) {
        const details = {
          no_clicks: 'A、B 目前都沒有 CTA 點擊，無法判定勝出版。',
          tie: 'A、B 的不重複點擊率相同，無法判定勝出版。',
          insufficient_delivery: 'A、B 至少有一版沒有成功送達資料，無法判定勝出版。'
        };
        return safeJsonError(res, 409, 'winner_not_decided', {
          reason: comparison.reason,
          detail: details[comparison.reason] || '目前無法判定勝出版。'
        });
      }
      const winner = comparison.winner;
      const winnerConfig = winner === 'b' ? b.variant_b_message_config : b.message_config;
      if (!winnerConfig || typeof winnerConfig !== 'object') {
        return safeJsonError(res, 400, 'winner_config_missing');
      }

      // 2. 受眾：該批已送達(sent) 但「沒點 CTA」的人（distinct line_user_id），排除目前已封鎖者
      const audRs = await query(
        `SELECT DISTINCT r.line_user_id, r.user_id
         FROM admin_broadcast_recipients r
         LEFT JOIN users u ON u.line_user_id = r.line_user_id
         WHERE r.broadcast_id = $1 AND r.status = 'sent'
           AND r.line_user_id IS NOT NULL AND BTRIM(r.line_user_id) <> ''
           AND (u.blocked_at IS NULL OR u.id IS NULL)
           AND NOT EXISTS (
             SELECT 1 FROM admin_broadcast_clicks c
             WHERE c.broadcast_id = $1 AND c.line_user_id = r.line_user_id
           )`,
        [sourceId]
      );
      const recipients = audRs.rows;
      if (recipients.length === 0) {
        return safeJsonError(res, 400, 'no_nonclickers', {
          detail: '找不到「已送達但沒點擊」的人。注意：點擊追蹤只記錄在新版（含 per-recipient tracking）批次之後。'
        });
      }
      if (recipients.length > 5000) {
        return safeJsonError(res, 400, 'too_many_recipients', {
          detail: '單一批次上限 5000 人（找到 ' + recipients.length + '）'
        });
      }

      // 3. 驗證勝出版訊息能 build（不帶 recipientId）
      const origin = publicOriginOrEmpty(req);
      const built = buildLineMessages(winnerConfig, { heroImageBaseUrl: origin });
      if (!built.ok) return safeJsonError(res, 400, 'winner_message_invalid:' + built.error);

      const adminUsername =
        (req.authUser && (req.authUser.un || req.authUser.username)) || 'admin';

      // 4. 建立新的 running broadcast（非 A/B）+ 物化收件人
      const client = await pool.connect();
      let newBroadcastId = null;
      try {
        await client.query('BEGIN');
        const insRs = await client.query(
          `INSERT INTO admin_broadcasts
            (status, started_at, admin_username, audience_config, message_config,
             variant_b_message_config, is_ab_test, recipient_total, channel)
           VALUES ('running', NOW(), $1, $2::jsonb, $3::jsonb, NULL, false, $4, 'line')
           RETURNING id`,
          [
            adminUsername,
            JSON.stringify({ resendOf: sourceId, winnerVariant: winner, audience: 'nonclickers' }),
            JSON.stringify(winnerConfig),
            recipients.length
          ]
        );
        newBroadcastId = insRs.rows[0].id;

        const BATCH = 500;
        for (let i = 0; i < recipients.length; i += BATCH) {
          const slice = recipients.slice(i, i + BATCH);
          const values = [];
          const params = [];
          slice.forEach((r, idx) => {
            const base = idx * 4;
            values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`);
            params.push(newBroadcastId, r.user_id || null, r.line_user_id, 'a');
          });
          await client.query(
            `INSERT INTO admin_broadcast_recipients (broadcast_id, user_id, line_user_id, variant)
             VALUES ${values.join(', ')}`,
            params
          );
        }
        await client.query('COMMIT');
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_rb) {}
        client.release();
        console.error('resend-winner tx error:', e.message);
        return safeJsonError(res, 500, 'resend_winner_failed', { detail: e.message });
      }
      client.release();

      return res.json({
        ok: true,
        sourceBroadcastId: sourceId,
        newBroadcastId,
        winnerVariant: winner,
        ctr: comparison.stats,
        total: recipients.length
      });
    } catch (err) {
      console.error('resend-winner error:', err && err.message);
      return safeJsonError(res, 500, 'resend_winner_failed', { detail: err && err.message });
    }
  });

  // ---------- 7. cancel ----------
  app.post('/admin/broadcast/:id/cancel', requireAdmin, async (req, res) => {
    const idStr = String(req.params.id || '').trim();
    if (!isPositiveIntegerString(idStr)) return safeJsonError(res, 400, 'invalid_broadcast_id');
    const broadcastId = Number(idStr);
    try {
      const upd = await query(
        `UPDATE admin_broadcasts
         SET status = 'cancelled', finished_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND status IN ('running', 'scheduled', 'queued', 'awaiting_winner')
         RETURNING id`,
        [broadcastId]
      );
      if (upd.rowCount === 0) {
        return safeJsonError(res, 400, 'not_cancellable');
      }
      await query(
        `UPDATE admin_broadcast_recipients
         SET status = 'cancelled', error = COALESCE(error, 'cancelled_by_admin')
         WHERE broadcast_id = $1 AND status IN ('pending', 'sending', 'waiting_winner')`,
        [broadcastId]
      );
      return res.json({ ok: true });
    } catch (err) {
      console.error('broadcast cancel error:', err.message);
      return safeJsonError(res, 500, 'cancel_failed');
    }
  });

  // ---------- 8. 完整收件人 CSV／原始名單比對 ----------
  app.get('/admin/broadcast/:id(\\d+)/recipients.csv', requireAdmin, async (req, res) => {
    const broadcastId = Number(req.params.id);
    try {
      const broadcast = await loadBroadcast(broadcastId);
      if (!broadcast) return res.status(404).type('text/plain').send('Not found');
      const rows = await query(
        `SELECT r.id, r.line_user_id, r.status, r.pushed_at, r.error,
                COALESCE(u.line_display_name, u.username, '') AS display_name
         FROM admin_broadcast_recipients r
         LEFT JOIN users u ON u.line_user_id = r.line_user_id
         WHERE r.broadcast_id = $1
         ORDER BY r.id ASC`,
        [broadcastId]
      );
      const statusLabel = {
        pending: '等待發送', processing: '發送中', sent: '已送出', failed: '失敗',
        skipped: '跳過', cancelled: '已取消', waiting_winner: '等待勝出版', released: '已交給勝出版'
      };
      const lines = [
        ['recipient_id', '顯示名稱', 'LINE User ID', '狀態', '送出時間（台北）', '錯誤訊息'],
        ...rows.rows.map((row) => [
          row.id,
          row.display_name,
          row.line_user_id,
          statusLabel[row.status] || row.status,
          tpeCsvTimestamp(row.pushed_at),
          row.error
        ])
      ];
      const filename = `broadcast-${broadcastId}-recipients.csv`;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      return res.send('\ufeff' + lines.map((line) => line.map(csvCell).join(',')).join('\r\n'));
    } catch (err) {
      console.error('broadcast recipients csv error:', err && err.message);
      return res.status(500).type('text/plain').send('export_failed');
    }
  });

  app.post('/admin/broadcast/:id(\\d+)/compare-recipients', requireAdmin, async (req, res) => {
    const broadcastId = Number(req.params.id);
    try {
      const parsed = parseExplicitLineUserIds(req.body && req.body.lineUserIds);
      if (parsed.values.length === 0) {
        return safeJsonError(res, 400, 'no_valid_line_user_ids', {
          detail: '請貼上至少一個有效的 LINE User ID（U 開頭加 32 碼）'
        });
      }
      if (parsed.values.length > MAX_RECIPIENTS_PER_BROADCAST) {
        return safeJsonError(res, 400, 'too_many_recipients', {
          detail: `一次最多比對 ${MAX_RECIPIENTS_PER_BROADCAST} 位`
        });
      }
      const exists = await query('SELECT id FROM admin_broadcasts WHERE id = $1 LIMIT 1', [broadcastId]);
      if (exists.rowCount === 0) return safeJsonError(res, 404, 'broadcast_not_found');

      const compared = await query(
        `WITH input AS (
           SELECT line_user_id, ord
           FROM UNNEST($2::text[]) WITH ORDINALITY AS item(line_user_id, ord)
         )
         SELECT input.line_user_id,
                recipient.id AS recipient_id,
                recipient.status,
                recipient.pushed_at,
                recipient.error,
                COALESCE(person.line_display_name, person.username, '') AS display_name,
                CASE
                  WHEN recipient.id IS NOT NULL THEN '已進入批次'
                  WHEN person.id IS NULL THEN 'CRM 找不到這位用戶，建立名單時未符合「目前仍是好友」'
                  WHEN person.blocked_at IS NOT NULL THEN '已封鎖官方帳號'
                  WHEN person.archived_at IS NOT NULL THEN '好友資料已失效或封存'
                  ELSE '建立名單時未符合篩選條件'
                END AS comparison_reason
         FROM input
         LEFT JOIN LATERAL (
           SELECT r.id, r.status, r.pushed_at, r.error
           FROM admin_broadcast_recipients r
           WHERE r.broadcast_id = $1
             AND LOWER(r.line_user_id) = LOWER(input.line_user_id)
           ORDER BY r.id ASC LIMIT 1
         ) recipient ON TRUE
         LEFT JOIN LATERAL (
           SELECT u.id, u.line_display_name, u.username, u.blocked_at, u.archived_at
           FROM users u
           WHERE LOWER(u.line_user_id) = LOWER(input.line_user_id)
           ORDER BY u.id ASC LIMIT 1
         ) person ON TRUE
         ORDER BY input.ord ASC`,
        [broadcastId, parsed.values]
      );
      const included = compared.rows.filter((row) => row.recipient_id != null).length;
      return res.json({
        ok: true,
        inputTotal: parsed.values.length,
        included,
        missing: parsed.values.length - included,
        invalid: parsed.invalid,
        duplicates: parsed.duplicates,
        rows: compared.rows
      });
    } catch (err) {
      console.error('compare broadcast recipients error:', err && err.message);
      return safeJsonError(res, 500, 'compare_failed', { detail: err && err.message });
    }
  });

  // ---------- 9. 匯出收件人成名單庫（5 種 filter）----------
  app.post('/admin/broadcast/:id(\\d+)/export-recipients-to-list', requireAdmin, async (req, res) => {
    try {
      const broadcastId = Number(req.params.id);
      const body = req.body || {};
      const name = String(body.name || '').trim().slice(0, 200);
      const description = String(body.description || '').trim().slice(0, 500);
      const filter = String(body.filter || 'all').trim();
      if (!name) return safeJsonError(res, 400, 'name_required');
      const ALLOWED = ['all', 'sent', 'failed', 'clicked', 'viewed', 'not_clicked', 'not_viewed'];
      if (!ALLOWED.includes(filter)) {
        return safeJsonError(res, 400, 'invalid_filter', { detail: '必須是 ' + ALLOWED.join(' / ') });
      }
      let sql;
      if (filter === 'all') {
        sql = `SELECT DISTINCT line_user_id FROM admin_broadcast_recipients
               WHERE broadcast_id = $1 AND line_user_id IS NOT NULL`;
      } else if (filter === 'sent') {
        sql = `SELECT DISTINCT line_user_id FROM admin_broadcast_recipients
               WHERE broadcast_id = $1 AND status = 'sent' AND line_user_id IS NOT NULL`;
      } else if (filter === 'failed') {
        sql = `SELECT DISTINCT line_user_id FROM admin_broadcast_recipients
               WHERE broadcast_id = $1 AND status = 'failed' AND line_user_id IS NOT NULL`;
      } else if (filter === 'clicked') {
        sql = `SELECT DISTINCT line_user_id FROM admin_broadcast_clicks
               WHERE broadcast_id = $1 AND line_user_id IS NOT NULL`;
      } else if (filter === 'viewed') {
        sql = `SELECT DISTINCT line_user_id FROM admin_broadcast_views
               WHERE broadcast_id = $1 AND line_user_id IS NOT NULL`;
      } else if (filter === 'not_clicked') {
        // 已送達但沒點擊 → 重發給沒點擊的人
        sql = `SELECT DISTINCT r.line_user_id FROM admin_broadcast_recipients r
               WHERE r.broadcast_id = $1 AND r.status = 'sent' AND r.line_user_id IS NOT NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM admin_broadcast_clicks c
                   WHERE c.broadcast_id = $1 AND c.line_user_id = r.line_user_id
                 )`;
      } else {
        // not_viewed：已送達但沒開封
        sql = `SELECT DISTINCT r.line_user_id FROM admin_broadcast_recipients r
               WHERE r.broadcast_id = $1 AND r.status = 'sent' AND r.line_user_id IS NOT NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM admin_broadcast_views v
                   WHERE v.broadcast_id = $1 AND v.line_user_id = r.line_user_id
                 )`;
      }
      // 【擋下整批重發】「沒點擊／沒開信」是拿全部收件人扣掉有紀錄的人。
      // 如果這個批次根本沒有逐人追蹤資料（舊批次、或用自訂 Flex 發的），
      // 扣不掉任何人 → 算出來就是「全部人」，按下去等於對已經看過的人再轟一次
      // （LINE 推播逐則計費，還會被封鎖）。所以先確認真的有追蹤資料才給做。
      if (filter === 'not_clicked' || filter === 'not_viewed') {
        const table = filter === 'not_clicked' ? 'admin_broadcast_clicks' : 'admin_broadcast_views';
        const { rows: tr } = await query(
          `SELECT COUNT(*)::int AS n FROM ${table}
            WHERE broadcast_id = $1 AND line_user_id IS NOT NULL`, [broadcastId]);
        if (!tr[0] || tr[0].n === 0) {
          return safeJsonError(res, 400, 'no_tracking_data', {
            detail: '這個批次沒有記錄到「誰」點過或看過，所以算不出誰沒點——照做會把整批人再發一次。' +
                    '想重發請改用名單庫挑人，或下次發送時用範本模式（自訂 Flex 訊息不會記錄逐人點擊）。'
          });
        }
      }
      const { rows } = await query(sql, [broadcastId]);
      const uids = rows.map(r => r.line_user_id).filter(Boolean);
      if (uids.length === 0) {
        return safeJsonError(res, 400, 'no_matching_recipients', {
          detail: filter === 'clicked' || filter === 'viewed'
            ? '找不到符合條件的人。注意：點擊/開信追蹤只記錄在新版（含 recipient_id）的推播之後，舊批次沒有 line_user_id 對應。'
            : '找不到符合條件的人'
        });
      }
      if (uids.length > 5000) {
        return safeJsonError(res, 400, 'too_many_recipients', {
          detail: '單一名單上限 5000 人（找到 ' + uids.length + '）'
        });
      }
      const createdBy = (req.authUser && (req.authUser.un || req.authUser.username)) || 'admin';
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const insListRs = await client.query(
          `INSERT INTO admin_recipient_lists (name, description, total, created_by)
           VALUES ($1, $2, $3, $4)
           RETURNING id, name, total, created_at`,
          [name, description || null, uids.length, createdBy]
        );
        const listId = insListRs.rows[0].id;
        const BATCH = 500;
        for (let i = 0; i < uids.length; i += BATCH) {
          const slice = uids.slice(i, i + BATCH);
          const values = [];
          const params = [];
          slice.forEach((uid, idx) => {
            const base = idx * 2;
            values.push(`($${base + 1}, $${base + 2})`);
            params.push(listId, uid);
          });
          await client.query(
            `INSERT INTO admin_recipient_list_members (list_id, line_user_id)
             VALUES ${values.join(', ')}
             ON CONFLICT (list_id, line_user_id) DO NOTHING`,
            params
          );
        }
        // 更新 total（在有 dedupe 後可能略低）
        await client.query(
          `UPDATE admin_recipient_lists
           SET total = (SELECT COUNT(*) FROM admin_recipient_list_members WHERE list_id = $1)
           WHERE id = $1`,
          [listId]
        );
        await client.query('COMMIT');
        res.json({ ok: true, list: insListRs.rows[0], total: uids.length });
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch (_e) {}
        throw e;
      } finally {
        client.release();
      }
    } catch (err) {
      console.error('export recipients error:', err && err.message);
      return safeJsonError(res, 500, 'export_failed', { detail: err && err.message });
    }
  });

  // ============================================================
  // Email 專屬：open tracking pixel / unsubscribe / Brevo webhook
  // ============================================================

  /**
   * 1x1 透明 GIF 開信追蹤 pixel
   * URL: /v/b/:bid/:rid/pixel.gif?v=a
   * （Brevo 自帶開信追蹤，這個是雙保險，也方便自家報表）
   */
  // 自訂 Flex／多段訊息的 LINE 卡片也用這顆（每張 bubble 底部 1px 追蹤圖），
  // 所以這不再是 Email 專屬；variant 也要吃 c（Campaign Testing 三版）。
  // LINE Flex 的 image 只吃 JPEG／PNG，所以卡片用 pixel.png；Email 維持 pixel.gif。
  app.get('/v/b/:bid(\\d+)/:rid(\\d+)/pixel.:ext(gif|png)', async (req, res) => {
    const bid = Number(req.params.bid);
    const rid = Number(req.params.rid);
    const asPng = req.params.ext === 'png';
    const variant = isTestVariant(req.query.v) ? req.query.v : null;
    try {
      const rcp = await query(
        `SELECT email, line_user_id FROM admin_broadcast_recipients
         WHERE id = $1 AND broadcast_id = $2`,
        [rid, bid]
      );
      const emailVal = rcp.rows[0]?.email || null;
      const luid = rcp.rows[0]?.line_user_id || null;
      // 寫 view log（去重在 SQL：以 recipient_id 為 key，每筆 broadcast 最多一筆 open）
      await query(
        `INSERT INTO admin_broadcast_views (broadcast_id, recipient_id, line_user_id, email, user_agent, variant)
         VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT DO NOTHING`,
        [bid, rid, luid, emailVal, (req.get('user-agent') || '').slice(0, 500), variant]
      );
      // 更新 recipient.opened_at（保留最早開信時間）
      await query(
        `UPDATE admin_broadcast_recipients
         SET opened_at = COALESCE(opened_at, NOW())
         WHERE id = $1`,
        [rid]
      );
    } catch (err) {
      console.error('pixel track failed:', err.message);
    }
    // 一律回 1x1 透明圖：GIF（GIF89a）給 Email，PNG 給 LINE Flex
    const pixel = asPng
      ? Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
      : Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');
    res.setHeader('Content-Type', asPng ? 'image/png' : 'image/gif');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Content-Length', String(pixel.length));
    return res.status(200).end(pixel);
  });

  /**
   * 退訂頁面 (GET) + 確認退訂 (POST)
   * URL: /email/unsubscribe?bid=1&rid=2
   */
  app.get('/email/unsubscribe', async (req, res) => {
    const bid = Number(req.query.bid);
    const rid = Number(req.query.rid);
    let email = '';
    if (Number.isFinite(bid) && Number.isFinite(rid)) {
      try {
        const rs = await query(
          `SELECT email FROM admin_broadcast_recipients WHERE id = $1 AND broadcast_id = $2`,
          [rid, bid]
        );
        email = rs.rows[0]?.email || '';
      } catch (_) { /* ignore */ }
    }
    // 簡單 HTML 確認頁
    res.type('text/html').send(`<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><title>取消訂閱</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:-apple-system,BlinkMacSystemFont,'PingFang TC',sans-serif;margin:0;padding:40px 20px;background:#F9FAFB;color:#1F2937}
.card{max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px;box-shadow:0 1px 3px rgba(0,0,0,.04)}
h1{font-size:22px;margin:0 0 16px}p{line-height:1.7;color:#4B5563}
input[type=email]{width:100%;padding:12px;border:1px solid #E5E7EB;border-radius:8px;font-size:14px;box-sizing:border-box}
button{width:100%;margin-top:16px;padding:14px;background:#FCC726;color:#1F2937;border:0;border-radius:10px;font-size:15px;font-weight:700;cursor:pointer}
.muted{font-size:12px;color:#9CA3AF;margin-top:24px;text-align:center}</style></head>
<body><div class="card">
<h1>取消訂閱 OpenRice 推播</h1>
<p>確認後將不再收到 OpenRice 的推廣 Email。</p>
<form method="POST" action="/email/unsubscribe">
<input type="hidden" name="bid" value="${Number.isFinite(bid) ? bid : ''}">
<input type="hidden" name="rid" value="${Number.isFinite(rid) ? rid : ''}">
<input type="email" name="email" placeholder="你的 email" required value="${email.replace(/[<>"']/g, '')}">
<button type="submit">確認取消訂閱</button>
</form>
<p class="muted">© OpenRice 開飯喇 · 台灣</p>
</div></body></html>`);
  });

  app.post('/email/unsubscribe', async (req, res) => {
    const body = req.body || {};
    const email = String(body.email || '').trim().toLowerCase();
    const bid = Number(body.bid);
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).type('text/plain').send('Invalid email');
    }
    try {
      await query(
        `INSERT INTO admin_email_unsubscribes (email, broadcast_id, reason)
         VALUES ($1, $2, 'user_request')
         ON CONFLICT (email) DO UPDATE SET broadcast_id = EXCLUDED.broadcast_id`,
        [email, Number.isFinite(bid) ? bid : null]
      );
      // 標記同 email 的 recipients
      await query(
        `UPDATE admin_broadcast_recipients
         SET unsubscribed_at = COALESCE(unsubscribed_at, NOW())
         WHERE LOWER(email) = $1`,
        [email]
      );
    } catch (err) {
      console.error('unsubscribe failed:', err.message);
    }
    res.type('text/html').send(`<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><title>已取消訂閱</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,'PingFang TC',sans-serif;margin:0;padding:40px 20px;background:#F9FAFB;color:#1F2937;text-align:center}
.card{max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:48px 32px;box-shadow:0 1px 3px rgba(0,0,0,.04)}</style></head>
<body><div class="card">
<h2 style="margin:0 0 12px">已取消訂閱</h2>
<p style="color:#4B5563">${escapeHtml(email)} 將不再收到 OpenRice 的推廣 Email。</p>
</div></body></html>`);
  });

  /**
   * Brevo Webhook：接收 delivered / opened / click / bounce / unsubscribe 等事件
   * URL: /webhooks/brevo
   * 設定處：Brevo Settings → Webhooks
   *
   * 安全：可選 BREVO_WEBHOOK_SECRET 驗證（在 URL 帶 ?s=xxx 或 header）
   */
  app.post('/webhooks/brevo', async (req, res) => {
    const secret = process.env.BREVO_WEBHOOK_SECRET || '';
    let verified = false;
    if (secret) {
      const provided = req.query.s || req.get('x-brevo-secret') || '';
      if (String(provided) !== secret) {
        return res.status(403).json({ ok: false, error: 'forbidden' });
      }
      verified = true;
    }
    // 沒設 secret 時這個端點是公開的：任何人可以偽造事件。
    // 追蹤類（開信/點擊/送達）照收——偽造傷害小；
    // 但「退訂/檢舉」會讓該 email 永遠收不到信，未驗證一律不處理。

    // Brevo 通常一次一個 event（也有 batch settings）—兩種都支援
    const events = Array.isArray(req.body) ? req.body : [req.body];
    const processed = [];
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      try {
        const evType = String(ev.event || '').toLowerCase();
        const email = String(ev.email || '').trim().toLowerCase();
        const messageId = String(ev['message-id'] || ev.messageId || '').trim();

        // 解析 customMetadata（從 X-Mailin-custom header）
        let metadata = null;
        const customRaw = ev['X-Mailin-custom'] || ev['x-mailin-custom'] || null;
        if (customRaw) {
          try { metadata = typeof customRaw === 'string' ? JSON.parse(customRaw) : customRaw; }
          catch (_) { metadata = null; }
        }
        const broadcastId = metadata && Number.isFinite(Number(metadata.broadcast_id)) ? Number(metadata.broadcast_id) : null;
        const recipientId = metadata && Number.isFinite(Number(metadata.recipient_id)) ? Number(metadata.recipient_id) : null;
        const variant = metadata && (metadata.variant === 'a' || metadata.variant === 'b') ? metadata.variant : null;

        // 處理事件
        if (evType === 'delivered' || evType === 'request') {
          if (recipientId) {
            await query(
              `UPDATE admin_broadcast_recipients
               SET status = CASE WHEN status IN ('sent','pending','sending') THEN 'sent' ELSE status END,
                   provider_message_id = COALESCE(provider_message_id, $2),
                   delivered_at = COALESCE(delivered_at, NOW())
               WHERE id = $1`,
              [recipientId, messageId || null]
            );
          }
        // 服務商會同時送 opened 與 unique_opened 兩種通知，只認後者，
        // 不然同一次開信會被記兩筆（唯一鍵擋得住，但少跑一次是一次）
        } else if (evType === 'unique_opened') {
          if (broadcastId && recipientId) {
            await query(
              `INSERT INTO admin_broadcast_views (broadcast_id, recipient_id, email, variant, user_agent)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT DO NOTHING`,
              [broadcastId, recipientId, email || null, variant, 'brevo-webhook']
            );
            await query(
              `UPDATE admin_broadcast_recipients SET opened_at = COALESCE(opened_at, NOW()) WHERE id = $1`,
              [recipientId]
            );
          }
        } else if (evType === 'click') {
          const link = String(ev.link || ev.url || '').slice(0, 1000);
          if (broadcastId && recipientId) {
            await query(
              `INSERT INTO admin_broadcast_clicks (broadcast_id, recipient_id, email, target_url, variant, user_agent)
               VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT DO NOTHING`,
              [broadcastId, recipientId, email || null, link, variant, 'brevo-webhook']
            );
            await query(
              `UPDATE admin_broadcast_recipients SET first_clicked_at = COALESCE(first_clicked_at, NOW()) WHERE id = $1`,
              [recipientId]
            );
          }
        } else if (evType === 'hard_bounce' || evType === 'soft_bounce' || evType === 'bounce' || evType === 'blocked' || evType === 'invalid_email' || evType === 'deferred') {
          if (recipientId) {
            await query(
              `UPDATE admin_broadcast_recipients
               SET status = CASE WHEN $2 IN ('hard_bounce','blocked','invalid_email') THEN 'failed' ELSE status END,
                   bounced_at = COALESCE(bounced_at, NOW()),
                   error = LEFT($3, 200)
               WHERE id = $1`,
              [recipientId, evType, `${evType}:${ev.reason || ''}`]
            );
          }
        } else if (evType === 'unsubscribed' || evType === 'unsubscribe' || evType === 'spam' || evType === 'complaint') {
          if (!verified) {
            console.error('brevo webhook: unverified unsubscribe ignored (set BREVO_WEBHOOK_SECRET and add ?s= to the webhook URL)');
            processed.push({ event: evType, ok: false, ignored: 'unverified' });
            continue;
          }
          if (email) {
            await query(
              `INSERT INTO admin_email_unsubscribes (email, broadcast_id, reason)
               VALUES ($1, $2, $3)
               ON CONFLICT (email) DO UPDATE SET broadcast_id = EXCLUDED.broadcast_id, reason = EXCLUDED.reason`,
              [email, broadcastId, evType]
            );
            await query(
              `UPDATE admin_broadcast_recipients
               SET unsubscribed_at = COALESCE(unsubscribed_at, NOW())
               WHERE LOWER(email) = $1`,
              [email]
            );
          }
        }
        processed.push({ event: evType, recipientId, ok: true });
      } catch (err) {
        console.error('brevo webhook handle err:', err.message);
        processed.push({ ok: false, error: err.message });
      }
    }
    return res.json({ ok: true, processed: processed.length });
  });

  /**
   * 電子豹 SureNotify webhook：/webhooks/surenotify（設定處：SureNotify POST /v1/webhooks 註冊此 URL）
   * 事件：delivery / open / click / bounce / complaint。payload.mail.variables 帶回送信時放的
   * broadcast_id / recipient_id / variant（用來關聯）。簽章 x-surenotify-signature = HmacSHA256(id+eventType, apiKey)。
   * 驗章為 best-effort（對不上仍處理、只 log；設 SURENOTIFY_WEBHOOK_STRICT=1 才硬擋），因為事件只寫追蹤資料、不做敏感操作。
   */
  app.post('/webhooks/surenotify', async (req, res) => {
    const crypto = require('crypto');
    const apiKey = process.env.SURENOTIFY_API_KEY || '';
    const strict = process.env.SURENOTIFY_WEBHOOK_STRICT === '1';
    const events = Array.isArray(req.body) ? req.body : [req.body];
    const processed = [];
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      try {
        const evType = String(ev.event || '').toLowerCase();
        const mail = (ev.mail && typeof ev.mail === 'object') ? ev.mail : {};
        const messageId = String(mail.id || '').trim();
        // 從 "名稱 <email>" 或純 email 取出 email
        const toRaw = String(mail.to || '');
        const emailMatch = toRaw.match(/<([^>]+)>/);
        const email = String(emailMatch ? emailMatch[1] : toRaw).trim().toLowerCase();

        // 驗章（best-effort）：HmacSHA256(id + eventType, apiKey)，eventType 可能是字串或代碼，兩者都試
        let sigVerified = false;
        if (apiKey) {
          const sig = String(req.get('x-surenotify-signature') || '');
          if (sig) {
            const typeCodeMap = { delivery: '3', open: '4', click: '5', bounce: '6', complaint: '7' };
            const candidates = [evType, typeCodeMap[evType] || ''].filter(Boolean);
            const ok = candidates.some(function (t) {
              try {
                const h = crypto.createHmac('sha256', apiKey).update(messageId + t).digest('hex');
                const h2 = crypto.createHmac('sha256', apiKey).update(messageId + t).digest('base64');
                return sig === h || sig === h2;
              } catch (_) { return false; }
            });
            sigVerified = ok;
            if (!ok) {
              console.warn('surenotify webhook signature mismatch', { id: messageId, evType });
              if (strict) { processed.push({ ok: false, error: 'bad_signature' }); continue; }
            }
          } else if (strict) {
            processed.push({ ok: false, error: 'missing_signature' }); continue;
          }
        }

        const vars = (mail.variables && typeof mail.variables === 'object') ? mail.variables : {};
        const broadcastId = Number.isFinite(Number(vars.broadcast_id)) ? Number(vars.broadcast_id) : null;
        const recipientId = Number.isFinite(Number(vars.recipient_id)) ? Number(vars.recipient_id) : null;
        const variant = (vars.variant === 'a' || vars.variant === 'b') ? vars.variant : null;

        if (evType === 'delivery') {
          if (recipientId) {
            await query(
              `UPDATE admin_broadcast_recipients
               SET status = CASE WHEN status IN ('sent','pending','sending') THEN 'sent' ELSE status END,
                   provider_message_id = COALESCE(provider_message_id, $2),
                   delivered_at = COALESCE(delivered_at, NOW())
               WHERE id = $1`,
              [recipientId, messageId || null]
            );
          }
        } else if (evType === 'open') {
          if (broadcastId && recipientId) {
            await query(
              `INSERT INTO admin_broadcast_views (broadcast_id, recipient_id, email, variant, user_agent)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT DO NOTHING`,
              [broadcastId, recipientId, email || null, variant, 'surenotify-webhook']
            );
            await query(`UPDATE admin_broadcast_recipients SET opened_at = COALESCE(opened_at, NOW()) WHERE id = $1`, [recipientId]);
          }
        } else if (evType === 'click') {
          const link = String((ev.click && ev.click.link_url) || '').slice(0, 1000);
          if (broadcastId && recipientId) {
            await query(
              `INSERT INTO admin_broadcast_clicks (broadcast_id, recipient_id, email, target_url, variant, user_agent)
               VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT DO NOTHING`,
              [broadcastId, recipientId, email || null, link, variant, 'surenotify-webhook']
            );
            await query(`UPDATE admin_broadcast_recipients SET first_clicked_at = COALESCE(first_clicked_at, NOW()) WHERE id = $1`, [recipientId]);
          }
        } else if (evType === 'bounce') {
          if (recipientId) {
            const reason = (ev.bounce && ev.bounce.reason) || '';
            await query(
              `UPDATE admin_broadcast_recipients
               SET status = 'failed', bounced_at = COALESCE(bounced_at, NOW()), error = LEFT($2, 200)
               WHERE id = $1`,
              [recipientId, 'bounce:' + reason]
            );
          }
        } else if (evType === 'complaint') {
          // 退訂類寫入會讓該 email 永遠收不到信，簽章沒驗過就不處理（追蹤類照收）
          if (!sigVerified) {
            console.error('surenotify webhook: unverified complaint ignored', { id: messageId });
            processed.push({ event: evType, ok: false, ignored: 'unverified' });
            continue;
          }
          if (email) {
            await query(
              `INSERT INTO admin_email_unsubscribes (email, broadcast_id, reason)
               VALUES ($1, $2, $3)
               ON CONFLICT (email) DO UPDATE SET broadcast_id = EXCLUDED.broadcast_id, reason = EXCLUDED.reason`,
              [email, broadcastId, 'complaint']
            );
            await query(`UPDATE admin_broadcast_recipients SET unsubscribed_at = COALESCE(unsubscribed_at, NOW()) WHERE LOWER(email) = $1`, [email]);
          }
        }
        processed.push({ event: evType, recipientId, ok: true });
      } catch (err) {
        console.error('surenotify webhook handle err:', err.message);
        processed.push({ ok: false, error: err.message });
      }
    }
    return res.json({ ok: true, processed: processed.length });
  });
}

module.exports = { registerAdminBroadcastRoutes };
