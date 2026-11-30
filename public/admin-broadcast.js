/* eslint-disable no-var */
(function () {
  'use strict';

  // ------------------------------------------------------------------
  // 0. init data + DOM refs
  // ------------------------------------------------------------------
  var initEl = document.getElementById('broadcast-init-data');
  var INIT = {};
  try {
    INIT = initEl ? JSON.parse(initEl.textContent || '{}') : {};
  } catch (e) {
    INIT = {};
  }
  var CHUNK_SIZE = Number(INIT.chunkSize) > 0 ? Number(INIT.chunkSize) : 50;

  var $ = function (id) { return document.getElementById(id); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  // form state
  var state = {
    mode: 'template',
    sequenceConfig: null,
    suppressAdvancedToggle: false,
    heroMediaId: null,
    heroUrl: null,
    bHeroMediaId: null,
    bHeroUrl: null,
    cHeroMediaId: null,
    cHeroUrl: null,
    audienceSource: 'conditions',  // 'conditions' | 'saved_list' | 'upload'（直接貼 LINE ID）
    audiencePreviewedTotal: null,
    audienceEligibleTotal: null,
    messagePreviewed: false,
    currentBroadcastId: null,
    sending: false,
    sendMode: 'immediate',  // 'immediate' | 'scheduled'
    abTestEnabled: false,
    campaignTestEnabled: false,
    campaignVariantCount: 2,
    themeColor: null        // 主題底色：目前被當作「深色主題」的 backgroundColor 值
  };

  // ------------------------------------------------------------------
  // 0b. 個人化變數提示：在標題 / 副標題欄位旁加「插入 {暱稱}」鈕
  //     送出時系統會自動把 {暱稱} 換成每位收件人的 LINE 名稱（沒名稱時用「饕客」）。
  // ------------------------------------------------------------------
  function insertTokenAtCursor(input, token) {
    if (!input) return;
    var start = input.selectionStart;
    var end = input.selectionEnd;
    if (typeof start === 'number' && typeof end === 'number') {
      input.value = input.value.slice(0, start) + token + input.value.slice(end);
      var pos = start + token.length;
      input.setSelectionRange(pos, pos);
    } else {
      input.value = input.value + token;
    }
    input.focus();
    // 觸發既有的 input 監聽（草稿儲存 + 即時預覽）
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function addPersonalizationHint(inputId, withButton) {
    var input = $(inputId);
    if (!input || input.dataset.personalizeHinted === '1') return;
    input.dataset.personalizeHinted = '1';
    var hint = document.createElement('div');
    hint.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px;font-size:12px;color:#6B6B70;';
    if (withButton) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '插入 {暱稱}';
      btn.style.cssText = 'padding:3px 10px;border:1px solid #FCC726;background:#FFFBEB;color:#1f2937;border-radius:6px;font-size:12px;cursor:pointer;font-family:inherit;';
      btn.addEventListener('click', function () { insertTokenAtCursor(input, '{暱稱}'); });
      hint.appendChild(btn);
    }
    var txt = document.createElement('span');
    txt.textContent = '可用 {暱稱}，送出時自動換成每個人的名稱（沒名稱用「饕客」），預覽顯示「饕客」。';
    hint.appendChild(txt);
    if (input.parentNode) input.parentNode.insertBefore(hint, input.nextSibling);
  }

  // 標題、副標題加按鈕；其他文字欄只加文字提示（避免畫面太擠）
  addPersonalizationHint('tpl-title', true);
  addPersonalizationHint('tpl-subtitle', true);
  addPersonalizationHint('b-tpl-title', true);
  addPersonalizationHint('b-tpl-subtitle', true);
  addPersonalizationHint('c-tpl-title', true);
  addPersonalizationHint('c-tpl-subtitle', true);

  // ------------------------------------------------------------------
  // 1. tabs
  // ------------------------------------------------------------------
  // 模式切換：details 展開 = flex_json mode；折疊 = template mode
  var advancedJsonBlock = document.getElementById('advanced-json-block');
  if (advancedJsonBlock) {
    advancedJsonBlock.addEventListener('toggle', function () {
      if (state.suppressAdvancedToggle) return;
      var open = advancedJsonBlock.open;
      var modeWarning = $('campaign-mode-warning');
      if (modeWarning) modeWarning.hidden = true;
      state.mode = open ? 'flex_json' : 'template';
      // 黃色模板區跟 JSON 區互斥（一次只顯示一種）
      $('pane-template').hidden = open;
      $('pane-b-template').hidden = open;
      $('pane-b-flex-json').hidden = !open;
      if ($('pane-c-template')) $('pane-c-template').hidden = open;
      if ($('pane-c-flex-json')) $('pane-c-flex-json').hidden = !open;
      syncSeqVariantPanes();
      state.messagePreviewed = false;
      updateSendButton();
      saveDraft();
      renderColorPalette();
      schedulePreview();
    });
  }

  // A/B test toggle
  $('ab-test-enable').addEventListener('change', function () {
    state.abTestEnabled = $('ab-test-enable').checked;
    $('variant-b-pane').hidden = !state.abTestEnabled;
    $('test-campaign-variant-wrap').hidden = !state.abTestEnabled && !state.campaignTestEnabled;
    $('variant-a-label').hidden = !state.abTestEnabled;
    if (state.abTestEnabled) seedBlankExperimentVariants(collectMessageConfig());
    syncSeqVariantPanes();
    state.messagePreviewed = false;
    updateSendButton();
    saveDraft();
    schedulePreview();
  });

  function updateCampaignTestUI() {
    var enabled = $('campaign-test-enable').checked;
    var modeWarning = $('campaign-mode-warning');
    if (modeWarning) {
      modeWarning.hidden = true;
      modeWarning.textContent = '';
    }
    state.campaignTestEnabled = enabled;
    state.campaignVariantCount = Number($('campaign-variant-count').value) === 3 ? 3 : 2;
    if (enabled && !$('ab-test-enable').checked) {
      $('ab-test-enable').checked = true;
      $('ab-test-enable').dispatchEvent(new Event('change'));
    }
    $('campaign-test-pane').hidden = !enabled;
    $('variant-c-pane').hidden = !enabled || state.campaignVariantCount !== 3;
    $('campaign-weight-c-wrap').hidden = state.campaignVariantCount !== 3;
    $('test-campaign-variant-wrap').hidden = !enabled && !state.abTestEnabled;
    var cOption = $('test-campaign-variant').querySelector('option[value="c"]');
    if (cOption) cOption.hidden = state.campaignVariantCount !== 3;
    if (state.campaignVariantCount !== 3 && $('test-campaign-variant').value === 'c') $('test-campaign-variant').value = 'a';
    if (state.campaignVariantCount === 2) $('campaign-weight-c').value = 0;
    if (enabled) seedBlankExperimentVariants(collectMessageConfig());
    syncSeqVariantPanes();
    $('variant-a-label').innerHTML = enabled
      ? '<strong>版本 A</strong>（依 Campaign Testing 比例送出）'
      : '<strong>版本 A</strong>（50% 收件人）';
    updateCampaignAllocationHint();
    state.messagePreviewed = false;
    updateSendButton();
    saveDraft();
    schedulePreview();
  }

  function updateCampaignAllocationHint() {
    var a = Number($('campaign-weight-a').value || 0);
    var b = Number($('campaign-weight-b').value || 0);
    var c = Number($('campaign-weight-c').value || 0);
    var h = Number($('campaign-weight-holdout').value || 0);
    var total = a + b + c + h;
    $('campaign-allocation-hint').textContent = '目前合計 ' + total + '%（' + (total === 100 ? '可送出' : '須調整為 100%') + '）';
    var n=Number(state.audiencePreviewedTotal);
    if(total===100 && n>=(state.campaignVariantCount===3?4:3)){
      var groups=[{name:'A',weight:a},{name:'B',weight:b}];if(state.campaignVariantCount===3)groups.push({name:'C',weight:c});groups.push({name:'Winner 保留',weight:h});
      groups.forEach(function(g){g.exact=n*g.weight/100;g.count=Math.floor(g.exact);});
      var left=n-groups.reduce(function(sum,g){return sum+g.count;},0);
      groups.slice().sort(function(x,y){return (y.exact-y.count)-(x.exact-x.count);}).slice(0,left).forEach(function(g){g.count++;});
      groups.forEach(function(g){if(g.count===0){var donor=groups.filter(function(v){return v.count>1;}).sort(function(x,y){return y.count-x.count;})[0];if(donor){donor.count--;g.count=1;}}});
      $('campaign-allocation-hint').textContent+='；'+groups.map(function(g){return g.name+' '+g.count+' 人';}).join('、')+'。小樣本結果波動較大，不能保證統計顯著。';
    }
    var bAllocation = $('ab-variant-b-allocation');
    if (bAllocation) bAllocation.textContent = state.campaignTestEnabled
      ? '（' + b + '% 收件人）' : '（50% 收件人）';
  }

  $('campaign-test-enable').addEventListener('change', updateCampaignTestUI);
  $('campaign-variant-count').addEventListener('change', updateCampaignTestUI);
  ['campaign-weight-a', 'campaign-weight-b', 'campaign-weight-c', 'campaign-weight-holdout'].forEach(function (id) {
    $(id).addEventListener('input', updateCampaignAllocationHint);
  });

  // ------------------------------------------------------------------
  // 1a. channel tabs (LINE / Email) — task #7
  // ------------------------------------------------------------------
  function getActiveChannel() {
    var active = document.querySelector('.tab-btn[data-channel].active');
    return (active && active.getAttribute('data-channel') === 'email') ? 'email' : 'line';
  }
  function applyChannelUI(channel) {
    // 切 email 時隱藏 conditions / upload tabs，強制走 saved_list
    var emailMode = channel === 'email';
    document.querySelectorAll('.email-only-fields').forEach(function (el) { el.hidden = !emailMode; });
    document.querySelectorAll('.channel-line-only').forEach(function (el) { el.hidden = emailMode; });
    document.querySelectorAll('.tab-btn[data-audience]').forEach(function (b) {
      var aud = b.getAttribute('data-audience');
      if (aud === 'conditions' || aud === 'upload') {
        b.style.display = emailMode ? 'none' : '';
      }
    });
    // 切換 hint 文字
    var hintLine = document.querySelector('.channel-hint-line');
    var hintEmail = document.querySelector('.channel-hint-email');
    if (hintLine) hintLine.hidden = emailMode;
    if (hintEmail) hintEmail.hidden = !emailMode;
    // 進 email mode：自動切到 saved_list tab
    if (emailMode && state.audienceSource !== 'saved_list') {
      var savedTab = document.querySelector('.tab-btn[data-audience="saved_list"]');
      if (savedTab) savedTab.click();
    }
    // 測試人員區：email 時改顯示 email 輸入框
    var testEmailWrap = document.getElementById('test-email-wrap');
    if (testEmailWrap) testEmailWrap.hidden = !emailMode;
    var testLineWrap = document.getElementById('test-line-wrap');
    if (testLineWrap) testLineWrap.hidden = emailMode;
    var campaignBlock = $('campaign-test-block');
    if (campaignBlock) campaignBlock.hidden = emailMode;
    if (emailMode && state.campaignTestEnabled) {
      $('campaign-test-enable').checked = false;
      updateCampaignTestUI();
    }
    if (state.mode === 'sequence' && $('msg-alt-text-block')) $('msg-alt-text-block').hidden = true;
    if (state.mode === 'sequence' && $('msg-style-chooser')) $('msg-style-chooser').hidden = true;
    // 滿版圖文訊息只能走 LINE：切到 Email 就回到卡片
    if (emailMode && state.mode === 'imagemap') setMessageStyle('card', { silent: true });
  }
  $$('.tab-btn[data-channel]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var ch = btn.getAttribute('data-channel');
      if (ch === 'email' && state.mode === 'sequence') {
        alert('這份文字／圖片／卡片組合是 LINE 訊息，請使用 LINE 推播。');
        return;
      }
      $$('.tab-btn[data-channel]').forEach(function (b) {
        b.classList.toggle('active', b === btn);
      });
      applyChannelUI(ch);
      state.messagePreviewed = false;
      updateSendButton();
      schedulePreview();
    });
  });

  // ------------------------------------------------------------------
  // 1b. audience tabs（條件 / 已儲存名單 / 上傳）
  // ------------------------------------------------------------------
  $$('.tab-btn[data-audience]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var src = btn.getAttribute('data-audience');
      state.audienceSource = src;
      $$('.tab-btn[data-audience]').forEach(function (b) {
        b.classList.toggle('active', b === btn);
      });
      $('audience-pane-conditions').hidden = (src !== 'conditions');
      $('audience-pane-saved_list').hidden = (src !== 'saved_list');
      $('audience-pane-upload').hidden = (src !== 'upload');
      state.audiencePreviewToken = null;
      state.audiencePreviewedTotal = null;
      $('audience-status').textContent = '尚未預覽';
      $('audience-sample').hidden = true;
      updateSendButton();
      if (src === 'saved_list') {
        loadSavedLists(pendingListPrefill);
        pendingListPrefill = null;
      }
    });
  });
  // 從活動玩家數據「建名單並推播」進來：/admin/broadcast?list_id=<id> → 切到已儲存名單並選好
  var pendingListPrefill = Number(INIT.prefillListId || 0) || null;
  if (pendingListPrefill) {
    var savedListTab = document.querySelector('.tab-btn[data-audience="saved_list"]');
    if (savedListTab) savedListTab.click();
  }

  // ------------------------------------------------------------------
  // 2. condition collection
  // ------------------------------------------------------------------
  // 讀一個「天數」輸入框：留空 / 不是正整數 → null（＝不套用這個條件）
  function readDaysField(id) {
    var el = $(id);
    if (!el) return null;
    var raw = String(el.value == null ? '' : el.value).trim();
    if (raw === '') return null;
    var n = parseInt(raw, 10);
    return (Number.isInteger(n) && n > 0) ? n : null;
  }

  function collectConditions() {
    var conditions = collectBaseConditions();
    var input = $('exclude-broadcast-ids');
    if (input && input.value.trim()) conditions.excludeBroadcastIds = input.value.split(/[\s,，]+/).filter(Boolean);
    var excludedUsers = $('exclude-line-user-ids');
    if (getActiveChannel() === 'line' && excludedUsers && excludedUsers.value.trim()) conditions.excludeLineUserIds = excludedUsers.value;
    return conditions;
  }
  if ($('exclude-line-user-ids')) $('exclude-line-user-ids').addEventListener('input', function () {
    state.audiencePreviewToken = null;
    state.audiencePreviewedTotal = null;
    updateSendButton();
    saveDraft();
  });
  if ($('exclude-broadcast-ids')) $('exclude-broadcast-ids').addEventListener('input', function () { state.audiencePreviewToken = null; state.audiencePreviewedTotal = null; updateSendButton(); saveDraft(); });
  function collectBaseConditions() {
    if (state.audienceSource === 'saved_list') {
      var sel = $('saved-list-select').value;
      var listId = parseInt(sel, 10);
      return Number.isInteger(listId) && listId > 0 ? { savedListId: listId } : {};
    }
    if (state.audienceSource === 'upload') {
      return { lineUserIds: parseUidsFromText($('upload-list-uids').value).valid };
    }
    // 加入時間：保留常用天數，也可用台灣曆日的自訂起訖日期。
    var joinedWithinDays = null;
    var jw = $('joined-within') ? $('joined-within').value : '';
    var joinedDateMode = jw === 'custom' ? 'custom' : 'preset';
    var joinedFromDate = null;
    var joinedToDate = null;
    if (jw === 'custom') {
      joinedFromDate = String(($('joined-from-date') && $('joined-from-date').value) || '').trim() || null;
      joinedToDate = String(($('joined-to-date') && $('joined-to-date').value) || '').trim() || null;
    } else if (jw) {
      var jwn = parseInt(jw, 10);
      if (Number.isInteger(jwn) && jwn > 0) joinedWithinDays = jwn;
    }

    // 全部會員：忽略行為條件，但保留加入時間
    if ($('all-members') && $('all-members').checked) {
      return {
        allMembers: true,
        joinedDateMode: joinedDateMode,
        joinedWithinDays: joinedWithinDays,
        joinedFromDate: joinedFromDate,
        joinedToDate: joinedToDate
      };
    }

    // conditions（預設）
    var activityParticipationRaw = $('activity-participation') ? $('activity-participation').value : '';
    var activityParticipation = (activityParticipationRaw === 'any' || activityParticipationRaw === 'none')
      ? activityParticipationRaw
      : null;
    var activityParticipationActivityId = null;
    if (activityParticipation) {
      var selectedActivityId = parseInt(
        ($('activity-participation-activity-id') && $('activity-participation-activity-id').value) || '',
        10
      );
      if (Number.isSafeInteger(selectedActivityId) && selectedActivityId > 0) {
        activityParticipationActivityId = selectedActivityId;
      }
    }

    // 生命週期階段（多選）：全選 4 個或全不選都視為不限（後端會把全選正規化掉）
    var lifecycleStages = $$('input[name="lifecycle_stage"]:checked').map(function (el) { return el.value; });

    var prizeNames = $$('input[name="prize_name"]:checked').map(function (el) { return el.value; });
    var prizeFilter = null;
    if (prizeNames.length > 0) {
      prizeFilter = {
        mode: $('prize-mode').value || 'any',
        prizeNames: prizeNames
      };
    }
    var inviteMinRaw = $('invite-min').value.trim();
    var activityReferralMin = null;
    if (inviteMinRaw !== '') {
      var n = parseInt(inviteMinRaw, 10);
      if (Number.isInteger(n) && n > 0) activityReferralMin = n;
    }
    var drewRaw = $('drew-in-campaign').value;
    var drewInCampaign = null;
    if (drewRaw === 'true') drewInCampaign = true;
    else if (drewRaw === 'false') drewInCampaign = false;

    // 活動頁行為（好康地圖／擲骰子選餐廳）：留空＝不套用
    var playedLiffWithinDays = readDaysField('liff-played-days');
    var clickedBookingWithinDays = readDaysField('liff-booking-days');
    var liffInactiveDays = readDaysField('liff-inactive-days');

    // 訂位來源：選「不限」＝不套用
    var bookingSourceRaw = $('booking-source') ? $('booking-source').value : '';
    var bookingSource = bookingSourceRaw ? bookingSourceRaw : null;
    var answeredRaw = $('booking-source-answered') ? $('booking-source-answered').value : '';
    var bookingSourceAnswered = null;
    if (answeredRaw === 'true') bookingSourceAnswered = true;
    else if (answeredRaw === 'false') bookingSourceAnswered = false;

    return {
      joinedDateMode: joinedDateMode,
      joinedWithinDays: joinedWithinDays,
      joinedFromDate: joinedFromDate,
      joinedToDate: joinedToDate,
      activityParticipation: activityParticipation,
      activityParticipationActivityId: activityParticipationActivityId,
      lifecycleStages: lifecycleStages,
      prizeFilter: prizeFilter,
      activityReferralMin: activityReferralMin,
      activityReferralActivityId: activityParticipationActivityId,
      drewInCampaign: drewInCampaign,
      playedLiffWithinDays: playedLiffWithinDays,
      clickedBookingWithinDays: clickedBookingWithinDays,
      liffInactiveDays: liffInactiveDays,
      bookingSource: bookingSource,
      bookingSourceAnswered: bookingSourceAnswered
    };
  }

  function collectRecipientSelection() {
    var mode = $('recipient-selection-mode') && $('recipient-selection-mode').value === 'random'
      ? 'random'
      : 'all';
    if (mode === 'all') return { mode: 'all' };
    return {
      mode: 'random',
      count: Number(($('recipient-selection-count') && $('recipient-selection-count').value) || 0)
    };
  }

  function validateRecipientSelection() {
    var selection = collectRecipientSelection();
    if (selection.mode === 'all') return null;
    var max = Number(INIT.maxRecipients || 5000);
    if (!Number.isInteger(selection.count) || selection.count < 1 || selection.count > max) {
      return '指定發送人數請填 1 到 ' + max.toLocaleString() + ' 的整數。';
    }
    return null;
  }

  (function wireRecipientSelection() {
    var mode = $('recipient-selection-mode');
    var count = $('recipient-selection-count');
    var wrap = $('recipient-selection-count-wrap');
    var hint = $('recipient-selection-hint');
    if (!mode || !count || !wrap || !hint) return;

    function invalidatePreview() {
      state.audiencePreviewToken = null;
      state.audiencePreviewedTotal = null;
      state.audienceEligibleTotal = null;
      var st = $('audience-status'); if (st) st.textContent = '名單人數設定已變更，請重新預覽';
      var sample = $('audience-sample'); if (sample) sample.hidden = true;
      updateSendButton();
    }

    function refresh(shouldInvalidate) {
      var random = mode.value === 'random';
      wrap.hidden = !random;
      count.disabled = !random;
      hint.textContent = random
        ? '系統會從完整符合條件的名單中隨機抽出精確人數；建立批次後立即凍結，不會中途換人。'
        : '預覽後會使用全部符合條件的人；單一批次最多 ' + Number(INIT.maxRecipients || 5000).toLocaleString() + ' 人。';
      if (shouldInvalidate) invalidatePreview();
    }

    mode.addEventListener('change', function () { refresh(true); });
    count.addEventListener('input', invalidatePreview);
    count.addEventListener('change', invalidatePreview);
    refresh(false);
  })();

  // 全部會員 toggle：勾選時把行為條件變灰、重置預覽
  (function wireAllMembers() {
    var amEl = $('all-members');
    var jwEl = $('joined-within');
    var fromEl = $('joined-from-date');
    var toEl = $('joined-to-date');
    var customRangeEl = $('joined-custom-range');
    var customHintEl = $('joined-custom-hint');
    function invalidateAudiencePreview() {
      state.audiencePreviewToken = null;
      state.audiencePreviewedTotal = null;
      var st = $('audience-status'); if (st) st.textContent = '尚未預覽';
      updateSendButton();
    }
    function refreshJoinedDateMode() {
      var isCustom = Boolean(jwEl && jwEl.value === 'custom');
      if (customRangeEl) customRangeEl.hidden = !isCustom;
      if (customHintEl) customHintEl.hidden = !isCustom;
      invalidateAudiencePreview();
    }
    function refresh() {
      var on = amEl && amEl.checked;
      var bc = $('behavior-conditions');
      if (bc) { bc.style.opacity = on ? '0.4' : '1'; bc.style.pointerEvents = on ? 'none' : 'auto'; }
      var ap = $('activity-participation-conditions');
      if (ap) { ap.style.opacity = on ? '0.4' : '1'; ap.style.pointerEvents = on ? 'none' : 'auto'; }
      var lb = $('liff-behavior-conditions');
      if (lb) { lb.style.opacity = on ? '0.4' : '1'; lb.style.pointerEvents = on ? 'none' : 'auto'; }
      var bs = $('booking-source-conditions');
      if (bs) { bs.style.opacity = on ? '0.4' : '1'; bs.style.pointerEvents = on ? 'none' : 'auto'; }
      state.audiencePreviewToken = null;
      state.audiencePreviewedTotal = null;
      var st = $('audience-status'); if (st) st.textContent = '尚未預覽';
      updateSendButton();
    }
    if (amEl) amEl.addEventListener('change', refresh);
    if (jwEl) jwEl.addEventListener('change', refreshJoinedDateMode);
    if (fromEl) fromEl.addEventListener('change', invalidateAudiencePreview);
    if (toEl) toEl.addEventListener('change', invalidateAudiencePreview);
    refreshJoinedDateMode();
  })();

  (function wireNewFriendNoActivityPreset() {
    var button = $('preset-new-no-activity');
    if (!button) return;
    button.addEventListener('click', function () {
      var allMembers = $('all-members');
      if (allMembers) allMembers.checked = false;
      var joined = $('joined-within');
      if (joined) joined.value = '7';
      var activity = $('activity-participation');
      if (activity) activity.value = 'none';
      var activityId = $('activity-participation-activity-id');
      if (activityId) activityId.value = '';
      ['joined-from-date', 'joined-to-date', 'invite-min', 'liff-played-days',
        'liff-booking-days', 'liff-inactive-days'].forEach(function (id) {
        var field = $(id); if (field) field.value = '';
      });
      ['drew-in-campaign', 'booking-source', 'booking-source-answered'].forEach(function (id) {
        var field = $(id); if (field) field.value = '';
      });
      var prizeMode = $('prize-mode'); if (prizeMode) prizeMode.value = 'any';
      $$('input[name="lifecycle_stage"], input[name="prize_name"]').forEach(function (field) {
        field.checked = false;
      });
      if (allMembers) allMembers.dispatchEvent(new Event('change', { bubbles: true }));
      if (joined) joined.dispatchEvent(new Event('change', { bubbles: true }));
      if (activity) activity.dispatchEvent(new Event('change', { bubbles: true }));
      state.audiencePreviewToken = null;
      state.audiencePreviewedTotal = null;
      var sample = $('audience-sample');
      if (sample) {
        sample.hidden = true;
        sample.innerHTML = '';
      }
      updateSendButton();
      var status = $('audience-status');
      if (status) status.textContent = '已套用：近 7 天新好友，而且尚未參加任何活動。請按「預覽收件人」。';
    });
  })();

  (function wireActivityParticipationFilter() {
    var mode = $('activity-participation');
    var activity = $('activity-participation-activity-id');
    if (!mode || !activity) return;
    function refresh() {
      activity.disabled = !mode.value;
      if (!mode.value) activity.value = '';
      var label = $('invite-min-label');
      var help = $('invite-min-help');
      var selected = activity.options[activity.selectedIndex];
      var selectedName = selected && activity.value
        ? String(selected.textContent || '').replace(/（#\d+.*$/, '').trim()
        : '';
      if (label) {
        label.textContent = selectedName
          ? '「' + selectedName + '」成功邀請新好友數 ≥'
          : '全部 CRM 活動成功邀請新好友數 ≥';
      }
      if (help) {
        help.textContent = selectedName
          ? '只計算這個活動中，成功邀請「原本不是好友」的人數。'
          : '計算全部新版 CRM 活動中，成功邀請「原本不是好友」的人數。';
      }
    }
    mode.addEventListener('change', refresh);
    activity.addEventListener('change', refresh);
    refresh();
  })();

  function validateJoinedDateSelection() {
    var mode = $('joined-within') ? $('joined-within').value : '';
    if (mode !== 'custom') return null;
    var from = String(($('joined-from-date') && $('joined-from-date').value) || '').trim();
    var to = String(($('joined-to-date') && $('joined-to-date').value) || '').trim();
    if (!from && !to) return '自訂加入日期請至少選擇開始日或結束日。';
    if (from && to && from > to) return '加入日期的開始日不能晚於結束日。';
    return null;
  }

  // 活動頁行為／訂位來源欄位一改動，之前預覽出來的人數就作廢，要重新按「預覽收件人」
  ['liff-played-days', 'liff-booking-days', 'liff-inactive-days',
    'booking-source', 'booking-source-answered', 'activity-participation',
    'activity-participation-activity-id',
    'prize-mode', 'invite-min', 'drew-in-campaign'].forEach(function (id) {
    var el = $(id);
    if (!el) return;
    function invalidatePreview() {
      state.audiencePreviewToken = null;
      state.audiencePreviewedTotal = null;
      var st = $('audience-status'); if (st) st.textContent = '尚未預覽';
      updateSendButton();
    }
    el.addEventListener('input', invalidatePreview);
    // 下拉選單在部分瀏覽器只發 change，不發 input，兩個都掛才不會漏掉
    el.addEventListener('change', invalidatePreview);
  });
  // checkbox 群組（活躍程度、中過獎品）也一樣：改了就要重新預覽
  document.addEventListener('change', function (e) {
    var t = e.target;
    if (t && t.name && (t.name === 'lifecycle_stage' || t.name === 'prize_name')) {
      state.audiencePreviewToken = null;
      state.audiencePreviewedTotal = null;
      var st = $('audience-status'); if (st) st.textContent = '尚未預覽';
      updateSendButton();
    }
  });

  // ------------------------------------------------------------------
  // 3. audience preview
  // ------------------------------------------------------------------
  $('btn-preview-audience').addEventListener('click', function () {
    var statusEl = $('audience-status');
    var sampleEl = $('audience-sample');
    statusEl.textContent = '查詢中…';
    sampleEl.hidden = true;
    sampleEl.innerHTML = '';
    var joinedDateError = validateJoinedDateSelection();
    if (state.audienceSource === 'conditions' && joinedDateError) {
      statusEl.textContent = joinedDateError;
      state.audiencePreviewToken = null;
      state.audiencePreviewedTotal = null;
      guidedAudienceAdvancePending = false;
      updateSendButton();
      return;
    }
    var recipientSelectionError = validateRecipientSelection();
    if (recipientSelectionError) {
      statusEl.textContent = recipientSelectionError;
      state.audiencePreviewToken = null;
      state.audiencePreviewedTotal = null;
      state.audienceEligibleTotal = null;
      guidedAudienceAdvancePending = false;
      updateSendButton();
      return;
    }
    var directParsed = state.audienceSource === 'upload'
      ? parseUidsFromText($('upload-list-uids').value)
      : null;
    if (directParsed && directParsed.valid.length === 0) {
      statusEl.textContent = '請先貼上至少一個有效的 LINE User ID';
      state.audiencePreviewToken = null;
      state.audiencePreviewedTotal = null;
      guidedAudienceAdvancePending = false;
      updateSendButton();
      return;
    }
    fetch('/admin/broadcast/audience/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conditions: collectConditions(),
        channel: getActiveChannel(),
        recipient_selection: collectRecipientSelection()
      })
    })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.ok) {
          statusEl.textContent = '查詢失敗：' + (data.error || '');
          guidedAudienceAdvancePending = false;
          refreshGuidedFlow();
          return;
        }
        if (data.error) {
          statusEl.textContent = data.error;
          state.audiencePreviewToken = null;
      state.audiencePreviewedTotal = null;
          state.audienceEligibleTotal = null;
          guidedAudienceAdvancePending = false;
          updateSendButton();
          return;
        }
        state.audiencePreviewToken = data.audiencePreviewToken || null;
        state.audienceEligibleTotal = Number(data.eligibleTotal == null ? data.total : data.eligibleTotal);
        state.audiencePreviewedTotal = Number(data.sendTotal == null ? data.total : data.sendTotal);
        updateCampaignAllocationHint();
        var recipientSelection = data.recipientSelection || collectRecipientSelection();
        if (recipientSelection.mode === 'random') {
          statusEl.innerHTML = '符合條件 <strong>' + state.audienceEligibleTotal.toLocaleString() +
            '</strong> 人；本次隨機發送 <strong>' + state.audiencePreviewedTotal.toLocaleString() + '</strong> 人';
        } else {
          statusEl.innerHTML = '符合條件 <strong>' + state.audienceEligibleTotal.toLocaleString() +
            '</strong> 人；本次發送 <strong>' + state.audiencePreviewedTotal.toLocaleString() + '</strong> 人';
        }
        if (data.excludedTotal) statusEl.innerHTML += '；已排除 ' + Number(data.excludedTotal) + ' 人';
        if (data.previewedAt) statusEl.innerHTML += '（預覽：' + new Date(data.previewedAt).toLocaleTimeString('zh-TW') + '）';
        if (directParsed) {
          var notes = [];
          if (directParsed.duplicates > 0) notes.push('去除 ' + directParsed.duplicates + ' 個重複');
          if (directParsed.invalid.length > 0) notes.push('略過 ' + directParsed.invalid.length + ' 個格式錯誤');
          var excluded = Number(data.inputStats && data.inputStats.excludedKnownUnavailable || 0);
          if (excluded > 0) notes.push('排除 ' + excluded + ' 個已知封鎖／舊帳號');
          if (notes.length > 0) statusEl.innerHTML += ' <span class="muted">（' + notes.join('、') + '）</span>';
        }
        if (recipientSelection.mode !== 'random' && state.audienceEligibleTotal > (INIT.maxRecipients || 5000)) {
          statusEl.innerHTML += ' <span style="color:#b45309">（單批上限 ' + INIT.maxRecipients + ' 人）</span>';
        }
        if (data.sample && data.sample.length > 0) {
          var isEmailCh = getActiveChannel() === 'email';
          var rows = data.sample.map(function (s) {
            var nameCell = escapeHtml((isEmailCh ? s.display_name : s.line_display_name) || '');
            var idCell = escapeHtml((isEmailCh ? s.email : s.line_user_id) || '');
            return '<tr><td>' + s.id + '</td><td>' + nameCell +
              '</td><td><code style="font-size:11px">' + idCell + '</code></td></tr>';
          }).join('');
          var sampleTitle = recipientSelection.mode === 'random'
            ? '符合條件的樣本（正式建立時才隨機抽選並凍結）'
            : '前 ' + data.sample.length + ' 筆樣本';
          sampleEl.innerHTML = '<div style="margin-bottom:4px;font-weight:500;">' + sampleTitle + '</div>' +
            '<table><thead><tr><th>ID</th><th>顯示名</th><th>' + (isEmailCh ? 'Email' : 'LINE 編號') + '</th></tr></thead><tbody>' + rows + '</tbody></table>';
          sampleEl.hidden = false;
        }
        updateSendButton();
      })
      .catch(function (e) {
        statusEl.textContent = '網路錯誤：' + e.message;
        guidedAudienceAdvancePending = false;
        refreshGuidedFlow();
      });
  });

  // ------------------------------------------------------------------
  // 4. hero upload (A 跟 B 兩組共用 handler)
  // ------------------------------------------------------------------
  function makeHeroUploadHandler(opts) {
    return function () {
      var fileInput = $(opts.fileInputId);
      var statusEl = $(opts.statusElId);
      if (!fileInput.files || fileInput.files.length === 0) {
        statusEl.textContent = '請先選擇圖片';
        return;
      }
      var file = fileInput.files[0];
      if (file.size > 2 * 1024 * 1024) { statusEl.textContent = '檔案 > 2MB'; return; }
      statusEl.textContent = '上傳中…';
      var fd = new FormData();
      fd.append('hero', file);
      fetch('/admin/broadcast/hero/upload', { method: 'POST', body: fd })
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (!data.ok) { statusEl.textContent = '失敗：' + (data.error || ''); return; }
          if (opts.variant === 'b') {
            state.bHeroMediaId = data.mediaId;
            state.bHeroUrl = data.url;
            renderBHeroStatus(false);
          } else if (opts.variant === 'c') {
            state.cHeroMediaId = data.mediaId;
            state.cHeroUrl = data.url;
            var cStatus = $('c-hero-status');
            cStatus.innerHTML = '已上傳 <a href="' + data.url + '" target="_blank" rel="noopener">查看</a>';
          } else {
            state.heroMediaId = data.mediaId;
            state.heroUrl = data.url;
            renderHeroStatus(false);
          }
          state.messagePreviewed = false;
          updateSendButton();
          saveDraft();
          schedulePreview();
        })
        .catch(function (e) { statusEl.textContent = '錯誤：' + e.message; });
    };
  }

  $('btn-hero-upload').addEventListener('click', makeHeroUploadHandler({
    fileInputId: 'hero-file', statusElId: 'hero-status', variant: 'a'
  }));
  $('btn-b-hero-upload').addEventListener('click', makeHeroUploadHandler({
    fileInputId: 'b-hero-file', statusElId: 'b-hero-status', variant: 'b'
  }));
  $('btn-c-hero-upload').addEventListener('click', makeHeroUploadHandler({
    fileInputId: 'c-hero-file', statusElId: 'c-hero-status', variant: 'c'
  }));

  function renderBHeroStatus(isFromDraft) {
    var hs = $('b-hero-status');
    if (!hs) return;
    if (state.bHeroMediaId && state.bHeroUrl) {
      hs.innerHTML =
        (isFromDraft ? '已上傳（草稿）' : '已上傳') +
        ' <a href="' + state.bHeroUrl + '" target="_blank" rel="noopener">查看</a>' +
        ' <button type="button" class="link-btn btn-b-hero-remove" style="color:#dc2626;margin-left:8px;">移除</button>';
      var rmBtn = hs.querySelector('.btn-b-hero-remove');
      if (rmBtn) rmBtn.addEventListener('click', clearBHero);
    } else if (state.bHeroMediaId) {
      hs.innerHTML = '已存草稿 (mediaId: ' + state.bHeroMediaId.slice(0, 8) + '…) <button type="button" class="link-btn btn-b-hero-remove" style="color:#dc2626;margin-left:8px;">移除</button>';
      var rmBtn2 = hs.querySelector('.btn-b-hero-remove');
      if (rmBtn2) rmBtn2.addEventListener('click', clearBHero);
    } else {
      hs.textContent = '未上傳';
    }
  }
  function clearBHero() {
    state.bHeroMediaId = null;
    state.bHeroUrl = null;
    state.messagePreviewed = false;
    var fi = $('b-hero-file');
    if (fi) fi.value = '';
    renderBHeroStatus(false);
    updateSendButton();
    saveDraft();
    schedulePreview();
  }

  // ------------------------------------------------------------------
  // 5. collect message config
  // ------------------------------------------------------------------
  function getTopAltText() {
    var el = document.getElementById('msg-alt-text');
    return (el && el.value ? el.value.trim() : '');
  }
  function collectMessageConfig() {
    if (state.followupConfig) return JSON.parse(JSON.stringify(state.followupConfig));
    var topAlt = getTopAltText();
    if (state.mode === 'imagemap') return collectImagemapConfig();
    if (state.mode === 'sequence' && state.sequenceConfig) {
      return JSON.parse(JSON.stringify(state.sequenceConfig));
    }
    if (state.mode === 'flex_json') {
      var raw = $('flex-json').value;
      try {
        var parsed = JSON.parse(raw);
        // 用上方 altText 欄位覆寫 JSON 內的（若使用者有填）
        if (topAlt && parsed && typeof parsed === 'object') {
          parsed.altText = topAlt;
        }
        return { mode: 'flex_json', flex: parsed };
      } catch (e) {
        return { mode: 'flex_json', flex: null, _parseError: e.message };
      }
    }
    return {
      mode: 'template',
      template: {
        heroMediaId: state.heroMediaId || null,
        title: $('tpl-title').value.trim(),
        subtitle: $('tpl-subtitle').value.trim(),
        couponCode: $('tpl-coupon-code').value.trim(),
        disclaimer: $('tpl-disclaimer').value.trim(),
        ctaLabel: $('tpl-cta-label').value.trim(),
        ctaUrl: $('tpl-cta-url').value.trim(),
        altText: topAlt || $('tpl-alt').value.trim()
      }
    };
  }

  function collectVariantBMessageConfig() {
    if (state.mode === 'imagemap') return seqClone(ensureSeqVariant('b').items[0].message_config);
    if (state.mode === 'sequence' && state.sequenceConfig) return seqClone(ensureSeqVariant('b'));
    if (state.mode === 'flex_json') {
      var raw = $('b-flex-json').value;
      try {
        var parsed = JSON.parse(raw);
        return { mode: 'flex_json', flex: parsed };
      } catch (e) {
        return { mode: 'flex_json', flex: null, _parseError: e.message };
      }
    }
    return {
      mode: 'template',
      template: {
        heroMediaId: state.bHeroMediaId || null,
        title: $('b-tpl-title').value.trim(),
        subtitle: $('b-tpl-subtitle').value.trim(),
        couponCode: $('b-tpl-coupon-code').value.trim(),
        disclaimer: $('b-tpl-disclaimer').value.trim(),
        ctaLabel: $('b-tpl-cta-label').value.trim(),
        ctaUrl: $('b-tpl-cta-url').value.trim(),
        altText: $('b-tpl-alt').value.trim()
      }
    };
  }

  function collectVariantCMessageConfig() {
    if (state.mode === 'imagemap') return seqClone(ensureSeqVariant('c').items[0].message_config);
    if (state.mode === 'sequence' && state.sequenceConfig) return seqClone(ensureSeqVariant('c'));
    if (state.mode === 'flex_json') {
      var raw = $('c-flex-json').value;
      try { return { mode: 'flex_json', flex: JSON.parse(raw) }; } catch (e) {
        return { mode: 'flex_json', flex: null, _parseError: e.message };
      }
    }
    return {
      mode: 'template',
      template: {
        heroMediaId: state.cHeroMediaId || null,
        title: $('c-tpl-title').value.trim(),
        subtitle: $('c-tpl-subtitle').value.trim(),
        couponCode: $('c-tpl-coupon-code').value.trim(),
        disclaimer: $('c-tpl-disclaimer').value.trim(),
        ctaLabel: $('c-tpl-cta-label').value.trim(),
        ctaUrl: $('c-tpl-cta-url').value.trim(),
        altText: $('c-tpl-alt').value.trim()
      }
    };
  }

  function messageConfigHasContent(config) {
    if (!config || typeof config !== 'object') return false;
    if (config.mode === 'sequence') return Array.isArray(config.items) && config.items.length > 0;
    if (config.mode === 'imagemap') return !!(config.imagemap && config.imagemap.assetId);
    if (config.mode === 'flex_json') return !!(config.flex && typeof config.flex === 'object');
    var t = config.template || {};
    return !!(t.heroMediaId || t.title || t.subtitle || t.couponCode);
  }

  function variantIsBlank(variant) {
    if (state.mode === 'sequence') return !state.seqVariants[variant];
    if (state.mode === 'flex_json') {
      var flexEl = $(variant === 'b' ? 'b-flex-json' : 'c-flex-json');
      return !flexEl || !String(flexEl.value || '').trim();
    }
    var prefix = variant === 'b' ? 'b-' : 'c-';
    var fieldIds = ['tpl-title', 'tpl-subtitle', 'tpl-coupon-code', 'tpl-disclaimer', 'tpl-cta-label', 'tpl-cta-url', 'tpl-alt'];
    var hasText = fieldIds.some(function (id) {
      var el = $(prefix + id);
      return el && String(el.value || '').trim();
    });
    var hasHero = variant === 'b' ? state.bHeroMediaId : state.cHeroMediaId;
    return !hasText && !hasHero;
  }

  function copyMessageConfigToVariant(config, variant) {
    if (!config || !variantIsBlank(variant)) return;
    var prefix = variant === 'b' ? 'b-' : 'c-';
    if (config.mode === 'flex_json') {
      var flexEl = $(prefix + 'flex-json');
      if (flexEl && config.flex) {
        flexEl.value = JSON.stringify(config.flex, null, 2);
        setTimeout(function () { scanJsonUrls(variant); }, 0);
      }
      return;
    }
    var t = config.template || {};
    var valueMap = {
      'tpl-title': t.title || '',
      'tpl-subtitle': t.subtitle || '',
      'tpl-coupon-code': t.couponCode || '',
      'tpl-disclaimer': t.disclaimer || '',
      'tpl-cta-label': t.ctaLabel || '',
      'tpl-cta-url': t.ctaUrl || '',
      'tpl-alt': t.altText || ''
    };
    Object.keys(valueMap).forEach(function (id) {
      var el = $(prefix + id);
      if (el) el.value = valueMap[id];
    });
    if (variant === 'b') state.bHeroMediaId = t.heroMediaId || null;
    if (variant === 'c') state.cHeroMediaId = t.heroMediaId || null;
  }

  // ------------------------------------------------------------------
  // 多段訊息（訊息庫的文字＋圖文、Carousel 等）的 B／C 版：
  //   先完整複製 A 版，再讓管理者只改要測的部分（文字、圖片、卡片標題／按鈕、自訂卡片內的任何文字）。
  //   結構（段數、類型、順序）與 A 版相同，比較才有意義；改過的欄位會標示出來。
  // ------------------------------------------------------------------
  state.seqVariants = { b: null, c: null };
  state.seqVariantsEdited = { b: false, c: false };
  // 使用同一個逐段編輯器，但單張 imagemap 與多段素材分開保存，避免切換格式時互相污染。
  state.imVariants = { b: null, c: null };
  function variantStore() { return state.mode === 'imagemap' ? state.imVariants : state.seqVariants; }
  function variantSource() {
    return state.mode === 'imagemap'
      ? { mode: 'sequence', items: [{ type: 'card', message_config: collectImagemapConfig() }] }
      : state.sequenceConfig;
  }

  // 訊息庫清單（含格式 mode）：B／C 版「整張換掉」時只列出跟要換的那一格同格式的素材
  var libraryListPromise = null;
  function loadLibraryList() {
    if (!libraryListPromise) {
      libraryListPromise = fetch('/admin/broadcast/templates')
        .then(function (r) { return r.json(); })
        .then(function (d) { return d && d.ok && Array.isArray(d.templates) ? d.templates : []; })
        .catch(function () { libraryListPromise = null; return []; });
    }
    return libraryListPromise;
  }
  function loadLibraryItem(id) {
    var expectedId = validAssetId(id);
    if (!expectedId) return Promise.reject(new Error('素材編號不正確'));
    return fetch('/admin/broadcast/templates/' + encodeURIComponent(id))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.ok || !d.template || !d.template.message_config) throw new Error((d && d.error) || '讀不到這則素材');
        if (validAssetId(d.template.id) !== expectedId) throw new Error('素材編號不相符');
        return d.template;
      });
  }
  var MODE_NAMES = { template: '一般卡片', flex_json: '自訂卡片', sequence: '多段訊息', imagemap: '滿版圖文訊息' };
  function libraryOptionsHtml(list, modes, placeholder) {
    var opts = list.filter(function (t) { return validAssetId(t.id) && modes.indexOf(String(t.mode || 'template')) >= 0; });
    return '<option value="">' + escapeHtml(placeholder) + '</option>' + opts.map(function (t) {
      return '<option value="' + Number(t.id) + '">' + escapeHtml(t.name || ('素材 #' + t.id)) + '（' + (MODE_NAMES[t.mode] || t.mode) + '）</option>';
    }).join('');
  }
  function validAssetId(value) {
    return (typeof value === 'number' || typeof value === 'string') && /^[1-9][0-9]*$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
  }
  // Match the actual LINE message shape, not the storage wrapper or image URL.
  var SLOT_TYPES = { text: '文字', image: '圖片', video: '影片', flex: 'Flex 卡片', carousel: 'Carousel 多圖卡片', imagemap: 'Imagemap 滿版圖文' };
  function slotType(item) {
    if (!item) return null;
    if (item.type !== 'card') return SLOT_TYPES[item.type] ? item.type : null;
    var cfg = item.message_config || {};
    if (cfg.mode === 'imagemap') return 'imagemap';
    if (cfg.mode === 'template') return 'flex';
    if (cfg.mode === 'flex_json' && cfg.flex && cfg.flex.type === 'flex') return cfg.flex.contents && cfg.flex.contents.type === 'carousel' ? 'carousel' : 'flex';
    return null;
  }
  function assetSlots(tpl) {
    if (!tpl || !validAssetId(tpl.id) || !tpl.message_config) return [];
    var cfg = tpl.message_config;
    var items = cfg.mode === 'sequence' ? cfg.items : [{ type: 'card', message_config: cfg }];
    return (Array.isArray(items) ? items : []).map(function (item, i) {
      return { id: validAssetId(tpl.id), index: cfg.mode === 'sequence' ? i : null,
        key: String(tpl.id) + (cfg.mode === 'sequence' ? ':' + i : ''), item: item,
        name: (tpl.name || '未命名素材') + (cfg.mode === 'sequence' ? ' · 第 ' + (i + 1) + ' 段' : ''),
        date: tpl.updated_at || tpl.created_at || '', kind: slotType(item) };
    }).filter(function (x) { return x.kind; });
  }
  function assetSummary(item) {
    var cfg = item && item.message_config || {}, im = cfg.imagemap;
    if (im) return (im.areas || []).length + ' 個點擊區 · ' + (im.areas || []).map(function (a) { return a.type === 'message' ? '傳送文字：' + a.text : a.uri; }).join('；');
    return item && item.type === 'text' ? String(item.text || '').slice(0, 100) : '';
  }
  function assetThumbnail(item) {
    var cfg = item && item.message_config || {};
    if (cfg.mode === 'imagemap' && cfg.imagemap && /^[0-9a-f-]{36}$/i.test(cfg.imagemap.assetId || '')) return '/p/line-imagemap/' + cfg.imagemap.assetId + '/1040';
    var image = item && (item.previewImageUrl || item.originalContentUrl);
    if (!image && cfg.flex) {
      var c = cfg.flex.contents;
      if (c && c.type === 'carousel') c = c.contents && c.contents[0];
      image = c && c.hero && c.hero.url;
    }
    return /^https:\/\//i.test(image || '') ? image : '';
  }
  function seqClone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
  function seqGet(obj, path) {
    var cur = obj;
    for (var i = 0; i < path.length; i++) { if (cur == null) return undefined; cur = cur[path[i]]; }
    return cur;
  }
  function seqSet(obj, path, value) {
    var cur = obj;
    for (var i = 0; i < path.length - 1; i++) { if (cur[path[i]] == null) return; cur = cur[path[i]]; }
    cur[path[path.length - 1]] = value;
  }
  function ensureSeqVariant(key) {
    var store = variantStore(), source = variantSource();
    // 先開測試、再上傳 A 圖片時，不把「尚未上傳」永久凍成 B/C。
    if (state.mode === 'imagemap' && !store[key] && imagemapClientError()) return seqClone(source);
    if (!store[key] && source) store[key] = seqClone(source);
    return store[key];
  }
  function resetSeqVariant(key) {
    variantStore()[key] = seqClone(variantSource());
    state.seqVariantsEdited[key] = false;
    renderSeqVariantEditor(key);
    state.messagePreviewed = false;
    updateSendButton();
    saveDraft();
    schedulePreview();
  }
  // 走訪自訂 Flex：列出文字、按鈕文字與連結、圖片網址（附路徑），讓 B 版逐一可改
  function flexEditableFields(node, basePath, out) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      node.forEach(function (child, i) { flexEditableFields(child, basePath.concat([i]), out); });
      return out;
    }
    if (node.type === 'text' && typeof node.text === 'string') {
      out.push({ kind: 'text', path: basePath.concat(['text']) });
    }
    if (node.type === 'image' && typeof node.url === 'string') {
      out.push({ kind: 'image', path: basePath.concat(['url']) });
    }
    if (node.action && node.action.type === 'uri') {
      if (typeof node.action.label === 'string') out.push({ kind: 'button_label', path: basePath.concat(['action', 'label']) });
      if (typeof node.action.uri === 'string') out.push({ kind: 'button_uri', path: basePath.concat(['action', 'uri']) });
    }
    Object.keys(node).forEach(function (k) {
      if (k === 'action') return;
      var v = node[k];
      if (v && typeof v === 'object') flexEditableFields(v, basePath.concat([k]), out);
    });
    return out;
  }
  function seqFieldsForItem(item, i) {
    var p = ['items', i];
    if (!item) return [];
    if (item.type === 'text') return [{ label: '文字', path: p.concat(['text']), multiline: true }];
    if (item.type === 'image') return [{ label: '圖片網址（https）', path: p.concat(['originalContentUrl']), syncPreview: true }];
    if (item.type !== 'card' || !item.message_config) return [];
    var mc = item.message_config;
    var mp = p.concat(['message_config']);
    if (mc.mode === 'template') {
      return [
        { label: '通知預覽文字', path: mp.concat(['template', 'altText']) },
        { label: '標題', path: mp.concat(['template', 'title']) },
        { label: '副標題', path: mp.concat(['template', 'subtitle']), multiline: true },
        { label: '優惠碼', path: mp.concat(['template', 'couponCode']) },
        { label: '按鈕文字', path: mp.concat(['template', 'ctaLabel']) },
        { label: '按鈕連結', path: mp.concat(['template', 'ctaUrl']) }
      ];
    }
    if (mc.mode === 'flex_json' && mc.flex) {
      var fields = [{ label: '通知預覽文字', path: mp.concat(['flex', 'altText']) }];
      var counters = { text: 0, image: 0, button_label: 0, button_uri: 0 };
      flexEditableFields(mc.flex.contents, mp.concat(['flex', 'contents']), []).forEach(function (f) {
        counters[f.kind] += 1;
        var n = counters[f.kind];
        var label = f.kind === 'text' ? '卡片文字 ' + n
          : f.kind === 'image' ? '卡片圖片 ' + n + '（https）'
          : f.kind === 'button_label' ? '按鈕 ' + n + ' 文字' : '按鈕 ' + n + ' 連結';
        fields.push({ label: label, path: f.path, multiline: f.kind === 'text' });
      });
      return fields;
    }
    if (mc.mode === 'imagemap' && mc.imagemap) {
      var imFields = [{ label: '通知預覽文字', path: mp.concat(['imagemap', 'altText']) }];
      (mc.imagemap.areas || []).forEach(function (area, n) {
        imFields.push({ label: '區域 ' + (n + 1) + (area.type === 'message' ? ' 傳送文字' : ' 連結'),
          path: mp.concat(['imagemap', 'areas', n, area.type === 'message' ? 'text' : 'uri']) });
        imFields.push({ label: '區域 ' + (n + 1) + ' 標籤', path: mp.concat(['imagemap', 'areas', n, 'label']) });
      });
      return imFields;
    }
    return [];
  }
  function renderSeqVariantEditor(key) {
    var pane = $('pane-' + key + '-sequence');
    if (!pane) return;
    if (state.mode === 'imagemap' && !state.imVariants[key] && imagemapClientError()) {
      pane.innerHTML = '<p class="muted">請先完成版本 A 的圖片、通知文字與點擊區連結，系統就會複製成版本 ' + key.toUpperCase() + '，再修改要比較的內容。</p>';
      return;
    }
    var a = variantSource();
    var editorMode = state.mode;
    var aSnapshot = JSON.stringify(a);
    var v = ensureSeqVariant(key);
    if (!a || !v) { pane.innerHTML = ''; return; }
    var typeNames = { text: '文字', image: '圖片', video: '影片', card: '卡片' };
    var label = key.toUpperCase();
    var html = '<p class="seq-var-intro">版本 ' + label + (editorMode === 'imagemap'
      ? ' 先沿用 A 版的圖片與點擊區。可換成另一張滿版圖文，或只改下方連結；各版本獨立保存。'
      : ' 先完整沿用 A 版的每一段，只改你要測試的地方即可；初始段數與順序和 A 版相同，之後各版本獨立保存。改過的欄位會標成黃色。') + '</p>';
    (v.items || []).forEach(function (vItem, i) {
      var item = (a.items || [])[i];
      var fields = seqFieldsForItem(vItem, i);
      var changed = JSON.stringify(vItem) !== JSON.stringify(item);
      var swapped = vItem && item && vItem.type === 'card' && JSON.stringify(vItem.message_config) !== JSON.stringify(item.message_config) &&
        (vItem.source_message_id !== item.source_message_id || (vItem.message_config && item.message_config && vItem.message_config.mode !== item.message_config.mode));
      html += '<div class="seq-var-item' + (changed ? ' changed' : '') + '" data-seq-item="' + i + '">' +
        '<div class="seq-var-head"><span>' + (editorMode === 'imagemap' ? '滿版圖文內容' : '第 ' + (i + 1) + ' 段 · ' + (SLOT_TYPES[slotType(vItem)] || '內容')) + '</span>' +
        (changed ? '<span class="seq-var-tag">已修改</span>' : '') + '</div>';
      // 整段操作：卡片可整張換成訊息庫的其他卡片；圖片可上傳新圖；任何一段都能單獨恢復成 A 版
      html += '<div class="seq-var-ops">';
      if (slotType(vItem)) {
        html += '<select aria-label="更換 ' + SLOT_TYPES[slotType(vItem)] + '" data-seq-swap="' + i + '"><option value="">載入同類型素材…</option></select><details><summary>查看可替換素材（名稱／縮圖／時間）</summary><div data-seq-catalog="' + i + '" style="display:grid;gap:8px;max-height:280px;overflow:auto"></div></details>';
      }
      if (vItem && vItem.type === 'image') {
        html += '<input type="file" accept="image/png,image/jpeg" data-seq-upload="' + i + '" hidden />' +
          '<button type="button" class="btn" data-seq-upload-btn="' + i + '">上傳新圖片</button>';
      }
      if (item) html += '<button type="button" class="btn" data-seq-item-reset="' + i + '"' + (changed ? '' : ' hidden') + '>' + (editorMode === 'imagemap' ? '這張恢復成 A 版' : '這段恢復成 A 版') + '</button>';
      else html += '<span class="muted">A 版沒有這一段；此段保留原內容。需要全部改回 A 版時，請用下方整版還原。</span>';
      html += '</div>';
      if (vItem.source_message_id) html += '<div class="seq-var-src">目前素材：' + escapeHtml(vItem.source_name || '已儲存素材') + ' · 訊息 #' + escapeHtml(String(vItem.source_message_id)) + '</div>';
      if (slotType(vItem) === 'imagemap') html += '<div class="seq-var-src" style="overflow-wrap:anywhere">' + escapeHtml(assetSummary(vItem)) + '</div>';
      if (swapped) {
        html += '<div class="seq-var-src">已換成訊息庫素材' + (vItem.source_name ? '「' + escapeHtml(vItem.source_name) + '」' : '') + '，下方是新卡片的內容。</div>';
      }
      if (!fields.length) {
        html += '<div class="seq-var-fixed">可從上方選擇同類型素材，完整替換這一段。</div>';
      }
      fields.forEach(function (f, fi) {
        var aVal = seqGet(a, f.path);
        var vVal = seqGet(v, f.path);
        var cls = 'seq-var-field' + (String(vVal == null ? '' : vVal) !== String(aVal == null ? '' : aVal) ? ' changed' : '');
        var attrs = ' data-seq-key="' + key + '" data-seq-path="' + escapeHtml(JSON.stringify(f.path)) + '"' +
          (f.syncPreview ? ' data-seq-sync-preview="1"' : '');
        var val = escapeHtml(vVal == null ? '' : String(vVal));
        html += '<label class="' + cls + '">' + escapeHtml(f.label) +
          (f.multiline ? '<textarea rows="3"' + attrs + '>' + val + '</textarea>' : '<input type="text"' + attrs + ' value="' + val + '" />') +
          '</label>';
      });
      html += '</div>';
    });
    html += '<div class="seq-var-actions"><button type="button" class="btn" data-seq-reset="' + key + '">恢復成與 A 版相同</button>' +
      '<span class="muted seq-var-state" style="font-size:12px;">' + (JSON.stringify(v) !== JSON.stringify(a) ? '已修改，與 A 版不同' : '目前與 A 版相同') + '</span></div>';
    pane.innerHTML = html;
    Array.prototype.forEach.call(pane.querySelectorAll('[data-seq-path]'), function (el) {
      el.addEventListener('input', function () {
        var path = JSON.parse(el.getAttribute('data-seq-path'));
        var target = ensureSeqVariant(key);
        var previousImage = el.getAttribute('data-seq-sync-preview') ? seqClone(seqGet(target, path.slice(0, 2))) : null;
        seqSet(target, path, el.value);
        // 單段圖片：預覽圖若原本跟原圖同一張，一起換
        if (el.getAttribute('data-seq-sync-preview')) {
          var itemPath = path.slice(0, 2);
          var previousItem = previousImage || {};
          if (!previousItem.previewImageUrl || previousItem.previewImageUrl === previousItem.originalContentUrl) {
            seqSet(target, itemPath.concat(['previewImageUrl']), el.value);
          }
        }
        state.seqVariantsEdited[key] = JSON.stringify(target) !== JSON.stringify(variantSource());
        var stateEl = pane.querySelector('.seq-var-state');
        if (stateEl) stateEl.textContent = state.seqVariantsEdited[key] ? '已修改，與 A 版不同' : '目前與 A 版相同';
        var field = el.closest('.seq-var-field');
        if (field) field.classList.toggle('changed', String(el.value) !== String(seqGet(variantSource(), path) == null ? '' : seqGet(variantSource(), path)));
        var box = el.closest('.seq-var-item');
        if (box) {
          var idx = Number(box.getAttribute('data-seq-item'));
          var itemChanged = JSON.stringify(target.items[idx]) !== JSON.stringify(variantSource().items[idx]);
          box.classList.toggle('changed', itemChanged);
          var head = box.querySelector('.seq-var-head');
          var tag = head && head.querySelector('.seq-var-tag');
          if (itemChanged && !tag && head) head.insertAdjacentHTML('beforeend', '<span class="seq-var-tag">已修改</span>');
          if (!itemChanged && tag) tag.parentNode.removeChild(tag);
          var itemReset = box.querySelector('[data-seq-item-reset]');
          if (itemReset) itemReset.hidden = !itemChanged;
        }
        state.messagePreviewed = false;
        updateSendButton();
        saveDraft();
        schedulePreview();
      });
    });
    var resetBtn = pane.querySelector('[data-seq-reset]');
    if (resetBtn) resetBtn.addEventListener('click', function () { resetSeqVariant(key); });
    var afterSegmentChange = function () {
      var target = ensureSeqVariant(key);
      state.seqVariantsEdited[key] = JSON.stringify(target) !== JSON.stringify(variantSource());
      renderSeqVariantEditor(key);
      state.messagePreviewed = false;
      updateSendButton();
      saveDraft();
      schedulePreview();
    };
    // Resetting, switching A, or rebuilding the editor invalidates pending work.
    // A late upload/library response must never undo the user's newer choice.
    var isCurrentEditor = function (control) {
      return state.mode === editorMode && JSON.stringify(variantSource()) === aSnapshot &&
        variantStore()[key] === v && pane.contains(control);
    };
    Array.prototype.forEach.call(pane.querySelectorAll('[data-seq-item-reset]'), function (btn) {
      btn.addEventListener('click', function () {
        var i = Number(btn.getAttribute('data-seq-item-reset'));
        var source = variantSource();
        if (!source || !source.items[i]) return;
        ensureSeqVariant(key).items[i] = seqClone(source.items[i]);
        afterSegmentChange();
      });
    });
    var swapSelects = pane.querySelectorAll('[data-seq-swap]');
    if (swapSelects.length) {
      loadLibraryList().then(function (list) {
        Array.prototype.forEach.call(swapSelects, function (sel) {
          if (!isCurrentEditor(sel)) return;
          var slotIndex = Number(sel.getAttribute('data-seq-swap'));
          var kind = slotType(v.items[slotIndex]);
          var candidates = [].concat.apply([], list.map(assetSlots)).filter(function (x) { return x.kind === kind; });
          sel.innerHTML = '<option value="">更換 ' + SLOT_TYPES[kind] + '…</option>' + candidates.map(function (x) {
            return '<option value="' + escapeHtml(x.key) + '">' + escapeHtml(x.name) + ' · #' + x.id + '</option>';
          }).join('');
          var catalog = pane.querySelector('[data-seq-catalog="' + slotIndex + '"]');
          candidates.forEach(function (x) {
            var row = document.createElement('button'); row.type = 'button'; row.className = 'btn';
            row.style.cssText = 'text-align:left;white-space:normal;overflow-wrap:anywhere';
            var thumb = assetThumbnail(x.item);
            if (thumb) { var img = document.createElement('img'); img.src = thumb; img.alt = x.name; img.style.cssText = 'width:72px;height:54px;object-fit:contain;float:left;margin-right:8px'; row.appendChild(img); }
            row.appendChild(document.createTextNode(x.name + ' · 訊息 #' + x.id + (x.date ? ' · ' + x.date : '') + ' · ' + assetSummary(x.item)));
            row.addEventListener('click', function () { if (!isCurrentEditor(sel)) return; sel.value = x.key; sel.dispatchEvent(new Event('change')); });
            catalog.appendChild(row);
          });
          sel.addEventListener('change', function () {
            var selected = candidates.find(function (x) { return x.key === sel.value; });
            if (!selected) return;
            var i = slotIndex;
            sel.disabled = true;
            var request = sel.dataset.request = String(Number(sel.dataset.request || 0) + 1);
            loadLibraryItem(selected.id).then(function (tpl) {
              if (!isCurrentEditor(sel) || sel.dataset.request !== request) return;
              if (validAssetId(tpl.id) !== selected.id) throw new Error('素材編號不相符');
              var replacement = assetSlots(tpl).find(function (x) { return x.key === selected.key; });
              if (!replacement || replacement.kind !== kind) throw new Error('素材類型已變更，請重新選擇');
              var copied = seqClone(replacement.item);
              copied.source_message_id = selected.id;
              copied.source_name = replacement.name;
              delete copied.message_id;
              if (replacement.index == null) delete copied.source_item_index;
              else copied.source_item_index = replacement.index;
              ensureSeqVariant(key).items[i] = copied;
              afterSegmentChange();
            }).catch(function (e) {
              if (!isCurrentEditor(sel) || sel.dataset.request !== request) return;
              sel.disabled = false;
              sel.value = '';
              alert('無法替換素材：' + e.message);
            });
          });
        });
      });
    }
    Array.prototype.forEach.call(pane.querySelectorAll('[data-seq-upload-btn]'), function (btn) {
      var i = Number(btn.getAttribute('data-seq-upload-btn'));
      var input = pane.querySelector('[data-seq-upload="' + i + '"]');
      btn.addEventListener('click', function () { input.click(); });
      input.addEventListener('change', function () {
        var file = input.files && input.files[0];
        if (!file) return;
        if (file.size > 2 * 1024 * 1024) { alert('圖片超過 2MB，請壓縮後再上傳。'); input.value = ''; return; }
        btn.disabled = true;
        btn.textContent = '上傳中…';
        var fd = new FormData();
        fd.append('hero', file);
        fetch('/admin/broadcast/hero/upload', { method: 'POST', body: fd })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (!isCurrentEditor(input)) return;
            if (!d || !d.ok || !d.url) throw new Error((d && d.error) || '上傳失敗');
            if (!/^https:[/][/]/i.test(d.url)) throw new Error('上傳後的網址不是 https，LINE 無法顯示');
            var it = ensureSeqVariant(key).items[i];
            it.originalContentUrl = d.url;
            it.previewImageUrl = d.url;
            afterSegmentChange();
          })
          .catch(function (e) {
            if (!isCurrentEditor(input)) return;
            btn.disabled = false; btn.textContent = '上傳新圖片'; alert('上傳失敗：' + e.message);
          });
      });
    });
  }

  // ---- 單張卡片的 A 版（一般卡片／自訂卡片）：B／C 可從訊息庫套用「同格式」素材到編輯區 ----
  function syncVariantLibraryRows() {
    var seq = state.mode === 'sequence' || state.mode === 'imagemap';
    var aMode = state.mode === 'flex_json' ? 'flex_json' : 'template';
    ['b', 'c'].forEach(function (key) {
      var row = $(key + '-lib-row');
      if (!row) return;
      row.hidden = seq;
      if (seq) return;
      var sel = $(key + '-lib-select');
      loadLibraryList().then(function (list) {
        if (state.mode === 'sequence' || (state.mode === 'flex_json' ? 'flex_json' : 'template') !== aMode) return;
        if (state.mode === 'imagemap') return;
        sel.innerHTML = libraryOptionsHtml(list, [aMode], '選擇同格式（' + MODE_NAMES[aMode] + '）的素材…');
      });
    });
  }
  function applyLibraryToVariant(key, tpl) {
    var mc = tpl.message_config;
    var aMode = state.mode === 'flex_json' ? 'flex_json' : 'template';
    if (!mc || mc.mode !== aMode) throw new Error('格式不同：版本 A 是' + MODE_NAMES[aMode] + '，請選同格式的素材');
    var prefix = key + '-';
    if (aMode === 'flex_json') {
      var flexEl = $(prefix + 'flex-json');
      flexEl.value = JSON.stringify(mc.flex, null, 2);
      setTimeout(function () { scanJsonUrls(key); }, 0);
    } else {
      var t = mc.template || {};
      var map = { 'tpl-title': t.title, 'tpl-subtitle': t.subtitle, 'tpl-coupon-code': t.couponCode, 'tpl-disclaimer': t.disclaimer,
        'tpl-cta-label': t.ctaLabel, 'tpl-cta-url': t.ctaUrl, 'tpl-alt': t.altText };
      Object.keys(map).forEach(function (id) { var el = $(prefix + id); if (el) el.value = map[id] || ''; });
      if (key === 'b') { state.bHeroMediaId = t.heroMediaId || null; state.bHeroUrl = null; renderBHeroStatus(false); }
      if (key === 'c') {
        state.cHeroMediaId = t.heroMediaId || null;
        var cs = $('c-hero-status');
        if (cs) cs.textContent = t.heroMediaId ? '已套用訊息庫的主圖' : '未上傳';
      }
    }
  }
  var variantLibraryRequests = { b: 0, c: 0 };
  ['b', 'c'].forEach(function (key) {
    var sel = $(key + '-lib-select');
    if (!sel) return;
    sel.addEventListener('change', function () {
      var id = sel.value;
      var request = ++variantLibraryRequests[key];
      if (!id) return;
      var mode = state.mode;
      var aBefore = JSON.stringify(collectMessageConfig());
      var variantBefore = JSON.stringify(key === 'b' ? collectVariantBMessageConfig() : collectVariantCMessageConfig());
      function isCurrentRequest() {
        return request === variantLibraryRequests[key] && state.mode === mode &&
          JSON.stringify(collectMessageConfig()) === aBefore &&
          JSON.stringify(key === 'b' ? collectVariantBMessageConfig() : collectVariantCMessageConfig()) === variantBefore;
      }
      var status = $(key + '-lib-status');
      if (status) status.textContent = '套用中…';
      loadLibraryItem(id).then(function (tpl) {
        if (!isCurrentRequest()) {
          if (request === variantLibraryRequests[key] && status) status.textContent = '設定已變更，未套用舊素材；需要時請重新選擇。';
          return;
        }
        applyLibraryToVariant(key, tpl);
        if (status) status.textContent = '已套用「' + (tpl.name || ('素材 #' + tpl.id)) + '」，可再微調';
        sel.value = '';
        state.messagePreviewed = false;
        updateSendButton();
        saveDraft();
        schedulePreview();
      }).catch(function (e) {
        if (!isCurrentRequest()) return;
        if (status) status.textContent = '';
        sel.value = '';
        alert('無法套用：' + e.message);
      });
    });
  });
  function syncSeqVariantPanes() {
    if (typeof syncVariantLibraryRows === 'function' && (state.abTestEnabled || state.campaignTestEnabled)) syncVariantLibraryRows();
    var seq = (state.mode === 'sequence' && !!state.sequenceConfig) || state.mode === 'imagemap';
    var adv = document.getElementById('advanced-json-block');
    var flexOpen = !!(adv && adv.open);
    ['b', 'c'].forEach(function (key) {
      var seqPane = $('pane-' + key + '-sequence');
      var tplPane = $('pane-' + key + '-template');
      var flexPane = $('pane-' + key + '-flex-json');
      if (seqPane) seqPane.hidden = !seq;
      if (tplPane) tplPane.hidden = seq || flexOpen;
      if (flexPane) flexPane.hidden = seq || !flexOpen;
      if (seq && seqPane && !(key === 'c' && !(state.campaignTestEnabled && state.campaignVariantCount === 3))) {
        renderSeqVariantEditor(key);
      }
    });
  }

  // 開啟 A/B/C 時，空白版本先複製 A，讓預覽立即可用；已編輯過的版本絕不覆蓋。
  function seedBlankExperimentVariants(config) {
    if (config && (config.mode === 'sequence' || config.mode === 'imagemap')) {
      if (state.abTestEnabled) ensureSeqVariant('b');
      if (state.campaignTestEnabled && state.campaignVariantCount === 3) ensureSeqVariant('c');
      syncSeqVariantPanes();
      return;
    }
    if (!messageConfigHasContent(config)) return;
    if (state.abTestEnabled) copyMessageConfigToVariant(config, 'b');
    if (state.campaignTestEnabled && state.campaignVariantCount === 3) copyMessageConfigToVariant(config, 'c');
    syncSeqVariantPanes();
  }

  function collectSelectedTestMessageConfig() {
    if (!state.abTestEnabled && !state.campaignTestEnabled) return collectMessageConfig();
    var variant = $('test-campaign-variant').value;
    if (variant === 'b') return collectVariantBMessageConfig();
    if (variant === 'c' && state.campaignVariantCount === 3) return collectVariantCMessageConfig();
    return collectMessageConfig();
  }

  // ------------------------------------------------------------------
  // 6. message preview
  // ------------------------------------------------------------------
  // 自動預覽（debounce 500ms）— user 編欄位、切 mode、上傳、套用 URL 都觸發
  var previewTimer = null;
  var previewRevision = 0;
  function schedulePreview() {
    ++previewRevision;
    state.messagePreviewed = false;
    updateSendButton();
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = setTimeout(runPreview, 500);
  }

  function runPreview() {
    var revision = previewRevision;
    var statusEl = $('msg-status');
    var previewEl = $('msg-preview');
    var cfg = collectMessageConfig();
    var cfgB = state.abTestEnabled ? collectVariantBMessageConfig() : null;
    var cfgC = state.campaignTestEnabled && state.campaignVariantCount === 3 ? collectVariantCMessageConfig() : null;

    var channel = getActiveChannel();
    var emailSubject = '';
    if (channel === 'email') {
      emailSubject = ($('email-subject') && $('email-subject').value || '').trim();
    }
    var variants = [{ key: 'a', label: 'A', config: cfg }];
    if (state.abTestEnabled) variants.push({ key: 'b', label: 'B', config: cfgB });
    if (cfgC) variants.push({ key: 'c', label: 'C', config: cfgC });

    var fetches = variants.map(function (variant) {
      var config = variant.config;
      if (config && config.mode === 'flex_json' && config.flex === null) {
        return Promise.resolve({ ok: false, error: 'JSON 格式錯誤：' + (config._parseError || '無法解析') });
      }
      return fetch('/admin/broadcast/preview-message', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message_config: config, channel: channel, email_subject: emailSubject })
      }).then(function (r) { return r.json(); });
    });
    Promise.all(fetches)
      .then(function (results) {
        if (revision !== previewRevision) return;
        var dataA = results[0];
        var failed = variants.filter(function (_variant, idx) { return !results[idx] || !results[idx].ok; });
        var successful = variants.filter(function (_variant, idx) { return results[idx] && results[idx].ok; });
        if (successful.length === 0) {
          var err = dataA && dataA.error ? dataA.error : '無法建立預覽';
          // 訊息還沒填夠 → 不顯示為 error，只 keep 預覽空白
          if (/請至少填|altText/.test(err || '')) {
            statusEl.textContent = '預覽會在你填內容時自動更新';
            previewEl.classList.add('empty');
            previewEl.innerHTML = '請從上方「訊息模板」選一個 / 或開始編輯訊息';
          } else {
            statusEl.textContent = '錯誤：' + (err || '');
            previewEl.classList.add('empty');
            previewEl.innerHTML = '預覽失敗：' + escapeHtml(err || '');
          }
          state.messagePreviewed = false;
          updateSendButton();
          return;
        }
        if (channel === 'email') {
          // Email preview：用 iframe 顯示 HTML
          previewEl.classList.remove('empty');
          if (variants.length > 1) {
            previewEl.innerHTML = variants.map(function (variant, idx) {
              var data = results[idx];
              var margin = idx === 0 ? '0' : '14px';
              var subject = data && data.ok ? (' · 主旨：' + escapeHtml(data.subject || '')) : '';
              var body = data && data.ok
                ? '<iframe id="email-preview-' + variant.key + '" style="width:100%;height:520px;border:1px solid #e5e7eb;border-radius:10px;background:#F9FAFB;"></iframe>'
                : '<div style="padding:18px 12px;color:#92400e;background:#fffbeb;border:1px dashed #f59e0b;border-radius:10px;">版本 ' + variant.label + ' 尚未完成：' + escapeHtml((data && data.error) || '無法建立預覽') + '</div>';
              return '<div style="margin:' + margin + ' 0 6px;font-size:12px;font-weight:600;color:#1d4ed8;">版本 ' + variant.label + subject + '</div>' + body;
            }).join('');
            variants.forEach(function (variant, idx) {
              var data = results[idx];
              var iframe = $('email-preview-' + variant.key);
              if (!iframe || !data || !data.ok) return;
              try { iframe.contentDocument.write(data.html || ''); iframe.contentDocument.close(); } catch (_) {}
            });
          } else {
            previewEl.innerHTML =
              '<div style="margin-bottom:6px;font-size:12px;color:#6B7280;">主旨：<strong style="color:#1F2937;">' + escapeHtml(dataA.subject || '') + '</strong></div>' +
              '<iframe id="email-preview" style="width:100%;height:600px;border:1px solid #e5e7eb;border-radius:10px;background:#F9FAFB;"></iframe>';
            try { $('email-preview').contentDocument.write(dataA.html || ''); $('email-preview').contentDocument.close(); } catch (_) {}
          }
        } else if (variants.length > 1) {
          previewEl.classList.remove('empty');
          previewEl.innerHTML = variants.map(function (variant, idx) {
            var margin = idx === 0 ? '0' : '14px';
            return '<div style="margin:' + margin + ' 0 6px;font-size:12px;font-weight:600;color:#1d4ed8;">版本 ' + variant.label + '</div>' +
              '<div class="ab-preview-card" id="ab-preview-' + variant.key + '"></div>';
          }).join('');
          variants.forEach(function (variant, idx) {
            var target = $('ab-preview-' + variant.key);
            var data = results[idx];
            if (data && data.ok) {
              renderLineMessagesMock(data.messages, target, variant.key === 'a' && state.mode !== 'sequence');
            } else {
              target.classList.add('empty');
              target.innerHTML = '<div style="padding:18px 12px;color:#92400e;background:#fffbeb;border:1px dashed #f59e0b;border-radius:10px;">版本 ' + variant.label + ' 尚未完成：' + escapeHtml((data && data.error) || '無法建立預覽') + '</div>';
            }
          });
        } else {
          renderLineMessagesMock(dataA.messages, previewEl, state.mode !== 'sequence');
        }
        state.messagePreviewed = failed.length === 0;
        statusEl.textContent = failed.length === 0
          ? '預覽已更新（' + new Date().toLocaleTimeString('zh-TW') + '）'
          : '已顯示可預覽版本；請完成版本 ' + failed.map(function (v) { return v.label; }).join('、') + ' 後再送出';
        updateSendButton();
      })
      .catch(function (e) {
        if (revision !== previewRevision) return;
        state.messagePreviewed = false;
        updateSendButton();
        statusEl.textContent = '網路錯誤：' + e.message;
      });
  }

  // 所有訊息相關欄位變動 → schedulePreview
  [
    'tpl-title', 'tpl-subtitle', 'tpl-coupon-code', 'tpl-disclaimer',
    'tpl-cta-label', 'tpl-cta-url', 'tpl-alt', 'flex-json',
    'b-tpl-title', 'b-tpl-subtitle', 'b-tpl-coupon-code', 'b-tpl-disclaimer',
    'b-tpl-cta-label', 'b-tpl-cta-url', 'b-tpl-alt', 'b-flex-json',
    'c-tpl-title', 'c-tpl-subtitle', 'c-tpl-coupon-code', 'c-tpl-disclaimer',
    'c-tpl-cta-label', 'c-tpl-cta-url', 'c-tpl-alt', 'c-flex-json',
    'email-subject', 'email-from-name', 'email-from-address',
    'msg-alt-text'
  ].forEach(function (id) {
    var el = $(id);
    if (el) el.addEventListener('input', function () {
      if (id === 'msg-alt-text' && state.mode === 'imagemap') imChanged();
      else schedulePreview();
    });
  });

  // 配色盤的色塊在 renderColorPalette() 內各自綁定 input 事件。
  // 另：手動編輯 #flex-json 時 debounce 重建配色盤（避免色塊殘留舊色 / 漏新色）。
  (function () {
    var fj = $('flex-json');
    if (!fj) return;
    var paletteTimer = null;
    fj.addEventListener('input', function () {
      clearTimeout(paletteTimer);
      paletteTimer = setTimeout(renderColorPalette, 600);
    });
  })();

  // ------------------------------------------------------------------
  // 7. render Flex mock (支援 bubble 跟 carousel，含 header/hero/body/footer)
  // ------------------------------------------------------------------
  // 滿版圖文訊息（imagemap）預覽：與 Flex 分開，不套 bubble 的寬度上限／內距／圓角；
  // 維持原比例、顯示每個點擊區，點區域可直接開啟該區網址測試。
  function buildImagemapMock(message) {
    var wrap = document.createElement('div');
    var label = document.createElement('div');
    label.className = 'im-mock-label';
    label.textContent = 'Rich Message（LINE imagemap）預覽 · 寬 1040 基準 · 虛線框為點擊區，點一下可測試連結';
    wrap.appendChild(label);
    var bw = message.baseSize && Number(message.baseSize.width) || 1040;
    var bh = message.baseSize && Number(message.baseSize.height) || 1040;
    var box = document.createElement('div');
    box.className = 'im-mock';
    box.style.aspectRatio = bw + ' / ' + bh;
    var img = document.createElement('img');
    img.alt = message.altText || '';
    img.src = String(message.baseUrl || '') + '/1040';
    box.appendChild(img);
    (message.actions || []).forEach(function (a, i) {
      var area = a.area || {};
      var el;
      if (a.type === 'uri' && /^https?:\/\//i.test(String(a.linkUri || ''))) {
        el = document.createElement('a');
        el.href = a.linkUri;
        el.target = '_blank';
        el.rel = 'noopener noreferrer';
        el.title = (a.label ? a.label + '：' : '') + a.linkUri;
      } else {
        el = document.createElement('span');
        el.className = 'im-mock-area';
        el.title = a.type === 'message' ? '傳送文字：' + (a.text || '') : String(a.linkUri || '');
      }
      el.setAttribute('data-im-mock-area', String(i));
      el.textContent = String(i + 1);
      el.style.left = (area.x / bw * 100) + '%';
      el.style.top = (area.y / bh * 100) + '%';
      el.style.width = (area.width / bw * 100) + '%';
      el.style.height = (area.height / bh * 100) + '%';
      box.appendChild(el);
    });
    wrap.appendChild(box);
    return wrap;
  }

  function renderLineMessagesMock(messages, container, editable) {
    var list = Array.isArray(messages) ? messages : [];
    var onlyImagemap = list.length === 1 && list[0] && list[0].type === 'imagemap';
    container.classList.toggle('is-imagemap', onlyImagemap);
    if (onlyImagemap) {
      container.classList.remove('empty');
      container.innerHTML = '';
      container.appendChild(buildImagemapMock(list[0]));
      return;
    }
    if (list.length === 1 && list[0] && list[0].type === 'flex') {
      renderFlexMock(list[0], container, editable);
      return;
    }
    container.classList.remove('empty');
    container.innerHTML = '';
    if (!list.length) {
      container.classList.add('empty');
      container.textContent = '沒有可預覽的訊息內容';
      return;
    }
    list.forEach(function (message, index) {
      var section = document.createElement('div');
      section.style.marginBottom = index === list.length - 1 ? '0' : '12px';
      var label = document.createElement('div');
      label.style.cssText = 'font-size:11px;color:#6b7280;margin:0 0 5px 3px;';
      label.textContent = '第 ' + (index + 1) + ' 段';
      section.appendChild(label);
      var body = document.createElement('div');
      if (message && message.type === 'text') {
        body.style.cssText = 'background:#fff;border-radius:14px;padding:11px 13px;white-space:pre-wrap;word-break:break-word;line-height:1.5;box-shadow:0 1px 3px rgba(0,0,0,.12);';
        body.textContent = String(message.text || '');
      } else if (message && message.type === 'imagemap') {
        body.appendChild(buildImagemapMock(message));
      } else if (message && message.type === 'image') {
        body.style.cssText = 'background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.12);';
        var image = document.createElement('img');
        image.src = message.previewImageUrl || message.originalContentUrl || '';
        image.alt = '';
        image.style.cssText = 'display:block;width:100%;height:auto;';
        body.appendChild(image);
      } else if (message && message.type === 'video') {
        body.style.cssText = 'position:relative;background:#111;border-radius:14px;overflow:hidden;aspect-ratio:16/9;box-shadow:0 1px 3px rgba(0,0,0,.12);';
        var poster = document.createElement('img');
        poster.src = message.previewImageUrl || '';
        poster.alt = '';
        poster.style.cssText = 'display:block;width:100%;height:100%;object-fit:cover;opacity:.78;';
        body.appendChild(poster);
        var play = document.createElement('div');
        play.textContent = '▶';
        play.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#fff;font-size:34px;';
        body.appendChild(play);
      } else if (message && message.type === 'flex') {
        renderFlexMock(message, body, editable);
      } else {
        body.style.cssText = 'padding:12px;background:#fff;border-radius:12px;color:#92400e;';
        body.textContent = '這一段暫時無法預覽';
      }
      section.appendChild(body);
      container.appendChild(section);
    });
  }

  // 渲染預覽時是否啟用 WYSIWYG 編輯。A/B 的版本 B 卡設 false，
  // 否則點 B 卡編輯會把改動寫進版本 A 的 #flex-json（靜默損壞 A）。
  var renderingEditable = true;
  function renderFlexMock(flexMsg, container, editable) {
    renderingEditable = (editable !== false);
    container.classList.remove('empty');
    container.innerHTML = '';
    if (!flexMsg || flexMsg.type !== 'flex' || !flexMsg.contents) {
      container.classList.add('empty');
      container.textContent = '無法預覽（非 Flex 訊息）';
      return;
    }
    var contents = flexMsg.contents;
    if (contents.type === 'carousel' && Array.isArray(contents.contents)) {
      var hint = document.createElement('div');
      hint.className = 'lm-carousel-hint';
      hint.textContent = 'Carousel · 共 ' + contents.contents.length +
        ' 張卡片（手機上是橫向滑動，這裡改為上下展示方便檢視）';
      container.appendChild(hint);
      var carouselDiv = document.createElement('div');
      carouselDiv.className = 'lm-carousel';
      contents.contents.forEach(function (bubble, idx) {
        var bubbleDiv = document.createElement('div');
        bubbleDiv.className = 'lm-bubble-in-carousel';
        var label = document.createElement('div');
        label.className = 'lm-bubble-num';
        label.textContent = String(idx + 1);
        bubbleDiv.appendChild(label);
        // path relative to flexMsg.contents: ['contents', idx]
        renderBubble(bubble, bubbleDiv, ['contents', idx]);
        carouselDiv.appendChild(bubbleDiv);
      });
      container.appendChild(carouselDiv);
      return;
    }
    // single bubble：path 起點是 bubble 本身（相對於 flexMsg.contents）
    renderBubble(contents, container, []);
  }

  function renderBubble(bubble, container, path) {
    if (!bubble || typeof bubble !== 'object') return;
    path = path || [];
    // header
    if (bubble.header && Array.isArray(bubble.header.contents)) {
      var headerDiv = document.createElement('div');
      headerDiv.className = 'lm-header';
      applyBoxStyle(bubble.header, headerDiv);
      bubble.header.contents.forEach(function (c, idx) {
        renderFlexComponent(c, headerDiv, path.concat(['header', 'contents', idx]));
      });
      container.appendChild(headerDiv);
    }
    // hero — 跳過 url 含 REPLACE_* 的 placeholder（避免預覽留白佔位）
    if (bubble.hero && bubble.hero.url && !/REPLACE_[A-Z0-9_]+/i.test(bubble.hero.url)) {
      var heroDiv = document.createElement('div');
      heroDiv.className = 'lm-hero';
      var img = document.createElement('img');
      img.src = bubble.hero.url;
      img.alt = '';
      heroDiv.appendChild(img);
      container.appendChild(heroDiv);
    }
    // body
    if (bubble.body && Array.isArray(bubble.body.contents)) {
      var bodyDiv = document.createElement('div');
      bodyDiv.className = 'lm-body';
      applyBoxStyle(bubble.body, bodyDiv);
      bubble.body.contents.forEach(function (c, idx) {
        renderFlexComponent(c, bodyDiv, path.concat(['body', 'contents', idx]));
      });
      container.appendChild(bodyDiv);
    }
    // footer
    if (bubble.footer && Array.isArray(bubble.footer.contents)) {
      var footerDiv = document.createElement('div');
      footerDiv.className = 'lm-footer';
      applyBoxStyle(bubble.footer, footerDiv);
      bubble.footer.contents.forEach(function (c, idx) {
        renderFlexComponent(c, footerDiv, path.concat(['footer', 'contents', idx]));
      });
      container.appendChild(footerDiv);
    }
  }

  function applyBoxStyle(box, el) {
    if (!box) return;
    if (box.backgroundColor) el.style.background = box.backgroundColor;
    if (box.borderWidth && box.borderColor) {
      el.style.border = box.borderWidth + ' solid ' + box.borderColor;
    }
    if (box.cornerRadius) {
      el.style.borderRadius =
        typeof box.cornerRadius === 'string' && /px$/.test(box.cornerRadius)
          ? box.cornerRadius
          : '8px';
    }
    if (box.paddingAll != null) el.style.padding = mapFlexSpacing(box.paddingAll);
    if (box.paddingTop != null) el.style.paddingTop = mapFlexSpacing(box.paddingTop);
    if (box.paddingBottom != null) el.style.paddingBottom = mapFlexSpacing(box.paddingBottom);
    if (box.paddingStart != null) el.style.paddingLeft = mapFlexSpacing(box.paddingStart);
    if (box.paddingEnd != null) el.style.paddingRight = mapFlexSpacing(box.paddingEnd);
    if (box.layout === 'horizontal' || box.layout === 'baseline') {
      el.style.display = 'flex';
      el.style.flexDirection = 'row';
      if (box.layout === 'baseline') el.style.alignItems = 'baseline';
      if (box.spacing) el.style.gap = mapFlexSpacing(box.spacing);
    }
  }

  function renderFlexComponent(c, parent, path) {
    if (!c || typeof c !== 'object') return;
    path = path || [];
    if (c.type === 'text') {
      var t = document.createElement('div');
      var isTitle = (c.weight === 'bold' && (c.size === 'xl' || c.size === 'xxl'));
      t.className = isTitle ? 'lm-title' : 'lm-subtitle';
      if (c.color) t.style.color = c.color;
      if (c.size) t.style.fontSize = mapFlexSize(c.size);
      if (c.weight === 'bold') t.style.fontWeight = '700';
      if (c.align === 'center') t.style.textAlign = 'center';
      else if (c.align === 'end') t.style.textAlign = 'right';
      else if (c.align === 'start') t.style.textAlign = 'left';
      if (c.margin) t.style.marginTop = mapFlexSpacing(c.margin);
      if (c.lineSpacing) t.style.lineHeight = '1.55';
      if (c.wrap) t.style.whiteSpace = 'pre-wrap';
      if (c.flex !== undefined) t.style.flex = String(c.flex);
      t.textContent = String(c.text || '');
      // WYSIWYG：text 可直接編輯 + focus 顯示 floating toolbar（非編輯預覽則純顯示）
      if (renderingEditable) {
        t.contentEditable = 'true';
        t.dataset.editPath = JSON.stringify(path.concat(['text']));
        t.classList.add('lm-editable');
        t.addEventListener('input', onPreviewTextEdit);
        t.addEventListener('keydown', preventEditorEnter);
        t.addEventListener('focus', function () { showTextFormatToolbar(t); });
      }
      parent.appendChild(t);
      return;
    }
    if (c.type === 'separator') {
      var s = document.createElement('div');
      s.className = 'lm-separator';
      if (c.color) s.style.background = c.color;
      if (c.margin) s.style.marginTop = mapFlexSpacing(c.margin);
      parent.appendChild(s);
      return;
    }
    if (c.type === 'image' && c.url) {
      // 跳過 REPLACE_ placeholder URL（避免預覽留破圖）
      if (/REPLACE_[A-Z0-9_]+/i.test(c.url)) return;
      var imgWrap = document.createElement('div');
      imgWrap.className = 'lm-inline-image';
      if (c.margin) imgWrap.style.marginTop = mapFlexSpacing(c.margin);
      // aspectRatio 預設 20:13；aspectMode cover 不撐爆 layout
      var ar = (typeof c.aspectRatio === 'string' && /^\d+:\d+$/.test(c.aspectRatio))
        ? c.aspectRatio.replace(':', '/')
        : '20/13';
      imgWrap.style.aspectRatio = ar;
      var img = document.createElement('img');
      img.src = c.url;
      img.alt = '';
      if (c.aspectMode === 'fit') img.style.objectFit = 'contain';
      else img.style.objectFit = 'cover';
      imgWrap.appendChild(img);
      attachDeleteButton(imgWrap, path, '圖片');
      parent.appendChild(imgWrap);
      return;
    }
    if (c.type === 'box' && c.action && c.action.type === 'uri') {
      // CTA 模擬：黃底深字 — 改用 div 而非 a，避免 click 跳轉 + 支援 contenteditable
      var btn = document.createElement('div');
      btn.className = 'lm-cta' + (renderingEditable ? ' lm-editable' : '');
      btn.setAttribute('role', 'button');
      if (c.backgroundColor) btn.style.background = c.backgroundColor;
      if (c.margin) btn.style.marginTop = mapFlexSpacing(c.margin);
      // 找第一個 text child 的 index 跟 label
      var label = '';
      var labelIdx = -1;
      if (Array.isArray(c.contents)) {
        for (var i = 0; i < c.contents.length; i++) {
          if (c.contents[i] && c.contents[i].type === 'text' && c.contents[i].text) {
            label = c.contents[i].text;
            labelIdx = i;
            if (c.contents[i].color) btn.style.color = c.contents[i].color;
            break;
          }
        }
      }
      btn.textContent = label || (c.action.label || 'OPEN');
      // WYSIWYG：CTA 文字可直接編輯（改第一個 text child）
      if (labelIdx >= 0 && renderingEditable) {
        btn.contentEditable = 'true';
        btn.dataset.editPath = JSON.stringify(path.concat(['contents', labelIdx, 'text']));
        btn.addEventListener('input', onPreviewTextEdit);
        btn.addEventListener('keydown', preventEditorEnter);
        // 點按鈕也要叫出格式工具列：色＝按鈕文字、框＝按鈕底色
        btn.addEventListener('focus', function () { showTextFormatToolbar(btn); });
      }
      attachDeleteButton(btn, path, '按鈕');
      parent.appendChild(btn);
      return;
    }
    if (c.type === 'button' && c.action) {
      var b = document.createElement('a');
      b.className = 'lm-cta';
      b.href = (c.action && c.action.uri) || '#';
      b.target = '_blank';
      b.rel = 'noopener';
      b.textContent = (c.action && c.action.label) || 'OPEN';
      if (c.color) b.style.background = c.color;
      if (c.margin) b.style.marginTop = mapFlexSpacing(c.margin);
      parent.appendChild(b);
      return;
    }
    if (c.type === 'box' && Array.isArray(c.contents)) {
      var sub = document.createElement('div');
      sub.className = 'lm-box';
      applyBoxStyle(c, sub);
      if (c.margin) sub.style.marginTop = mapFlexSpacing(c.margin);
      if (c.flex !== undefined) sub.style.flex = String(c.flex);
      c.contents.forEach(function (cc, idx) {
        renderFlexComponent(cc, sub, path.concat(['contents', idx]));
      });
      attachDeleteButton(sub, path, '區塊');
      parent.appendChild(sub);
    }
  }

  // 元件控制列（↑ ↓ ✕）：給 image / CTA / 內嵌 box 加 hover-able 控制鈕組
  function attachDeleteButton(el, componentPath, label) {
    if (!renderingEditable) return; // 非編輯預覽（如 A/B 的 B 卡）不掛刪除/移動控制
    attachComponentControls(el, componentPath, label);
  }

  function attachComponentControls(el, componentPath, label) {
    if (!Array.isArray(componentPath) || componentPath.length < 1) return;
    if (window.getComputedStyle(el).position === 'static') {
      el.style.position = 'relative';
    }
    var wrap = document.createElement('div');
    wrap.className = 'lm-comp-ctrls';
    // 控制列是 UI 不是內容：關掉可編輯，游標不會跑進去、也不會被選取/複製
    wrap.contentEditable = 'false';
    wrap.setAttribute('data-ui', '1');

    var stopMD = function (e) { e.preventDefault(); e.stopPropagation(); };

    var up = document.createElement('button');
    up.type = 'button';
    up.className = 'lm-ctrl-btn';
    up.textContent = '↑';
    up.title = '上移此' + (label || '元件');
    up.setAttribute('aria-label', '上移');
    up.addEventListener('mousedown', stopMD);
    up.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      moveComponentAtPath(componentPath, 'up');
    });

    var down = document.createElement('button');
    down.type = 'button';
    down.className = 'lm-ctrl-btn';
    down.textContent = '↓';
    down.title = '下移此' + (label || '元件');
    down.setAttribute('aria-label', '下移');
    down.addEventListener('mousedown', stopMD);
    down.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      moveComponentAtPath(componentPath, 'down');
    });

    var del = document.createElement('button');
    del.type = 'button';
    del.className = 'lm-ctrl-btn lm-ctrl-del';
    del.textContent = '×';
    del.title = '刪除此' + (label || '元件');
    del.setAttribute('aria-label', '刪除' + (label || '元件'));
    del.addEventListener('mousedown', stopMD);
    del.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      if (!confirm('確定刪除這個' + (label || '元件') + '？')) return;
      deleteComponentAtPath(componentPath);
    });

    wrap.appendChild(up);
    wrap.appendChild(down);
    wrap.appendChild(del);
    el.appendChild(wrap);
  }

  function moveComponentAtPath(componentPath, direction) {
    try {
      var textarea = $('flex-json');
      var parsed = JSON.parse(textarea.value);
      if (!Array.isArray(componentPath) || componentPath.length < 1) return;
      var parentPath = componentPath.slice(0, -1);
      var idx = componentPath[componentPath.length - 1];
      var ref = parsed.contents;
      for (var i = 0; i < parentPath.length; i++) ref = ref[parentPath[i]];
      if (!Array.isArray(ref)) {
        alert('找不到容器陣列。');
        return;
      }
      var swapIdx = direction === 'up' ? idx - 1 : idx + 1;
      if (swapIdx < 0 || swapIdx >= ref.length) {
        alert(direction === 'up' ? '已經在最上面了。' : '已經在最下面了。');
        return;
      }
      var tmp = ref[swapIdx];
      ref[swapIdx] = ref[idx];
      ref[idx] = tmp;
      textarea.value = JSON.stringify(parsed, null, 2);
      saveDraft();
      hideTextFormatToolbar();
      schedulePreview();
    } catch (e) {
      console.warn('moveComponentAtPath failed:', e && e.message);
      alert('移動失敗：' + (e && e.message));
    }
  }

  function deleteComponentAtPath(componentPath) {
    try {
      var textarea = $('flex-json');
      var parsed = JSON.parse(textarea.value);
      if (!Array.isArray(componentPath) || componentPath.length < 1) return;
      var parentPath = componentPath.slice(0, -1);
      var idx = componentPath[componentPath.length - 1];
      var ref = parsed.contents;
      for (var i = 0; i < parentPath.length; i++) ref = ref[parentPath[i]];
      if (!Array.isArray(ref)) {
        alert('找不到容器陣列，無法刪除。');
        return;
      }
      if (ref.length <= 1) {
        alert('這個區塊只剩一個元件，請先新增其他元件才能刪除（LINE Flex 規範：box.contents 不可為空）。');
        return;
      }
      ref.splice(idx, 1);
      textarea.value = JSON.stringify(parsed, null, 2);
      saveDraft();
      hideTextFormatToolbar();
      schedulePreview();
      try { scanJsonImagesAndUrls(); } catch (e) {}
    } catch (e) {
      console.warn('deleteComponentAtPath failed:', e && e.message);
      alert('刪除失敗：' + (e && e.message));
    }
  }

  // ----- WYSIWYG：preview 內 text 編輯時自動 sync 回 JSON textarea -----
  var previewEditTimer = null;
  // 讀可編輯元素的純文字：跳過控制列（.lm-comp-ctrls 的 ↑ ↓ ×）等 UI 子節點。
  // 直接用 textContent 會把控制鈕的符號一起吃進去，存進 JSON 後真的送到用戶手機
  // （實例：按鈕文字變成「立即訂位領取 ↑↓×」）。
  function readEditableText(el) {
    var out = '';
    for (var i = 0; i < el.childNodes.length; i++) {
      var node = el.childNodes[i];
      if (node.nodeType === 3) { out += node.nodeValue; continue; }      // 文字節點
      if (node.nodeType !== 1) continue;
      if (node.classList && (node.classList.contains('lm-comp-ctrls') ||
                             node.classList.contains('lm-ctrl-btn'))) continue; // UI，不是內容
      out += readEditableText(node);
    }
    return out;
  }

  function onPreviewTextEdit(e) {
    var el = e.currentTarget;
    if (previewEditTimer) clearTimeout(previewEditTimer);
    previewEditTimer = setTimeout(function () {
      try {
        var path = JSON.parse(el.dataset.editPath || '[]');
        var newText = readEditableText(el);
        var textarea = $('flex-json');
        var parsed = JSON.parse(textarea.value);
        if (parsed && parsed.contents) {
          setJsonAtPath(parsed.contents, path, newText);
          textarea.value = JSON.stringify(parsed, null, 2);
          saveDraft();
          // 不 re-render preview（保留 cursor）
        }
      } catch (err) {
        console.warn('preview edit sync failed:', err && err.message);
      }
    }, 350);
  }

  function preventEditorEnter(e) {
    // 阻止 Enter 在 contenteditable 內插入 <div>/<br>，改為 blur 結束編輯
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      e.currentTarget.blur();
    }
  }

  function setJsonAtPath(root, path, value) {
    if (!Array.isArray(path) || path.length === 0) return;
    var ref = root;
    for (var i = 0; i < path.length - 1; i++) {
      if (ref == null) return;
      ref = ref[path[i]];
    }
    if (ref != null) ref[path[path.length - 1]] = value;
  }

  // ------------------------------------------------------------------
  // Floating text format toolbar
  // ------------------------------------------------------------------
  var currentEditingText = null;
  // 使用者手動拖過 toolbar 後，切換不同 text 不再 reset 位置；按 ✕ 關閉才會重置
  var toolbarUserPositioned = false;

  function showTextFormatToolbar(textEl) {
    currentEditingText = textEl;
    var tb = $('text-format-toolbar');
    if (!tb) return;
    tb.hidden = false;
    if (!toolbarUserPositioned) {
      // 先量 toolbar 實際尺寸（hidden=false 才有 offsetWidth/Height）
      var rect = textEl.getBoundingClientRect();
      var tbWidth = tb.offsetWidth || 0;
      var tbHeight = tb.offsetHeight || 44;
      var gap = 10;
      // 上方候選 vs 下方候選；確保都在 viewport 內
      var topAbove = rect.top + window.scrollY - tbHeight - gap;
      var topBelow = rect.bottom + window.scrollY + gap;
      var minTop = window.scrollY + 12;
      var maxTop = window.scrollY + window.innerHeight - tbHeight - 12;
      // 預設放上方；上方空間不夠（會超出 viewport 上邊）→ 改放下方
      var top = (topAbove < minTop) ? topBelow : topAbove;
      top = Math.max(minTop, Math.min(maxTop, top));
      tb.style.top = top + 'px';
      // left：跟文字左對齊，clamp 在 viewport [12, vw - tbW - 12]
      var maxLeft = window.scrollX + window.innerWidth - tbWidth - 12;
      var minLeft = window.scrollX + 12;
      var desiredLeft = rect.left + window.scrollX;
      var clampedLeft = Math.max(minLeft, Math.min(maxLeft, desiredLeft));
      tb.style.left = clampedLeft + 'px';
    }
    syncToolbarFromText(textEl);
  }

  function syncToolbarFromText(textEl) {
    var tb = $('text-format-toolbar');
    if (!tb) return;
    try {
      var path = JSON.parse(textEl.dataset.editPath || '[]');
      if (path.length === 0) return;
      var parsed = JSON.parse($('flex-json').value);
      var nodePath = path.slice(0, -1); // 移除 'text' segment 到 text node 本身
      var ref = parsed.contents;
      for (var i = 0; i < nodePath.length; i++) ref = ref[nodePath[i]];
      if (!ref) return;
      tb.querySelector('.tft-size').value = ref.size || 'md';
      tb.querySelector('.tft-color').value = normalizeHexColor(ref.color);
      tb.querySelector('.tft-bold').classList.toggle('active', ref.weight === 'bold');
      ['start', 'center', 'end'].forEach(function (a) {
        var btn = tb.querySelector('[data-action="align-' + a + '"]');
        if (btn) btn.classList.toggle('active', ref.align === a);
      });
      // 框背景色：父 box 在 path.slice(0, -3) (剝掉 'text', idx, 'contents')
      var bgInput = tb.querySelector('.tft-box-bg');
      if (bgInput) {
        var parentBox = getParentBoxFromPath(parsed, path);
        bgInput.value = normalizeHexColor(parentBox && parentBox.backgroundColor, '#ffffff');
      }
    } catch (e) {}
  }

  // 找 path 對應 text 所在的 box（path = [..., 'contents', idx, 'text']）
  function getParentBoxFromPath(parsed, path) {
    if (!Array.isArray(path) || path.length < 3) return null;
    var boxPath = path.slice(0, -3); // 剝掉 'text', idx, 'contents'
    var ref = parsed.contents;
    for (var i = 0; i < boxPath.length; i++) {
      if (ref == null) return null;
      ref = ref[boxPath[i]];
    }
    return ref || null;
  }

  function handleBoxBgChange(val) {
    if (!currentEditingText) return;
    try {
      var path = JSON.parse(currentEditingText.dataset.editPath || '[]');
      if (path.length < 3) return;
      var textarea = $('flex-json');
      var parsed = JSON.parse(textarea.value);
      var parentBox = getParentBoxFromPath(parsed, path);
      if (!parentBox || typeof parentBox !== 'object') return;
      if (!val) delete parentBox.backgroundColor;
      else parentBox.backgroundColor = val;
      textarea.value = JSON.stringify(parsed, null, 2);
      saveDraft();
      // DOM 即時 reflect：CTA 按鈕自己就是該 box，其餘抓父容器
      var boxEl = currentEditingText.classList && currentEditingText.classList.contains('lm-cta')
        ? currentEditingText
        : currentEditingText.parentNode;
      if (boxEl) boxEl.style.background = val || '';
    } catch (e) {
      console.warn('handleBoxBgChange failed:', e && e.message);
    }
  }

  function normalizeHexColor(c, fallback) {
    var fb = fallback || '#1f2937';
    if (typeof c !== 'string') return fb;
    var m = c.match(/^#([0-9a-f]{6}|[0-9a-f]{3})$/i);
    if (!m) return fb;
    if (m[1].length === 3) {
      return '#' + m[1].split('').map(function (x) { return x + x; }).join('');
    }
    return c.toLowerCase();
  }

  // ===== 配色盤：列出整張卡用到的所有顏色，任一可改、全域套用 =====
  // 只接受 3 或 6 碼 HEX，統一展開成 6 碼小寫（#fff 與 #ffffff 視為同色，4/5/8 碼一律排除）
  function expandHex(hex) {
    if (typeof hex !== 'string') return '';
    var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex);
    if (!m) return '';
    var h = m[1];
    if (h.length === 3) h = h.split('').map(function (x) { return x + x; }).join('');
    return '#' + h.toLowerCase();
  }
  // 收集所有顏色：key = 展開後 6 碼 hex，value = { bg, text, border }
  function collectAllColors(node, acc) {
    if (Array.isArray(node)) { node.forEach(function (x) { collectAllColors(x, acc); }); return; }
    if (!node || typeof node !== 'object') return;
    function note(val, kind) {
      var k = expandHex(val);
      if (!k) return;
      acc[k] = acc[k] || { bg: 0, text: 0, border: 0 };
      acc[k][kind]++;
    }
    note(node.backgroundColor, 'bg');
    note(node.borderColor, 'border');
    // separator 的 color 視為框線色，其餘 color 視為文字色
    if (node.type === 'separator') note(node.color, 'border');
    else note(node.color, 'text');
    Object.keys(node).forEach(function (key) {
      if (node[key] && typeof node[key] === 'object') collectAllColors(node[key], acc);
    });
  }
  // 全域換色：所有等於 fromHex 的 backgroundColor / color / borderColor 換成 toHex
  function deepReplaceAnyColor(node, fromHex, toHex) {
    if (Array.isArray(node)) { node.forEach(function (x) { deepReplaceAnyColor(x, fromHex, toHex); }); return; }
    if (!node || typeof node !== 'object') return;
    var from6 = expandHex(fromHex);
    ['backgroundColor', 'color', 'borderColor'].forEach(function (prop) {
      // 用展開後的 6 碼比對，#fff 也能對到 #ffffff
      if (typeof node[prop] === 'string' && from6 && expandHex(node[prop]) === from6) {
        node[prop] = toHex;
      }
    });
    Object.keys(node).forEach(function (key) {
      if (node[key] && typeof node[key] === 'object') deepReplaceAnyColor(node[key], fromHex, toHex);
    });
  }
  function colorRoleLabel(roles) {
    var parts = [];
    if (roles.bg) parts.push('底色');
    if (roles.text) parts.push('文字');
    if (roles.border) parts.push('框線');
    return parts.join('＋') || '顏色';
  }
  // 重建配色盤（模板載入 / 切到 flex_json 時呼叫）
  function renderColorPalette() {
    var box = $('color-palette-box');
    var pal = $('color-palette');
    if (!box || !pal) return;
    var ta = $('flex-json');
    var acc = {};
    if (state.mode === 'flex_json' && ta) {
      try { collectAllColors(JSON.parse(ta.value), acc); } catch (e) {}
    }
    var hexes = Object.keys(acc);
    if (hexes.length === 0) { box.hidden = true; pal.innerHTML = ''; return; }
    hexes.sort(function (a, b) {
      return (acc[b].bg + acc[b].text + acc[b].border) - (acc[a].bg + acc[a].text + acc[a].border);
    });
    pal.innerHTML = '';
    hexes.forEach(function (hex) {
      var roles = acc[hex];
      var total = roles.bg + roles.text + roles.border;
      var sw = document.createElement('div');
      sw.className = 'cp-swatch';
      var inp = document.createElement('input');
      inp.type = 'color';
      inp.value = normalizeHexColor(hex, '#000000');
      inp.dataset.color = inp.value;
      var meta = document.createElement('div');
      meta.className = 'cp-meta';
      var role = document.createElement('span');
      role.className = 'cp-role';
      role.textContent = colorRoleLabel(roles);
      var use = document.createElement('span');
      use.className = 'cp-use';
      use.textContent = '用在 ' + total + ' 處';
      meta.appendChild(role);
      meta.appendChild(use);
      inp.addEventListener('input', function (e) {
        var from = inp.dataset.color;
        var to = e.target.value;
        if (!from || from.toLowerCase() === to.toLowerCase()) return;
        var flex;
        try { flex = JSON.parse(ta.value); } catch (err) { return; }
        deepReplaceAnyColor(flex, from, to);
        ta.value = JSON.stringify(flex, null, 2);
        inp.dataset.color = to;
        saveDraft();
        schedulePreview();
      });
      sw.appendChild(inp);
      sw.appendChild(meta);
      pal.appendChild(sw);
    });
    box.hidden = false;
  }

  function hideTextFormatToolbar() {
    var tb = $('text-format-toolbar');
    if (tb) tb.hidden = true;
    currentEditingText = null;
    // 關閉時重置「手動定位」狀態，下次打開回到「跟著文字」模式
    toolbarUserPositioned = false;
  }

  // 點外面 hide（但 toolbar 內部、預覽內 editable 點擊都不 hide）
  document.addEventListener('mousedown', function (e) {
    var tb = $('text-format-toolbar');
    if (!tb || tb.hidden) return;
    if (tb.contains(e.target)) return;
    if (e.target.classList && e.target.classList.contains('lm-editable')) return;
    hideTextFormatToolbar();
  });

  // toolbar 內部 mousedown 不要 blur text（保留 cursor）
  (function bindToolbar() {
    var tb = document.getElementById('text-format-toolbar');
    if (!tb) return;
    tb.addEventListener('mousedown', function (e) {
      // 排除 select / input — 它們要正常 focus
      var tag = e.target.tagName;
      if (tag === 'SELECT' || tag === 'INPUT') return;
      e.preventDefault();
    });
    // 字級
    tb.querySelector('.tft-size').addEventListener('change', function (e) {
      handleStyleChange('size', e.target.value);
    });
    // 顏色（input 事件即時 reflect）
    tb.querySelector('.tft-color').addEventListener('input', function (e) {
      handleStyleChange('color', e.target.value);
    });
    // 粗體 toggle
    tb.querySelector('.tft-bold').addEventListener('click', function () {
      var btn = tb.querySelector('.tft-bold');
      var bold = btn.classList.contains('active');
      handleStyleChange('weight', bold ? null : 'bold');
      btn.classList.toggle('active', !bold);
    });
    // 對齊
    ['start', 'center', 'end'].forEach(function (a) {
      var btn = tb.querySelector('[data-action="align-' + a + '"]');
      if (!btn) return;
      btn.addEventListener('click', function () {
        // 互斥 active 三選一
        ['start', 'center', 'end'].forEach(function (b) {
          var x = tb.querySelector('[data-action="align-' + b + '"]');
          if (x) x.classList.toggle('active', b === a);
        });
        handleStyleChange('align', a);
      });
    });
    // 加上方 / 加下方 / 加區塊 / 加圖片 / 上移 / 下移 / 刪除一列 / 關閉
    var rowActions = {
      'add-above': 1, 'add-below': 1, 'add-box': 1, 'add-image': 1,
      'move-up': 1, 'move-down': 1, 'delete-row': 1, 'close': 1
    };
    tb.querySelectorAll('.tft-btn[data-action]').forEach(function (btn) {
      var act = btn.getAttribute('data-action');
      if (!rowActions[act]) return;
      btn.addEventListener('click', function () {
        if (act === 'close') { hideTextFormatToolbar(); return; }
        if (act === 'add-image') { triggerImageUpload(); return; }
        handleRowAction(act);
      });
    });
    // 框背景色（input 即時 reflect 到所在 box 的 backgroundColor）
    var bgInput = tb.querySelector('.tft-box-bg');
    if (bgInput) {
      bgInput.addEventListener('input', function (e) {
        handleBoxBgChange(e.target.value);
      });
    }
    // ＋圖 觸發隱藏 file input
    var imgFile = document.getElementById('tft-image-file');
    if (imgFile) {
      imgFile.addEventListener('change', function (e) {
        var f = e.target.files && e.target.files[0];
        if (f) uploadAndInsertImage(f);
        e.target.value = ''; // 清空讓同檔可再選
      });
    }
    // 拖曳把手 — 按住 grip 自由移動 toolbar
    var grip = tb.querySelector('.tft-grip');
    if (grip) {
      var dragging = false;
      var dragOffsetX = 0;
      var dragOffsetY = 0;
      grip.addEventListener('mousedown', function (e) {
        dragging = true;
        // 計算 cursor 對 toolbar 左上角的偏移（拖拉時保持相對位置）
        var rect = tb.getBoundingClientRect();
        dragOffsetX = e.clientX - rect.left;
        dragOffsetY = e.clientY - rect.top;
        tb.classList.add('dragging');
        document.body.style.userSelect = 'none';
        e.preventDefault();
        e.stopPropagation();
      });
      document.addEventListener('mousemove', function (e) {
        if (!dragging) return;
        var newLeft = e.clientX + window.scrollX - dragOffsetX;
        var newTop = e.clientY + window.scrollY - dragOffsetY;
        // clamp 在 viewport 內，避免拖出畫面找不回來
        var tbWidth = tb.offsetWidth || 0;
        var tbHeight = tb.offsetHeight || 0;
        var minLeft = window.scrollX + 4;
        var maxLeft = window.scrollX + window.innerWidth - tbWidth - 4;
        var minTop = window.scrollY + 4;
        var maxTop = window.scrollY + window.innerHeight - tbHeight - 4;
        tb.style.left = Math.max(minLeft, Math.min(maxLeft, newLeft)) + 'px';
        tb.style.top = Math.max(minTop, Math.min(maxTop, newTop)) + 'px';
      });
      document.addEventListener('mouseup', function () {
        if (!dragging) return;
        dragging = false;
        tb.classList.remove('dragging');
        document.body.style.userSelect = '';
        toolbarUserPositioned = true; // 拖過後切 text 不再自動跑回去
      });
    }
  })();

  function triggerImageUpload() {
    if (!currentEditingText) return;
    var imgFile = document.getElementById('tft-image-file');
    if (imgFile) imgFile.click();
  }

  function uploadAndInsertImage(file) {
    if (!currentEditingText) return;
    if (file.size > 2 * 1024 * 1024) {
      alert('圖片太大（>2MB），請壓縮後再上傳。');
      return;
    }
    var savedTextEl = currentEditingText; // 上傳期間 toolbar 可能消失，保險快取
    var fd = new FormData();
    fd.append('hero', file);
    fetch('/admin/broadcast/hero/upload', { method: 'POST', body: fd })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.ok || !data.url) {
          alert('圖片上傳失敗：' + (data.error || ''));
          return;
        }
        insertImageRow(savedTextEl, data.url, data.mediaId);
      })
      .catch(function (e) { alert('上傳錯誤：' + (e && e.message)); });
  }

  function insertImageRow(textEl, imageUrl, mediaId) {
    try {
      var path = JSON.parse(textEl.dataset.editPath || '[]');
      if (path.length < 2) return;
      var idxPos = path.length - 2;
      var idx = path[idxPos];
      var parentPath = path.slice(0, idxPos);
      var textarea = $('flex-json');
      var parsed = JSON.parse(textarea.value);
      var ref = parsed.contents;
      for (var i = 0; i < parentPath.length; i++) ref = ref[parentPath[i]];
      if (!Array.isArray(ref)) {
        alert('無法在這裡插入圖片（非陣列容器）。');
        return;
      }
      var newImage = {
        type: 'image',
        url: imageUrl,
        size: 'full',
        aspectMode: 'cover',
        aspectRatio: '20:13',
        margin: 'md'
      };
      ref.splice(idx + 1, 0, newImage);
      textarea.value = JSON.stringify(parsed, null, 2);
      saveDraft();
      hideTextFormatToolbar();
      // 重 render preview + 重 scan 圖片 helper（讓上傳的圖出現在助手列）
      schedulePreview();
      try { scanJsonImagesAndUrls(); } catch (e) {}
    } catch (e) {
      console.warn('insertImageRow failed:', e && e.message);
      alert('插入圖片失敗：' + (e && e.message));
    }
  }

  // style 操作：JSON sync + DOM 即時 update（不 re-render preview，保留 focus / cursor）
  function handleStyleChange(prop, val) {
    if (!currentEditingText) return;
    try {
      var path = JSON.parse(currentEditingText.dataset.editPath || '[]');
      if (path.length === 0) return;
      var nodePath = path.slice(0, -1);
      var textarea = $('flex-json');
      var parsed = JSON.parse(textarea.value);
      var ref = parsed.contents;
      for (var i = 0; i < nodePath.length; i++) ref = ref[nodePath[i]];
      if (!ref) return;
      if (val == null) delete ref[prop];
      else ref[prop] = val;
      textarea.value = JSON.stringify(parsed, null, 2);
      saveDraft();
      // DOM 即時 reflect
      if (prop === 'size') currentEditingText.style.fontSize = mapFlexSize(val);
      else if (prop === 'color') currentEditingText.style.color = val || '';
      else if (prop === 'weight') currentEditingText.style.fontWeight = val === 'bold' ? '700' : '';
      else if (prop === 'align') {
        currentEditingText.style.textAlign =
          val === 'center' ? 'center' :
          val === 'end' ? 'right' :
          val === 'start' ? 'left' : '';
      }
    } catch (e) {
      console.warn('handleStyleChange failed:', e && e.message);
    }
  }

  // row 操作：改 JSON 後 re-render preview（新加 row 沒 DOM element 必須重 render）
  function handleRowAction(action) {
    if (!currentEditingText) return;
    try {
      var path = JSON.parse(currentEditingText.dataset.editPath || '[]');
      if (path.length < 2) return;
      // path = [..., contents_key, idx, 'text']
      var idxPos = path.length - 2;
      var idx = path[idxPos];
      var parentPath = path.slice(0, idxPos);
      var textarea = $('flex-json');
      var parsed = JSON.parse(textarea.value);
      var ref = parsed.contents;
      for (var i = 0; i < parentPath.length; i++) ref = ref[parentPath[i]];
      if (!Array.isArray(ref)) {
        alert('這個 text 不在 array 內，無法插入或刪除一列。');
        return;
      }
      if (action === 'move-up') {
        if (idx <= 0) { alert('已經在最上面了。'); return; }
        var tmp = ref[idx - 1];
        ref[idx - 1] = ref[idx];
        ref[idx] = tmp;
      } else if (action === 'move-down') {
        if (idx >= ref.length - 1) { alert('已經在最下面了。'); return; }
        var tmp2 = ref[idx + 1];
        ref[idx + 1] = ref[idx];
        ref[idx] = tmp2;
      } else if (action === 'add-above' || action === 'add-below') {
        var newText = { type: 'text', text: '點此編輯', size: 'md', color: '#1f2937', wrap: true };
        var insertIdx = action === 'add-above' ? idx : idx + 1;
        ref.splice(insertIdx, 0, newText);
      } else if (action === 'add-box') {
        var newBox = {
          type: 'box',
          layout: 'vertical',
          backgroundColor: '#FFF7D6',
          paddingAll: 'md',
          cornerRadius: '8px',
          margin: 'md',
          contents: [
            { type: 'text', text: '點此編輯區塊文字', size: 'md', color: '#1f2937', wrap: true }
          ]
        };
        ref.splice(idx + 1, 0, newBox);
      } else if (action === 'delete-row') {
        if (ref.length <= 1) {
          alert('這個 box 只有一列，不可刪除（會破壞 LINE Flex 規範）。');
          return;
        }
        ref.splice(idx, 1);
      }
      textarea.value = JSON.stringify(parsed, null, 2);
      saveDraft();
      hideTextFormatToolbar();
      schedulePreview();
    } catch (e) {
      console.warn('handleRowAction failed:', e && e.message);
    }
  }

  function mapFlexSize(s) {
    var m = { xs: '11px', sm: '13px', md: '14px', lg: '17px', xl: '19px', xxl: '24px', '3xl': '28px' };
    return m[s] || '14px';
  }

  function mapFlexSpacing(s) {
    if (typeof s === 'string' && /px$/.test(s)) return s;
    var m = { none: '0', xs: '4px', sm: '8px', md: '12px', lg: '18px', xl: '24px', xxl: '32px' };
    return m[s] || '0';
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  // ------------------------------------------------------------------
  // 7b. test push（單筆，真的打 LINE API）
  // ------------------------------------------------------------------
  $('btn-test-push').addEventListener('click', function () {
    var channel = getActiveChannel();
    if (channel === 'line' && !INIT.hasLineToken) {
      alert('尚未設定 LINE_CHANNEL_ACCESS_TOKEN，無法送出。');
      return;
    }
    var statusEl = $('test-push-status');
    var cfg = collectSelectedTestMessageConfig();
    if (cfg.mode === 'flex_json' && cfg.flex === null) {
      statusEl.textContent = 'JSON 格式錯誤：' + cfg._parseError;
      return;
    }
    statusEl.textContent = '送出中…';
    var body = { message_config: cfg, channel: channel };
    if (channel === 'email') {
      var emailInput = $('test-email');
      var targetEmail = emailInput && emailInput.value ? emailInput.value.trim() : '';
      if (!targetEmail) { statusEl.textContent = '請填收件 email'; return; }
      body.test_email = targetEmail;
      body.email_subject = ($('email-subject') && $('email-subject').value || '').trim();
      body.email_from_name = ($('email-from-name') && $('email-from-name').value || '').trim();
      body.email_from_address = ($('email-from-address') && $('email-from-address').value || '').trim();
    } else {
      var recipient = $('test-recipient').value.trim();
      if (recipient) {
        if (/^U[0-9a-f]{32}$/i.test(recipient)) {
          body.test_line_user_id = recipient;
        } else {
          body.test_member_name = recipient;
        }
      }
    }
    fetch('/admin/broadcast/test-push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data.ok) {
          statusEl.innerHTML = '已送出到 <code style="font-size:12px">' + escapeHtml(data.sentTo || '') + '</code>';
        } else {
          var msg = errorMap(data.error);
          if (data.detail) msg += '｜' + data.detail;
          statusEl.textContent = '失敗：' + msg;
        }
      })
      .catch(function (e) { statusEl.textContent = '網路錯誤：' + e.message; });
  });

  // ------------------------------------------------------------------
  // 派送遊玩機會（play grant）
  //   設定跟著批次走（audience_config.playGrant），送達成功才入帳；這裡只收集與檢查，
  //   人數與次數的真正計算都在後端。
  // ------------------------------------------------------------------
  function playGrantEnabled() {
    var cb = $('pg-enabled');
    var block = $('play-grant-block');
    return !!(cb && cb.checked && block && !block.hidden && getActiveChannel() === 'line');
  }
  function collectPlayGrant() {
    if (!playGrantEnabled()) return null;
    var activityId = Number(($('pg-activity') && $('pg-activity').value) || 0);
    var plays = Number(($('pg-plays') && $('pg-plays').value) || 0);
    var modeEl = document.querySelector('input[name="pg-mode"]:checked');
    return {
      enabled: true,
      activityId: activityId > 0 ? activityId : null,
      plays: plays,
      mode: modeEl ? modeEl.value : 'additive'
    };
  }
  function validatePlayGrant() {
    if (!playGrantEnabled()) return null;
    var pg = collectPlayGrant();
    if (!pg.activityId) return '派送遊玩機會：請先選要派送的活動';
    if (!Number.isInteger(pg.plays) || pg.plays < 1 || pg.plays > 100) return '派送遊玩機會：每人次數要是 1–100 的整數';
    var opt = $('pg-activity').options[$('pg-activity').selectedIndex];
    var status = opt ? opt.getAttribute('data-status') : '';
    if (status && status !== 'active' && status !== 'draft') {
      return '派送遊玩機會：活動狀態是「' + status + '」，用戶收到後打不開。請先把活動改成進行中，或換一個活動';
    }
    return null;
  }
  function updatePlayGrantNotes() {
    var sel = $('pg-activity');
    if (!sel) return;
    var opt = sel.options[sel.selectedIndex];
    var base = opt ? Number(opt.getAttribute('data-base')) : NaN;
    var name = opt ? (opt.getAttribute('data-name') || '') : '';
    var status = opt ? (opt.getAttribute('data-status') || '') : '';
    var exNote = $('pg-mode-exclusive-note');
    var addNote = $('pg-mode-additive-note');
    var statusEl = $('pg-status');
    if (!sel.value) {
      if (exNote) exNote.textContent = '送出時會把活動的「每用戶基礎可玩次數」改成 0；沒收到訊息的人打開活動會看到 0 次。';
      if (addNote) addNote.textContent = '活動基礎次數不變，收到的人再多加上面填的次數。';
      if (statusEl) statusEl.textContent = '';
      return;
    }
    if (exNote) exNote.textContent = isFinite(base) && base > 0
      ? '「' + name + '」目前每人基礎 ' + base + ' 次；送出時會改成 0，之後只有收到這則（或其他派送）訊息的人才有次數。已在玩的人剩餘基礎次數也會歸零。'
      : '「' + name + '」基礎次數已經是 0，只有收到派送的人能玩。';
    if (addNote) addNote.textContent = isFinite(base)
      ? '「' + name + '」每人基礎 ' + base + ' 次不變，收到的人再加上面填的次數。'
      : '活動基礎次數不變，收到的人再多加上面填的次數。';
    if (statusEl) statusEl.textContent = status && status !== 'active'
      ? '提醒：活動狀態是「' + status + '」，請先改成進行中，用戶才打得開。'
      : '';
  }
  function fillCtaFromPlayGrant(force) {
    var sel = $('pg-activity');
    if (!sel || !sel.value) return false;
    var opt = sel.options[sel.selectedIndex];
    var url = opt ? opt.getAttribute('data-url') : '';
    var name = opt ? (opt.getAttribute('data-name') || '') : '';
    if (!url) {
      if ($('pg-status')) $('pg-status').textContent = '活動連結還沒開通（缺 LIFF ID），請找系統管理員設定。';
      return false;
    }
    var changed = false;
    ['tpl-cta-url', 'b-tpl-cta-url', 'c-tpl-cta-url'].forEach(function (id, idx) {
      var el = $(id);
      if (!el) return;
      if (idx > 0 && !(state.abTestEnabled || state.campaignTestEnabled)) return;
      if (force || !el.value.trim()) { el.value = url; changed = true; el.dispatchEvent(new Event('input', { bubbles: true })); }
    });
    ['tpl-cta-label', 'b-tpl-cta-label', 'c-tpl-cta-label'].forEach(function (id, idx) {
      var el = $(id);
      if (!el) return;
      if (idx > 0 && !(state.abTestEnabled || state.campaignTestEnabled)) return;
      if (!el.value.trim()) { el.value = '馬上玩'; el.dispatchEvent(new Event('input', { bubbles: true })); }
    });
    var titleEl = $('tpl-title');
    if (titleEl && !titleEl.value.trim() && name) { titleEl.value = name; titleEl.dispatchEvent(new Event('input', { bubbles: true })); }
    if ($('pg-status')) $('pg-status').textContent = changed ? '已把「' + name + '」的活動連結填進 CTA。' : 'CTA 已有連結，沒有覆蓋；要換成活動連結請先清空 CTA 連結欄位。';
    return changed;
  }
  function initPlayGrant() {
    var cb = $('pg-enabled');
    var body = $('play-grant-body');
    if (!cb || !body) return;
    var sync = function () { body.hidden = !cb.checked; updatePlayGrantNotes(); updateSendButton(); };
    cb.addEventListener('change', sync);
    var sel = $('pg-activity');
    if (sel) sel.addEventListener('change', function () { updatePlayGrantNotes(); updateSendButton(); });
    var plays = $('pg-plays');
    if (plays) plays.addEventListener('input', updateSendButton);
    var insertBtn = $('pg-insert-cta');
    if (insertBtn) insertBtn.addEventListener('click', function () { fillCtaFromPlayGrant(false); });
    // 從活動編輯頁「用訊息派送這個活動」進來：直接開啟並選好活動、填 CTA
    var prefill = Number(INIT.prefillActivityId || 0);
    if (prefill > 0 && sel && sel.querySelector('option[value="' + prefill + '"]')) {
      cb.checked = true;
      sel.value = String(prefill);
      body.hidden = false;
      updatePlayGrantNotes();
      fillCtaFromPlayGrant(false);
    } else {
      sync();
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initPlayGrant);
  else initPlayGrant();

  function errorMap(code) {
    var map = {
      play_grant_activity_required: '派送遊玩機會：請先選活動',
      play_grant_plays_out_of_range: '派送遊玩機會：次數要在 1–100 之間',
      play_grant_mode_invalid: '派送遊玩機會：計算方式不正確',
      play_grant_line_only: '派送遊玩機會只支援 LINE 群發',
      play_grant_activity_not_found: '派送遊玩機會：找不到這個活動',
      play_grant_activity_type_unsupported: '派送遊玩機會：這個活動類型不支援派送次數',
      no_line_channel_access_token: '未設定 LINE token',
      invalid_line_user_id: 'LINE userId 格式錯（需 U + 32 hex）',
      name_not_found: '找不到該會員顯示名稱或帳號',
      name_ambiguous: '有多人符合，請改填 LINE userId',
      no_recipient: '送給自己時你的帳號未綁定 LINE，請填入收件人',
      invalid_line_message: '訊息內容不符合 LINE 規格',
      push_failed: 'LINE 推播失敗，請到「推播失敗與發送紀錄」查看收件人及處理方式。',
      label_required: '請填顯示名',
      duplicate_line_user_id: '這個 LINE userId 已在清單',
      invalid_recipient_selection: '指定發送人數不正確',
      audience_changed_repreview: '收件名單在預覽後有變動，請重新預覽',
      campaign_experiment_requires_tracked_template: '此訊息格式不支援 Campaign Testing；請使用一般卡片、自訂 Flex、多段訊息或滿版圖文',
      file_too_large_max_4mb: '圖片超過 4 MB（系統主機單次上傳上限約 4.5 MB）',
      image_unreadable: '讀不到這張圖片，請改用 PNG 或 JPEG',
      image_too_large_pixels: '圖片尺寸過大（單邊超過 4096 px），請縮小後再上傳',
      image_too_tall: '圖片太長：高度最多是寬度的 6 倍（寬 1040 時高 6240），請裁短後再上傳',
      resized_too_large: '轉換後的圖片超過 4 MB，請壓縮後再上傳',
      campaign_experiment_requires_cta_button: 'Campaign Testing 的每個版本至少要有一顆「開啟網址」按鈕，才算得出點擊率',
      experiment_allocation_must_total_100: 'A/B/C 與保留名單的比例合計必須是 100%',
      experiment_needs_min_recipients: '收件人太少，無法讓每個測試版本與保留名單都有人',
      booking_conversion_not_available: '訂位轉換率尚待身分串接，請先使用 CTR'
    };
    return map[code] || code || 'unknown';
  }

  // ------------------------------------------------------------------
  // 7c. 測試人員清單（伺服器端 admin_test_recipients 表）
  // ------------------------------------------------------------------
  function loadTestRecipients() {
    fetch('/admin/broadcast/test-recipients')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.ok) {
          $('test-recipient-list').innerHTML = '<div class="muted" style="font-size:12px;">載入失敗</div>';
          return;
        }
        renderTestRecipients(data.recipients || []);
      })
      .catch(function () {
        $('test-recipient-list').innerHTML = '<div class="muted" style="font-size:12px;">載入失敗</div>';
      });
  }

  function renderTestRecipients(list) {
    var wrap = $('test-recipient-list');
    if (!list || list.length === 0) {
      wrap.innerHTML = '<div class="muted" style="font-size:12px;">尚無測試人員。在下方「＋ 新增」表單加入。</div>';
      return;
    }
    wrap.innerHTML = list.map(function (r) {
      return '<div class="test-recipient-row" data-id="' + r.id +
        '" data-uid="' + escapeHtml(r.line_user_id) + '">' +
        '<span class="tr-label">' + escapeHtml(r.label) + '</span>' +
        '<code class="tr-uid">' + escapeHtml(r.line_user_id) + '</code>' +
        '<button type="button" class="btn-test-one">發給此人</button>' +
        '<button type="button" class="btn-remove">移除</button>' +
        '</div>';
    }).join('');
    $$('.btn-test-one', wrap).forEach(function (btn) {
      btn.addEventListener('click', function () {
        var row = btn.closest('.test-recipient-row');
        sendTestTo(row.getAttribute('data-uid'), row.querySelector('.tr-label').textContent);
      });
    });
    $$('.btn-remove', wrap).forEach(function (btn) {
      btn.addEventListener('click', function () {
        var row = btn.closest('.test-recipient-row');
        removeRecipient(row.getAttribute('data-id'));
      });
    });
  }

  function sendTestTo(lineUid, label) {
    var statusEl = $('test-push-status');
    var cfg = collectSelectedTestMessageConfig();
    if (cfg.mode === 'flex_json' && cfg.flex === null) {
      statusEl.textContent = 'JSON 格式錯誤：' + cfg._parseError;
      return;
    }
    statusEl.textContent = '送給 ' + label + '…';
    fetch('/admin/broadcast/test-push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ test_line_user_id: lineUid, message_config: cfg })
    })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data.ok) {
          statusEl.innerHTML = '已送給 <strong>' + escapeHtml(label) + '</strong>';
        } else {
          var msg = errorMap(data.error);
          if (data.detail) msg += '｜' + data.detail;
          statusEl.textContent = '失敗（' + label + '）：' + msg;
        }
      })
      .catch(function (e) { statusEl.textContent = '網路錯誤（' + label + '）：' + e.message; });
  }

  function removeRecipient(id) {
    if (!confirm('確定從測試人員清單移除這位？')) return;
    fetch('/admin/broadcast/test-recipients/' + id, { method: 'DELETE' })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data.ok) loadTestRecipients();
        else alert('移除失敗：' + (data.error || ''));
      });
  }

  $('btn-test-push-all').addEventListener('click', function () {
    var statusEl = $('test-push-status');
    var cfg = collectSelectedTestMessageConfig();
    if (cfg.mode === 'flex_json' && cfg.flex === null) {
      statusEl.textContent = 'JSON 格式錯誤：' + cfg._parseError;
      return;
    }
    if (!INIT.hasLineToken) { alert('還沒設定 LINE 發送金鑰，請找系統管理員開通'); return; }

    fetch('/admin/broadcast/test-recipients')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.ok || !data.recipients || data.recipients.length === 0) {
          statusEl.textContent = '清單為空，請先新增測試人員';
          return;
        }
        var list = data.recipients;
        if (!confirm('將發測試訊息給 ' + list.length + ' 位測試人員，確認？')) return;
        var idx = 0;
        var ok = 0;
        var fail = 0;
        var failures = [];
        function next() {
          if (idx >= list.length) {
            var detail = failures.length
              ? '<br><span class="muted">' + failures.map(escapeHtml).join('<br>') + '</span>'
              : '';
            statusEl.innerHTML = '完成：成功 <strong>' + ok + '</strong> ／ 失敗 <strong>' + fail + '</strong>' + detail;
            return;
          }
          var r = list[idx++];
          statusEl.textContent = '送給 ' + r.label + '（' + idx + '/' + list.length + '）…';
          fetch('/admin/broadcast/test-push', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ test_line_user_id: r.line_user_id, message_config: cfg })
          })
            .then(function (r2) { return r2.json(); })
            .then(function (d) {
              if (d.ok) ok++;
              else {
                fail++;
                var why = errorMap(d.error);
                if (d.detail) why += '｜' + d.detail;
                failures.push(r.label + '：' + why);
              }
            })
            .catch(function (e) { fail++; failures.push(r.label + '：網路錯誤｜' + e.message); })
            .then(function () { setTimeout(next, 200); });
        }
        next();
      });
  });

  $('btn-add-recipient').addEventListener('click', function () {
    var label = $('new-tr-label').value.trim();
    var uid = $('new-tr-uid').value.trim();
    var statusEl = $('add-recipient-status');
    if (!label) { statusEl.textContent = '請填顯示名'; return; }
    if (!/^U[0-9a-f]{32}$/i.test(uid)) { statusEl.textContent = 'LINE userId 格式錯（U + 32 hex）'; return; }
    statusEl.textContent = '新增中…';
    fetch('/admin/broadcast/test-recipients', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: label, lineUserId: uid })
    })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data.ok) {
          statusEl.textContent = '已加入：' + label;
          $('new-tr-label').value = '';
          $('new-tr-uid').value = '';
          loadTestRecipients();
        } else {
          statusEl.textContent = '失敗：' + errorMap(data.error) + (data.detail ? '｜' + data.detail : '');
        }
      });
  });

  // 啟動：載入清單
  loadTestRecipients();

  // ------------------------------------------------------------------
  // 9b. 訊息模板庫
  // ------------------------------------------------------------------
  // 內建「空白訊息」卡（不入 DB），讓同事從零開始
  var BLANK_TEMPLATE_CONFIG = {
    mode: 'flex_json',
    flex: {
      type: 'flex',
      altText: '新訊息',
      contents: {
        type: 'bubble',
        size: 'mega',
        body: {
          type: 'box',
          layout: 'vertical',
          paddingAll: 'xl',
          spacing: 'md',
          contents: [
            { type: 'text', text: '點此編輯標題', size: 'xl', weight: 'bold', color: '#1f2937', wrap: true },
            { type: 'text', text: '點此編輯內文，按下「＋區塊」可加上有底色的區塊。', size: 'md', color: '#374151', wrap: true }
          ]
        }
      }
    }
  };

  function renderBlankCard(grid) {
    var card = document.createElement('div');
    card.className = 'template-card template-card-blank';
    card.setAttribute('data-blank', '1');
    card.innerHTML =
      '<div class="template-card-name">＋ 空白訊息</div>' +
      '<div class="template-card-desc">從零開始：自由新增文字、區塊與背景色</div>';
    card.addEventListener('click', function () {
      var sel = $('template-select');
      if (sel) sel.value = '';
      var delBtn = $('btn-delete-template');
      if (delBtn) delBtn.hidden = true;
      applyMessageConfigToForm(BLANK_TEMPLATE_CONFIG);
      state.messagePreviewed = false;
      updateSendButton();
      saveDraft();
      $$('.template-card', grid).forEach(function (c) { c.classList.remove('active'); });
      card.classList.add('active');
    });
    return card;
  }

  // ?tpl=<id> 自動套用模板（只在第一次載入模板列表時生效）
  var tplParamPending = new URLSearchParams(location.search).get('tpl');

  function loadMessageTemplates() {
    var sel = $('template-select');
    var grid = $('template-grid');
    fetch('/admin/broadcast/templates')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.ok) {
          grid.innerHTML = '';
          grid.appendChild(renderBlankCard(grid));
          var err = document.createElement('div');
          err.className = 'muted';
          err.style.fontSize = '12px';
          err.textContent = '其他模板載入失敗';
          grid.appendChild(err);
          return;
        }
        var list = data.templates || [];
        // 隱藏 dropdown 同步給 internal logic 用
        sel.innerHTML = '<option value="">—</option>' +
          list.map(function (t) {
            return '<option value="' + t.id + '">' + escapeHtml(t.name) + '</option>';
          }).join('');
        // 顯示 card grid（空白卡永遠第一個）
        grid.innerHTML = '';
        grid.appendChild(renderBlankCard(grid));
        list.forEach(function (t) {
          var card = document.createElement('div');
          card.className = 'template-card';
          card.setAttribute('data-id', t.id);
          card.innerHTML =
            '<div class="template-card-name">' + escapeHtml(t.name) + '</div>' +
            '<div class="template-card-desc">' + escapeHtml(t.description || '') + '</div>';
          card.addEventListener('click', function () {
            sel.value = t.id;
            sel.dispatchEvent(new Event('change'));
            $$('.template-card', grid).forEach(function (c) { c.classList.remove('active'); });
            card.classList.add('active');
          });
          grid.appendChild(card);
        });
        // ?tpl=<id>：自動套用指定模板
        if (tplParamPending) {
          var tplId = tplParamPending;
          tplParamPending = null;
          var matched = null;
          list.forEach(function (t) {
            if (String(t.id) === String(tplId)) matched = t;
          });
          if (matched) {
            sel.value = String(matched.id);
            sel.dispatchEvent(new Event('change'));
            $$('.template-card', grid).forEach(function (c) {
              c.classList.toggle('active', c.getAttribute('data-id') === String(matched.id));
            });
            var tplStatusEl = $('msg-status');
            if (tplStatusEl) tplStatusEl.textContent = '已帶入訊息庫的『' + matched.name + '』';
          }
        }
      })
      .catch(function () {
        grid.innerHTML = '';
        grid.appendChild(renderBlankCard(grid));
      });
  }

  // ==================================================================
  // 滿版圖文訊息（LINE 原生 imagemap，不是 Flex 模擬）
  //   上傳一次原圖 → 後端產生 5 種寬度；點擊區座標一律以寬 1040 為準。
  //   版型：整張／上下／左右（自動算區域）、自訂（在圖上拖拉新增／移動）。
  // ==================================================================
  var IM_W = 1040;
  var IM_MAX_UPLOAD_BYTES = 4 * 1024 * 1024;   // 與伺服器 imagemapMedia.MAX_UPLOAD_BYTES 相同（Netlify 函式限制）
  state.imagemap = { assetId: null, baseHeight: 1040, sourceWidth: null, sourceHeight: null, previewUrl: null,
    warnings: [], layout: 'full', areas: [{ x: 0, y: 0, width: 1040, height: 1040, type: 'uri', uri: '', text: '', label: '' }], selected: 0 };
  function imLayoutRects(layout, h) {
    var half = Math.round(h / 2);
    if (layout === 'top_bottom') return [{ x: 0, y: 0, width: IM_W, height: half }, { x: 0, y: half, width: IM_W, height: h - half }];
    if (layout === 'left_right') return [{ x: 0, y: 0, width: 520, height: h }, { x: 520, y: 0, width: 520, height: h }];
    return [{ x: 0, y: 0, width: IM_W, height: h }];
  }
  function imBlankArea(rect) {
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, type: 'uri', uri: '', text: '', label: '' };
  }
  function imApplyLayout(layout) {
    var im = state.imagemap;
    var prev = im.areas || [];
    im.layout = layout;
    if (layout !== 'custom') {
      // 換版型時保留同順序區域已填的連結／標籤，只重算位置
      im.areas = imLayoutRects(layout, im.baseHeight).map(function (r, i) {
        var keep = prev[i] || {};
        return { x: r.x, y: r.y, width: r.width, height: r.height, type: keep.type || 'uri', uri: keep.uri || '', text: keep.text || '', label: keep.label || '' };
      });
    } else if (!prev.length) {
      im.areas = [imBlankArea({ x: 0, y: 0, width: IM_W, height: im.baseHeight })];
    }
    im.selected = Math.min(im.selected || 0, im.areas.length - 1);
  }
  function imClampArea(a) {
    var h = state.imagemap.baseHeight;
    a.width = Math.max(1, Math.min(IM_W, Math.round(Number(a.width) || 1)));
    a.height = Math.max(1, Math.min(h, Math.round(Number(a.height) || 1)));
    a.x = Math.max(0, Math.min(IM_W - a.width, Math.round(Number(a.x) || 0)));
    a.y = Math.max(0, Math.min(h - a.height, Math.round(Number(a.y) || 0)));
    return a;
  }
  function imChanged() {
    if (state.mode === 'imagemap' && (state.abTestEnabled || state.campaignTestEnabled)) {
      seedBlankExperimentVariants(collectImagemapConfig());
    }
    state.messagePreviewed = false;
    updateSendButton();
    saveDraft();
    schedulePreview();
  }
  function imRender() {
    var im = state.imagemap;
    var canvas = $('im-canvas');
    if (!canvas) return;
    canvas.style.aspectRatio = IM_W + ' / ' + im.baseHeight;
    // 直式長圖：編輯畫布最高約 70% 視窗，避免要捲好幾頁才能拉點擊區（座標仍以實際尺寸計算）
    canvas.style.width = im.baseHeight > IM_W ? 'min(100%, ' + (70 * IM_W / im.baseHeight).toFixed(2) + 'vh)' : '';
    var img = $('im-image');
    var empty = $('im-canvas-empty');
    if (im.previewUrl) { img.src = im.previewUrl; img.hidden = false; empty.hidden = true; }
    else { img.hidden = true; img.removeAttribute('src'); empty.hidden = false; }
    var warn = $('im-warnings');
    warn.hidden = !(im.warnings && im.warnings.length);
    warn.textContent = (im.warnings || []).join(' ');
    Array.prototype.forEach.call(document.querySelectorAll('[data-im-layout]'), function (b) {
      var on = b.getAttribute('data-im-layout') === im.layout;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    var custom = im.layout === 'custom';
    $('im-custom-hint').hidden = !custom;
    $('im-add-area').hidden = !custom || im.areas.length >= 50;
    var overlay = $('im-overlay');
    overlay.innerHTML = im.areas.map(function (a, i) {
      return '<div class="im-area' + (i === im.selected ? ' selected' : '') + '" data-im-area="' + i + '" style="left:' +
        (a.x / IM_W * 100) + '%;top:' + (a.y / im.baseHeight * 100) + '%;width:' + (a.width / IM_W * 100) + '%;height:' +
        (a.height / im.baseHeight * 100) + '%"><b>' + (i + 1) + '</b></div>';
    }).join('');
    var list = $('im-areas');
    list.innerHTML = im.areas.map(function (a, i) {
      var ro = custom ? '' : ' readonly';
      var isMsg = a.type === 'message';
      return '<div class="im-area-row' + (i === im.selected ? ' selected' : '') + '" data-im-row="' + i + '">' +
        '<div class="row"><span class="idx">區域 ' + (i + 1) + '</span>' +
          '<select data-im-field="type" data-i="' + i + '"><option value="uri"' + (isMsg ? '' : ' selected') + '>開啟網址</option>' +
          '<option value="message"' + (isMsg ? ' selected' : '') + '>傳送文字</option></select>' +
          (custom && im.areas.length > 1 ? '<button type="button" class="link-btn" data-im-del="' + i + '" style="color:#dc2626;margin-left:auto;">刪除</button>' : '') +
        '</div>' +
        '<label class="row"><span class="lbl">' + (isMsg ? '傳送文字' : '連結') + '</span>' +
          '<input class="wide" type="text" data-im-field="' + (isMsg ? 'text' : 'uri') + '" data-i="' + i + '" value="' + escapeHtml(isMsg ? a.text : a.uri) + '" placeholder="' + (isMsg ? '用戶點了會自動送出的文字' : 'https://…') + '" /></label>' +
        '<label class="row"><span class="lbl">標籤</span><input class="wide" type="text" data-im-field="label" data-i="' + i + '" value="' + escapeHtml(a.label || '') + '" maxlength="100" placeholder="選填，給讀屏與報表辨識用" /></label>' +
        '<div class="row muted">x <input class="num" type="number" data-im-field="x" data-i="' + i + '" value="' + a.x + '"' + ro + ' />' +
          ' y <input class="num" type="number" data-im-field="y" data-i="' + i + '" value="' + a.y + '"' + ro + ' />' +
          ' 寬 <input class="num" type="number" data-im-field="width" data-i="' + i + '" value="' + a.width + '"' + ro + ' />' +
          ' 高 <input class="num" type="number" data-im-field="height" data-i="' + i + '" value="' + a.height + '"' + ro + ' /></div>' +
      '</div>';
    }).join('');
  }
  function imSetStatus(text) { var el = $('im-status'); if (el) el.textContent = text; }
  // 後台檢查（伺服器另有完整驗證）：缺圖、缺連結、範圍外
  function imagemapClientError() {
    var im = state.imagemap;
    if (!im.assetId) return '滿版圖文訊息：請先上傳圖片';
    if (!getTopAltText()) return '滿版圖文訊息：請填 LINE 通知預覽文字';
    for (var i = 0; i < im.areas.length; i++) {
      var a = im.areas[i];
      if (a.type === 'message') { if (!String(a.text || '').trim()) return '滿版圖文訊息：區域 ' + (i + 1) + ' 要填傳送文字'; }
      else if (!/^(https?:\/\/\S+|line:\/\/\S+|tel:\S+)$/i.test(String(a.uri || '').trim())) return '滿版圖文訊息：區域 ' + (i + 1) + ' 的連結要是 https:// 開頭的網址';
      if (a.x + a.width > IM_W || a.y + a.height > im.baseHeight) return '滿版圖文訊息：區域 ' + (i + 1) + ' 超出圖片範圍';
    }
    return null;
  }
  function collectImagemapConfig() {
    var im = state.imagemap;
    return {
      mode: 'imagemap',
      imagemap: {
        assetId: im.assetId,
        baseWidth: IM_W,
        baseHeight: im.baseHeight,
        sourceWidth: im.sourceWidth,
        sourceHeight: im.sourceHeight,
        altText: getTopAltText(),
        layout: im.layout,
        areas: im.areas.map(function (a) {
          var out = { x: a.x, y: a.y, width: a.width, height: a.height, type: a.type === 'message' ? 'message' : 'uri' };
          if (out.type === 'message') out.text = String(a.text || '').trim(); else out.uri = String(a.uri || '').trim();
          if (String(a.label || '').trim()) out.label = String(a.label).trim();
          return out;
        })
      }
    };
  }
  function loadImagemapConfig(cfg) {
    imBumpMaterial();
    var src = cfg && cfg.imagemap ? cfg.imagemap : {};
    var im = state.imagemap;
    im.assetId = src.assetId || null;
    im.baseHeight = Number(src.baseHeight) || 1040;
    im.sourceWidth = src.sourceWidth || null;
    im.sourceHeight = src.sourceHeight || null;
    im.previewUrl = im.assetId ? '/p/line-imagemap/' + im.assetId + '/1040' : null;
    im.warnings = [];
    im.layout = ['full', 'top_bottom', 'left_right', 'custom'].indexOf(src.layout) >= 0 ? src.layout : 'custom';
    im.areas = (Array.isArray(src.areas) && src.areas.length ? src.areas : imLayoutRects('full', im.baseHeight)).map(function (a) {
      return { x: Number(a.x) || 0, y: Number(a.y) || 0, width: Number(a.width) || 1, height: Number(a.height) || 1,
        type: a.type === 'message' ? 'message' : 'uri', uri: a.uri || '', text: a.text || '', label: a.label || '' };
    });
    im.selected = 0;
    imSetStatus(im.assetId ? '已載入圖片' : '尚未上傳');
    var topAltEl = document.getElementById('msg-alt-text');
    if (topAltEl && src.altText != null) topAltEl.value = src.altText;
  }
  // 切換訊息樣式：卡片（template／進階 Flex）或滿版圖文訊息
  function setMessageStyle(style, opts) {
    var useIm = style === 'imagemap';
    Array.prototype.forEach.call(document.querySelectorAll('[data-msg-style]'), function (b) {
      var on = b.getAttribute('data-msg-style') === (useIm ? 'imagemap' : 'card');
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
    var paneIm = $('pane-imagemap');
    var adv = $('advanced-json-block');
    var testing = $('message-testing-settings');
    if (paneIm) paneIm.hidden = !useIm;
    if (useIm) {
      if (state.mode === 'sequence') { state.sequenceConfig = null; setSequencePane(false); }
      state.mode = 'imagemap';
      $('pane-template').hidden = true;
      if (adv) { if (adv.open) { state.suppressAdvancedToggle = true; adv.open = false; setTimeout(function () { state.suppressAdvancedToggle = false; }, 0); } adv.hidden = true; }
      if (testing) testing.hidden = false;
      seedBlankExperimentVariants(collectImagemapConfig());
      syncSeqVariantPanes();
      imRender();
    } else {
      imBumpMaterial();
      if (state.mode === 'imagemap') {
        state.mode = adv && adv.open ? 'flex_json' : 'template';
        $('pane-template').hidden = state.mode !== 'template';
      }
      if (adv) adv.hidden = state.mode === 'sequence';
      if (testing) testing.hidden = false;
      syncSeqVariantPanes();
    }
    if (!(opts && opts.silent)) imChanged();
  }
  // 上傳請求序號與「素材版本」：載入其他素材（訊息庫、草稿、換樣式）時素材版本 +1。
  // 慢速上傳回來時，若期間已有新的上傳、已換素材或已不是滿版圖文模式，一律不套用，避免蓋掉後來選的素材。
  // （只是改點擊區連結不算換素材，上傳照常套用。）
  var imUploadRequest = 0;
  var imMaterialRevision = 0;
  function imBumpMaterial() {
    imMaterialRevision += 1;
    // 換了素材：進行中的上傳已作廢，不用等它回來才能再上傳
    var btn = $('im-upload');
    if (btn) btn.disabled = false;
  }
  function imUpload() {
    var input = $('im-file');
    var file = input && input.files && input.files[0];
    if (!file) { imSetStatus('請先選擇圖片檔'); return; }
    if (file.size > IM_MAX_UPLOAD_BYTES) { imSetStatus('圖片超過 4 MB，請壓縮後再上傳（系統主機單次上傳上限約 4.5 MB）'); return; }
    var btn = $('im-upload');
    var request = ++imUploadRequest;
    var materialAtStart = imMaterialRevision;
    var isCurrent = function () {
      return request === imUploadRequest && materialAtStart === imMaterialRevision && state.mode === 'imagemap';
    };
    btn.disabled = true;
    imSetStatus('上傳並產生 5 種尺寸中…');
    var fd = new FormData();
    fd.append('image', file);
    fetch('/admin/broadcast/imagemap/upload', { method: 'POST', body: fd })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (request === imUploadRequest) btn.disabled = false;
        if (!isCurrent()) {
          if (request === imUploadRequest) imSetStatus('素材已變更，未套用剛才的上傳；需要時請重新上傳。');
          return;
        }
        if (!d || !d.ok) { imSetStatus('上傳失敗：' + (errorMap(d && d.error) || (d && d.error) || '未知錯誤')); return; }
        var im = state.imagemap;
        var heightChanged = im.baseHeight !== d.baseHeight;
        im.assetId = d.assetId;
        im.baseHeight = d.baseHeight;
        im.sourceWidth = d.sourceWidth;
        im.sourceHeight = d.sourceHeight;
        im.previewUrl = '/p/line-imagemap/' + d.assetId + '/1040';
        im.warnings = d.warnings || [];
        if (heightChanged) {
          if (im.layout === 'custom') im.areas.forEach(imClampArea);
          else imApplyLayout(im.layout);
        }
        imSetStatus('已上傳（原圖 ' + d.sourceWidth + ' × ' + d.sourceHeight + '）');
        imRender();
        imChanged();
      })
      .catch(function (e) {
        if (request !== imUploadRequest) return;
        btn.disabled = false;
        if (isCurrent()) imSetStatus('上傳失敗：' + e.message);
      });
  }
  // 自訂版型：在圖上拖拉新增區域、拖拉既有區域移動
  var imDrag = null;
  function imPoint(ev) {
    var rect = $('im-canvas').getBoundingClientRect();
    var px = (ev.clientX - rect.left) / (rect.width || 1);
    var py = (ev.clientY - rect.top) / (rect.height || 1);
    return { x: Math.max(0, Math.min(IM_W, Math.round(px * IM_W))), y: Math.max(0, Math.min(state.imagemap.baseHeight, Math.round(py * state.imagemap.baseHeight))) };
  }
  // 操作方式（自訂版型）：在圖上任意處拖拉＝新增區域（可以畫在其他區域上面）；
  // 拖拉區域左上角的「編號」＝移動該區域；點一下（沒拖動）＝選取最上層那一區。
  function imPointerDown(ev) {
    var im = state.imagemap;
    var hit = ev.target && ev.target.closest ? ev.target.closest('[data-im-area]') : null;
    var onBadge = !!(hit && ev.target.tagName === 'B');
    var p0 = imPoint(ev);
    if (im.layout !== 'custom') {
      if (hit) { im.selected = Number(hit.getAttribute('data-im-area')); imRender(); }
      return;
    }
    if (onBadge) {
      im.selected = Number(hit.getAttribute('data-im-area'));
      var a0 = im.areas[im.selected];
      imDrag = { mode: 'move', start: p0, orig: { x: a0.x, y: a0.y } };
    } else {
      if (!im.assetId) return;
      imDrag = { mode: 'draw', start: p0, hit: hit ? Number(hit.getAttribute('data-im-area')) : null };
    }
    if ($('im-canvas').setPointerCapture && ev.pointerId != null) { try { $('im-canvas').setPointerCapture(ev.pointerId); } catch (e) {} }
    ev.preventDefault();
    imRender();
  }
  function imPointerMove(ev) {
    if (!imDrag) return;
    var im = state.imagemap;
    var p = imPoint(ev);
    if (imDrag.mode === 'move') {
      var a = im.areas[im.selected];
      a.x = imDrag.orig.x + (p.x - imDrag.start.x);
      a.y = imDrag.orig.y + (p.y - imDrag.start.y);
      imClampArea(a);
      imRender();
    } else {
      imDrag.current = p;
      var r = imDrag;
      var x = Math.min(r.start.x, p.x), y = Math.min(r.start.y, p.y);
      var w = Math.abs(p.x - r.start.x), h = Math.abs(p.y - r.start.y);
      var overlay = $('im-overlay');
      var ghost = overlay.querySelector('.drawing');
      if (!ghost) { ghost = document.createElement('div'); ghost.className = 'im-area drawing'; overlay.appendChild(ghost); }
      ghost.style.left = (x / IM_W * 100) + '%'; ghost.style.top = (y / im.baseHeight * 100) + '%';
      ghost.style.width = (w / IM_W * 100) + '%'; ghost.style.height = (h / im.baseHeight * 100) + '%';
    }
  }
  function imPointerUp() {
    if (!imDrag) return;
    var im = state.imagemap;
    var added = false;
    if (imDrag.mode === 'draw') {
      var s = imDrag.start, p = imDrag.current || imDrag.start;
      var rect = { x: Math.min(s.x, p.x), y: Math.min(s.y, p.y), width: Math.abs(p.x - s.x), height: Math.abs(p.y - s.y) };
      if (rect.width >= 20 && rect.height >= 20 && im.areas.length < 50) {
        im.areas.push(imClampArea(imBlankArea(rect)));
        im.selected = im.areas.length - 1;
        added = true;
      } else if (imDrag.hit != null) {
        im.selected = imDrag.hit;                         // 沒拖動：當成點選
      }
    }
    var moved = imDrag.mode === 'move';
    imDrag = null;
    imRender();
    if (added || moved) imChanged();
  }
  function initImagemapEditor() {
    if (!$('pane-imagemap')) return;
    Array.prototype.forEach.call(document.querySelectorAll('[data-msg-style]'), function (b) {
      b.addEventListener('click', function () { setMessageStyle(b.getAttribute('data-msg-style')); });
    });
    $('im-upload').addEventListener('click', imUpload);
    Array.prototype.forEach.call(document.querySelectorAll('[data-im-layout]'), function (b) {
      b.addEventListener('click', function () { imApplyLayout(b.getAttribute('data-im-layout')); imRender(); imChanged(); });
    });
    $('im-add-area').addEventListener('click', function () {
      var im = state.imagemap;
      var w = Math.min(400, IM_W), h = Math.min(300, im.baseHeight);
      im.areas.push(imClampArea(imBlankArea({ x: Math.round((IM_W - w) / 2), y: Math.round((im.baseHeight - h) / 2), width: w, height: h })));
      im.selected = im.areas.length - 1;
      imRender(); imChanged();
    });
    var canvas = $('im-canvas');
    canvas.addEventListener('pointerdown', imPointerDown);
    canvas.addEventListener('pointermove', imPointerMove);
    canvas.addEventListener('pointerup', imPointerUp);
    canvas.addEventListener('pointercancel', imPointerUp);
    var list = $('im-areas');
    list.addEventListener('input', function (ev) {
      var el = ev.target;
      var f = el.getAttribute && el.getAttribute('data-im-field');
      if (!f) return;
      var a = state.imagemap.areas[Number(el.getAttribute('data-i'))];
      if (!a) return;
      if (f === 'x' || f === 'y' || f === 'width' || f === 'height') {
        a[f] = Number(el.value);
        imClampArea(a);
        // 只更新圖上的框，不重畫整個清單（避免游標跳走）
        var box = document.querySelector('[data-im-area="' + el.getAttribute('data-i') + '"]');
        var bh = state.imagemap.baseHeight;
        if (box) { box.style.left = (a.x / IM_W * 100) + '%'; box.style.top = (a.y / bh * 100) + '%'; box.style.width = (a.width / IM_W * 100) + '%'; box.style.height = (a.height / bh * 100) + '%'; }
      } else if (f !== 'type') {
        a[f] = el.value;
      }
      imChanged();
    });
    list.addEventListener('change', function (ev) {
      var el = ev.target;
      if (el.getAttribute && el.getAttribute('data-im-field') === 'type') {
        state.imagemap.areas[Number(el.getAttribute('data-i'))].type = el.value === 'message' ? 'message' : 'uri';
        imRender(); imChanged();
      } else if (el.getAttribute && /^(x|y|width|height)$/.test(el.getAttribute('data-im-field') || '')) {
        imRender();   // 夾回範圍後的數字回填
      }
    });
    list.addEventListener('click', function (ev) {
      var del = ev.target.closest && ev.target.closest('[data-im-del]');
      if (del) {
        state.imagemap.areas.splice(Number(del.getAttribute('data-im-del')), 1);
        state.imagemap.selected = 0;
        imRender(); imChanged();
        return;
      }
      var row = ev.target.closest && ev.target.closest('[data-im-row]');
      if (row && !/INPUT|SELECT/.test(ev.target.tagName)) {
        state.imagemap.selected = Number(row.getAttribute('data-im-row'));
        imRender();
      }
    });
    imRender();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initImagemapEditor);
  else initImagemapEditor();

  function setSequencePane(active, messageConfig, templateMeta) {
    var sequencePane = $('pane-sequence');
    var altBlock = $('msg-alt-text-block');
    var advancedBlock = $('advanced-json-block');
    var testingSettings = $('message-testing-settings');
    if (sequencePane) sequencePane.hidden = !active;
    var chooser = $('msg-style-chooser');
    if (chooser) chooser.hidden = active || getActiveChannel() === 'email';
    if (altBlock) altBlock.hidden = active || getActiveChannel() === 'email';
    if (advancedBlock) advancedBlock.hidden = active;
    // 多段訊息也可以 A/B：測試設定保持可見，B／C 版改用「沿用 A 版、只改要測的部分」的編輯區
    if (testingSettings) testingSettings.hidden = false;
    syncSeqVariantPanes();
    if (!active) return;

    var nameEl = $('sequence-template-name');
    var summaryEl = $('sequence-template-summary');
    var editLink = $('sequence-template-edit');
    if (nameEl) nameEl.textContent = templateMeta && templateMeta.name
      ? '已選擇「' + templateMeta.name + '」'
      : '已選擇文字／圖片／卡片組合';
    var items = messageConfig && Array.isArray(messageConfig.items) ? messageConfig.items : [];
    var typeNames = { text: '文字', image: '圖片', video: '影片', card: '卡片' };
    if (summaryEl) {
      summaryEl.textContent = items.map(function (item, index) {
        var detail = '';
        if (item && item.type === 'text') {
          var excerpt = String(item.text || '').replace(/\s+/g, ' ').trim();
          if (excerpt) detail = '：' + excerpt.slice(0, 45) + (excerpt.length > 45 ? '…' : '');
        }
        return '第 ' + (index + 1) + ' 段 ' + (SLOT_TYPES[slotType(item)] || '訊息') + (item && item.source_message_id ? ' · ' + (item.source_name || '訊息 #' + item.source_message_id) : '') + detail;
      }).join('　→　');
    }
    if (editLink) {
      editLink.href = templateMeta && templateMeta.id
        ? '/admin/messages/sequence?mid=' + encodeURIComponent(templateMeta.id)
        : '/admin/messages';
    }
  }

  // 載入「不是滿版圖文」的素材時：收起滿版圖文編輯區、樣式切回卡片，並讓進行中的上傳失效
  function resetImagemapStyleUi() {
    imBumpMaterial();
    var paneIm = $('pane-imagemap');
    if (paneIm) paneIm.hidden = true;
    // 滿版圖文模式會藏起進階 Flex 區與 A/B 設定；換回其他素材要放回來（多段訊息稍後由 setSequencePane 再處理）
    if ($('advanced-json-block')) $('advanced-json-block').hidden = false;
    if ($('message-testing-settings')) $('message-testing-settings').hidden = false;
    Array.prototype.forEach.call(document.querySelectorAll('[data-msg-style]'), function (b) {
      var on = b.getAttribute('data-msg-style') === 'card';
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
  }

  function applyMessageConfigToForm(messageConfig, templateMeta) {
    if (!messageConfig || typeof messageConfig !== 'object') return;
    if (messageConfig.mode !== 'imagemap') resetImagemapStyleUi();
    var topAltEl = document.getElementById('msg-alt-text');
    if (messageConfig.mode === 'sequence') {
      var lineTab = document.querySelector('.tab-btn[data-channel="line"]');
      if (lineTab && !lineTab.classList.contains('active')) lineTab.click();
      state.mode = 'sequence';
      state.sequenceConfig = JSON.parse(JSON.stringify(messageConfig));
      // 換 A 版素材也不覆蓋 B／C；只有明確還原才重新複製。
      // Existing variants are independent snapshots; only seed missing versions.
      if (state.abTestEnabled) ensureSeqVariant('b');
      if (state.campaignTestEnabled && state.campaignVariantCount === 3) ensureSeqVariant('c');
      var sequenceAdvancedBlock = $('advanced-json-block');
      if (sequenceAdvancedBlock && sequenceAdvancedBlock.open) {
        state.suppressAdvancedToggle = true;
        sequenceAdvancedBlock.open = false;
        setTimeout(function () { state.suppressAdvancedToggle = false; }, 0);
      }
      $('pane-template').hidden = true;
      setSequencePane(true, messageConfig, templateMeta || null);
      state.messagePreviewed = false;
      updateSendButton();
      schedulePreview();
      return;
    }
    state.sequenceConfig = null;
    setSequencePane(false);
    if (messageConfig.mode === 'imagemap') {
      var lineTabIm = document.querySelector('.tab-btn[data-channel="line"]');
      if (lineTabIm && !lineTabIm.classList.contains('active')) lineTabIm.click();
      loadImagemapConfig(messageConfig);
      setMessageStyle('imagemap', { silent: true });
      state.messagePreviewed = false;
      updateSendButton();
      schedulePreview();
      return;
    }
    if (messageConfig.mode === 'flex_json') {
      var warning = $('campaign-mode-warning');
      if (warning) warning.hidden = true;
      // 自動展開「進階模式」details + 切到 flex_json mode
      var advBlock = document.getElementById('advanced-json-block');
      if (advBlock && !advBlock.open) advBlock.open = true;
      state.mode = 'flex_json';
      $('pane-template').hidden = true;
      if (messageConfig.flex) {
        $('flex-json').value = JSON.stringify(messageConfig.flex, null, 2);
        // 同步 altText 到上方欄位
        if (topAltEl) topAltEl.value = messageConfig.flex.altText || '';
      }
      // 清空助手 — 載入新模板舊 row 不該保留
      var urlList = $('json-url-list');
      var imgList = $('json-image-list');
      if (urlList) urlList.innerHTML = '';
      if (imgList) imgList.innerHTML = '';
      seedBlankExperimentVariants(messageConfig);
      // 觸發圖片+URL 助手 scan + 預覽
      setTimeout(function () {
        scanJsonImagesAndUrls();
        renderColorPalette();
        schedulePreview();
      }, 100);
      return;
    }
    // template mode：折疊進階區、顯示黃色模板
    var advBlock2 = document.getElementById('advanced-json-block');
    if (advBlock2 && advBlock2.open) advBlock2.open = false;
    state.mode = 'template';
    $('pane-template').hidden = false;
    var t = messageConfig.template || {};
    $('tpl-title').value = t.title || '';
    $('tpl-subtitle').value = t.subtitle || '';
    $('tpl-coupon-code').value = t.couponCode || '';
    $('tpl-disclaimer').value = t.disclaimer || '';
    $('tpl-cta-label').value = t.ctaLabel || '';
    $('tpl-cta-url').value = t.ctaUrl || '';
    $('tpl-alt').value = t.altText || '';
    if (topAltEl) topAltEl.value = t.altText || '';
    if (t.heroMediaId) {
      state.heroMediaId = t.heroMediaId;
      // hero url 不在 message_config 內，模板載入時不還原 url（會顯示 mediaId hint）
      state.heroUrl = null;
    } else {
      state.heroMediaId = null;
      state.heroUrl = null;
    }
    renderHeroStatus(false);
    seedBlankExperimentVariants(messageConfig);
    schedulePreview();
  }

  $('template-select').addEventListener('change', function () {
    var id = $('template-select').value;
    $('btn-delete-template').hidden = !id;
    if (!id) return;
    fetch('/admin/broadcast/templates/' + id)
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.ok) {
          alert('載入失敗：' + (data.error || ''));
          return;
        }
        applyMessageConfigToForm(data.template.message_config, data.template);
        state.messagePreviewed = false;
        updateSendButton();
        saveDraft();
      });
  });

  $('btn-save-template').addEventListener('click', function () {
    var cfg = collectMessageConfig();
    if (cfg.mode === 'flex_json' && cfg.flex === null) {
      alert('JSON 格式錯誤，無法儲存：' + cfg._parseError);
      return;
    }
    var name = prompt('替這份訊息命名（之後從下拉選用）：', '');
    if (!name) return;
    name = name.trim();
    if (!name) { alert('名稱不可為空'); return; }
    fetch('/admin/broadcast/templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name, message_config: cfg })
    })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.ok) {
          alert('儲存失敗：' + (data.error || '') + (data.detail ? '｜' + data.detail : ''));
          return;
        }
        alert('已儲存模板「' + name + '」');
        loadMessageTemplates();
        // 載入後自動選新模板
        setTimeout(function () {
          $('template-select').value = String(data.template.id);
          $('btn-delete-template').hidden = false;
        }, 300);
      });
  });

  $('btn-delete-template').addEventListener('click', function () {
    var sel = $('template-select');
    var id = sel.value;
    if (!id) return;
    var label = sel.options[sel.selectedIndex].text;
    if (!confirm('確定刪除模板「' + label + '」？這個動作無法復原。')) return;
    fetch('/admin/broadcast/templates/' + id, { method: 'DELETE' })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.ok) { alert('刪除失敗：' + (data.error || '')); return; }
        loadMessageTemplates();
        $('btn-delete-template').hidden = true;
      });
  });

  loadMessageTemplates();

  // ------------------------------------------------------------------
  // 8. send / process-chunk loop
  // ------------------------------------------------------------------
  function sendingBeforeUnload(e) {
    e.preventDefault();
    e.returnValue = '';
  }

  function updateSendButton() {
    var btn = $('btn-send');
    var ready =
      (getActiveChannel() !== 'line' || INIT.hasLineToken) &&
      state.audiencePreviewedTotal !== null &&
      state.audiencePreviewedTotal > 0 &&
      state.messagePreviewed &&
      !state.sending;
    // 按鈕文字：收件人預覽完成後顯示人數
    var total = state.audiencePreviewedTotal;
    if (total !== null && total > 0) {
      btn.textContent = state.sendMode === 'scheduled'
        ? '排程發送給 ' + total + ' 人'
        : '正式送出給 ' + total + ' 人';
    } else {
      btn.textContent = state.sendMode === 'scheduled' ? '排程送出' : '立即送出';
    }
    // 送出期間掛 beforeunload，避免關頁中斷送出
    if (state.sending) {
      window.addEventListener('beforeunload', sendingBeforeUnload);
    } else {
      window.removeEventListener('beforeunload', sendingBeforeUnload);
    }
    // 不真的 disable，click 仍能 fire 才能給 user 明確 hint
    if (ready) {
      btn.classList.remove('btn-needs-prep');
      btn.title = '';
    } else {
      btn.classList.add('btn-needs-prep');
      btn.title = '需先完成步驟 1（預覽收件人）與步驟 2（預覽訊息）';
    }
    refreshGuidedFlow();
  }

  function checkSendReadiness() {
    var joinedDateError = state.audienceSource === 'conditions' ? validateJoinedDateSelection() : null;
    if (joinedDateError) {
      return { ok: false, reason: joinedDateError, focusEl: 'joined-from-date' };
    }
    if (state.sending) return { ok: false, reason: '正在送出中，請稍候' };
    if (getActiveChannel() === 'line' && !INIT.hasLineToken) return { ok: false, reason: '還沒設定 LINE 發送金鑰，請找系統管理員開通' };
    if (state.audiencePreviewedTotal === null) {
      return { ok: false, reason: '請先在步驟 1 點「預覽收件人」按鈕確認對象', focusEl: 'btn-preview-audience' };
    }
    if (state.audiencePreviewedTotal === 0) {
      return { ok: false, reason: '收件人為 0，請調整條件或選不同名單', focusEl: 'btn-preview-audience' };
    }
    var recipientSelectionError = validateRecipientSelection();
    if (recipientSelectionError) {
      return { ok: false, reason: recipientSelectionError, focusEl: 'recipient-selection-count' };
    }
    var playGrantError = validatePlayGrant();
    if (playGrantError) {
      return { ok: false, reason: playGrantError, focusEl: 'pg-activity' };
    }
    if (state.mode === 'imagemap') {
      var imErr = imagemapClientError();
      if (imErr) return { ok: false, reason: imErr, focusEl: 'pane-imagemap' };
    }
    if (!state.messagePreviewed) {
      return { ok: false, reason: '預覽尚未產生 — 請編輯訊息或從訊息模板選一個，等預覽顯示後再送', focusEl: 'msg-preview' };
    }
    if (state.campaignTestEnabled) {
      if (getActiveChannel() !== 'line') return { ok: false, reason: 'Campaign Testing 目前只支援 LINE 推播' };
      // 每版是否有可追蹤網址，仍由伺服器與 LINE 訊息驗證把關。
      if (['template', 'sequence', 'flex_json', 'imagemap'].indexOf(state.mode) < 0) {
        return { ok: false, reason: '這個訊息格式尚不支援 Campaign Testing', focusEl: 'message-testing-settings' };
      }
      var a = Number($('campaign-weight-a').value || 0);
      var b = Number($('campaign-weight-b').value || 0);
      var c = Number($('campaign-weight-c').value || 0);
      var holdout = Number($('campaign-weight-holdout').value || 0);
      var neededC = state.campaignVariantCount === 3;
      if (![a, b, c, holdout].every(function (n) { return Number.isInteger(n) && n >= 0; }) ||
          a <= 0 || b <= 0 || holdout <= 0 || (neededC && c <= 0) || (!neededC && c !== 0) ||
          a + b + c + holdout !== 100) {
        return { ok: false, reason: 'Campaign Testing 的 A/B/C 與保留名單比例必須都是有效整數，且合計 100%', focusEl: 'campaign-weight-a' };
      }
      if (state.audiencePreviewedTotal < state.campaignVariantCount + 1) {
        return { ok: false, reason: 'Campaign Testing 至少需要 ' + (state.campaignVariantCount + 1) + ' 位收件人，才能每個測試版本與保留名單各有一位' };
      }
      var observation = Number($('campaign-observation-hours').value || 0);
      if (!Number.isInteger(observation) || observation < 1 || observation > 168) {
        return { ok: false, reason: '觀察時間請填 1 到 168 小時', focusEl: 'campaign-observation-hours' };
      }
    }
    if (state.mode === 'flex_json') {
      var phSource = ($('flex-json') ? $('flex-json').value : '');
      if (state.abTestEnabled && $('b-flex-json')) phSource += '\n' + $('b-flex-json').value;
      if (state.campaignTestEnabled && state.campaignVariantCount === 3 && $('c-flex-json')) phSource += '\n' + $('c-flex-json').value;
      var phMatches = phSource.match(/REPLACE_[A-Z0-9_]+/g) || [];
      var phSeen = {};
      phMatches.forEach(function (p) { phSeen[p] = true; });
      var phCount = Object.keys(phSeen).length;
      if (phCount > 0) {
        return {
          ok: false,
          reason: '訊息裡還有 ' + phCount + ' 個圖片或連結沒設定（會發出破圖或點不開的連結）。請到『圖片上傳助手』和『URL 填寫助手』完成設定',
          focusEl: 'advanced-json-block'
        };
      }
    }
    if (state.sendMode === 'scheduled') {
      var dtStr = $('schedule-datetime').value;
      if (!dtStr) return { ok: false, reason: '請選擇排程時間', focusEl: 'schedule-datetime' };
      var dt = new Date(dtStr + ':00+08:00');
      if (isNaN(dt.getTime())) return { ok: false, reason: '排程時間格式錯誤' };
      if (dt.getTime() <= Date.now() + 60 * 1000) return { ok: false, reason: '排程時間必須在 1 分鐘後' };
    }
    return { ok: true };
  }

  // send-mode radio：切換顯示 + 按鈕文字
  $$('input[name="send-mode"]').forEach(function (r) {
    r.addEventListener('change', function () {
      var v = r.value;
      if (!r.checked) return;
      state.sendMode = v;
      $('schedule-field').hidden = (v !== 'scheduled');
      updateSendButton();
    });
  });

  $('btn-send').addEventListener('click', function () {
    var check = checkSendReadiness();
    if (!check.ok) {
      alert('無法送出：\n\n' + check.reason);
      if (check.focusEl) {
        var el = $(check.focusEl);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          el.focus();
        }
      }
      return;
    }
    openSendConfirm();
  });

  // 實際送出流程（抽出，由確認 modal 的「確定發送」呼叫）
  function executeSend() {
    // 最後一道把關：modal 開著期間若改了名單/條件/排程，狀態可能已變，送出前再驗一次
    var finalCheck = checkSendReadiness();
    if (!finalCheck.ok) {
      closeSendConfirm();
      alert('狀態已變更，無法送出：\n\n' + finalCheck.reason);
      return;
    }
    state.sending = true;
    updateSendButton();
    var progressWrap = $('send-progress');
    var bar = $('progress-bar-inner');
    var meta = $('progress-meta');
    var cancelBtn = $('btn-cancel');
    progressWrap.hidden = false;
    meta.textContent = '建立批次中…';
    bar.style.width = '0%';

    var createBody = {
      audience_preview_token: state.audiencePreviewToken || null,
      followup_of: state.followupOf || null,
      channel: getActiveChannel(),
      conditions: collectConditions(),
      recipient_selection: collectRecipientSelection(),
      message_config: collectMessageConfig(),
      send_mode: state.sendMode
    };
    var selectedMessageTemplate = $('template-select');
    if (selectedMessageTemplate && selectedMessageTemplate.value) {
      var selectedOption = selectedMessageTemplate.options[selectedMessageTemplate.selectedIndex];
      createBody.message_source = {
        id: Number(selectedMessageTemplate.value),
        name: selectedOption ? String(selectedOption.text || '').trim() : ''
      };
    }
    else if (state.restoredMessageSource) createBody.message_source = state.restoredMessageSource;
    if (createBody.channel === 'email') {
      createBody.email_subject = ($('email-subject') && $('email-subject').value || '').trim();
      createBody.email_from_name = ($('email-from-name') && $('email-from-name').value || '').trim();
      createBody.email_from_address = ($('email-from-address') && $('email-from-address').value || '').trim();
    }
    if (state.sendMode === 'scheduled') {
      createBody.scheduled_at = $('schedule-datetime').value;
    }
    if (state.abTestEnabled) {
      createBody.ab_test = true;
      createBody.variant_b_message_config = collectVariantBMessageConfig();
    }
    var playGrant = collectPlayGrant();
    if (playGrant) createBody.play_grant = playGrant;
    if (state.campaignTestEnabled) {
      createBody.campaign_experiment = {
        enabled: true,
        variant_count: state.campaignVariantCount,
        observation_hours: Number($('campaign-observation-hours').value),
        winner_mode: $('campaign-winner-mode').value,
        metric: 'ctr',
        allocations: {
          a: Number($('campaign-weight-a').value),
          b: Number($('campaign-weight-b').value),
          c: Number($('campaign-weight-c').value),
          holdout: Number($('campaign-weight-holdout').value)
        }
      };
      if (state.campaignVariantCount === 3) {
        createBody.variant_c_message_config = collectVariantCMessageConfig();
      }
    }
    fetch('/admin/broadcast/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createBody)
    })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.ok) {
          meta.textContent = '建立失敗：' + (data.detail || errorMap(data.error) || '請稍後再試');
          state.sending = false;
          updateSendButton();
          return;
        }
        state.currentBroadcastId = data.broadcastId;
        if (data.scheduled) {
          // 排程：不啟動前端 chunk loop，等 cron 處理
          bar.style.width = '100%';
          meta.innerHTML = '已排程批次 #' + data.broadcastId + '，' + data.total + ' 人。' +
            '預定 <strong>' + new Date(data.scheduledAt).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' }) +
            '</strong> 由 cron 自動送出。可至「群發歷史」追蹤狀態。';
          state.sending = false;
          updateSendButton();
          return;
        }
        cancelBtn.hidden = false;
        meta.textContent = '批次 #' + data.broadcastId + ' 已建立，共 ' + data.total + ' 人。正在送出…';
        processChunkLoop(data.broadcastId, data.total, 0);
      })
      .catch(function (e) {
        meta.textContent = '網路錯誤：' + e.message;
        state.sending = false;
        updateSendButton();
      });
  }

  // ===== 正式發送確認 modal =====
  function openSendConfirm() {
    var overlay = $('send-confirm-overlay');
    if (!overlay) { executeSend(); return; } // modal 不存在時退回直接送（仍有就緒檢查把關）
    var channel = getActiveChannel();
    var total = Number(state.audiencePreviewedTotal || 0);
    var eligibleTotal = Number(state.audienceEligibleTotal || total);
    var recipientSelection = collectRecipientSelection();
    var scheduled = state.sendMode === 'scheduled';
    $('sc-channel').textContent = channel === 'email' ? 'Email' : 'LINE';
    $('sc-total').textContent = total.toLocaleString() + ' 人';
    $('sc-selection').textContent = recipientSelection.mode === 'random'
      ? '從 ' + eligibleTotal.toLocaleString() + ' 位符合者中，隨機抽 ' + total.toLocaleString() + ' 位並凍結'
      : (eligibleTotal > total
        ? '符合 ' + eligibleTotal.toLocaleString() + ' 位；依單批上限發送 ' + total.toLocaleString() + ' 位'
        : '全部符合條件的人');
    $('sc-titlek').textContent = channel === 'email' ? '郵件主旨' : '通知文字';
    var ttl = channel === 'email'
      ? (($('email-subject') && $('email-subject').value || '').trim() || '（未填主旨）')
      : (($('msg-alt-text') && $('msg-alt-text').value || '').trim() || '（未填通知文字）');
    $('sc-msgtitle').textContent = ttl;
    if (scheduled) {
      $('sc-schedule-row').hidden = false;
      $('sc-schedule').textContent = (($('schedule-datetime') && $('schedule-datetime').value) || '').replace('T', ' ');
    } else {
      $('sc-schedule-row').hidden = true;
    }
    var pgRow = $('sc-playgrant-row');
    if (pgRow) {
      var pg = collectPlayGrant();
      pgRow.hidden = !pg;
      if (pg) {
        var pgOpt = $('pg-activity').options[$('pg-activity').selectedIndex];
        $('sc-playgrant').textContent = ((pgOpt && pgOpt.getAttribute('data-name')) || ('活動 #' + pg.activityId)) +
          '：每人 ' + pg.plays + ' 次' + (pg.mode === 'exclusive' ? '（只有收到的人能玩，活動基礎次數將改為 0）' : '（加在原本次數上）');
      }
    }
    $('sc-ab-row').hidden = !state.abTestEnabled;
    if (state.campaignTestEnabled) {
      $('sc-ab-row').querySelector('.sc-k').textContent = 'Campaign Testing';
      $('sc-ab-row').querySelector('.sc-v').textContent = '先測試 ' + (state.campaignVariantCount === 3 ? 'A/B/C' : 'A/B') + '，觀察 CTR 後送保留名單';
    } else {
      $('sc-ab-row').querySelector('.sc-k').textContent = 'A/B 測試';
      $('sc-ab-row').querySelector('.sc-v').textContent = '已啟用（A、B 版各送一半）';
    }
    var go = $('sc-btn-go');
    if (scheduled) {
      $('sc-title').textContent = '最後確認：排程發送';
      $('sc-warn').textContent = '排程後系統會在指定時間自動送出，屆時無法回收。請再次確認以下內容。';
      go.textContent = '確定排程給 ' + total.toLocaleString() + ' 人';
    } else {
      $('sc-title').textContent = '最後確認：正式發送';
      $('sc-warn').textContent = '送出後無法回收。請再次確認以下內容。';
      go.textContent = '確定發送給 ' + total.toLocaleString() + ' 人';
    }
    var chk = $('sc-confirm-check');
    chk.checked = false;
    go.disabled = true;
    overlay.hidden = false;
    var cancelBtn = $('sc-btn-cancel');
    if (cancelBtn) cancelBtn.focus();
  }
  function closeSendConfirm() {
    var overlay = $('send-confirm-overlay');
    if (overlay) overlay.hidden = true;
  }
  (function wireSendConfirm() {
    var chk = $('sc-confirm-check');
    var go = $('sc-btn-go');
    var cancel = $('sc-btn-cancel');
    var overlay = $('send-confirm-overlay');
    if (chk && go) chk.addEventListener('change', function () { go.disabled = !chk.checked; });
    if (go) go.addEventListener('click', function () {
      if (!chk || !chk.checked) return;
      closeSendConfirm();
      executeSend();
    });
    if (cancel) cancel.addEventListener('click', closeSendConfirm);
    if (overlay) overlay.addEventListener('click', function (e) { if (e.target === overlay) closeSendConfirm(); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && overlay && !overlay.hidden) closeSendConfirm();
    });
  })();

  function processChunkLoop(broadcastId, total, processedSoFar) {
    var bar = $('progress-bar-inner');
    var meta = $('progress-meta');

    fetch('/admin/broadcast/' + broadcastId + '/process-chunk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chunkSize: CHUNK_SIZE })
    })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.ok) {
          meta.textContent = '失敗：' + (data.error || '');
          state.sending = false;
          updateSendButton();
          return;
        }
        var newProcessed = processedSoFar + (data.processed || 0);
        var pct = total > 0 ? Math.round((newProcessed / total) * 100) : 100;
        bar.style.width = Math.min(100, pct) + '%';
        meta.textContent = '進度 ' + newProcessed + ' / ' + total +
          '（成功 ' + (data.ok_count !== undefined ? '+' + data.ok_count : '') +
          '、失敗 +' + (data.fail || 0) + '、跳過 +' + (data.skip || 0) +
          '）；剩餘 ' + (data.remaining || 0);

        if (data.done || data.status === 'cancelled') {
          if (data.status === 'cancelled') {
            meta.textContent += '。已取消。';
          } else {
            meta.textContent = '完成。共處理 ' + newProcessed + ' 人。請至「近期批次」查看詳細。';
          }
          state.sending = false;
          $('btn-cancel').hidden = true;
          updateSendButton();
          return;
        }
        // 繼續下一輪
        setTimeout(function () { processChunkLoop(broadcastId, total, newProcessed); }, 300);
      })
      .catch(function (e) {
        meta.textContent = '網路錯誤：' + e.message + '，3 秒後重試…';
        setTimeout(function () { processChunkLoop(broadcastId, total, processedSoFar); }, 3000);
      });
  }

  $('btn-cancel').addEventListener('click', function () {
    if (!state.currentBroadcastId) return;
    var id = state.currentBroadcastId;
    var btn = $('btn-cancel');
    window.crmConfirm('確定要取消 #' + id + ' 這個批次？已送出的訊息無法回收，只會停止剩下還沒送的部分。', { confirmText: '確定取消', danger: true }).then(function (yes) {
      if (!yes) return;
      btn.disabled = true;
      btn.textContent = '取消中…';
      fetch('/admin/broadcast/' + id + '/cancel', { method: 'POST' })
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (!data || !data.ok) throw new Error((data && (data.detail || data.error)) || '未知錯誤');
          btn.textContent = '已取消';
          var meta = $('progress-meta');
          if (meta) meta.textContent = '已取消 #' + id + '：剩下還沒送的人不會再收到（處理中的最後一波最多 50 人可能仍會送出）。';
          // chunk loop 下一輪會偵測到 cancelled status 自動停下
        })
        .catch(function (e) {
          btn.disabled = false;
          btn.textContent = '取消這個批次';
          alert('取消失敗：' + e.message + '。請重新整理頁面再試一次。');
        });
    });
  });

  // ------------------------------------------------------------------
  // 9. draft（localStorage 自動草稿）
  //    存：模板各欄位 + flex JSON + 測試收件人 + hero media id/url + tab mode
  //        + 活動頁行為的三個天數欄位 + 訂位來源的兩個下拉選單
  //    不存：file binary、其他 audience 條件、訊息預覽結果
  // ------------------------------------------------------------------
  var DRAFT_KEY = 'broadcast_draft_v1';
  var DRAFT_FIELDS = [
    'tpl-title', 'tpl-subtitle', 'tpl-coupon-code', 'tpl-disclaimer',
    'tpl-cta-label', 'tpl-cta-url', 'tpl-alt', 'flex-json', 'test-recipient',
    // 通知文字 / Email / A/B 版本 B —— 也要在輸入時觸發自動存草稿
    'msg-alt-text', 'email-subject', 'email-from-name', 'email-from-address',
    'b-tpl-title', 'b-tpl-subtitle', 'b-tpl-coupon-code', 'b-tpl-disclaimer',
    'b-tpl-cta-label', 'b-tpl-cta-url', 'b-tpl-alt', 'b-flex-json',
    'c-tpl-title', 'c-tpl-subtitle', 'c-tpl-coupon-code', 'c-tpl-disclaimer',
    'c-tpl-cta-label', 'c-tpl-cta-url', 'c-tpl-alt', 'c-flex-json',
    'campaign-test-enable', 'campaign-variant-count', 'campaign-observation-hours', 'campaign-winner-mode',
    'campaign-weight-a', 'campaign-weight-b', 'campaign-weight-c', 'campaign-weight-holdout',
    // 活動頁行為（好康地圖／擲骰子選餐廳）
    'liff-played-days', 'liff-booking-days', 'liff-inactive-days',
    // 訂位來源
    'booking-source', 'booking-source-answered',
    // 派送遊玩機會
    'pg-enabled', 'pg-activity', 'pg-plays'
  ];
  var draftSaveTimer = null;

  function saveDraft() {
    if (INIT.msgLibMode) return;
    try {
      var d = {
        mode: state.mode,
        sequenceConfig: state.mode === 'sequence' && state.sequenceConfig
          ? JSON.parse(JSON.stringify(state.sequenceConfig))
          : null,
        imagemap: state.mode === 'imagemap' ? collectImagemapConfig().imagemap : null,
        seqVariants: state.mode === 'sequence' ? seqClone(state.seqVariants) : null,
        seqVariantsEdited: state.mode === 'sequence' ? seqClone(state.seqVariantsEdited) : null,
        imVariants: state.mode === 'imagemap' ? seqClone(state.imVariants) : null,
        hero: { mediaId: state.heroMediaId || null, url: state.heroUrl || null },
        template: {
          title: $('tpl-title').value,
          subtitle: $('tpl-subtitle').value,
          couponCode: $('tpl-coupon-code').value,
          disclaimer: $('tpl-disclaimer').value,
          ctaLabel: $('tpl-cta-label').value,
          ctaUrl: $('tpl-cta-url').value,
          altText: $('tpl-alt').value
        },
        flexJson: $('flex-json').value,
        testRecipient: $('test-recipient').value,
        altTop: ($('msg-alt-text') ? $('msg-alt-text').value : ''),
        email: {
          subject: ($('email-subject') ? $('email-subject').value : ''),
          fromName: ($('email-from-name') ? $('email-from-name').value : ''),
          fromAddress: ($('email-from-address') ? $('email-from-address').value : '')
        },
        abEnabled: !!state.abTestEnabled,
        variantB: {
          title: ($('b-tpl-title') ? $('b-tpl-title').value : ''),
          subtitle: ($('b-tpl-subtitle') ? $('b-tpl-subtitle').value : ''),
          couponCode: ($('b-tpl-coupon-code') ? $('b-tpl-coupon-code').value : ''),
          disclaimer: ($('b-tpl-disclaimer') ? $('b-tpl-disclaimer').value : ''),
          ctaLabel: ($('b-tpl-cta-label') ? $('b-tpl-cta-label').value : ''),
          ctaUrl: ($('b-tpl-cta-url') ? $('b-tpl-cta-url').value : ''),
          altText: ($('b-tpl-alt') ? $('b-tpl-alt').value : ''),
          flexJson: ($('b-flex-json') ? $('b-flex-json').value : '')
        },
        followupOf: state.followupOf || null,
        followupConfig: state.followupConfig || null,
        excludeLineUserIds: $('exclude-line-user-ids') ? $('exclude-line-user-ids').value : '',
        excludeBroadcastIds: $('exclude-broadcast-ids') ? $('exclude-broadcast-ids').value : '',
        campaign: {
          enabled: !!state.campaignTestEnabled,
          variantCount: state.campaignVariantCount,
          winnerMode: $('campaign-winner-mode') ? $('campaign-winner-mode').value : 'manual',
          observationHours: ($('campaign-observation-hours') ? $('campaign-observation-hours').value : '24'),
          a: ($('campaign-weight-a') ? $('campaign-weight-a').value : '20'),
          b: ($('campaign-weight-b') ? $('campaign-weight-b').value : '20'),
          c: ($('campaign-weight-c') ? $('campaign-weight-c').value : '0'),
          holdout: ($('campaign-weight-holdout') ? $('campaign-weight-holdout').value : '60'),
          variantC: {
            title: ($('c-tpl-title') ? $('c-tpl-title').value : ''), subtitle: ($('c-tpl-subtitle') ? $('c-tpl-subtitle').value : ''),
            couponCode: ($('c-tpl-coupon-code') ? $('c-tpl-coupon-code').value : ''), disclaimer: ($('c-tpl-disclaimer') ? $('c-tpl-disclaimer').value : ''),
            ctaLabel: ($('c-tpl-cta-label') ? $('c-tpl-cta-label').value : ''), ctaUrl: ($('c-tpl-cta-url') ? $('c-tpl-cta-url').value : ''),
            altText: ($('c-tpl-alt') ? $('c-tpl-alt').value : ''), flexJson: ($('c-flex-json') ? $('c-flex-json').value : '')
          }
        },
        liffBehavior: {
          playedDays: ($('liff-played-days') ? $('liff-played-days').value : ''),
          bookingDays: ($('liff-booking-days') ? $('liff-booking-days').value : ''),
          inactiveDays: ($('liff-inactive-days') ? $('liff-inactive-days').value : '')
        },
        bookingSource: {
          source: ($('booking-source') ? $('booking-source').value : ''),
          answered: ($('booking-source-answered') ? $('booking-source-answered').value : '')
        },
        _t: Date.now()
      };
      localStorage.setItem(DRAFT_KEY, JSON.stringify(d));
      var ds = $('draft-status-time');
      if (ds) ds.textContent = '已自動儲存 ' + new Date(d._t).toLocaleTimeString('zh-TW');
    } catch (e) { /* quota / denied: silent */ }
  }

  function scheduleSave() {
    if (draftSaveTimer) clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(saveDraft, 300);
  }

  function loadDraft() {
    try {
      var raw = localStorage.getItem(DRAFT_KEY);
      if (!raw) return false;
      var d = JSON.parse(raw);
      if (!d || typeof d !== 'object') return false;
      var tpl = d.template || {};
      if (tpl.title != null) $('tpl-title').value = tpl.title;
      if (tpl.subtitle != null) $('tpl-subtitle').value = tpl.subtitle;
      if (tpl.couponCode != null) $('tpl-coupon-code').value = tpl.couponCode;
      if (tpl.disclaimer != null) $('tpl-disclaimer').value = tpl.disclaimer;
      if (tpl.ctaLabel != null) $('tpl-cta-label').value = tpl.ctaLabel;
      if (tpl.ctaUrl != null) $('tpl-cta-url').value = tpl.ctaUrl;
      if (tpl.altText != null) $('tpl-alt').value = tpl.altText;
      if (d.flexJson != null) $('flex-json').value = d.flexJson;
      if (d.testRecipient != null) $('test-recipient').value = d.testRecipient;
      if (d.altTop != null && $('msg-alt-text')) $('msg-alt-text').value = d.altTop;
      if (d.email) {
        if (d.email.subject != null && $('email-subject')) $('email-subject').value = d.email.subject;
        if (d.email.fromName != null && $('email-from-name')) $('email-from-name').value = d.email.fromName;
        if (d.email.fromAddress != null && $('email-from-address')) $('email-from-address').value = d.email.fromAddress;
      }
      var vb = d.variantB || {};
      var vbMap = {
        'b-tpl-title': vb.title, 'b-tpl-subtitle': vb.subtitle, 'b-tpl-coupon-code': vb.couponCode,
        'b-tpl-disclaimer': vb.disclaimer, 'b-tpl-cta-label': vb.ctaLabel, 'b-tpl-cta-url': vb.ctaUrl,
        'b-tpl-alt': vb.altText, 'b-flex-json': vb.flexJson
      };
      Object.keys(vbMap).forEach(function (id) {
        if (vbMap[id] != null && $(id)) $(id).value = vbMap[id];
      });
      state.followupOf = d.followupOf || null;
      state.followupConfig = d.followupConfig || null;
      if(state.followupConfig) { $('bc-message-step').disabled=true; $('followup-snapshot-note').hidden=false; }
      if ($('exclude-line-user-ids')) $('exclude-line-user-ids').value = d.excludeLineUserIds || '';
      if ($('exclude-broadcast-ids')) $('exclude-broadcast-ids').value = d.excludeBroadcastIds || '';
      if (window.__syncExcludeAb) window.__syncExcludeAb();
      var campaign = d.campaign || {};
      var vc = campaign.variantC || {};
      var vcMap = {
        'c-tpl-title': vc.title, 'c-tpl-subtitle': vc.subtitle, 'c-tpl-coupon-code': vc.couponCode,
        'c-tpl-disclaimer': vc.disclaimer, 'c-tpl-cta-label': vc.ctaLabel, 'c-tpl-cta-url': vc.ctaUrl,
        'c-tpl-alt': vc.altText, 'c-flex-json': vc.flexJson,
        'campaign-winner-mode': campaign.winnerMode || 'manual', 'campaign-observation-hours': campaign.observationHours, 'campaign-weight-a': campaign.a,
        'campaign-weight-b': campaign.b, 'campaign-weight-c': campaign.c, 'campaign-weight-holdout': campaign.holdout
      };
      Object.keys(vcMap).forEach(function (id) { if (vcMap[id] != null && $(id)) $(id).value = vcMap[id]; });
      if (campaign.variantCount && $('campaign-variant-count')) $('campaign-variant-count').value = String(campaign.variantCount);
      if (campaign.enabled && $('campaign-test-enable')) {
        $('campaign-test-enable').checked = true;
        updateCampaignTestUI();
      }
      var lb = d.liffBehavior || {};
      var lbMap = {
        'liff-played-days': lb.playedDays,
        'liff-booking-days': lb.bookingDays,
        'liff-inactive-days': lb.inactiveDays
      };
      Object.keys(lbMap).forEach(function (id) {
        if (lbMap[id] != null && $(id)) $(id).value = lbMap[id];
      });
      var bsDraft = d.bookingSource || {};
      var bsMap = {
        'booking-source': bsDraft.source,
        'booking-source-answered': bsDraft.answered
      };
      Object.keys(bsMap).forEach(function (id) {
        if (bsMap[id] != null && $(id)) $(id).value = bsMap[id];
      });
      if (d.abEnabled && $('ab-test-enable') && !$('ab-test-enable').checked) {
        $('ab-test-enable').checked = true;
        $('ab-test-enable').dispatchEvent(new Event('change'));
      }
      if (d.hero && d.hero.mediaId) {
        state.heroMediaId = d.hero.mediaId;
        state.heroUrl = d.hero.url || null;
        renderHeroStatus(true);
      }
      if (d.mode === 'sequence' && d.sequenceConfig) {
        applyMessageConfigToForm(d.sequenceConfig);
        // 各版本是獨立快照，A 段數變更不能丟棄已保存的 B／C。
        if (d.seqVariants) {
          ['b', 'c'].forEach(function (k) {
            var saved = d.seqVariants[k];
            if (saved && saved.mode === 'sequence' && Array.isArray(saved.items) &&
                saved.items.length >= 1 && saved.items.length <= 5 &&
                saved.items.every(function (item) { return item && typeof item === 'object' && slotType(item); })) {
              state.seqVariants[k] = saved;
              state.seqVariantsEdited[k] = JSON.stringify(saved) !== JSON.stringify(state.sequenceConfig);
            }
          });
          syncSeqVariantPanes();
        }
      } else if (d.mode === 'imagemap' && d.imagemap) {
        loadImagemapConfig({ imagemap: d.imagemap });
        setMessageStyle('imagemap', { silent: true });
        ['b', 'c'].forEach(function (key) {
          var saved = d.imVariants && d.imVariants[key];
          if (saved && saved.mode === 'sequence' && Array.isArray(saved.items) && saved.items.length === 1 &&
              slotType(saved.items[0]) === 'imagemap') state.imVariants[key] = seqClone(saved);
        });
        syncSeqVariantPanes();
      } else if (d.mode === 'flex_json') {
        // 展開進階 JSON 區塊會觸發其 toggle handler，把 state.mode 設成 flex_json
        var advBlock = document.getElementById('advanced-json-block');
        if (advBlock && !advBlock.open) advBlock.open = true;
        state.mode = 'flex_json';
        if ($('pane-template')) $('pane-template').hidden = true;
      }
      var ds = $('draft-status-time');
      if (ds && d._t) {
        ds.textContent = '已從草稿載入（' + new Date(d._t).toLocaleString('zh-TW') + '）';
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  function clearDraft() {
    if (!confirm('確定清除草稿？這會把目前填的所有欄位清空。')) return;
    try { localStorage.removeItem(DRAFT_KEY); } catch (e) {}
    DRAFT_FIELDS.forEach(function (id) {
      var el = $(id);
      if (el) el.value = '';
    });
    if (state.mode === 'sequence') applyMessageConfigToForm(BLANK_TEMPLATE_CONFIG);
    state.heroMediaId = null;
    state.heroUrl = null;
    var fi = $('hero-file');
    if (fi) fi.value = '';
    renderHeroStatus(false);
    // 活動頁行為的天數、訂位來源的下拉選單也被清回「不限」→ 之前預覽的人數作廢
    state.audiencePreviewToken = null;
      state.audiencePreviewedTotal = null;
    var st = $('audience-status'); if (st) st.textContent = '尚未預覽';
    updateSendButton();
    var ds = $('draft-status-time');
    if (ds) ds.textContent = '已清除草稿';
  }

  // ----- hero status 渲染（含「移除」link）-----
  function renderHeroStatus(isFromDraft) {
    var hs = $('hero-status');
    if (!hs) return;
    if (state.heroMediaId && state.heroUrl) {
      hs.innerHTML =
        (isFromDraft ? '已上傳（草稿）' : '已上傳') +
        ' <a href="' + state.heroUrl + '" target="_blank" rel="noopener">查看</a>' +
        ' <button type="button" class="link-btn btn-hero-remove" style="color:#dc2626;margin-left:8px;">移除</button>';
      var rmBtn = hs.querySelector('.btn-hero-remove');
      if (rmBtn) rmBtn.addEventListener('click', clearHero);
    } else if (state.heroMediaId) {
      hs.innerHTML =
        '已存草稿 (mediaId: ' + state.heroMediaId.slice(0, 8) + '…)' +
        ' <button type="button" class="link-btn btn-hero-remove" style="color:#dc2626;margin-left:8px;">移除</button>';
      var rmBtn2 = hs.querySelector('.btn-hero-remove');
      if (rmBtn2) rmBtn2.addEventListener('click', clearHero);
    } else {
      hs.textContent = '未上傳';
    }
  }

  function clearHero() {
    state.heroMediaId = null;
    state.heroUrl = null;
    state.messagePreviewed = false;
    var fi = $('hero-file');
    if (fi) fi.value = '';
    renderHeroStatus(false);
    updateSendButton();
    saveDraft();
    schedulePreview();
  }

  DRAFT_FIELDS.forEach(function (id) {
    var el = $(id);
    if (el) el.addEventListener('input', scheduleSave);
  });
  // 下拉選單在部分瀏覽器只發 change，不發 input，補掛一次才不會漏存草稿
  ['booking-source', 'booking-source-answered'].forEach(function (id) {
    var el = $(id);
    if (el) el.addEventListener('change', scheduleSave);
  });
  var btnClearDraft = $('btn-clear-draft');
  if (btnClearDraft) btnClearDraft.addEventListener('click', clearDraft);

  // ------------------------------------------------------------------
  // 10. recipient lists（已儲存名單 + 上傳）
  // ------------------------------------------------------------------
  function loadSavedLists(preselectId) {
    var sel = $('saved-list-select');
    sel.innerHTML = '<option value="">— 載入中 —</option>';
    return fetch('/admin/broadcast/recipient-lists')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.ok || !data.lists || data.lists.length === 0) {
          sel.innerHTML = '<option value="">— 尚無已儲存名單 —</option>';
          $('btn-delete-saved-list').hidden = true;
          return;
        }
        sel.innerHTML = '<option value="">— 請選擇 —</option>' +
          data.lists.map(function (l) {
            var label = l.name + '（' + l.total + ' 人）';
            return '<option value="' + l.id + '">' + escapeHtml(label) + '</option>';
          }).join('');
        if (preselectId && sel.querySelector('option[value="' + Number(preselectId) + '"]')) {
          sel.value = String(Number(preselectId));
          sel.dispatchEvent(new Event('change'));
        }
      })
      .catch(function () {
        sel.innerHTML = '<option value="">— 載入失敗 —</option>';
      });
  }

  $('saved-list-select').addEventListener('change', function () {
    var hasVal = !!$('saved-list-select').value;
    $('btn-delete-saved-list').hidden = !hasVal;
    state.audiencePreviewToken = null;
      state.audiencePreviewedTotal = null;
    $('audience-status').textContent = '尚未預覽';
    $('audience-sample').hidden = true;
    updateSendButton();
  });

  $('btn-delete-saved-list').addEventListener('click', function () {
    var sel = $('saved-list-select');
    var id = sel.value;
    if (!id) return;
    var label = sel.options[sel.selectedIndex].text;
    if (!confirm('確定刪除「' + label + '」？這個動作無法復原。')) return;
    fetch('/admin/broadcast/recipient-lists/' + id, { method: 'DELETE' })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data.ok) {
          loadSavedLists();
          state.audiencePreviewToken = null;
      state.audiencePreviewedTotal = null;
          $('audience-status').textContent = '已刪除';
          $('audience-sample').hidden = true;
          updateSendButton();
        } else {
          alert('刪除失敗：' + (data.error || ''));
        }
      });
  });

  function parseUidsFromText(text) {
    var raw = String(text || '');
    var tokens = raw.split(/[\s,;]+/).map(function (s) { return s.trim(); }).filter(Boolean);
    var seen = {};
    var valid = [];
    var invalid = [];
    var duplicates = 0;
    tokens.forEach(function (t) {
      var clean = t.replace(/^["']|["']$/g, '');
      if (/^U[0-9a-f]{32}$/i.test(clean)) {
        var key = clean.toLowerCase();
        if (!seen[key]) {
          seen[key] = true;
          valid.push(clean);
        } else {
          duplicates++;
        }
      } else if (clean) {
        invalid.push(clean);
      }
    });
    return { valid: valid, invalid: invalid, duplicates: duplicates };
  }

  $('upload-list-uids').addEventListener('input', function () {
    var parsed = parseUidsFromText($('upload-list-uids').value);
    var c = $('upload-list-counter');
    if (parsed.invalid.length > 0) {
      c.innerHTML = '已輸入 <strong>' + parsed.valid.length + '</strong> 個有效 ID ' +
        '<span style="color:#b45309">（另有 ' + parsed.invalid.length + ' 個格式錯誤，會跳過）</span>';
    } else {
      c.textContent = '已輸入 ' + parsed.valid.length + ' 個有效 ID' +
        (parsed.duplicates > 0 ? '（已去除 ' + parsed.duplicates + ' 個重複）' : '');
    }
    state.audiencePreviewToken = null;
      state.audiencePreviewedTotal = null;
    $('audience-status').textContent = '名單已變更，請重新預覽';
    $('audience-sample').hidden = true;
    updateSendButton();
  });

  $('btn-upload-list').addEventListener('click', function () {
    var statusEl = $('upload-list-status');
    var name = $('upload-list-name').value.trim();
    var desc = $('upload-list-desc').value.trim();
    var parsed = parseUidsFromText($('upload-list-uids').value);
    if (!name) { statusEl.textContent = '請填名單顯示名'; return; }
    if (parsed.valid.length === 0) { statusEl.textContent = '無有效 UID（每個需 U + 32 hex）'; return; }
    if (!confirm('將儲存名單「' + name + '」共 ' + parsed.valid.length + ' 人，確認？')) return;
    statusEl.textContent = '儲存中…';
    fetch('/admin/broadcast/recipient-lists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name, description: desc, lineUserIds: parsed.valid })
    })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.ok) {
          statusEl.textContent = '失敗：' + (data.error || '') + (data.detail ? '｜' + data.detail : '');
          return;
        }
        statusEl.innerHTML = '已儲存「<strong>' + escapeHtml(data.list.name) + '</strong>」' +
          '（' + data.accepted + ' 人' +
          (data.rejectedInvalid > 0 ? '；忽略 ' + data.rejectedInvalid + ' 個格式錯誤' : '') +
          '）。已切到「已儲存名單」並選好。';
        $('upload-list-name').value = '';
        $('upload-list-desc').value = '';
        $('upload-list-uids').value = '';
        $('upload-list-counter').textContent = '已輸入 0 個有效 ID';
        var savedTabBtn = document.querySelector('.tab-btn[data-audience="saved_list"]');
        if (savedTabBtn) savedTabBtn.click();
        setTimeout(function () {
          $('saved-list-select').value = String(data.list.id);
          $('saved-list-select').dispatchEvent(new Event('change'));
        }, 300);
      });
  });

  // ------------------------------------------------------------------
  // 11. JSON 圖片上傳助手（友善：自動偵測 REPLACE_* placeholder + UI 上傳）
  // ------------------------------------------------------------------
  // 偵測 image URL 內的 ID（placeholder OR 已綁定的 mediaId UUID）
  var JSON_IMAGE_URL_RE =
    /(?:p\/line-media|v\/b\/[^/'"\\s]+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|REPLACE_[A-Z0-9_]+)/gi;
  // 純 placeholder（給 URL form 用）
  var ANY_REPLACE_RE = /REPLACE_[A-Z0-9_]+/;
  var MEDIA_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // ----- 智慧 context 偵測：parse JSON 後找出每個 placeholder 對應的訊息位置 -----
  function findFirstText(arr) {
    if (!Array.isArray(arr)) return '';
    for (var i = 0; i < arr.length; i++) {
      var item = arr[i];
      if (item && item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
        return item.text.trim();
      }
      if (item && item.type === 'box' && Array.isArray(item.contents)) {
        var sub = findFirstText(item.contents);
        if (sub) return sub;
      }
    }
    return '';
  }

  function extractBubbleLabel(bubble) {
    if (!bubble || typeof bubble !== 'object') return '';
    // 優先順序：header 第一個 text > body 第一個 text > footer 第一個 text
    var sources = [];
    if (bubble.header && Array.isArray(bubble.header.contents)) sources.push(bubble.header.contents);
    if (bubble.body && Array.isArray(bubble.body.contents)) sources.push(bubble.body.contents);
    if (bubble.footer && Array.isArray(bubble.footer.contents)) sources.push(bubble.footer.contents);
    for (var i = 0; i < sources.length; i++) {
      var t = findFirstText(sources[i]);
      if (t) return t;
    }
    return '';
  }

  function extractActionLabel(node) {
    if (!node || typeof node !== 'object') return '';
    // 1. action.label
    if (node.action && typeof node.action.label === 'string' && node.action.label.trim()) {
      var lbl = node.action.label.trim();
      // 忽略過於通用的 default
      if (lbl !== 'OPEN' && lbl !== '查看' && lbl !== '詳情' && lbl !== '修改') {
        return lbl;
      }
    }
    // 2. node 是 text → 用 text 本身
    if (node.type === 'text' && typeof node.text === 'string' && node.text.trim()) {
      return node.text.trim();
    }
    // 3. node 是 box → 找 contents 內第一個 text
    if (node.type === 'box' && Array.isArray(node.contents)) {
      var t = findFirstText(node.contents);
      if (t) return t;
    }
    // 4. 退回 action.label（即使是通用詞）
    if (node.action && typeof node.action.label === 'string') return node.action.label;
    return '';
  }

  function walkContext(node, ctx, ancestorBubbleLabel) {
    if (!node || typeof node !== 'object') return;
    var bubbleLabel = ancestorBubbleLabel;
    if (node.type === 'bubble') {
      bubbleLabel = extractBubbleLabel(node);
    }
    // image with REPLACE_ 或 mediaId UUID in url
    if (node.type === 'image' && typeof node.url === 'string') {
      var mi = node.url.match(/\/(?:p\/line-media|v\/b\/[^/'"\\s]+)\/([0-9a-f-]{36}|REPLACE_[A-Z0-9_]+)/i);
      if (mi) {
        var imgKey = mi[1];
        ctx.image[imgKey] = { label: bubbleLabel || '' };
      }
    }
    // action.uri with REPLACE_
    if (node.action && node.action.type === 'uri' && typeof node.action.uri === 'string') {
      var mu = node.action.uri.match(ANY_REPLACE_RE);
      if (mu) {
        ctx.url[mu[0]] = { label: extractActionLabel(node) };
      }
    }
    // 走 children
    Object.keys(node).forEach(function (k) {
      var v = node[k];
      if (Array.isArray(v)) {
        v.forEach(function (item) { walkContext(item, ctx, bubbleLabel); });
      } else if (v && typeof v === 'object') {
        walkContext(v, ctx, bubbleLabel);
      }
    });
  }

  function scanJsonContext() {
    var raw = $('flex-json').value || '';
    var ctx = { image: {}, url: {} };
    try {
      var parsed = JSON.parse(raw);
      walkContext(parsed, ctx, '');
    } catch (e) {
      // ignore — JSON 半輸入狀態，沒 context 也 OK
    }
    return ctx;
  }

  // image scan：永遠 rebuild image list，每個 URL 顯示一個 row（含已綁定 mediaId 的）
  function scanJsonImages() {
    var raw = $('flex-json').value || '';
    var seen = {};
    var list = [];
    var m;
    JSON_IMAGE_URL_RE.lastIndex = 0;
    while ((m = JSON_IMAGE_URL_RE.exec(raw)) !== null) {
      if (!seen[m[1]]) { seen[m[1]] = true; list.push(m[1]); }
    }
    var ctx = scanJsonContext();
    renderJsonImageRows(list, ctx.image);
  }

  function jsonVariantIds(variant) {
    if (variant === 'b') return { textarea: 'b-flex-json', helper: 'b-json-url-helper', list: 'b-json-url-list' };
    if (variant === 'c') return { textarea: 'c-flex-json', helper: 'c-json-url-helper', list: 'c-json-url-list' };
    return { textarea: 'flex-json', helper: 'json-url-helper', list: 'json-url-list' };
  }

  function directButtonText(node) {
    if (!node || !Array.isArray(node.contents)) return '';
    for (var i = 0; i < node.contents.length; i++) {
      var item = node.contents[i];
      if (item && item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
        return item.text.trim();
      }
    }
    return '';
  }

  // 舊素材有些只畫出「按鈕外觀」，卻沒有 LINE action，因此看得到按鈕但完全不能點。
  // 條件刻意保守：有底色、圓角，且含置中的直接文字，才視為待補 CTA 的按鈕盒。
  function looksLikeCtaBox(node) {
    if (!node || node.type !== 'box' || node.action || !Array.isArray(node.contents)) return false;
    if (!node.backgroundColor || !node.cornerRadius) return false;
    return node.contents.some(function (item) {
      return item && item.type === 'text' && item.align === 'center' &&
        typeof item.text === 'string' && item.text.trim();
    });
  }

  // 收集 Flex 裡所有「開啟網址」按鈕，以及只有按鈕外觀、尚未建立 action 的 CTA。
  // path 讓每一顆按鈕能各自修改；即使兩顆原本共用同一 URL，也不會一起被誤改。
  function collectUriActions(node, path, out) {
    if (!node || typeof node !== 'object') return;
    path = path || [];
    out = out || [];
    if (node.action && node.action.type === 'uri' && typeof node.action.uri === 'string') {
      out.push({
        path: path.concat(['action', 'uri']),
        uri: node.action.uri,
        label: extractActionLabel(node) || ('按鈕 ' + (out.length + 1)),
        createAction: false
      });
    } else if (looksLikeCtaBox(node)) {
      out.push({
        path: path,
        uri: '',
        label: directButtonText(node) || ('按鈕 ' + (out.length + 1)),
        createAction: true
      });
    }
    Object.keys(node).forEach(function (key) {
      if (key === 'action') return;
      var value = node[key];
      if (Array.isArray(value)) {
        value.forEach(function (item, index) { collectUriActions(item, path.concat([key, index]), out); });
      } else if (value && typeof value === 'object') {
        collectUriActions(value, path.concat([key]), out);
      }
    });
    return out;
  }

  function scanJsonUrls(variant) {
    var ids = jsonVariantIds(variant);
    var textarea = $(ids.textarea);
    var actions = [];
    if (textarea && String(textarea.value || '').trim()) {
      try { actions = collectUriActions(JSON.parse(textarea.value), [], []); } catch (e) { actions = []; }
    }
    renderJsonUrlRows(actions, variant);
  }

  // 同時 scan image + URL（給 tab 切換 / 模板載入 / 手動掃描用）
  function scanJsonImagesAndUrls() {
    scanJsonImages();
    scanJsonUrls('a');
    scanJsonUrls('b');
    scanJsonUrls('c');
  }

  function renderJsonUrlRows(actions, variant) {
    var ids = jsonVariantIds(variant);
    var helper = $(ids.helper);
    var list = $(ids.list);
    if (!helper || !list) return;
    if (actions.length === 0) {
      helper.hidden = true;
      list.innerHTML = '';
      return;
    }
    helper.hidden = false;
    list.innerHTML = actions.map(function (action, i) {
      var unresolved = !String(action.uri || '').trim() || ANY_REPLACE_RE.test(action.uri);
      var status = unresolved ? '尚未設定' : (/^https?:\/\//i.test(action.uri) ? '已設定' : '網址格式需確認');
      return '<div class="json-url-row" data-path="' + encodeURIComponent(JSON.stringify(action.path)) + '" data-create-action="' + (action.createAction ? '1' : '0') + '">' +
        '<div class="jur-label">按鈕 ' + (i + 1) + '：<span class="jur-context">「' + escapeHtml(action.label) + '」</span></div>' +
        '<input type="url" class="jur-input" aria-label="' + escapeHtml((variant || 'a').toUpperCase() + ' 版本「' + action.label + '」CTA URL') + '" placeholder="https://..." value="' + escapeHtml(unresolved ? '' : action.uri) + '" />' +
        '<button type="button" class="btn jur-apply">套用</button>' +
        '<span class="jur-status' + (!unresolved && /^https?:\/\//i.test(action.uri) ? ' ok' : '') + '">' + status + '</span>' +
        '</div>';
    }).join('');
    $$('.jur-apply', list).forEach(function (btn) {
      btn.addEventListener('click', function () {
        var row = btn.closest('.json-url-row');
        applyJsonUrl(row, variant);
      });
    });
    $$('.jur-input', list).forEach(function (input) {
      input.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') {
          event.preventDefault();
          applyJsonUrl(input.closest('.json-url-row'), variant);
        }
      });
    });
  }

  function applyJsonUrl(row, variant) {
    var input = row.querySelector('.jur-input');
    var statusEl = row.querySelector('.jur-status');
    var url = String(input.value || '').trim();
    if (!url) { statusEl.textContent = '請填 URL'; return; }
    if (!/^https?:\/\//i.test(url)) { statusEl.textContent = '需 http(s):// 開頭'; return; }
    var ids = jsonVariantIds(variant);
    var textarea = $(ids.textarea);
    try {
      var parsed = JSON.parse(textarea.value);
      var path = JSON.parse(decodeURIComponent(row.getAttribute('data-path') || ''));
      if (row.getAttribute('data-create-action') === '1') {
        var target = parsed;
        for (var i = 0; i < path.length; i++) {
          if (target == null) throw new Error('找不到這顆按鈕');
          target = target[path[i]];
        }
        if (!target || typeof target !== 'object') throw new Error('找不到這顆按鈕');
        target.action = {
          type: 'uri',
          label: directButtonText(target) || '開啟連結',
          uri: url
        };
        row.setAttribute('data-create-action', '0');
        row.setAttribute('data-path', encodeURIComponent(JSON.stringify(path.concat(['action', 'uri']))));
      } else {
        setJsonAtPath(parsed, path, url);
      }
      textarea.value = JSON.stringify(parsed, null, 2);
      statusEl.textContent = '已設定';
      statusEl.classList.add('ok');
      state.messagePreviewed = false;
      updateSendButton();
      saveDraft();
      if (variant === 'a' || !variant) scanJsonImages();
      schedulePreview();
    } catch (e) {
      statusEl.textContent = '套用失敗：' + (e && e.message || 'JSON 格式錯誤');
      statusEl.classList.remove('ok');
    }
  }

  // 判斷 ID 是 mediaId UUID 還是 placeholder
  function isMediaIdLike(id) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id || ''));
  }

  function renderJsonImageRows(ids, contextMap) {
    var helper = $('json-image-helper');
    var list = $('json-image-list');
    if (ids.length === 0) {
      helper.hidden = true;
      list.innerHTML = '';
      return;
    }
    helper.hidden = false;
    list.innerHTML = ids.map(function (id, i) {
      var bound = isMediaIdLike(id);
      var ctx = (contextMap && contextMap[id]) || null;
      var contextHtml = ctx && ctx.label
        ? '<span class="jir-context">「' + escapeHtml(ctx.label) + '」</span>'
        : '';
      var idHint = bound
        ? '<span style="color:#065f46;font-weight:600;">已綁定</span> <code>' + id.slice(0, 8) + '…</code>'
        : '<span class="jir-ph">' + id + '</span>';
      var labelHtml = '圖 ' + (i + 1) + '：' + contextHtml + idHint;
      var btnLabel = bound ? '更換' : '上傳';
      return '<div class="json-image-row" data-id="' + id + '">' +
        '<div class="jir-label">' + labelHtml + '</div>' +
        '<input type="file" class="jir-file" accept="image/png,image/jpeg" />' +
        '<button type="button" class="btn jir-upload">' + btnLabel + '</button>' +
        '<button type="button" class="jir-remove">不要這張圖</button>' +
        '<span class="jir-status">' + (bound ? '' : '未上傳') + '</span>' +
        '</div>';
    }).join('');
    $$('.jir-upload', list).forEach(function (btn) {
      btn.addEventListener('click', function () {
        var row = btn.closest('.json-image-row');
        uploadJsonImage(row);
      });
    });
    $$('.jir-remove', list).forEach(function (btn) {
      btn.addEventListener('click', function () {
        var row = btn.closest('.json-image-row');
        removeJsonImageBlock(row);
      });
    });
  }

  // 用 JSON.parse 走訪 tree，找到 url 含該 anchor 的 hero/image 區塊並刪除
  function removeJsonImageBlock(row) {
    var ph = row.getAttribute('data-id');
    var textarea = $('flex-json');
    var raw = textarea.value;
    var parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      alert('JSON 解析失敗，無法自動移除：' + e.message + '\n請手動編輯 JSON。');
      return;
    }
    var removed = walkAndRemoveImage(parsed, ph);
    if (!removed) {
      alert('找不到含 ' + ph + ' 的圖片區塊。');
      return;
    }
    textarea.value = JSON.stringify(parsed, null, 2);
    state.messagePreviewed = false;
    updateSendButton();
    saveDraft();
    scanJsonImages();
    schedulePreview();
  }

  function walkAndRemoveImage(obj, ph) {
    var removed = false;
    if (!obj || typeof obj !== 'object') return false;
    if (Array.isArray(obj)) {
      // 對於 array，找 image 元素整個移除
      for (var i = obj.length - 1; i >= 0; i--) {
        var item = obj[i];
        if (item && typeof item === 'object' && item.type === 'image' &&
            typeof item.url === 'string' && item.url.indexOf(ph) >= 0) {
          obj.splice(i, 1);
          removed = true;
        } else if (walkAndRemoveImage(item, ph)) {
          removed = true;
        }
      }
      return removed;
    }
    // 對於 object，看每個 key 的 value
    Object.keys(obj).forEach(function (k) {
      var v = obj[k];
      if (v && typeof v === 'object' && v.type === 'image' &&
          typeof v.url === 'string' && v.url.indexOf(ph) >= 0) {
        delete obj[k];
        removed = true;
      } else if (walkAndRemoveImage(v, ph)) {
        removed = true;
      }
    });
    return removed;
  }

  function uploadJsonImage(row) {
    var anchor = row.getAttribute('data-id');
    var fi = row.querySelector('.jir-file');
    var statusEl = row.querySelector('.jir-status');
    if (!fi.files || fi.files.length === 0) {
      statusEl.textContent = '請先選圖';
      return;
    }
    var file = fi.files[0];
    if (file.size > 2 * 1024 * 1024) { statusEl.textContent = '檔案 > 2MB'; return; }
    statusEl.textContent = '上傳中…';
    var fd = new FormData();
    fd.append('hero', file);
    fetch('/admin/broadcast/hero/upload', { method: 'POST', body: fd })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data.ok) { statusEl.textContent = '失敗：' + (data.error || ''); return; }
        // 把 textarea 內所有該 anchor (placeholder 或舊 mediaId) 替換為新 mediaId
        var textarea = $('flex-json');
        textarea.value = textarea.value.split(anchor).join(data.mediaId);
        state.messagePreviewed = false;
        updateSendButton();
        saveDraft();
        // 重新 scan image（row 會 rebuild，但仍有 row，這次 ID 是新 mediaId）
        scanJsonImages();
        schedulePreview();
      })
      .catch(function (e) { statusEl.textContent = '錯誤：' + e.message; });
  }

  // 觸發 scan：A/B/C 任一 JSON 改動後，都重新列出該版本的按鈕連結。
  var scanTimers = {};
  function scheduleScanForVariant(variant) {
    if (scanTimers[variant]) clearTimeout(scanTimers[variant]);
    scanTimers[variant] = setTimeout(function () {
      if (variant === 'a') scanJsonImages();
      scanJsonUrls(variant);
    }, 300);
  }
  [['flex-json', 'a'], ['b-flex-json', 'b'], ['c-flex-json', 'c']].forEach(function (pair) {
    var textarea = $(pair[0]);
    if (textarea) textarea.addEventListener('input', function () { scheduleScanForVariant(pair[1]); });
  });
  $('btn-scan-json-images').addEventListener('click', scanJsonImagesAndUrls);
  // tab 切換 → 也 scan 一次
  $$('.tab-btn[data-mode]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (btn.getAttribute('data-mode') === 'flex_json') {
        setTimeout(scanJsonImagesAndUrls, 50);
      }
    });
  });

  // 啟動：群發頁才讀群發草稿。訊息庫必須是單一素材編輯器，不能被上次的
  // A/B/C 群發草稿污染成多版本預覽，也不能誤存隱藏版本設定。
  if (INIT.msgLibMode) {
    state.abTestEnabled = false;
    state.campaignTestEnabled = false;
    state.campaignVariantCount = 2;
    if ($('ab-test-enable')) $('ab-test-enable').checked = false;
    if ($('campaign-test-enable')) $('campaign-test-enable').checked = false;
    if ($('variant-b-pane')) $('variant-b-pane').hidden = true;
    if ($('variant-c-pane')) $('variant-c-pane').hidden = true;
    if ($('variant-a-label')) $('variant-a-label').hidden = true;
  } else {
    loadDraft();
  }
  // 草稿載入或 template 套用後 JSON 已就位 → scan
  setTimeout(scanJsonImagesAndUrls, 500);

  // ------------------------------------------------------------------
  // 任務引導模式：一次只處理一件事。完整設定仍保留給熟手使用。
  // ------------------------------------------------------------------
  var guidedCurrentStep = 1;
  var guidedFullMode = false;
  var guidedAudienceAdvancePending = false;
  var guidedInitialized = false;

  function refreshGuidedFlow() {
    if (!guidedInitialized || INIT.msgLibMode) return;
    var root = document.querySelector('.broadcast-card');
    var grid = document.querySelector('.broadcast-grid');
    var preview = document.querySelector('.broadcast-preview-side');
    var steps = [null, $('bc-channel-step'), $('bc-audience-step'), $('bc-message-step'), $('bc-send-step')];
    var channel = getActiveChannel() === 'email' ? 'Email' : 'LINE';
    var channelStatus = $('bc-progress-channel');
    var audienceStatus = $('bc-progress-audience');
    var messageStatus = $('bc-progress-message');
    if (channelStatus) channelStatus.textContent = channel;
    if (audienceStatus) audienceStatus.textContent = state.audiencePreviewedTotal === null
      ? '尚未確認'
      : (state.audiencePreviewedTotal.toLocaleString() + ' 人');
    if (messageStatus) messageStatus.textContent = state.messagePreviewed ? '預覽完成' : '尚未完成';

    if (guidedFullMode) {
      root.classList.remove('bc-guided-mode');
      root.classList.add('bc-full-mode');
      steps.slice(1).forEach(function (step) { if (step) step.hidden = false; });
      if (preview) preview.hidden = false;
      if (grid) grid.classList.remove('no-preview');
    } else {
      root.classList.add('bc-guided-mode');
      root.classList.remove('bc-full-mode');
      steps.slice(1).forEach(function (step, idx) { if (step) step.hidden = (idx + 1) !== guidedCurrentStep; });
      if (preview) preview.hidden = guidedCurrentStep < 3;
      if (grid) grid.classList.toggle('no-preview', guidedCurrentStep < 3);
    }

    $$('[data-bc-step]').forEach(function (button) {
      var stepNo = Number(button.getAttribute('data-bc-step'));
      var unlocked = stepNo === 1 || stepNo <= guidedCurrentStep ||
        (stepNo === 2) ||
        (stepNo === 3 && state.audiencePreviewedTotal !== null && state.audiencePreviewedTotal > 0) ||
        (stepNo === 4 && state.messagePreviewed && state.audiencePreviewedTotal !== null && state.audiencePreviewedTotal > 0);
      button.disabled = !unlocked;
      button.classList.toggle('active', stepNo === guidedCurrentStep);
      button.classList.toggle('done',
        (stepNo === 1 && guidedCurrentStep > 1) ||
        (stepNo === 2 && state.audiencePreviewedTotal !== null && state.audiencePreviewedTotal > 0) ||
        (stepNo === 3 && state.messagePreviewed));
    });

    if (guidedAudienceAdvancePending && state.audiencePreviewedTotal !== null) {
      guidedAudienceAdvancePending = false;
      if (state.audiencePreviewedTotal > 0) showGuidedStep(3);
    }
  }

  function showGuidedStep(stepNo) {
    guidedCurrentStep = Math.max(1, Math.min(4, Number(stepNo) || 1));
    refreshGuidedFlow();
    var target = $('bc-' + (guidedCurrentStep === 1 ? 'channel' : guidedCurrentStep === 2 ? 'audience' : guidedCurrentStep === 3 ? 'message' : 'send') + '-step');
    if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function addGuidedControls(stepNo, title, help) {
    var ids = ['channel', 'audience', 'message', 'send'];
    var fieldset = $('bc-' + ids[stepNo - 1] + '-step');
    if (!fieldset) return;
    var intro = document.createElement('div');
    intro.className = 'bc-step-intro';
    intro.innerHTML = '<strong>' + title + '</strong><span>' + help + '</span>';
    var legend = fieldset.querySelector('legend');
    if (legend) legend.insertAdjacentElement('afterend', intro);
    else fieldset.insertBefore(intro, fieldset.firstChild);
    var actions = document.createElement('div');
    actions.className = 'bc-wizard-actions';
    if (stepNo > 1) actions.innerHTML += '<button type="button" class="btn bc-back">上一步</button>';
    actions.innerHTML += '<span class="bc-wizard-hint" aria-live="polite"></span>';
    if (stepNo < 4) actions.innerHTML += '<button type="button" class="btn btn-warning bc-next">' + (stepNo === 2 ? '確認人數並繼續' : '下一步') + '</button>';
    fieldset.appendChild(actions);
    var back = actions.querySelector('.bc-back');
    var next = actions.querySelector('.bc-next');
    var hint = actions.querySelector('.bc-wizard-hint');
    if (back) back.addEventListener('click', function () { hint.textContent = ''; showGuidedStep(stepNo - 1); });
    if (next) next.addEventListener('click', function () {
      hint.textContent = '';
      if (stepNo === 1) return showGuidedStep(2);
      if (stepNo === 2) {
        if (state.audiencePreviewedTotal !== null && state.audiencePreviewedTotal > 0) return showGuidedStep(3);
        guidedAudienceAdvancePending = true;
        hint.textContent = '正在確認可發送人數…';
        $('btn-preview-audience').click();
        return;
      }
      if (stepNo === 3) {
        if (state.audiencePreviewedTotal === null || state.audiencePreviewedTotal <= 0) {
          hint.textContent = '收件人條件已變更，請回上一步重新確認人數。';
          return;
        }
        if (state.messagePreviewed) return showGuidedStep(4);
        hint.textContent = '請先挑一則訊息或完成內容，看到右側預覽後再繼續。';
        var template = $('template-select');
        if (template) template.focus();
      }
    });
  }

  function initGuidedFlow() {
    if (INIT.msgLibMode || !$('bc-task-progress')) return;
    addGuidedControls(1, '這次要從哪裡聯絡顧客？', '一般活動通知選 LINE；只有手上名單有 Email 時才選 Email。');
    addGuidedControls(2, '這次要傳給誰？', '選條件、既有名單或直接貼 LINE User ID，系統會先算出實際人數。');
    addGuidedControls(3, '顧客會看到什麼？', '先挑訊息庫素材，或在這裡修改。右側出現正確預覽才算完成。');
    addGuidedControls(4, '先測試，再決定何時送出', '先發給測試人員確認文字、圖片與連結；正式送出前還會再確認一次。');
    guidedInitialized = true;
    $$('[data-bc-step]').forEach(function (button) {
      button.addEventListener('click', function () { if (!button.disabled) showGuidedStep(button.getAttribute('data-bc-step')); });
    });
    var fullBtn = $('bc-full-mode');
    if (fullBtn) fullBtn.addEventListener('click', function () {
      guidedFullMode = !guidedFullMode;
      fullBtn.textContent = guidedFullMode ? '回到一步一步模式' : '顯示完整設定';
      var moreAudience = $('bc-more-audience');
      if (moreAudience) moreAudience.open = guidedFullMode;
      refreshGuidedFlow();
    });
    refreshGuidedFlow();
  }
  initGuidedFlow();

  // ------------------------------------------------------------------
  // 訊息庫模式（?msglib=1）：複用本編輯器，存到訊息庫而非送出
  // ------------------------------------------------------------------
  if (INIT.msgLibMode) {
    (function initMsgLib() {
      var nameEl = document.getElementById('msglib-name');
      var statusEl = document.getElementById('msglib-status');
      var saveBtn = document.getElementById('msglib-save');
      var editingId = (INIT.msgLibId && !INIT.msgLibDup) ? INIT.msgLibId : null;

      if (INIT.msgLibId) {
        // 編輯或複製既有訊息
        fetch('/admin/messages/api/' + INIT.msgLibId)
          .then(function (r) { return r.json(); })
          .then(function (d) {
            if (!d.ok) { if (statusEl) statusEl.textContent = '載入失敗：' + (d.error || ''); return; }
            var m = d.message;
            if (nameEl) nameEl.value = INIT.msgLibDup ? (m.name + ' 複本') : m.name;
            if (m.message_config) applyMessageConfigToForm(m.message_config);
          })
          .catch(function (e) { if (statusEl) statusEl.textContent = '載入錯誤：' + e.message; });
      } else {
        // 新增：從空白開始（避免帶到上次群發草稿）
        try { applyMessageConfigToForm(BLANK_TEMPLATE_CONFIG); } catch (e) {}
      }

      if (saveBtn) {
        saveBtn.addEventListener('click', function () {
          var name = nameEl ? nameEl.value.trim() : '';
          if (!name) { if (statusEl) statusEl.textContent = '請填訊息名稱'; if (nameEl) nameEl.focus(); return; }
          var cfg = collectMessageConfig();
          if (cfg.mode === 'flex_json' && cfg.flex === null) {
            if (statusEl) statusEl.textContent = 'JSON 格式錯誤：' + cfg._parseError;
            return;
          }
          saveBtn.disabled = true;
          if (statusEl) statusEl.textContent = '儲存中…';
          var url = editingId ? ('/admin/messages/api/' + editingId) : '/admin/messages/api';
          var method = editingId ? 'PUT' : 'POST';
          fetch(url, {
            method: method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: name, channel: 'line', message_config: cfg })
          })
            .then(function (r) { return r.json(); })
            .then(function (d) {
              saveBtn.disabled = false;
              if (!d.ok) {
                if (statusEl) statusEl.textContent = '失敗：' + (d.error || '') + (d.detail ? '（' + d.detail + '）' : '');
                return;
              }
              window.location.href = '/admin/messages';
            })
            .catch(function (e) { saveBtn.disabled = false; if (statusEl) statusEl.textContent = '錯誤：' + e.message; });
        });
      }
    })();
  }
  // ---- 排除先前 A/B 測試收到的人：可勾選的批次卡片（訊息名稱、類型、日期、測試人數）----
  // 實際送出的值仍是 #exclude-broadcast-ids（逗號分隔的批次編號），草稿、後續群發、伺服器邏輯都不變。
  var exAbSources = [];
  function exAbIds() {
    var input = $('exclude-broadcast-ids');
    return input ? input.value.split(/[^0-9]+/).filter(Boolean) : [];
  }
  function exAbSetIds(ids) {
    var input = $('exclude-broadcast-ids');
    if (!input) return;
    var uniq = ids.filter(function (v, i) { return ids.indexOf(v) === i; });
    input.value = uniq.join(', ');
    input.dispatchEvent(new Event('input'));
    exAbUpdateSummary();   // 勾選時不重畫清單，鍵盤操作的焦點不會跳掉
  }
  function exAbDate(v) { try { return new Date(v).toLocaleDateString('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: 'numeric', day: 'numeric' }); } catch (e) { return ''; } }
  function renderExcludeAb() {
    var list = $('exclude-ab-list');
    if (!list) return;
    var q = ($('exclude-ab-search') && $('exclude-ab-search').value || '').trim().toLowerCase();
    var selected = exAbIds();
    var shown = exAbSources.filter(function (b) {
      if (!q) return true;
      return (String(b.title || '') + ' ' + String(b.notification || '') + ' #' + b.id + ' ' + b.id).toLowerCase().indexOf(q) >= 0;
    });
    if (!exAbSources.length) {
      list.innerHTML = '<p class="muted" style="font-size:12.5px;line-height:1.6;">目前沒有可排除的批次。只有<b>開啟過 A/B 測試或 Campaign Testing 的 LINE 群發</b>會出現在這裡，' +
        '送出後就能在這裡勾選，讓下一次群發不再發給當時收到測試版本的人。</p>';
      return;
    }
    if (!shown.length) { list.innerHTML = '<p class="muted" style="font-size:12.5px;">沒有符合搜尋的批次。</p>'; return; }
    list.innerHTML = shown.map(function (b) {
      var on = selected.indexOf(String(b.id)) >= 0;
      var kind = b.kind === 'campaign' ? '<span class="ex-ab-kind campaign">Campaign Testing</span>' : '<span class="ex-ab-kind">A/B 測試</span>';
      return '<label class="ex-ab-item' + (on ? ' on' : '') + '"><input type="checkbox" value="' + escapeHtml(String(b.id)) + '"' + (on ? ' checked' : '') + ' />' +
        '<span><b>' + escapeHtml(b.title || ('群發 #' + b.id)) + '</b>' +
        '<span class="ex-ab-meta">' + kind + exAbDate(b.created_at) + ' · 測試對象 ' + Number(b.test_count || 0).toLocaleString('zh-TW') + ' 人 · #' + escapeHtml(String(b.id)) + '</span></span></label>';
    }).join('');
  }
  function syncExcludeAb() {
    exAbUpdateSummary();
    renderExcludeAb();
  }
  function exAbUpdateSummary() {
    var ids = exAbIds();
    var summary = $('exclude-ab-summary');
    if (summary) {
      var known = exAbSources.filter(function (b) { return ids.indexOf(String(b.id)) >= 0; });
      var people = known.reduce(function (s, b) { return s + Number(b.test_count || 0); }, 0);
      var manual = ids.length - known.length;
      summary.classList.toggle('none', !ids.length);
      summary.textContent = !ids.length ? '未排除'
        : '已選 ' + ids.length + ' 批' + (known.length ? '，最多排除 ' + people.toLocaleString('zh-TW') + ' 人' : '') + (manual > 0 ? '（含 ' + manual + ' 批手動輸入）' : '');
    }
    if (ids.length && $('exclude-ab-block')) $('exclude-ab-block').open = true;
    Array.prototype.forEach.call(document.querySelectorAll('#exclude-ab-list .ex-ab-item'), function (item) {
      var cb = item.querySelector('input');
      var on = ids.indexOf(cb.value) >= 0;
      cb.checked = on;
      item.classList.toggle('on', on);
    });
  }
  window.__syncExcludeAb = syncExcludeAb;
  if ($('exclude-ab-list')) {
    fetch('/admin/broadcast/exclusion-sources').then(function (r) { return r.json(); }).then(function (data) {
      if (!data.ok) throw new Error('unavailable');
      exAbSources = data.sources || [];
      syncExcludeAb();
    }).catch(function () {
      $('exclude-ab-list').innerHTML = '<p class="muted" style="font-size:12.5px;">暫時無法載入批次清單，可以在下方直接輸入批次編號。</p>';
      if ($('exclude-ab-block')) $('exclude-ab-block').querySelector('.ex-ab-more').open = true;
    });
    $('exclude-ab-list').addEventListener('change', function (e) {
      var cb = e.target;
      if (!cb || cb.type !== 'checkbox') return;
      var ids = exAbIds();
      if (cb.checked) ids.push(cb.value); else ids = ids.filter(function (v) { return v !== cb.value; });
      exAbSetIds(ids);
    });
    if ($('exclude-ab-search')) $('exclude-ab-search').addEventListener('input', renderExcludeAb);
    $('exclude-broadcast-ids').addEventListener('change', syncExcludeAb);
  }
  if($('exclude-broadcast-picker')){
    fetch('/admin/broadcast/exclusion-sources').then(function(r){return r.json();}).then(function(data){
      if(!data.ok)throw new Error('unavailable');
      data.sources.forEach(function(b){$('exclude-broadcast-picker').add(new Option('#'+b.id+' · '+new Date(b.created_at).toLocaleDateString('zh-TW',{timeZone:'Asia/Taipei'})+' · '+b.status,String(b.id)));});
    }).catch(function(){$('exclude-broadcast-picker-note').textContent='暫時無法載入批次清單，可直接輸入要排除的批次編號。';});
    $('exclude-broadcast-picker').addEventListener('change',function(){
      $('exclude-broadcast-ids').value=Array.from(this.selectedOptions).map(function(o){return o.value;}).join(', ');
      $('exclude-broadcast-ids').dispatchEvent(new Event('input'));
    });
  }
  if($('followup-unlock'))$('followup-unlock').addEventListener('click',function(){state.followupOf=null;state.followupConfig=null;$('bc-message-step').disabled=false;$('followup-snapshot-note').hidden=true;state.messagePreviewed=false;saveDraft();schedulePreview();updateSendButton();});
  var followupParams = new URLSearchParams(window.location.search);
  var followupId = followupParams.get('followup');
  if (followupId && /^[1-9]\d*$/.test(followupId)) {
    fetch('/admin/broadcast/' + followupId + '/followup-config?variant=' + encodeURIComponent(followupParams.get('variant') || ''))
      .then(function(r){return r.json();}).then(function(data){
        if(!data.ok) throw new Error(data.error || '載入失敗');
        state.followupOf = {broadcastId:data.sourceBroadcastId,variant:data.sourceVariant};
        $('campaign-test-enable').checked=false; updateCampaignTestUI();
        $('ab-test-enable').checked=false; $('ab-test-enable').dispatchEvent(new Event('change'));
        applyMessageConfigToForm(data.message_config);
        state.followupConfig=JSON.parse(JSON.stringify(data.message_config));
        $('bc-message-step').disabled=true; $('followup-snapshot-note').hidden=false;
        schedulePreview();
        $('exclude-broadcast-ids').value=data.conditions.excludeBroadcastIds.join(', ');
        if (window.__syncExcludeAb) window.__syncExcludeAb();
        state.audiencePreviewedTotal=null; state.audiencePreviewToken=null;
        $('audience-status').textContent='已帶入原批次版本與排除名單。請選擇這次的動態受眾並重新預覽；不會自動送出。';
        updateSendButton(); saveDraft();
      }).catch(function(e){alert('後續群發載入失敗：'+e.message);});
  }
  // ------------------------------------------------------------------
  // 排程退回草稿：/admin/broadcast?restore=<批次編號>
  //   把原本排程的訊息、A/B、受眾條件、抽樣、派送遊玩、Email、排程時間全部帶回表單；
  //   收件人要重新預覽（依當下資料重新計算），不會自動送出。
  // ------------------------------------------------------------------
  function setField(id, value) {
    var el = $(id);
    if (!el) return;
    el.value = value == null ? '' : String(value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function restoreVariant(key, cfg) {
    if (!cfg) return;
    if (state.mode === 'imagemap') {
      state.imVariants[key] = { mode: 'sequence', items: [{ type: 'card', message_config: seqClone(cfg) }] };
      state.seqVariantsEdited[key] = true;
    } else if (state.mode === 'sequence') {
      state.seqVariants[key] = seqClone(cfg);
      state.seqVariantsEdited[key] = JSON.stringify(cfg) !== JSON.stringify(state.sequenceConfig);
    } else {
      try { applyLibraryToVariant(key, { message_config: cfg }); } catch (e) { /* 格式不同：保留 A 的複本讓管理者手動改 */ }
    }
  }
  function restoreAudience(c, channel) {
    c = c || {};
    if (c.savedListId || channel === 'email') {
      pendingListPrefill = Number(c.savedListId) || null;
      var listTab = document.querySelector('.tab-btn[data-audience="saved_list"]');
      if (listTab) listTab.click();
    } else if (Array.isArray(c.lineUserIds) && c.lineUserIds.length) {
      var upTab = document.querySelector('.tab-btn[data-audience="upload"]');
      if (upTab) upTab.click();
      setField('upload-list-uids', c.lineUserIds.join('\n'));
      if ($('upload-list-uids')) $('upload-list-uids').dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      var condTab = document.querySelector('.tab-btn[data-audience="conditions"]');
      if (condTab) condTab.click();
      if ($('all-members')) { $('all-members').checked = !!c.allMembers; $('all-members').dispatchEvent(new Event('change')); }
      if (c.joinedFromDate || c.joinedToDate) {
        setField('joined-within', 'custom');
        setField('joined-from-date', c.joinedFromDate || '');
        setField('joined-to-date', c.joinedToDate || '');
      } else {
        setField('joined-within', c.joinedWithinDays || '');
      }
      setField('activity-participation', c.activityParticipation || '');
      setField('activity-participation-activity-id', c.activityParticipationActivityId || c.activityReferralActivityId || '');
      var stages = Array.isArray(c.lifecycleStages) ? c.lifecycleStages : [];
      $$('input[name="lifecycle_stage"]').forEach(function (el) { el.checked = stages.indexOf(el.value) >= 0; });
      var prizes = c.prizeFilter && Array.isArray(c.prizeFilter.prizeNames) ? c.prizeFilter.prizeNames : [];
      $$('input[name="prize_name"]').forEach(function (el) { el.checked = prizes.indexOf(el.value) >= 0; });
      setField('prize-mode', (c.prizeFilter && c.prizeFilter.mode) || 'any');
      setField('invite-min', c.activityReferralMin || '');
      setField('drew-in-campaign', c.drewInCampaign == null ? '' : String(c.drewInCampaign));
      setField('liff-played-days', c.playedLiffWithinDays || '');
      setField('liff-booking-days', c.clickedBookingWithinDays || '');
      setField('liff-inactive-days', c.liffInactiveDays || '');
      setField('booking-source', c.bookingSource || '');
      setField('booking-source-answered', c.bookingSourceAnswered == null ? '' : String(c.bookingSourceAnswered));
    }
    if ($('exclude-line-user-ids')) $('exclude-line-user-ids').value = Array.isArray(c.excludeLineUserIds) ? c.excludeLineUserIds.join('\n') : (c.excludeLineUserIds || '');
    if ($('exclude-broadcast-ids')) $('exclude-broadcast-ids').value = (c.excludeBroadcastIds || []).join(', ');
    if (window.__syncExcludeAb) window.__syncExcludeAb();
  }
  function restoreFromBroadcast(d) {
    if (d.channel === 'email') {
      var emailTab = document.querySelector('.tab-btn[data-channel="email"]');
      if (emailTab && !emailTab.classList.contains('active')) emailTab.click();
      if (d.email) {
        setField('email-subject', d.email.subject);
        setField('email-from-name', d.email.fromName);
        setField('email-from-address', d.email.fromAddress);
      }
    }
    // 先關掉測試，套好 A 版後再依原設定開啟，避免 A 版內容被舊草稿的 B／C 污染
    $('campaign-test-enable').checked = false; updateCampaignTestUI();
    $('ab-test-enable').checked = false; $('ab-test-enable').dispatchEvent(new Event('change'));
    state.followupOf = null; state.followupConfig = null;
    $('bc-message-step').disabled = false; $('followup-snapshot-note').hidden = true;
    state.seqVariants = { b: null, c: null }; state.imVariants = { b: null, c: null };
    state.seqVariantsEdited = { b: false, c: false };
    applyMessageConfigToForm(d.message_config);
    if (d.followupOf) {
      state.followupOf = d.followupOf;
      state.followupConfig = JSON.parse(JSON.stringify(d.message_config));
      $('bc-message-step').disabled = true; $('followup-snapshot-note').hidden = false;
    }
    if (d.experiment) {
      var ex = d.experiment, al = ex.allocations || {};
      setField('campaign-variant-count', ex.variantCount);
      setField('campaign-winner-mode', ex.winnerMode);
      setField('campaign-observation-hours', ex.observationHours);
      ['a', 'b', 'c', 'holdout'].forEach(function (k) { if (al[k] != null) setField('campaign-weight-' + k, al[k]); });
      $('campaign-test-enable').checked = true; updateCampaignTestUI();
      restoreVariant('b', d.variant_b_message_config);
      if (ex.variantCount === 3) restoreVariant('c', ex.variantCMessageConfig);
      syncSeqVariantPanes();
    } else if (d.is_ab_test) {
      $('ab-test-enable').checked = true; $('ab-test-enable').dispatchEvent(new Event('change'));
      restoreVariant('b', d.variant_b_message_config);
      syncSeqVariantPanes();
    }
    restoreAudience(d.conditions, d.channel);
    var rs = d.recipientSelection || { mode: 'all' };
    setField('recipient-selection-mode', rs.mode === 'random' ? 'random' : 'all');
    if (rs.mode === 'random') setField('recipient-selection-count', rs.count || '');
    var pg = d.playGrant;
    if ($('pg-enabled')) {
      $('pg-enabled').checked = !!pg;
      $('pg-enabled').dispatchEvent(new Event('change'));
      if (pg) {
        setField('pg-activity', pg.activityId || '');
        if ($('pg-plays')) { $('pg-plays').value = pg.plays || ''; $('pg-plays').dispatchEvent(new Event('input')); }
        var modeEl = document.querySelector('input[name="pg-mode"][value="' + pg.mode + '"]');
        if (modeEl) { modeEl.checked = true; modeEl.dispatchEvent(new Event('change', { bubbles: true })); }
      }
    }
    var sched = document.querySelector('input[name="send-mode"][value="scheduled"]');
    if (sched) { sched.checked = true; sched.dispatchEvent(new Event('change')); }
    if ($('schedule-datetime')) $('schedule-datetime').value = d.scheduledAt || '';
    state.restoredMessageSource = d.messageSource || null;
    state.audiencePreviewToken = null; state.audiencePreviewedTotal = null;
    state.messagePreviewed = false;
    $('audience-status').textContent = '已帶回 #' + d.broadcastId + ' 的設定。請確認內容、重新預覽收件人' +
      (d.scheduledAt ? '，確認排程時間後再送出。' : '，原排程時間（' + String(d.originalScheduledAt || '').replace('T', ' ') + '）已過，請重新選時間。');
    var ds = $('draft-status-time');
    if (ds) ds.textContent = '已從排程 #' + d.broadcastId + ' 退回草稿';
    var note = $('restore-notice');
    if (note) {
      note.textContent = '已把排程 #' + d.broadcastId + ' 退回草稿：訊息' + (d.is_ab_test || d.experiment ? '（含 A/B 各版本）' : '') +
        '、收件人條件、排程時間都已帶回。原排程已停止、不會送出。修改後請到「選收件人」重新預覽，' +
        (d.scheduledAt ? '再確認排程時間（' + d.scheduledAt.replace('T', ' ') + '）送出。' : '原時間已過，請重新選排程時間再送出。');
      note.hidden = false;
    }
    schedulePreview(); updateSendButton(); saveDraft();
  }
  var restoreId = new URLSearchParams(window.location.search).get('restore');
  if (restoreId && /^[1-9]\d*$/.test(restoreId) && !INIT.msgLibMode) {
    fetch('/admin/broadcast/' + restoreId + '/draft-config')
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data || !data.ok || !data.draft) throw new Error((data && (data.detail || data.error)) || '載入失敗');
        restoreFromBroadcast(data.draft);
      })
      .catch(function (e) { alert('帶回排程設定失敗：' + e.message); });
  }
})();
