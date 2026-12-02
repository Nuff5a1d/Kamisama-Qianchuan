// Kamisama - 抖店 / 巨量百应直播中控助手（Shadow DOM 隔离，纯本地免云端）
// 融合能力：双引擎弹讲解（拟人DOM点击 / API静默极速切换）+ 行内一键循环弹 + 多品队列/快捷键 + 自动场控发言 + 关键词/AI自动回评 + 防挂机保活 + 定时节奏提醒 + 违禁词拦截 + 千川ROI跨标签联动

(() => {
  if (window.__KAMISAMA_LIVE_CONTROL_LOADED__) return;
  window.__KAMISAMA_LIVE_CONTROL_LOADED__ = true;

  const LIVE_CONFIG_KEY = "qc_live_control_config_v1";
  const CHANNELS_STORAGE_KEY = "qc_roi_monitor_channels_v1";
  const QC_BRIDGE_STATUS_KEY = "qc_live_bridge_status_v1";
  const EXT_VERSION = (typeof chrome !== "undefined" && chrome.runtime?.getManifest?.()?.version) || "1.4.0";

  const isLiveControlUrl = () => {
    const p = String(location.pathname || "").toLowerCase();
    return (
      p.includes("/dashboard/live/control") ||
      p.includes("/live/control") ||
      Boolean(document.querySelector('[class^="goodsPanel"], #live-control-goods-list-container'))
    );
  };

  // 默认配置
  const DEFAULT_LIVE_CONFIG = {
    engineMode: "dom", // "dom"（默认拟人点击） | "api"（极速静默接口）
    injectInlineLoopBtn: true,
    inlineLoopSec: 35,
    popupMinSec: 25,
    popupMaxSec: 45,
    popupRandom: false,
    popupForceRePop: true,
    popupQueue: [
      // { id: 1, title: "", repeatCount: 1, minSec: "", maxSec: "" }
    ],
    shortcutsEnabled: true,
    shortcuts: [
      { key: "Alt+1", ids: "1" },
      { key: "Alt+2", ids: "2" },
    ],

    // 场控自动发言
    commentMinSec: 30,
    commentMaxSec: 60,
    commentRandom: false,
    commentExtraSpaces: true,
    commentMessages: [
      { content: "{宝宝/家人们/老铁}点点关注不迷路，小黄车一号链接今天限时福利哦~", pinTop: false },
      { content: "想要看哪款细节的{宝宝/家人们}可以直接打在公屏上，主播马上安排讲解！", pinTop: false },
    ],

    // 自动回评（关键词 + AI 兜底）
    replyListenEnabled: true,
    replyAutoEnabled: false,
    replyKeywordRules:
      "几号/链接/怎么拍|@{用户名} 宝宝点击下方小黄车对应编号就可以直接拍哦~|@{用户名} 小黄车正在讲解中，直接拍下优先发货！\n发货/快递/几天|@{用户名} 现货拍下48小时内安排发出哦~",
    replyAiEnabled: false,
    replyAiPrompt:
      "你是专业、热情的抖音直播间助播。请根据观众评论用简短自然的口语回复，严格控制在 35 字以内，不要使用绝对化违禁词，引导查看小黄车或关注直播间。",
    replyHideUsername: true,
    replyCooldownSec: 15,
    replyBlocklist: "",

    // 运营辅助
    keepAliveEnabled: true,
    reminderEnabled: false,
    reminderIntervalMin: 15,
    reminderTexts: "⏰ 提醒主播：引导新进直播间观众点关注领福利\n🔥 提醒主播：检查爆款库存与过品节奏，准备切下一款主力品",
    bannedWordsEnabled: true,
    bannedWords: "第一,全网最低,最便宜,绝对,顶级,国家级,包治,根治,特效,100%有效,史上最低,永久",
  };

  let cfg = cloneDefault();
  let isMounted = false;
  let isExpanded = false;
  let activeTab = "popup"; // popup | comment | reply | ops | logs

  // 运行态
  const state = {
    goodsList: [], // [{ index, promotionId, productId, title, price, stock, isCurrent }]
    roomId: "",
    popupRunning: false,
    popupTimer: null,
    popupCountdownTimer: null,
    popupNextAt: 0,
    popupQueueIdx: -1,
    popupAbort: null,

    inlineLoopId: null, // 当前行内单品循环的序号或 promotionId
    inlineLoopTimer: null,
    inlineLoopNextAt: 0,

    commentRunning: false,
    commentTimer: null,
    commentIdx: -1,
    commentBatchRunning: false,

    replyRunning: false,
    seenCommentIds: new Set(),
    userReplyAt: new Map(),
    recentComments: [], // 最近 40 条公屏评论
    replyQueue: [],
    replyBusy: false,

    keepAliveTimer: null,
    reminderTimer: null,
    reminderIdx: 0,
    inlineInjectTimer: null,

    aiChannelInfo: { provider: "doubao", apiKey: "", model: "", endpoint: "" },
    qcBridge: null,
    logs: [],
  };

  const apiPending = new Map();
  let apiSeq = 0;

  function cloneDefault() {
    return JSON.parse(JSON.stringify(DEFAULT_LIVE_CONFIG));
  }

  function isExtAlive() {
    try {
      return typeof chrome !== "undefined" && Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function randInt(min, max) {
    const lo = Math.min(min, max);
    const hi = Math.max(min, max);
    return Math.floor(Math.random() * (hi - lo + 1)) + lo;
  }

  function nowTimeStr() {
    return new Date().toTimeString().slice(0, 8);
  }

  function escHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatNickname(name) {
    const raw = String(name || "观众").trim();
    if (!raw) return "观众";
    if (!cfg.replyHideUsername) return raw;
    return `${Array.from(raw)[0]}***`;
  }

  // 解析 {候选A/候选B/候选C} 变量语法（来自 oba-live-tool）
  function expandVariants(template) {
    return String(template || "").replace(/\{([^{}]+)\}/g, (_, group) => {
      const parts = group.split("/").map((s) => s.trim()).filter(Boolean);
      if (parts.length === 0) return "";
      return parts[randInt(0, parts.length - 1)];
    });
  }

  // 插入随机空格防系统重复屏蔽
  function addRandomSpace(text) {
    const chars = Array.from(String(text || ""));
    if (chars.length < 4) return text;
    const pos = randInt(1, chars.length - 1);
    chars.splice(pos, 0, " ");
    return chars.join("");
  }

  // 违禁词检查与脱敏替换
  function sanitizeBannedWords(text) {
    if (!cfg.bannedWordsEnabled) return { text, hits: [] };
    const words = String(cfg.bannedWords || "")
      .split(/[,，\n|｜]+/)
      .map((w) => w.trim())
      .filter(Boolean);
    let out = String(text || "");
    const hits = [];
    for (const w of words) {
      if (out.includes(w)) {
        hits.push(w);
        out = out.split(w).join("");
      }
    }
    return { text: out.replace(/\s{2,}/g, " ").trim(), hits };
  }

  // ---------- MAIN 世界 API 桥接调用 ----------
  window.addEventListener("KAMISAMA_LIVE_API_RES", (ev) => {
    const d = ev?.detail;
    if (!d || !d.reqId) return;
    const pending = apiPending.get(d.reqId);
    if (!pending) return;
    clearTimeout(pending.timer);
    apiPending.delete(d.reqId);
    if (d.ok) pending.resolve(d.data);
    else pending.reject(new Error(d.error || "接口调用失败"));
  });

  function callLiveBridgeApi(cmd, payload = {}, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      const reqId = `kami_live_${++apiSeq}_${Date.now()}`;
      const timer = setTimeout(() => {
        apiPending.delete(reqId);
        reject(new Error("中控台 API 桥接响应超时"));
      }, timeoutMs);
      apiPending.set(reqId, { resolve, reject, timer });
      window.dispatchEvent(new CustomEvent("KAMISAMA_LIVE_API_CMD", { detail: { reqId, cmd, payload } }));
    });
  }

  // ---------- 监听来自 live-bridge.js 的实时数据 ----------
  window.addEventListener("KAMISAMA_LIVE_GOODS", (ev) => {
    const d = ev?.detail;
    if (!d) return;
    if (d.roomId) state.roomId = d.roomId;
    if (Array.isArray(d.goods) && d.goods.length > 0) {
      state.goodsList = d.goods;
      renderGoodsQuickList();
    }
  });

  window.addEventListener("KAMISAMA_LIVE_COMMENTS", (ev) => {
    const items = ev?.detail?.items;
    if (!Array.isArray(items) || !cfg.replyListenEnabled) return;
    for (const item of items) {
      handleIncomingComment(item);
    }
  });

  // ---------- 抖店 / 百应 DOM 选择器（融合 oba-live-tool 实测选择器） ----------
  const DOM_SEL = {
    goodsItem: 'div[class^="goodsItem"]',
    goodsScrollWrap: "#live-control-goods-list-container div",
    goodsAction: 'div[class^="goodsAction"]',
    goodsIndexInput: 'div[class^="indexWrapper"] input',
    commentTextarea: "#input-comment-block-id textarea",
    commentSubmit: '#input-comment-block-id div[class^="inputSuffix"]',
    commentPinLabel: "#input-comment-block-id label",
    afkConfirmBtn:
      "div.auxo-modal-content > div > div > div.auxo-modal-confirm-btns > button.auxo-btn.auxo-btn-primary",
    liveOverCloseBtn: 'div.auxo-modal-content svg[class^="liveOverCloseIcon"]',
    newCommentLabel: '[class^="newCommentLabel"]',
  };

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function getDomGoodsItems() {
    return Array.from(document.querySelectorAll(DOM_SEL.goodsItem)).filter(isVisible);
  }

  function getGoodsItemIndex(itemEl) {
    const inp = itemEl.querySelector(DOM_SEL.goodsIndexInput);
    if (inp && inp.value) {
      const n = parseInt(String(inp.value).trim(), 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
    const idxNode = itemEl.querySelector('[class^="indexWrapper"], [class*="serial"], [class*="rank"]');
    const txt = (idxNode?.textContent || "").trim();
    const m = txt.match(/^\d+$/);
    return m ? parseInt(m[0], 10) : null;
  }

  function getGoodsItemTitle(itemEl, fallbackIdx) {
    const titleEl = itemEl.querySelector('[class*="title"], [class*="name"], a[title]');
    const txt = (titleEl?.getAttribute?.("title") || titleEl?.textContent || "").trim();
    return txt ? txt.slice(0, 36) : `商品 #${fallbackIdx}`;
  }

  function findPopupButtonInGoodsItem(itemEl) {
    const action = itemEl.querySelector(DOM_SEL.goodsAction) || itemEl;
    const btns = Array.from(action.querySelectorAll("button"));
    return btns.find((b) => {
      const t = (b.textContent || "").trim();
      return t === "讲解" || t === "取消讲解";
    }) || null;
  }

  function getGoodsScrollContainer() {
    const container = document.querySelector("#live-control-goods-list-container");
    if (!container) return null;
    const inner = container.querySelector("div");
    if (inner && inner.scrollHeight > inner.clientHeight) return inner;
    if (container.scrollHeight > container.clientHeight) return container;
    return inner || container;
  }

  // 从虚拟列表中双向滚动查找目标序号商品（学 oba-live-tool）
  async function findDomGoodsItemByIndex(targetIndex, maxTries = 10) {
    let lastScrollTop = NaN;
    for (let step = 0; step < maxTries; step++) {
      const items = getDomGoodsItems();
      if (items.length === 0) return null;
      for (const it of items) {
        if (getGoodsItemIndex(it) === targetIndex) return it;
      }
      const firstIdx = getGoodsItemIndex(items[0]);
      const lastIdx = getGoodsItemIndex(items[items.length - 1]);
      if (!firstIdx || !lastIdx) return null;
      const isReversed = firstIdx > lastIdx;
      const needUp = (!isReversed && targetIndex < firstIdx) || (isReversed && targetIndex > firstIdx);
      const anchor = needUp ? items[0] : items[items.length - 1];
      anchor.scrollIntoView({ behavior: "instant", block: needUp ? "start" : "end" });
      await sleep(750);
      const scroller = getGoodsScrollContainer();
      const curTop = scroller ? scroller.scrollTop : 0;
      if (!Number.isNaN(lastScrollTop) && Math.abs(curTop - lastScrollTop) <= 8) {
        break;
      }
      lastScrollTop = curTop;
    }
    // 最后复查一次当前视野
    return getDomGoodsItems().find((it) => getGoodsItemIndex(it) === targetIndex) || null;
  }

  // DOM 点击切换讲解（oba-live-tool 实测：必须用 dispatchEvent('click')，且已在讲解时先取消再重弹）
  async function domToggleExplainButton(btn, forceRePop = true) {
    const readText = () => (btn.textContent || "").trim();
    const clickEvt = () => btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));

    for (let attempt = 0; attempt < 5; attempt++) {
      const txt = readText();
      if (txt !== "讲解" && txt !== "取消讲解") {
        throw new Error(`讲解按钮文字异常: "${txt}"`);
      }
      if (btn.disabled || btn.getAttribute("aria-disabled") === "true") {
        throw new Error("讲解按钮当前不可点击（可能未开播或已下架）");
      }
      if (txt === "取消讲解") {
        if (!forceRePop && attempt === 0) return "already_explaining";
        if (attempt > 0) return "ok";
        // 先取消讲解，再重弹
        clickEvt();
        await sleep(900);
        continue;
      }
      // txt === "讲解"
      clickEvt();
      await sleep(900);
      if (readText() === "取消讲解") return "ok";
    }
    return "ok";
  }

  // ---------- 核心双引擎弹讲解入口 ----------
  async function performPopupByIndex(targetIndex, { forceRePop = cfg.popupForceRePop } = {}) {
    const idxNum = Number(targetIndex);
    if (!Number.isFinite(idxNum) || idxNum <= 0) throw new Error(`无效商品序号: ${targetIndex}`);

    // 引擎 A：API 静默极速模式（不滚动列表，失败自动回退 DOM）
    if (cfg.engineMode === "api") {
      let matched = state.goodsList.find((g) => Number(g.index) === idxNum);
      if (!matched) {
        try {
          const res = await callLiveBridgeApi("GET_GOODS_LIST");
          if (Array.isArray(res?.goods) && res.goods.length > 0) {
            state.goodsList = res.goods;
            matched = state.goodsList.find((g) => Number(g.index) === idxNum);
          }
        } catch {
          // 忽略，下方走 DOM 回退
        }
      }
      if (matched?.promotionId) {
        try {
          await callLiveBridgeApi("POPUP_PRODUCT", {
            promotionId: matched.promotionId,
            cancel: false,
            forceRePop,
          });
          addLog("ok", `[API极速] 弹讲解成功：#${idxNum} ${matched.title.slice(0, 18)}`);
          return { mode: "api", index: idxNum, title: matched.title };
        } catch (err) {
          addLog("warn", `[API极速] #${idxNum} 调用失败(${err.message})，自动切换拟人DOM兜底...`);
        }
      } else {
        addLog("warn", `[API极速] 未匹配到 #${idxNum} 的 promotion_id，自动切换拟人DOM兜底...`);
      }
    }

    // 引擎 B：拟人 DOM 虚拟列表点击（默认，最安全抗风控）
    const itemEl = await findDomGoodsItemByIndex(idxNum);
    if (!itemEl) {
      throw new Error(`列表中未找到 #${idxNum} 号商品（请确认序号存在）`);
    }
    const btn = findPopupButtonInGoodsItem(itemEl);
    if (!btn) {
      throw new Error(`#${idxNum} 号商品未找到「讲解」按钮`);
    }
    const title = getGoodsItemTitle(itemEl, idxNum);
    await domToggleExplainButton(btn, forceRePop);
    addLog("ok", `[拟人DOM] 弹讲解成功：#${idxNum} ${title.slice(0, 18)}`);
    return { mode: "dom", index: idxNum, title };
  }

  // ---------- 同步小黄车商品列表（API 优先，DOM 兜底） ----------
  async function syncGoodsList(showFeedback = true) {
    let list = [];
    try {
      const res = await callLiveBridgeApi("GET_GOODS_LIST");
      if (Array.isArray(res?.goods) && res.goods.length > 0) {
        list = res.goods;
        if (res.roomId) state.roomId = res.roomId;
      }
    } catch {
      // 回退 DOM 扫描
    }
    if (list.length === 0) {
      const domItems = getDomGoodsItems();
      list = domItems
        .map((el, i) => {
          const idx = getGoodsItemIndex(el) || i + 1;
          return {
            index: idx,
            promotionId: el.getAttribute("data-promotion-id") || el.dataset?.id || "",
            productId: "",
            title: getGoodsItemTitle(el, idx),
            price: null,
            stock: null,
            isCurrent: (findPopupButtonInGoodsItem(el)?.textContent || "").trim() === "取消讲解",
          };
        })
        .sort((a, b) => a.index - b.index);
    }
    state.goodsList = list;
    renderGoodsQuickList();
    if (showFeedback) {
      if (list.length > 0) {
        showToast(`已同步小黄车 ${list.length} 件商品`);
        addLog("ok", `同步小黄车商品成功，共 ${list.length} 件`);
      } else {
        showToast("未扫描到小黄车商品（请确认已进入直播中控台）");
      }
    }
    return list;
  }

  // ---------- 多品循环弹讲解任务调度器（学 oba-live-tool） ----------
  function buildPopupExecutionQueue() {
    const globalMin = Math.max(5, Number(cfg.popupMinSec) || 25);
    const globalMax = Math.max(globalMin, Number(cfg.popupMaxSec) || 45);
    const out = [];
    for (const item of cfg.popupQueue || []) {
      const id = Number(item.id);
      if (!Number.isFinite(id) || id <= 0) continue;
      const rep = Math.max(1, Math.min(99, Number(item.repeatCount) || 1));
      const minS = Number(item.minSec) >= 5 ? Number(item.minSec) : globalMin;
      const maxS = Number(item.maxSec) >= minS ? Number(item.maxSec) : Math.max(minS, globalMax);
      for (let i = 0; i < rep; i++) {
        out.push({ id, minSec: minS, maxSec: maxS });
      }
    }
    return out;
  }

  function startMultiPopupTask() {
    stopInlineLoop(false);
    const queue = buildPopupExecutionQueue();
    if (queue.length === 0) {
      showToast("请先添加至少 1 个商品序号到弹讲解队列");
      return;
    }
    state.popupRunning = true;
    state.popupQueueIdx = -1;
    updateTaskButtonsUI();
    addLog("ok", `启动多品自动弹讲解（共 ${queue.length} 步，引擎：${cfg.engineMode === "api" ? "API极速" : "拟人DOM"}）`);
    runNextPopupStep();
  }

  function stopMultiPopupTask(silent = false) {
    state.popupRunning = false;
    if (state.popupTimer) clearTimeout(state.popupTimer);
    if (state.popupCountdownTimer) clearInterval(state.popupCountdownTimer);
    state.popupTimer = null;
    state.popupCountdownTimer = null;
    state.popupNextAt = 0;
    updateTaskButtonsUI();
    if (!silent) addLog("warn", "已停止多品自动弹讲解");
  }

  async function runNextPopupStep() {
    if (!state.popupRunning) return;
    const queue = buildPopupExecutionQueue();
    if (queue.length === 0) {
      stopMultiPopupTask(true);
      return;
    }
    if (cfg.popupRandom) {
      state.popupQueueIdx = randInt(0, queue.length - 1);
    } else {
      state.popupQueueIdx = (state.popupQueueIdx + 1) % queue.length;
    }
    const cur = queue[state.popupQueueIdx];
    try {
      await performPopupByIndex(cur.id, { forceRePop: cfg.popupForceRePop });
    } catch (err) {
      addLog("error", `弹讲解 #${cur.id} 失败：${err.message}`);
    }
    if (!state.popupRunning) return;
    const delaySec = randInt(cur.minSec, cur.maxSec);
    state.popupNextAt = Date.now() + delaySec * 1000;
    updateCountdownUI();
    state.popupTimer = setTimeout(runNextPopupStep, delaySec * 1000);
  }

  // ---------- 中控台商品行内嵌「🔁 循环弹」按钮（学 DP 插件） ----------
  function ensureInlineButtonStyle() {
    if (document.getElementById("kami-live-inline-style")) return;
    const s = document.createElement("style");
    s.id = "kami-live-inline-style";
    s.textContent = `
      .kami-inline-loop-btn {
        display: inline-flex; align-items: center; gap: 3px;
        margin-left: 6px; padding: 3px 8px; border-radius: 6px;
        border: 1px solid rgba(79, 124, 255, 0.55);
        background: rgba(20, 23, 32, 0.9); color: #93c5fd;
        font-size: 11px; font-weight: 600; cursor: pointer;
        line-height: 1.3; transition: all 0.15s ease; white-space: nowrap;
      }
      .kami-inline-loop-btn:hover { background: #243354; color: #fff; }
      .kami-inline-loop-btn.active {
        background: #dc2626; border-color: #f87171; color: #fff;
        box-shadow: 0 0 8px rgba(239, 68, 68, 0.45);
      }
    `;
    (document.head || document.documentElement).appendChild(s);
  }

  function stopInlineLoop(silent = true) {
    if (state.inlineLoopTimer) clearTimeout(state.inlineLoopTimer);
    state.inlineLoopTimer = null;
    state.inlineLoopId = null;
    state.inlineLoopNextAt = 0;
    refreshInlineLoopButtons();
    if (!silent) addLog("warn", "已停止单品行内循环弹讲解");
  }

  async function toggleInlineLoopForIndex(idxNum) {
    if (state.inlineLoopId === idxNum) {
      stopInlineLoop(false);
      return;
    }
    stopMultiPopupTask(true);
    stopInlineLoop(true);
    state.inlineLoopId = idxNum;
    const freqSec = Math.max(8, Number(cfg.inlineLoopSec) || 35);
    addLog("ok", `开启单品行内循环弹：#${idxNum}（每 ${freqSec} 秒重弹一次）`);
    refreshInlineLoopButtons();

    const tick = async () => {
      if (state.inlineLoopId !== idxNum) return;
      try {
        await performPopupByIndex(idxNum, { forceRePop: true });
      } catch (err) {
        addLog("error", `单品循环 #${idxNum} 失败：${err.message}`);
      }
      if (state.inlineLoopId !== idxNum) return;
      state.inlineLoopNextAt = Date.now() + freqSec * 1000;
      refreshInlineLoopButtons();
      state.inlineLoopTimer = setTimeout(tick, freqSec * 1000);
    };
    tick();
  }

  function refreshInlineLoopButtons() {
    document.querySelectorAll(".kami-inline-loop-btn").forEach((btn) => {
      const idx = Number(btn.dataset.kamiIdx);
      const isActive = state.inlineLoopId === idx;
      btn.classList.toggle("active", isActive);
      btn.textContent = isActive ? `⏹ 循环弹中(${cfg.inlineLoopSec || 35}s)` : "🔁 循环弹";
    });
  }

  function scanAndInjectInlineLoopButtons() {
    if (!cfg.injectInlineLoopBtn) {
      document.querySelectorAll(".kami-inline-loop-btn").forEach((b) => b.remove());
      return;
    }
    const items = getDomGoodsItems();
    if (items.length === 0) return;
    ensureInlineButtonStyle();
    for (const itemEl of items) {
      const idx = getGoodsItemIndex(itemEl);
      if (!idx) continue;
      const action = itemEl.querySelector(DOM_SEL.goodsAction) || findPopupButtonInGoodsItem(itemEl)?.parentElement;
      if (!action) continue;
      let btn = action.querySelector(".kami-inline-loop-btn");
      if (!btn) {
        btn = document.createElement("button");
        btn.type = "button";
        btn.className = "kami-inline-loop-btn";
        btn.title = "Kamisama 一键单品循环弹讲解（点击开始/停止）";
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          e.preventDefault();
          toggleInlineLoopForIndex(Number(btn.dataset.kamiIdx));
        });
        action.appendChild(btn);
      }
      btn.dataset.kamiIdx = String(idx);
      const isActive = state.inlineLoopId === idx;
      btn.classList.toggle("active", isActive);
      btn.textContent = isActive ? `⏹ 循环弹中(${cfg.inlineLoopSec || 35}s)` : "🔁 循环弹";
    }
  }

  // ---------- 自动场控发言（DOM 输入框 + 可选置顶 📌） ----------
  function setNativeTextareaValue(textarea, value) {
    const proto = Object.getPrototypeOf(textarea);
    const desc = Object.getOwnPropertyDescriptor(proto, "value") || Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
    if (desc?.set) desc.set.call(textarea, value);
    else textarea.value = value;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(new Event("change", { bubbles: true }));
  }

  async function sendLiveCommentDom(rawText, pinTop = false) {
    const textarea = document.querySelector(DOM_SEL.commentTextarea);
    if (!textarea || !isVisible(textarea)) {
      throw new Error("未找到中控台评论输入框（请确认已开播且中控台互动区可见）");
    }
    textarea.focus();
    setNativeTextareaValue(textarea, rawText);
    await sleep(120);

    const pinLabel = document.querySelector(DOM_SEL.commentPinLabel);
    if (pinLabel) {
      const cb = pinLabel.querySelector('input[type="checkbox"]');
      const isChecked = Boolean(cb?.checked);
      if (pinTop && !isChecked) {
        pinLabel.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await sleep(80);
      } else if (!pinTop && cb && isChecked) {
        pinLabel.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
        await sleep(80);
      }
    }

    const submitBtn = document.querySelector(DOM_SEL.commentSubmit);
    if (submitBtn && !submitBtn.className.includes("isDisabled")) {
      submitBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    } else {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
    }
    return true;
  }

  async function dispatchPreparedComment(rawTemplate, { pinTop = false, extraSpaces = cfg.commentExtraSpaces, replyMeta = null } = {}) {
    let text = expandVariants(rawTemplate).trim();
    const { text: cleanText, hits } = sanitizeBannedWords(text);
    if (hits.length > 0) {
      addLog("warn", `违禁词已自动过滤：[${hits.join("、")}]`);
      text = cleanText;
    }
    if (!text) throw new Error("过滤违禁词后内容为空，已取消发送");
    if (extraSpaces && !replyMeta) {
      text = addRandomSpace(text);
    }
    if (text.length > 50) {
      text = text.slice(0, 50);
    }

    // 若为评论回复且开启了 API 极速模式，优先走 /api/anchor/comment/operate_v2
    if (replyMeta && cfg.engineMode === "api") {
      try {
        await callLiveBridgeApi("REPLY_COMMENT", {
          content: text,
          commentId: replyMeta.msg_id,
          uid: replyMeta.uid,
          nickname: replyMeta.nick_name,
        });
        addLog("ok", `[API回评] ${text}`);
        return;
      } catch (err) {
        addLog("warn", `[API回评] 失败(${err.message})，回退 DOM 发送`);
      }
    }

    await sendLiveCommentDom(text, pinTop);
    addLog("ok", `${replyMeta ? "[DOM回评]" : pinTop ? "[置顶发言]" : "[场控发言]"} ${text}`);
  }

  function startAutoCommentTask() {
    const list = (cfg.commentMessages || []).filter((m) => String(m.content || "").trim());
    if (list.length === 0) {
      showToast("请先填写至少一条场控话术");
      return;
    }
    state.commentRunning = true;
    state.commentIdx = -1;
    updateTaskButtonsUI();
    addLog("ok", `启动自动场控发言（共 ${list.length} 条话术）`);
    runNextCommentStep();
  }

  function stopAutoCommentTask(silent = false) {
    state.commentRunning = false;
    if (state.commentTimer) clearTimeout(state.commentTimer);
    state.commentTimer = null;
    updateTaskButtonsUI();
    if (!silent) addLog("warn", "已停止自动场控发言");
  }

  async function runNextCommentStep() {
    if (!state.commentRunning) return;
    const list = (cfg.commentMessages || []).filter((m) => String(m.content || "").trim());
    if (list.length === 0) {
      stopAutoCommentTask(true);
      return;
    }
    if (cfg.commentRandom) {
      if (list.length <= 1) state.commentIdx = 0;
      else if (state.commentIdx < 0) state.commentIdx = randInt(0, list.length - 1);
      else {
        const r = randInt(0, list.length - 2);
        state.commentIdx = r < state.commentIdx ? r : r + 1;
      }
    } else {
      state.commentIdx = (state.commentIdx + 1) % list.length;
    }
    const msg = list[state.commentIdx];
    try {
      await dispatchPreparedComment(msg.content, { pinTop: Boolean(msg.pinTop) });
    } catch (err) {
      addLog("error", `自动发言失败：${err.message}`);
    }
    if (!state.commentRunning) return;
    const minS = Math.max(8, Number(cfg.commentMinSec) || 30);
    const maxS = Math.max(minS, Number(cfg.commentMaxSec) || 60);
    state.commentTimer = setTimeout(runNextCommentStep, randInt(minS, maxS) * 1000);
  }

  async function sendAllCommentsOnce() {
    if (state.commentBatchRunning) return;
    const list = (cfg.commentMessages || []).filter((m) => String(m.content || "").trim());
    if (list.length === 0) return showToast("暂无可发送的话术");
    state.commentBatchRunning = true;
    showToast(`开始一键连发 ${list.length} 条话术...`);
    try {
      for (const msg of list) {
        await dispatchPreparedComment(msg.content, { pinTop: Boolean(msg.pinTop), extraSpaces: true });
        await sleep(2500);
      }
      showToast("一键连发完成");
    } catch (err) {
      addLog("error", `一键连发中断：${err.message}`);
      showToast(`发送失败：${err.message}`);
    } finally {
      state.commentBatchRunning = false;
    }
  }

  // ---------- 评论监听 + 关键词优先 / AI 兜底自动回复 ----------
  function parseKeywordRules() {
    const lines = String(cfg.replyKeywordRules || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const rules = [];
    for (const line of lines) {
      const parts = line.split("|").map((s) => s.trim()).filter(Boolean);
      if (parts.length < 2) continue;
      const keywords = parts[0].split("/").map((k) => k.trim()).filter(Boolean);
      const replies = parts.slice(1);
      if (keywords.length > 0 && replies.length > 0) rules.push({ keywords, replies });
    }
    return rules;
  }

  function handleIncomingComment(comment) {
    if (!comment || !comment.msg_id || state.seenCommentIds.has(comment.msg_id)) return;
    state.seenCommentIds.add(comment.msg_id);
    if (state.seenCommentIds.size > 500) {
      const first = state.seenCommentIds.values().next().value;
      state.seenCommentIds.delete(first);
    }
    state.recentComments.unshift(comment);
    if (state.recentComments.length > 40) state.recentComments.pop();
    renderCommentFeed();

    if (!cfg.replyAutoEnabled) return;
    const blocklist = String(cfg.replyBlocklist || "")
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (blocklist.some((b) => comment.nick_name.includes(b))) return;

    const cdMs = Math.max(3, Number(cfg.replyCooldownSec) || 15) * 1000;
    const userKey = comment.uid || comment.nick_name;
    const lastAt = state.userReplyAt.get(userKey) || 0;
    if (Date.now() - lastAt < cdMs) return;

    state.replyQueue.push(comment);
    processReplyQueue();
  }

  async function processReplyQueue() {
    if (state.replyBusy || state.replyQueue.length === 0) return;
    state.replyBusy = true;
    try {
      while (state.replyQueue.length > 0 && cfg.replyAutoEnabled) {
        const c = state.replyQueue.shift();
        const userKey = c.uid || c.nick_name;
        const displayUser = formatNickname(c.nick_name);
        let replyText = "";

        // 1) 关键词优先
        const rules = parseKeywordRules();
        for (const r of rules) {
          if (r.keywords.some((kw) => c.content.includes(kw))) {
            const tpl = r.replies[randInt(0, r.replies.length - 1)];
            replyText = tpl.replace(/\{用户名\}/g, displayUser);
            break;
          }
        }

        // 2) 未命中关键词且开启 AI 回复时，调用后台复用的 AI 投流大脑 Key
        if (!replyText && cfg.replyAiEnabled && isExtAlive()) {
          try {
            const resp = await new Promise((resolve) => {
              chrome.runtime.sendMessage(
                {
                  type: "GENERATE_LIVE_AI_REPLY",
                  payload: {
                    nickname: displayUser,
                    content: c.content,
                    systemPrompt: cfg.replyAiPrompt,
                  },
                },
                (r) => resolve(r || { ok: false, error: chrome.runtime.lastError?.message || "无响应" })
              );
            });
            if (resp?.ok && resp.text) {
              replyText = resp.text.replace(/\{用户名\}/g, displayUser);
            } else if (resp?.error) {
              addLog("warn", `AI 回评跳过：${resp.error}`);
            }
          } catch (err) {
            addLog("warn", `AI 回评异常：${err.message}`);
          }
        }

        if (replyText) {
          try {
            await dispatchPreparedComment(replyText, { extraSpaces: false, replyMeta: c });
            state.userReplyAt.set(userKey, Date.now());
            await sleep(2000);
          } catch (err) {
            addLog("error", `自动回评发送失败：${err.message}`);
          }
        }
      }
    } finally {
      state.replyBusy = false;
    }
  }

  // ---------- 防挂机保活 & 主播定时节奏提醒 ----------
  function runKeepAliveTick() {
    if (!cfg.keepAliveEnabled) return;
    const afk = document.querySelector(DOM_SEL.afkConfirmBtn);
    if (afk && isVisible(afk)) {
      afk.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      addLog("ok", "防挂机保活：已自动关闭「长时间未操作」弹窗");
    }
    const overClose = document.querySelector(DOM_SEL.liveOverCloseBtn);
    if (overClose && isVisible(overClose)) {
      overClose.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    }
    const newCommentBtn = document.querySelector(DOM_SEL.newCommentLabel);
    if (newCommentBtn && isVisible(newCommentBtn)) {
      newCommentBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    }
  }

  function restartReminderTimer() {
    if (state.reminderTimer) clearInterval(state.reminderTimer);
    state.reminderTimer = null;
    if (!cfg.reminderEnabled) return;
    const mins = Math.max(1, Number(cfg.reminderIntervalMin) || 15);
    state.reminderTimer = setInterval(() => {
      const lines = String(cfg.reminderTexts || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (lines.length === 0) return;
      const msg = lines[state.reminderIdx % lines.length];
      state.reminderIdx++;
      showCenterBanner(msg);
      playSoftChime();
      addLog("ok", `定时节奏提醒：${msg}`);
    }, mins * 60 * 1000);
  }

  function playSoftChime() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.08, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.36);
    } catch {
      // ignore autoplay restriction
    }
  }

  function showCenterBanner(text) {
    let banner = document.getElementById("kami-live-reminder-banner");
    if (!banner) {
      banner = document.createElement("div");
      banner.id = "kami-live-reminder-banner";
      Object.assign(banner.style, {
        position: "fixed",
        top: "20px",
        left: "50%",
        transform: "translateX(-50%)",
        zIndex: "2147483646",
        background: "linear-gradient(135deg, rgba(15,23,42,0.96), rgba(30,41,59,0.96))",
        color: "#fef08a",
        border: "1.5px solid #f59e0b",
        borderRadius: "12px",
        padding: "12px 20px",
        fontSize: "15px",
        fontWeight: "700",
        boxShadow: "0 12px 32px rgba(0,0,0,0.45)",
        cursor: "pointer",
        maxWidth: "70vw",
      });
      banner.title = "点击立即关闭";
      banner.addEventListener("click", () => banner.remove());
      document.documentElement.appendChild(banner);
    }
    banner.textContent = text;
    clearTimeout(banner._t);
    banner._t = setTimeout(() => banner.remove(), 12000);
  }

  // ---------- 快捷键监听（Alt+1 等，学 oba-live-tool） ----------
  function formatKeyCombo(e) {
    const parts = [];
    if (e.ctrlKey) parts.push("Ctrl");
    if (e.altKey) parts.push("Alt");
    if (e.shiftKey) parts.push("Shift");
    const k = e.key?.length === 1 ? e.key.toUpperCase() : e.key;
    if (k && !["Control", "Alt", "Shift", "Meta"].includes(k)) parts.push(k);
    return parts.join("+");
  }

  document.addEventListener("keydown", async (e) => {
    if (!isMounted || !cfg.shortcutsEnabled) return;
    const tag = (e.target?.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || e.target?.isContentEditable) return;
    const combo = formatKeyCombo(e);
    if (!combo) return;
    const matched = (cfg.shortcuts || []).find(
      (s) => String(s.key || "").trim().toLowerCase() === combo.toLowerCase()
    );
    if (!matched) return;
    e.preventDefault();
    const ids = String(matched.ids || "")
      .split(/[,，\s]+/)
      .map((n) => parseInt(n, 10))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (ids.length === 0) return;
    showToast(`快捷键 ${combo} → 弹讲解 #${ids.join(", #")}`);
    for (const id of ids) {
      try {
        await performPopupByIndex(id, { forceRePop: cfg.popupForceRePop });
        if (ids.length > 1) await sleep(1800);
      } catch (err) {
        addLog("error", `快捷键 ${combo} 弹 #${id} 失败：${err.message}`);
      }
    }
  });

  // ---------- 持久化读写 ----------
  function saveConfig() {
    if (!isExtAlive()) return;
    try {
      chrome.storage.local.set({ [LIVE_CONFIG_KEY]: cfg });
    } catch {
      // ignore
    }
  }

  async function hydrateAll() {
    if (!isExtAlive()) return;
    const res = await new Promise((resolve) => {
      try {
        chrome.storage.local.get([LIVE_CONFIG_KEY, CHANNELS_STORAGE_KEY, QC_BRIDGE_STATUS_KEY], (r) => resolve(r || {}));
      } catch {
        resolve({});
      }
    });
    if (res[LIVE_CONFIG_KEY] && typeof res[LIVE_CONFIG_KEY] === "object") {
      cfg = { ...cloneDefault(), ...res[LIVE_CONFIG_KEY] };
    }
    if (res[CHANNELS_STORAGE_KEY]) {
      const ch = res[CHANNELS_STORAGE_KEY];
      state.aiChannelInfo = {
        provider: ch.aiProvider || "doubao",
        apiKey: ch.aiApiKey || "",
        model: ch.aiModel || "",
        endpoint: ch.aiEndpoint || "",
      };
    }
    if (res[QC_BRIDGE_STATUS_KEY]) {
      state.qcBridge = res[QC_BRIDGE_STATUS_KEY];
    }
  }

  if (isExtAlive() && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (changes[QC_BRIDGE_STATUS_KEY]?.newValue) {
        state.qcBridge = changes[QC_BRIDGE_STATUS_KEY].newValue;
        renderQcBridgeBanner();
      }
      if (changes[CHANNELS_STORAGE_KEY]?.newValue) {
        const ch = changes[CHANNELS_STORAGE_KEY].newValue;
        state.aiChannelInfo = {
          provider: ch.aiProvider || "doubao",
          apiKey: ch.aiApiKey || "",
          model: ch.aiModel || "",
          endpoint: ch.aiEndpoint || "",
        };
        renderAiStatusHint();
      }
    });
  }

  // ---------- Shadow DOM UI 构建 ----------
  let host = null;
  let shadow = null;
  const $ = (id) => shadow?.getElementById(id) || null;

  function addLog(level, msg) {
    state.logs.unshift({ time: nowTimeStr(), level, msg });
    if (state.logs.length > 80) state.logs.pop();
    renderLogs();
  }

  function showToast(msg, ms = 2600) {
    const t = $("lcToast");
    if (!t) return;
    t.textContent = msg;
    t.classList.add("show");
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.remove("show"), ms);
  }

  function clampHost() {
    if (!host) return;
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = document.documentElement.clientHeight || window.innerHeight;
    const panelEl = $("lcPanel");
    if (panelEl) {
      panelEl.style.maxWidth = `${Math.max(260, vw - 16)}px`;
    }
    const r = host.getBoundingClientRect();
    const bw = Math.min(r.width || 0, vw - 16);
    if (host.style.left) {
      const left = Math.max(8, Math.min(vw - bw - 8, parseFloat(host.style.left) || 8));
      const top = Math.max(8, Math.min(vh - Math.min(r.height || 40, vh - 16) - 8, parseFloat(host.style.top) || 16));
      host.style.left = `${left}px`;
      host.style.top = `${top}px`;
      host.style.right = "auto";
    } else {
      host.style.right = bw + 28 > vw ? "8px" : "20px";
    }
  }

  function setPanelOpen(open) {
    isExpanded = Boolean(open);
    $("lcPanel")?.classList.toggle("open", isExpanded);
    const pill = $("lcPill");
    if (pill) pill.style.display = isExpanded ? "none" : "flex";
    requestAnimationFrame(clampHost);
  }

  function mountUI() {
    if (isMounted) return;
    isMounted = true;

    host = document.createElement("div");
    host.id = "kamisama-live-control-host";
    Object.assign(host.style, {
      position: "fixed",
      top: "76px",
      right: "20px",
      zIndex: "2147483645",
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
    });
    shadow = host.attachShadow({ mode: "open" });

    const style = document.createElement("style");
    style.textContent = `
      * { box-sizing: border-box; }
      .pill {
        display: flex; align-items: center; gap: 8px; padding: 8px 14px;
        border-radius: 999px; background: rgba(20, 23, 32, 0.94); color: #f8fafc;
        border: 1px solid #334155; box-shadow: 0 8px 24px rgba(0,0,0,0.38);
        font-size: 12px; font-weight: 600; cursor: grab; user-select: none;
        backdrop-filter: blur(8px);
      }
      .pill:hover { border-color: #4f7cff; transform: translateY(-1px); }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: #64748b; flex-shrink: 0; }
      .dot.run { background: #22c55e; box-shadow: 0 0 8px #22c55e; }
      .panel {
        display: none; width: min(440px, calc(100vw - 32px)); max-height: 84vh;
        overflow: auto; background: #141720; color: #e5e9f2;
        border: 1px solid #2b3347; border-radius: 14px;
        box-shadow: 0 18px 44px rgba(0,0,0,0.5); font-size: 12px; line-height: 1.45;
      }
      .panel.open { display: block; }
      .head {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 11px 14px; background: #1a2030; border-bottom: 1px solid #273147;
        cursor: grab; user-select: none; position: sticky; top: 0; z-index: 5;
      }
      .title { display: flex; align-items: center; gap: 7px; font-weight: 700; font-size: 13px; color: #f8fafc; }
      .ver { font-size: 10px; padding: 1px 6px; border-radius: 999px; background: rgba(79,124,255,0.2); color: #93c5fd; border: 1px solid rgba(79,124,255,0.45); }
      .scene-tag { font-size: 10px; padding: 1px 6px; border-radius: 999px; background: rgba(34,197,94,0.16); color: #86efac; border: 1px solid rgba(34,197,94,0.35); }
      .head-btns { display: flex; gap: 5px; }
      .icon-btn {
        border: 1px solid #334155; background: #222b3d; color: #cbd5e1;
        border-radius: 7px; padding: 3px 8px; font-size: 11px; cursor: pointer;
      }
      .icon-btn:hover { background: #2d3852; color: #fff; }
      .body { padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; }
      .qc-banner {
        display: none; padding: 8px 10px; border-radius: 9px;
        background: linear-gradient(135deg, rgba(14,165,233,0.14), rgba(99,102,241,0.12));
        border: 1px solid rgba(56,189,248,0.35); font-size: 11px; color: #bae6fd;
      }
      .qc-banner.show { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .qc-banner.warn { background: rgba(239,68,68,0.16); border-color: rgba(248,113,113,0.5); color: #fecaca; }
      .engine-bar {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 8px 10px; border-radius: 9px; background: #192132; border: 1px solid #2b3854;
      }
      .seg { display: inline-flex; background: #0f1420; border: 1px solid #2c3852; border-radius: 8px; padding: 2px; gap: 2px; }
      .seg-btn {
        border: 0; background: transparent; color: #94a3b8; padding: 4px 9px;
        border-radius: 6px; font-size: 11px; font-weight: 600; cursor: pointer;
      }
      .seg-btn.active { background: #3b82f6; color: #fff; }
      .seg-btn.api.active { background: #8b5cf6; color: #fff; }
      .tabs { display: grid; grid-template-columns: repeat(5, 1fr); gap: 4px; background: #10141f; padding: 4px; border-radius: 10px; border: 1px solid #242e42; }
      .tab {
        border: 0; background: transparent; color: #94a3b8; padding: 6px 4px;
        border-radius: 7px; font-size: 11px; font-weight: 600; cursor: pointer; text-align: center;
      }
      .tab.active { background: #263450; color: #f8fafc; }
      .pane { display: none; flex-direction: column; gap: 10px; }
      .pane.active { display: flex; }
      .card {
        background: #192030; border: 1px solid #27324a; border-radius: 10px;
        padding: 10px; display: flex; flex-direction: column; gap: 8px;
      }
      .card-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-weight: 700; color: #e2e8f0; font-size: 12px; }
      .row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .row-between { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
      .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
      .field { display: flex; flex-direction: column; gap: 3px; font-size: 11px; color: #94a3b8; }
      input[type="text"], input[type="number"], textarea, select {
        width: 100%; background: #0f1420; color: #f1f5f9; border: 1px solid #2e3b55;
        border-radius: 7px; padding: 5px 8px; font-size: 12px; font-family: inherit;
      }
      textarea { resize: vertical; min-height: 64px; line-height: 1.5; }
      input:focus, textarea:focus { outline: none; border-color: #4f7cff; }
      .check { display: inline-flex; align-items: center; gap: 5px; font-size: 11.5px; color: #cbd5e1; cursor: pointer; user-select: none; }
      .btn {
        border: 1px solid #334155; background: #222c40; color: #e2e8f0;
        border-radius: 8px; padding: 6px 11px; font-size: 11.5px; font-weight: 600; cursor: pointer;
      }
      .btn:hover { background: #2d3b56; }
      .btn-sm { padding: 3px 8px; font-size: 11px; }
      .btn-primary { background: #2563eb; border-color: #3b82f6; color: #fff; }
      .btn-primary:hover { background: #1d4ed8; }
      .btn-success { background: #16a34a; border-color: #22c55e; color: #fff; }
      .btn-danger { background: #dc2626; border-color: #ef4444; color: #fff; }
      .muted { font-size: 11px; color: #94a3b8; }
      .list { display: flex; flex-direction: column; gap: 5px; max-height: 185px; overflow: auto; }
      .item {
        display: flex; align-items: center; justify-content: space-between; gap: 6px;
        background: #111726; border: 1px solid #26324a; border-radius: 8px; padding: 6px 8px;
      }
      .item-main { flex: 1; min-width: 0; }
      .item-title { font-size: 11.5px; color: #f1f5f9; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .chips { display: flex; flex-wrap: wrap; gap: 4px; max-height: 110px; overflow: auto; }
      .chip {
        padding: 3px 7px; border-radius: 999px; font-size: 11px;
        background: #131b2c; border: 1px solid #2d3c59; color: #cbd5e1; cursor: pointer;
      }
      .chip:hover { border-color: #60a5fa; color: #fff; }
      .log-line { font-size: 11px; padding: 3px 6px; border-radius: 5px; background: #101522; word-break: break-all; }
      .log-line.ok { color: #86efac; }
      .log-line.warn { color: #fde047; }
      .log-line.error { color: #fca5a5; }
      .toast {
        position: sticky; bottom: 8px; margin: 0 auto; padding: 6px 12px;
        border-radius: 999px; background: rgba(37, 99, 235, 0.95); color: #fff;
        font-size: 11.5px; font-weight: 600; opacity: 0; pointer-events: none;
        transition: opacity 0.18s ease; text-align: center; width: fit-content;
      }
      .toast.show { opacity: 1; }
    `;
    shadow.appendChild(style);

    const wrap = document.createElement("div");
    wrap.innerHTML = `
      <div class="pill" id="lcPill" title="点击展开 Kamisama 直播中控助手 · 按住可拖动">
        <span class="dot" id="lcPillDot"></span>
        <span id="lcPillText">直播中控助手 · 待机</span>
      </div>

      <div class="panel" id="lcPanel">
        <div class="head" id="lcHead" title="按住标题栏可拖动">
          <div class="title">
            <span class="dot" id="lcHeadDot"></span>
            <span>Kamisama 直播中控</span>
            <span class="ver">v${escHtml(EXT_VERSION)}</span>
            <span class="scene-tag">${location.host.includes("buyin") ? "巨量百应" : "抖店中控"}</span>
          </div>
          <div class="head-btns">
            <button class="icon-btn" id="lcDiagBtn" type="button" title="复制中控台诊断信息">诊断</button>
            <button class="icon-btn" id="lcCloseBtn" type="button">收起</button>
          </div>
        </div>

        <div class="body">
          <!-- 千川跨标签页实时战报联动横幅 -->
          <div class="qc-banner" id="lcQcBanner">
            <span id="lcQcBannerText">千川联动等待同步...</span>
            <span class="muted" id="lcQcBannerTime"></span>
          </div>

          <!-- 双引擎切换开关 -->
          <div class="engine-bar">
            <div>
              <div style="font-weight:700;color:#f1f5f9;">执行引擎模式</div>
              <div class="muted" id="lcEngineDesc">拟人 DOM 点击 · 模拟人工最抗风控</div>
            </div>
            <div class="seg" id="lcEngineSwitch">
              <button type="button" class="seg-btn active" data-engine="dom">🟢 拟人DOM</button>
              <button type="button" class="seg-btn api" data-engine="api">⚡ API极速</button>
            </div>
          </div>

          <!-- 5 大功能页签 -->
          <div class="tabs" id="lcTabs">
            <button type="button" class="tab active" data-tab="popup">📦 弹讲解</button>
            <button type="button" class="tab" data-tab="comment">💬 发言</button>
            <button type="button" class="tab" data-tab="reply">🤖 回评</button>
            <button type="button" class="tab" data-tab="ops">⏰ 辅助</button>
            <button type="button" class="tab" data-tab="logs">📋 日志</button>
          </div>

          <!-- TAB 1: 弹讲解 -->
          <div class="pane active" id="pane_popup">
            <div class="card">
              <div class="card-head">
                <span>多品循环弹讲解</span>
                <div class="row">
                  <span class="muted" id="lcPopupCountdown">未运行</span>
                  <button type="button" class="btn btn-success btn-sm" id="lcTogglePopupBtn">▶ 开始弹讲解</button>
                </div>
              </div>
              <div class="row-between">
                <button type="button" class="btn btn-sm" id="lcSyncGoodsBtn">↻ 同步小黄车商品</button>
                <div class="row">
                  <input type="number" id="lcManualGoodsIdx" min="1" placeholder="输入序号" style="width:82px;">
                  <button type="button" class="btn btn-primary btn-sm" id="lcAddGoodsBtn">+ 加入队列</button>
                </div>
              </div>
              <div class="chips" id="lcGoodsChips"></div>
              <div class="list" id="lcPopupQueueList"></div>
              <div class="grid-2">
                <label class="field">最小间隔(秒)
                  <input type="number" id="lcPopupMinSec" min="5" step="1">
                </label>
                <label class="field">最大间隔(秒)
                  <input type="number" id="lcPopupMaxSec" min="5" step="1">
                </label>
              </div>
              <div class="row-between">
                <label class="check"><input type="checkbox" id="lcPopupRandom">随机顺序弹</label>
                <label class="check"><input type="checkbox" id="lcPopupForceRePop">讲解中先取消再重弹</label>
              </div>
              <div class="row-between" style="border-top:1px solid #253048;padding-top:6px;">
                <label class="check"><input type="checkbox" id="lcInjectInlineLoopBtn">商品行内嵌「🔁循环弹」按钮</label>
                <div class="row">
                  <span class="muted">单品频率</span>
                  <input type="number" id="lcInlineLoopSec" min="8" step="1" style="width:62px;">
                  <span class="muted">秒</span>
                </div>
              </div>
            </div>

            <div class="card">
              <div class="card-head">
                <span>⌨️ 快捷键秒弹商品</span>
                <label class="check"><input type="checkbox" id="lcShortcutsEnabled">启用快捷键</label>
              </div>
              <div class="list" id="lcShortcutList"></div>
              <div class="row">
                <input type="text" id="lcNewShortcutKey" placeholder="如 Alt+3" style="width:95px;">
                <input type="text" id="lcNewShortcutIds" placeholder="商品号如 3 或 1,2" style="flex:1;">
                <button type="button" class="btn btn-sm" id="lcAddShortcutBtn">+ 添加</button>
              </div>
            </div>
          </div>

          <!-- TAB 2: 场控发言 -->
          <div class="pane" id="pane_comment">
            <div class="card">
              <div class="card-head">
                <span>自动场控喊话</span>
                <div class="row">
                  <button type="button" class="btn btn-sm" id="lcSendAllCommentsBtn">⚡ 一键连发</button>
                  <button type="button" class="btn btn-success btn-sm" id="lcToggleCommentBtn">▶ 开始发言</button>
                </div>
              </div>
              <div class="muted">支持 <code>{宝宝/家人们/老铁}</code> 随机变量，自动防重复屏蔽</div>
              <div class="list" id="lcCommentList"></div>
              <div class="row">
                <input type="text" id="lcNewCommentText" placeholder="输入新话术（≤50字，支持{A/B}变量）" style="flex:1;">
                <label class="check"><input type="checkbox" id="lcNewCommentPin">置顶</label>
                <button type="button" class="btn btn-primary btn-sm" id="lcAddCommentBtn">+ 添加</button>
              </div>
              <div class="grid-2">
                <label class="field">最小间隔(秒)<input type="number" id="lcCommentMinSec" min="8" step="1"></label>
                <label class="field">最大间隔(秒)<input type="number" id="lcCommentMaxSec" min="8" step="1"></label>
              </div>
              <div class="row-between">
                <label class="check"><input type="checkbox" id="lcCommentRandom">随机不连续重复</label>
                <label class="check"><input type="checkbox" id="lcCommentExtraSpaces">随机空格防吞评</label>
              </div>
            </div>
          </div>

          <!-- TAB 3: 自动回评 -->
          <div class="pane" id="pane_reply">
            <div class="card">
              <div class="card-head">
                <span>公屏评论监听 & 自动回复</span>
                <button type="button" class="btn btn-success btn-sm" id="lcToggleReplyBtn">▶ 开启自动回评</button>
              </div>
              <div class="row-between">
                <label class="check"><input type="checkbox" id="lcReplyHideUsername">隐藏用户名(@张***)</label>
                <div class="row">
                  <span class="muted">同人冷却</span>
                  <input type="number" id="lcReplyCooldownSec" min="3" style="width:58px;">
                  <span class="muted">秒</span>
                </div>
              </div>
              <label class="field">关键词规则（每行一条：关键词A/关键词B|回复1|回复2，支持 {用户名}）
                <textarea id="lcReplyKeywordRules" rows="4"></textarea>
              </label>
              <div class="row-between" style="border-top:1px solid #253048;padding-top:6px;">
                <label class="check"><input type="checkbox" id="lcReplyAiEnabled">未命中关键词时启用 AI 兜底回复</label>
                <span class="muted" id="lcAiStatusHint">检测千川 AI 配置...</span>
              </div>
              <label class="field">AI 助播人设与商品知识库提示词
                <textarea id="lcReplyAiPrompt" rows="3"></textarea>
              </label>
              <label class="field">黑名单用户名（逗号分隔，不回复黑粉/自家账号）
                <input type="text" id="lcReplyBlocklist" placeholder="如：助播小号,场控测试">
              </label>
            </div>
            <div class="card">
              <div class="card-head"><span>💬 实时拦截到的公屏评论</span><span class="muted" id="lcCommentFeedCount">0 条</span></div>
              <div class="list" id="lcCommentFeed" style="max-height:140px;"></div>
            </div>
          </div>

          <!-- TAB 4: 运营辅助 -->
          <div class="pane" id="pane_ops">
            <div class="card">
              <div class="card-head"><span>🛡️ 中控台防挂机保活</span></div>
              <label class="check"><input type="checkbox" id="lcKeepAliveEnabled">自动关闭「长时间未操作」保护弹窗 & 点击新评论刷新</label>
            </div>
            <div class="card">
              <div class="card-head">
                <span>⏰ 主播定时节奏提醒</span>
                <label class="check"><input type="checkbox" id="lcReminderEnabled">启用提醒</label>
              </div>
              <div class="row-between">
                <div class="row">
                  <span class="muted">每隔</span>
                  <input type="number" id="lcReminderIntervalMin" min="1" style="width:64px;">
                  <span class="muted">分钟弹出提词横幅</span>
                </div>
                <button type="button" class="btn btn-sm" id="lcTestReminderBtn">测试弹窗</button>
              </div>
              <label class="field">提醒文案（每行一条，循环轮播）
                <textarea id="lcReminderTexts" rows="3"></textarea>
              </label>
            </div>
            <div class="card">
              <div class="card-head">
                <span>🚫 违禁词自动拦截（防直播间限流）</span>
                <label class="check"><input type="checkbox" id="lcBannedWordsEnabled">启用过滤</label>
              </div>
              <label class="field">敏感违禁词库（逗号分隔，自动发言与 AI 回评发出前自动剔除）
                <textarea id="lcBannedWords" rows="3"></textarea>
              </label>
            </div>
          </div>

          <!-- TAB 5: 日志 -->
          <div class="pane" id="pane_logs">
            <div class="card">
              <div class="card-head">
                <span>运行日志</span>
                <button type="button" class="btn btn-sm" id="lcClearLogsBtn">清空</button>
              </div>
              <div class="list" id="lcLogsList" style="max-height:320px;"></div>
            </div>
          </div>

          <div class="toast" id="lcToast"></div>
        </div>
      </div>
    `;
    shadow.appendChild(wrap);
    document.documentElement.appendChild(host);

    bindUIEvents();
    applyConfigToUI();
    renderAllLists();
    renderQcBridgeBanner();
    renderAiStatusHint();

    // 启动轻量后台定时器（保活 + 行内循环按钮注入）
    state.keepAliveTimer = setInterval(runKeepAliveTick, 3000);
    state.inlineInjectTimer = setInterval(scanAndInjectInlineLoopButtons, 2000);
    setInterval(updateCountdownUI, 1000);
    restartReminderTimer();
    scanAndInjectInlineLoopButtons();
    window.addEventListener("resize", clampHost);
  }

  function renderQcBridgeBanner() {
    const banner = $("lcQcBanner");
    if (!banner) return;
    const b = state.qcBridge;
    if (!b || !b.updatedAt || Date.now() - b.updatedAt > 15 * 60 * 1000) {
      banner.classList.remove("show");
      return;
    }
    const parts = [];
    if (b.roi !== null && b.roi !== undefined) parts.push(`ROI ${b.roi}`);
    if (b.cost !== null && b.cost !== undefined) parts.push(`消耗 ¥${Math.round(b.cost)}`);
    if (b.balance !== null && b.balance !== undefined) parts.push(`余额 ¥${Math.round(b.balance)}`);
    if (b.abnormalCount > 0) parts.push(`⚠️异常 ${b.abnormalCount}条`);
    $("lcQcBannerText").textContent = `📡 千川联动：${parts.join(" · ") || "在线监控中"}`;
    $("lcQcBannerTime").textContent = new Date(b.updatedAt).toTimeString().slice(0, 5);
    banner.classList.toggle("warn", Boolean(b.isBalanceLow || b.abnormalCount > 0));
    banner.classList.add("show");
  }

  function renderAiStatusHint() {
    const el = $("lcAiStatusHint");
    if (!el) return;
    if (state.aiChannelInfo.apiKey) {
      el.textContent = `✅ 已自动复用千川 AI (${state.aiChannelInfo.provider})`;
      el.style.color = "#86efac";
    } else {
      el.textContent = "⚠️ 未配置 Key（在千川插件第4区填好即自动同步）";
      el.style.color = "#fbbf24";
    }
  }

  function updateTaskButtonsUI() {
    const popBtn = $("lcTogglePopupBtn");
    if (popBtn) {
      popBtn.textContent = state.popupRunning ? "⏹ 停止弹讲解" : "▶ 开始弹讲解";
      popBtn.className = `btn btn-sm ${state.popupRunning ? "btn-danger" : "btn-success"}`;
    }
    const comBtn = $("lcToggleCommentBtn");
    if (comBtn) {
      comBtn.textContent = state.commentRunning ? "⏹ 停止发言" : "▶ 开始发言";
      comBtn.className = `btn btn-sm ${state.commentRunning ? "btn-danger" : "btn-success"}`;
    }
    const repBtn = $("lcToggleReplyBtn");
    if (repBtn) {
      repBtn.textContent = cfg.replyAutoEnabled ? "⏹ 停止自动回评" : "▶ 开启自动回评";
      repBtn.className = `btn btn-sm ${cfg.replyAutoEnabled ? "btn-danger" : "btn-success"}`;
    }
    const anyRun = state.popupRunning || state.commentRunning || cfg.replyAutoEnabled || state.inlineLoopId !== null;
    $("lcPillDot")?.classList.toggle("run", anyRun);
    $("lcHeadDot")?.classList.toggle("run", anyRun);
    const pillTxt = $("lcPillText");
    if (pillTxt) {
      const tags = [];
      if (state.popupRunning) tags.push("弹讲解中");
      else if (state.inlineLoopId !== null) tags.push(`单品#${state.inlineLoopId}循环中`);
      if (state.commentRunning) tags.push("发言中");
      if (cfg.replyAutoEnabled) tags.push("自动回评中");
      pillTxt.textContent = tags.length > 0 ? `直播中控 · ${tags.join("+")}` : "直播中控助手 · 待机";
    }
  }

  function updateCountdownUI() {
    const el = $("lcPopupCountdown");
    if (!el) return;
    if (state.popupRunning && state.popupNextAt > Date.now()) {
      el.textContent = `${Math.ceil((state.popupNextAt - Date.now()) / 1000)}s 后下一弹`;
    } else if (state.popupRunning) {
      el.textContent = "执行中...";
    } else if (state.inlineLoopId !== null) {
      el.textContent = `单品 #${state.inlineLoopId} 行内循环中`;
    } else {
      el.textContent = "未运行";
    }
  }

  function renderGoodsQuickList() {
    const box = $("lcGoodsChips");
    if (!box) return;
    if (state.goodsList.length === 0) {
      box.innerHTML = '<span class="muted">点上方「同步小黄车商品」可直接点选加入队列，也可直接输序号添加</span>';
      return;
    }
    box.innerHTML = state.goodsList
      .slice(0, 60)
      .map(
        (g) =>
          `<span class="chip" data-add-idx="${g.index}" title="${escHtml(g.title)}">#${g.index} ${escHtml(
            g.title.slice(0, 10)
          )}</span>`
      )
      .join("");
    box.querySelectorAll("[data-add-idx]").forEach((chip) => {
      chip.addEventListener("click", () => {
        const idx = Number(chip.dataset.addIdx);
        const found = state.goodsList.find((g) => Number(g.index) === idx);
        cfg.popupQueue.push({ id: idx, title: found?.title || "", repeatCount: 1, minSec: "", maxSec: "" });
        saveConfig();
        renderPopupQueueList();
      });
    });
  }

  function renderPopupQueueList() {
    const list = $("lcPopupQueueList");
    if (!list) return;
    if (!cfg.popupQueue || cfg.popupQueue.length === 0) {
      list.innerHTML = '<div class="muted" style="padding:4px 2px;">队列为空，点击上方商品标签或输入序号加入</div>';
      return;
    }
    list.innerHTML = cfg.popupQueue
      .map(
        (item, i) => `
        <div class="item">
          <div class="item-main">
            <div class="item-title"><strong>#${item.id}</strong> ${escHtml(item.title || "小黄车商品")}</div>
          </div>
          <span class="muted">连弹</span>
          <input type="number" min="1" max="50" value="${item.repeatCount || 1}" data-q-rep="${i}" style="width:46px;padding:2px 4px;" title="该商品连续弹窗次数">
          <button type="button" class="btn btn-sm" data-q-test="${item.id}" title="立即弹一次该商品">弹</button>
          <button type="button" class="btn btn-sm" data-q-del="${i}" style="color:#fca5a5;">×</button>
        </div>`
      )
      .join("");
    list.querySelectorAll("[data-q-rep]").forEach((inp) => {
      inp.addEventListener("change", () => {
        const i = Number(inp.dataset.qRep);
        if (cfg.popupQueue[i]) {
          cfg.popupQueue[i].repeatCount = Math.max(1, Number(inp.value) || 1);
          saveConfig();
        }
      });
    });
    list.querySelectorAll("[data-q-test]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = Number(btn.dataset.qTest);
        try {
          await performPopupByIndex(id, { forceRePop: cfg.popupForceRePop });
          showToast(`已触发 #${id} 号商品弹讲解`);
        } catch (err) {
          addLog("error", `测试弹 #${id} 失败：${err.message}`);
          showToast(err.message);
        }
      });
    });
    list.querySelectorAll("[data-q-del]").forEach((btn) => {
      btn.addEventListener("click", () => {
        cfg.popupQueue.splice(Number(btn.dataset.qDel), 1);
        saveConfig();
        renderPopupQueueList();
      });
    });
  }

  function renderShortcutList() {
    const list = $("lcShortcutList");
    if (!list) return;
    if (!cfg.shortcuts || cfg.shortcuts.length === 0) {
      list.innerHTML = '<div class="muted">暂无快捷键映射</div>';
      return;
    }
    list.innerHTML = cfg.shortcuts
      .map(
        (s, i) => `
        <div class="item">
          <div class="item-main"><span class="ver">${escHtml(s.key)}</span> → 弹讲解 <strong>#${escHtml(s.ids)}</strong></div>
          <button type="button" class="btn btn-sm" data-sc-del="${i}" style="color:#fca5a5;">×</button>
        </div>`
      )
      .join("");
    list.querySelectorAll("[data-sc-del]").forEach((btn) => {
      btn.addEventListener("click", () => {
        cfg.shortcuts.splice(Number(btn.dataset.scDel), 1);
        saveConfig();
        renderShortcutList();
      });
    });
  }

  function renderCommentList() {
    const list = $("lcCommentList");
    if (!list) return;
    if (!cfg.commentMessages || cfg.commentMessages.length === 0) {
      list.innerHTML = '<div class="muted">暂无场控话术</div>';
      return;
    }
    list.innerHTML = cfg.commentMessages
      .map(
        (m, i) => `
        <div class="item">
          <div class="item-main">
            <div class="item-title" title="${escHtml(m.content)}">${m.pinTop ? "📌 " : ""}${escHtml(m.content)}</div>
          </div>
          <button type="button" class="btn btn-sm" data-cm-pin="${i}" title="切换置顶">${m.pinTop ? "已置顶" : "置顶"}</button>
          <button type="button" class="btn btn-sm" data-cm-send="${i}" title="立即发一条">发</button>
          <button type="button" class="btn btn-sm" data-cm-del="${i}" style="color:#fca5a5;">×</button>
        </div>`
      )
      .join("");
    list.querySelectorAll("[data-cm-pin]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const i = Number(btn.dataset.cmPin);
        if (cfg.commentMessages[i]) {
          cfg.commentMessages[i].pinTop = !cfg.commentMessages[i].pinTop;
          saveConfig();
          renderCommentList();
        }
      });
    });
    list.querySelectorAll("[data-cm-send]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const m = cfg.commentMessages[Number(btn.dataset.cmSend)];
        if (!m) return;
        try {
          await dispatchPreparedComment(m.content, { pinTop: Boolean(m.pinTop) });
          showToast("发言已发送");
        } catch (err) {
          addLog("error", `单条发言失败：${err.message}`);
          showToast(err.message);
        }
      });
    });
    list.querySelectorAll("[data-cm-del]").forEach((btn) => {
      btn.addEventListener("click", () => {
        cfg.commentMessages.splice(Number(btn.dataset.cmDel), 1);
        saveConfig();
        renderCommentList();
      });
    });
  }

  function renderCommentFeed() {
    const feed = $("lcCommentFeed");
    const cnt = $("lcCommentFeedCount");
    if (cnt) cnt.textContent = `${state.recentComments.length} 条`;
    if (!feed) return;
    if (state.recentComments.length === 0) {
      feed.innerHTML = '<div class="muted">等待直播间新评论进入...</div>';
      return;
    }
    feed.innerHTML = state.recentComments
      .slice(0, 20)
      .map(
        (c) =>
          `<div class="log-line"><strong style="color:#93c5fd;">${escHtml(c.nick_name)}：</strong>${escHtml(c.content)}</div>`
      )
      .join("");
  }

  function renderLogs() {
    const box = $("lcLogsList");
    if (!box) return;
    if (state.logs.length === 0) {
      box.innerHTML = '<div class="muted">暂无操作日志</div>';
      return;
    }
    box.innerHTML = state.logs
      .map((l) => `<div class="log-line ${l.level}">[${l.time}] ${escHtml(l.msg)}</div>`)
      .join("");
  }

  function renderAllLists() {
    renderGoodsQuickList();
    renderPopupQueueList();
    renderShortcutList();
    renderCommentList();
    renderCommentFeed();
    renderLogs();
    updateTaskButtonsUI();
  }

  function syncEngineUI() {
    shadow.querySelectorAll("#lcEngineSwitch .seg-btn").forEach((b) => {
      b.classList.toggle("active", b.dataset.engine === cfg.engineMode);
    });
    const desc = $("lcEngineDesc");
    if (desc) {
      desc.textContent =
        cfg.engineMode === "api"
          ? "⚡ API 极速静默 · 直调接口不滚列表（失败自动回退DOM）"
          : "🟢 拟人 DOM 点击 · 模拟人工操作最稳抗风控";
    }
  }

  function applyConfigToUI() {
    syncEngineUI();
    $("lcPopupMinSec").value = cfg.popupMinSec;
    $("lcPopupMaxSec").value = cfg.popupMaxSec;
    $("lcPopupRandom").checked = Boolean(cfg.popupRandom);
    $("lcPopupForceRePop").checked = cfg.popupForceRePop !== false;
    $("lcInjectInlineLoopBtn").checked = cfg.injectInlineLoopBtn !== false;
    $("lcInlineLoopSec").value = cfg.inlineLoopSec;
    $("lcShortcutsEnabled").checked = cfg.shortcutsEnabled !== false;
    $("lcCommentMinSec").value = cfg.commentMinSec;
    $("lcCommentMaxSec").value = cfg.commentMaxSec;
    $("lcCommentRandom").checked = Boolean(cfg.commentRandom);
    $("lcCommentExtraSpaces").checked = cfg.commentExtraSpaces !== false;
    $("lcReplyHideUsername").checked = cfg.replyHideUsername !== false;
    $("lcReplyCooldownSec").value = cfg.replyCooldownSec;
    $("lcReplyKeywordRules").value = cfg.replyKeywordRules || "";
    $("lcReplyAiEnabled").checked = Boolean(cfg.replyAiEnabled);
    $("lcReplyAiPrompt").value = cfg.replyAiPrompt || "";
    $("lcReplyBlocklist").value = cfg.replyBlocklist || "";
    $("lcKeepAliveEnabled").checked = cfg.keepAliveEnabled !== false;
    $("lcReminderEnabled").checked = Boolean(cfg.reminderEnabled);
    $("lcReminderIntervalMin").value = cfg.reminderIntervalMin;
    $("lcReminderTexts").value = cfg.reminderTexts || "";
    $("lcBannedWordsEnabled").checked = cfg.bannedWordsEnabled !== false;
    $("lcBannedWords").value = cfg.bannedWords || "";
  }

  function enableDragging() {
    let dragging = false;
    let moved = false;
    let startX = 0, startY = 0, initL = 0, initT = 0;

    const onDown = (e) => {
      if (e.target.closest?.("button, input, textarea, select")) return;
      dragging = true;
      moved = false;
      const r = host.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      initL = r.left;
      initT = r.top;
    };
    const onMove = (e) => {
      if (!dragging) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true;
      if (!moved) return;
      host.style.left = `${initL + dx}px`;
      host.style.top = `${initT + dy}px`;
      host.style.right = "auto";
      clampHost();
    };
    const onUp = () => {
      dragging = false;
    };

    $("lcHead").addEventListener("mousedown", onDown);
    $("lcPill").addEventListener("mousedown", onDown);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    $("lcPill").addEventListener("click", () => {
      if (!moved) setPanelOpen(true);
    });
  }

  function bindUIEvents() {
    enableDragging();
    $("lcCloseBtn").addEventListener("click", () => setPanelOpen(false));

    // 双引擎切换
    $("lcEngineSwitch").addEventListener("click", (e) => {
      const btn = e.target.closest?.(".seg-btn[data-engine]");
      if (!btn) return;
      cfg.engineMode = btn.dataset.engine === "api" ? "api" : "dom";
      saveConfig();
      syncEngineUI();
      showToast(cfg.engineMode === "api" ? "已切至 ⚡ API 极速静默模式" : "已切至 🟢 拟人 DOM 点击模式");
    });

    // 页签切换
    $("lcTabs").addEventListener("click", (e) => {
      const tab = e.target.closest?.(".tab[data-tab]");
      if (!tab) return;
      activeTab = tab.dataset.tab;
      shadow.querySelectorAll("#lcTabs .tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === activeTab));
      shadow.querySelectorAll(".pane").forEach((p) => p.classList.toggle("active", p.id === `pane_${activeTab}`));
    });

    // 弹讲解操作
    $("lcTogglePopupBtn").addEventListener("click", () => {
      if (state.popupRunning) stopMultiPopupTask(false);
      else startMultiPopupTask();
    });
    $("lcSyncGoodsBtn").addEventListener("click", () => syncGoodsList(true));
    $("lcAddGoodsBtn").addEventListener("click", () => {
      const idx = parseInt($("lcManualGoodsIdx").value, 10);
      if (!Number.isFinite(idx) || idx <= 0) return showToast("请输入有效的商品序号");
      const found = state.goodsList.find((g) => Number(g.index) === idx);
      cfg.popupQueue.push({ id: idx, title: found?.title || "", repeatCount: 1, minSec: "", maxSec: "" });
      $("lcManualGoodsIdx").value = "";
      saveConfig();
      renderPopupQueueList();
    });
    $("lcAddShortcutBtn").addEventListener("click", () => {
      const key = ($("lcNewShortcutKey").value || "").trim();
      const ids = ($("lcNewShortcutIds").value || "").trim();
      if (!key || !ids) return showToast("请填写快捷键和商品号");
      cfg.shortcuts.push({ key, ids });
      $("lcNewShortcutKey").value = "";
      $("lcNewShortcutIds").value = "";
      saveConfig();
      renderShortcutList();
    });

    // 场控发言操作
    $("lcToggleCommentBtn").addEventListener("click", () => {
      if (state.commentRunning) stopAutoCommentTask(false);
      else startAutoCommentTask();
    });
    $("lcSendAllCommentsBtn").addEventListener("click", sendAllCommentsOnce);
    $("lcAddCommentBtn").addEventListener("click", () => {
      const txt = ($("lcNewCommentText").value || "").trim();
      if (!txt) return showToast("请先输入话术内容");
      cfg.commentMessages.push({ content: txt, pinTop: $("lcNewCommentPin").checked });
      $("lcNewCommentText").value = "";
      $("lcNewCommentPin").checked = false;
      saveConfig();
      renderCommentList();
    });

    // 自动回评开关
    $("lcToggleReplyBtn").addEventListener("click", () => {
      cfg.replyAutoEnabled = !cfg.replyAutoEnabled;
      saveConfig();
      updateTaskButtonsUI();
      addLog(cfg.replyAutoEnabled ? "ok" : "warn", cfg.replyAutoEnabled ? "已开启公屏关键词/AI自动回评" : "已停止自动回评");
    });

    // 测试提醒 & 清空日志 & 诊断
    $("lcTestReminderBtn").addEventListener("click", () => {
      const first = String(cfg.reminderTexts || "⏰ 测试节奏提醒").split(/\r?\n/)[0].trim();
      showCenterBanner(first || "⏰ 测试节奏提醒");
      playSoftChime();
    });
    $("lcClearLogsBtn").addEventListener("click", () => {
      state.logs = [];
      renderLogs();
    });
    $("lcDiagBtn").addEventListener("click", async () => {
      const diag = {
        version: EXT_VERSION,
        host: location.host,
        path: location.pathname,
        engineMode: cfg.engineMode,
        domGoodsCount: getDomGoodsItems().length,
        apiGoodsCount: state.goodsList.length,
        hasCommentBox: Boolean(document.querySelector(DOM_SEL.commentTextarea)),
        hasAiKey: Boolean(state.aiChannelInfo.apiKey),
        qcBridgeActive: Boolean(state.qcBridge?.updatedAt),
      };
      try {
        await navigator.clipboard.writeText(JSON.stringify(diag, null, 2));
        showToast(`诊断 JSON 已复制（DOM商品 ${diag.domGoodsCount} / API商品 ${diag.apiGoodsCount}）`);
      } catch {
        console.log("[KAMISAMA-LIVE-DIAG]", diag);
        showToast("已输出诊断信息到控制台");
      }
    });

    // 通用输入双向绑定
    const numMap = [
      ["lcPopupMinSec", "popupMinSec"],
      ["lcPopupMaxSec", "popupMaxSec"],
      ["lcInlineLoopSec", "inlineLoopSec"],
      ["lcCommentMinSec", "commentMinSec"],
      ["lcCommentMaxSec", "commentMaxSec"],
      ["lcReplyCooldownSec", "replyCooldownSec"],
      ["lcReminderIntervalMin", "reminderIntervalMin"],
    ];
    for (const [id, key] of numMap) {
      $(id).addEventListener("input", (e) => {
        cfg[key] = Number(e.target.value) || DEFAULT_LIVE_CONFIG[key];
        saveConfig();
        if (key === "inlineLoopSec") refreshInlineLoopButtons();
        if (key === "reminderIntervalMin") restartReminderTimer();
      });
    }
    const textMap = [
      ["lcReplyKeywordRules", "replyKeywordRules"],
      ["lcReplyAiPrompt", "replyAiPrompt"],
      ["lcReplyBlocklist", "replyBlocklist"],
      ["lcReminderTexts", "reminderTexts"],
      ["lcBannedWords", "bannedWords"],
    ];
    for (const [id, key] of textMap) {
      $(id).addEventListener("input", (e) => {
        cfg[key] = e.target.value;
        saveConfig();
      });
    }
    const boolMap = [
      ["lcPopupRandom", "popupRandom"],
      ["lcPopupForceRePop", "popupForceRePop"],
      ["lcInjectInlineLoopBtn", "injectInlineLoopBtn"],
      ["lcShortcutsEnabled", "shortcutsEnabled"],
      ["lcCommentRandom", "commentRandom"],
      ["lcCommentExtraSpaces", "commentExtraSpaces"],
      ["lcReplyAiEnabled", "replyAiEnabled"],
      ["lcReplyHideUsername", "replyHideUsername"],
      ["lcKeepAliveEnabled", "keepAliveEnabled"],
      ["lcReminderEnabled", "reminderEnabled"],
      ["lcBannedWordsEnabled", "bannedWordsEnabled"],
    ];
    for (const [id, key] of boolMap) {
      $(id).addEventListener("change", (e) => {
        cfg[key] = e.target.checked;
        saveConfig();
        if (key === "injectInlineLoopBtn") scanAndInjectInlineLoopButtons();
        if (key === "reminderEnabled") restartReminderTimer();
      });
    }
  }

  // ---------- 扩展图标消息响应 ----------
  if (isExtAlive() && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === "TOGGLE_PANEL") {
        if (!isMounted) mountUI();
        setPanelOpen(!isExpanded);
      } else if (msg?.type === "OPEN_PANEL") {
        if (!isMounted) mountUI();
        setPanelOpen(true);
      }
    });
  }

  // ---------- 启动初始化 ----------
  hydrateAll().then(() => {
    if (isLiveControlUrl()) {
      mountUI();
      // 延迟轻度同步一次商品列表
      setTimeout(() => syncGoodsList(false), 1800);
    } else {
      // SPA 路由跳转到中控台时自动拉起
      let lastHref = location.href;
      setInterval(() => {
        if (location.href !== lastHref) {
          lastHref = location.href;
          if (!isMounted && isLiveControlUrl()) {
            mountUI();
            setTimeout(() => syncGoodsList(false), 1800);
          }
        }
      }, 2000);
    }
  });
})();
