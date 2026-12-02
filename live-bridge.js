// Kamisama - 抖店 / 巨量百应直播中控台 MAIN 世界桥接模块（纯本地，零外部服务器）
// 职责：
// 1. 旁路只读嗅探直播间公屏评论（comment/info?）与小黄车商品列表（basic_list / promotions_v2）
// 2. 在用户主动开启「API 极速模式」或点击「同步小黄车商品」时，执行同源官方接口调用（setcurrent / basic_list / comment/operate_v2）

(() => {
  if (window.__KAMISAMA_LIVE_BRIDGE_LOADED__) return;
  window.__KAMISAMA_LIVE_BRIDGE_LOADED__ = true;

  const HOST = String(location.hostname || "").toLowerCase();
  if (
    HOST !== "fxg.jinritemai.com" &&
    HOST !== "buyin.jinritemai.com" &&
    HOST !== "127.0.0.1" &&
    HOST !== "localhost"
  ) {
    return;
  }

  function getPlatformHeaders() {
    return location.host === "fxg.jinritemai.com"
      ? { "x-ecom-platform-source": "fxg|live" }
      : {};
  }

  function emit(name, detail) {
    try {
      window.dispatchEvent(new CustomEvent(name, { detail }));
    } catch {
      // ignore
    }
  }

  function normalizeGoodsItem(raw, fallbackIdx) {
    if (!raw || typeof raw !== "object") return null;
    const promotionId = String(raw.promotion_id || raw.promotionId || raw.id || "").trim();
    const productId = String(raw.product_id || raw.productId || "").trim();
    const indexNum = Number(raw.index ?? raw.sort_num ?? raw.rank ?? fallbackIdx + 1);
    const title = String(raw.title || raw.name || raw.product_title || raw.short_title || "").trim();
    const rawPrice = raw.min_price ?? raw.price ?? raw.sell_price ?? null;
    let price = null;
    if (typeof rawPrice === "number" && Number.isFinite(rawPrice)) {
      price = rawPrice > 10000 && Number.isInteger(rawPrice) ? rawPrice / 100 : rawPrice;
    } else if (typeof rawPrice === "string" && rawPrice.trim()) {
      const p = Number(rawPrice.replace(/[^\d.]/g, ""));
      if (Number.isFinite(p)) price = p;
    }
    const stock = Number.isFinite(Number(raw.stock_num ?? raw.stock ?? raw.sell_num))
      ? Number(raw.stock_num ?? raw.stock)
      : null;
    const isCurrent = Boolean(raw.is_current || raw.explaining || raw.status === 2);
    return {
      index: Number.isFinite(indexNum) && indexNum > 0 ? indexNum : fallbackIdx + 1,
      promotionId: promotionId || productId,
      productId: productId || promotionId,
      title: title || `商品 #${Number.isFinite(indexNum) ? indexNum : fallbackIdx + 1}`,
      price,
      stock: Number.isFinite(stock) ? stock : null,
      isCurrent,
    };
  }

  function inspectResponsePayload(url, data) {
    if (!data || typeof data !== "object") return;
    const u = String(url || "");

    // 1) 中控台实时公屏评论流
    if (u.includes("comment/info")) {
      const list = data?.data?.comment_infos || data?.data?.comments || [];
      if (Array.isArray(list) && list.length > 0) {
        const items = list
          .map((c) => ({
            msg_id: String(c.comment_id || c.id || `${c.nick_name || ""}_${c.content || ""}`),
            uid: String(c.uid || c.user_id || c.sec_uid || ""),
            nick_name: String(c.nick_name || c.nickname || c.user_name || "观众"),
            content: String(c.content || c.text || "").trim(),
            time: Date.now(),
          }))
          .filter((c) => c.content);
        if (items.length > 0) {
          emit("KAMISAMA_LIVE_COMMENTS", { items, ts: Date.now() });
        }
      }
      return;
    }

    // 2) 小黄车全量商品列表 / 房间信息
    if (u.includes("livepc/basic_list") || u.includes("promotions_v2")) {
      const roomId = data?.data?.room_id ? String(data.data.room_id) : "";
      const rawList =
        data?.data?.basic_list ||
        data?.data?.promotions ||
        data?.data?.list ||
        [];
      if (Array.isArray(rawList) && rawList.length > 0) {
        const goods = rawList.map((item, i) => normalizeGoodsItem(item, i)).filter(Boolean);
        emit("KAMISAMA_LIVE_GOODS", { goods, roomId, source: "sniffer", ts: Date.now() });
      } else if (roomId) {
        emit("KAMISAMA_LIVE_GOODS", { goods: [], roomId, source: "sniffer", ts: Date.now() });
      }
    }
  }

  // 旁路拦截 fetch（纯只读复制响应，绝不阻塞或修改原页面请求）
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function (...args) {
      const req = args[0];
      const url = typeof req === "string" ? req : req?.url || "";
      const p = origFetch.apply(this, args);
      if (
        url &&
        (url.includes("comment/info") ||
          url.includes("livepc/basic_list") ||
          url.includes("promotions_v2"))
      ) {
        p.then((res) => {
          try {
            const cloned = res.clone();
            cloned
              .json()
              .then((json) => inspectResponsePayload(url, json))
              .catch(() => {});
          } catch {
            // ignore
          }
        }).catch(() => {});
      }
      return p;
    };
  }

  // 旁路拦截 XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__kamiUrl = typeof url === "string" ? url : String(url || "");
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    const url = this.__kamiUrl || "";
    if (
      url &&
      (url.includes("comment/info") ||
        url.includes("livepc/basic_list") ||
        url.includes("promotions_v2"))
    ) {
      this.addEventListener("load", () => {
        try {
          if (this.status >= 200 && this.status < 300 && this.responseText) {
            const json = JSON.parse(this.responseText);
            inspectResponsePayload(url, json);
          }
        } catch {
          // ignore
        }
      });
    }
    return origSend.apply(this, args);
  };

  // ---------- 主动命令通道（仅响应用户开启的功能操作） ----------
  async function fetchLiveGoodsList() {
    const resp = await origFetch("/api/anchor/livepc/basic_list?source_type=force", {
      method: "GET",
      credentials: "include",
      headers: {
        accept: "application/json, text/plain, */*",
        ...getPlatformHeaders(),
      },
    });
    const json = await resp.json().catch(() => null);
    if (!json) throw new Error(`HTTP ${resp.status}`);
    const code = json.code ?? json.st ?? -1;
    const rawList = json?.data?.basic_list || [];
    if (code !== 0 || !Array.isArray(rawList)) {
      throw new Error(json.msg || json.message || `接口返回异常(code=${code})`);
    }
    const goods = rawList.map((item, i) => normalizeGoodsItem(item, i)).filter(Boolean);
    return { goods, roomId: json?.data?.room_id ? String(json.data.room_id) : "" };
  }

  async function apiPopupProduct({ promotionId, cancel = false, forceRePop = true }) {
    if (!promotionId) throw new Error("缺少商品 promotion_id");
    const callSetCurrent = async (isCancel) => {
      const resp = await origFetch("/api/anchor/livepc/setcurrent", {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          ...getPlatformHeaders(),
        },
        body: JSON.stringify({ promotion_id: String(promotionId), cancel: Boolean(isCancel) }),
      });
      const json = await resp.json().catch(() => null);
      if (!resp.ok || !json) throw new Error(`HTTP ${resp.status}`);
      return json;
    };

    if (cancel) {
      const res = await callSetCurrent(true);
      const code = res.code ?? res.st ?? 0;
      if (code !== 0) throw new Error(res.msg || res.message || `取消讲解失败(code=${code})`);
      return res;
    }

    // 如需强制重新弹卡，可先尝试弹一次；若接口提示已在讲解中或显式要求重弹，先取消再弹
    if (forceRePop) {
      await callSetCurrent(true).catch(() => {});
      await new Promise((r) => setTimeout(r, 450));
    }
    const res = await callSetCurrent(false);
    const code = res.code ?? res.st ?? 0;
    if (code !== 0) throw new Error(res.msg || res.message || `弹讲解失败(code=${code})`);
    return res;
  }

  async function apiReplyComment({ content, commentId, uid, nickname }) {
    if (!content) throw new Error("回复内容不能为空");
    const payload = {
      content: String(content),
      comment_id: commentId ? String(commentId) : "",
      uid: uid ? String(uid) : "",
      nick_name: nickname ? String(nickname) : "",
      operate_type: 1,
    };
    if (uid && nickname) {
      payload.comment_reply_operate = {
        rtf_content: {
          reply_uid: String(uid),
          start: 0,
          length: String(nickname).length + 1,
        },
      };
    }
    const resp = await origFetch("/api/anchor/comment/operate_v2", {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        ...getPlatformHeaders(),
      },
      body: JSON.stringify(payload),
    });
    const json = await resp.json().catch(() => null);
    if (!resp.ok || !json) throw new Error(`HTTP ${resp.status}`);
    const code = json.code ?? json.st ?? 0;
    if (code !== 0) throw new Error(json.msg || json.message || `发送评论失败(code=${code})`);
    return json;
  }

  window.addEventListener("KAMISAMA_LIVE_API_CMD", async (ev) => {
    const detail = ev?.detail || {};
    const { reqId, cmd, payload } = detail;
    if (!reqId || !cmd) return;
    try {
      let data = null;
      if (cmd === "GET_GOODS_LIST") {
        data = await fetchLiveGoodsList();
      } else if (cmd === "POPUP_PRODUCT") {
        data = await apiPopupProduct(payload || {});
      } else if (cmd === "REPLY_COMMENT") {
        data = await apiReplyComment(payload || {});
      } else {
        throw new Error(`未知指令: ${cmd}`);
      }
      emit("KAMISAMA_LIVE_API_RES", { reqId, ok: true, data });
    } catch (err) {
      emit("KAMISAMA_LIVE_API_RES", {
        reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
})();
