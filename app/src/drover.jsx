import React, { useState, useEffect } from "react";
import { Capacitor } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";
import { App as CapApp } from "@capacitor/app";
import { AppLauncher } from "@capacitor/app-launcher";

// 앱(아이폰·안드로이드)으로 실행 중인가? 웹(Netlify)에서는 false.
const IS_NATIVE = (() => {
  try {
    return Capacitor.isNativePlatform();
  } catch (e) {
    return false;
  }
})();

// ---------------------------------------------------------------------------
// Storage layer
//
// [앱] 폰 자체 저장소(Capacitor Preferences)에 저장한다.
//      iOS는 저장 공간이 부족하면 웹뷰의 localStorage를 지울 수 있어서,
//      기록이 전부 기기에만 있는 드로버에는 위험하다.
//      혹시 예전 빌드가 localStorage에 남긴 값이 있으면 처음 읽을 때 옮겨 온다.
// [웹] 아래 기존 방식 그대로 (localStorage → window.storage → 메모리).
//      ⚠️ 웹에서는 Preferences를 쓰지 않는다 — 웹용 Preferences는 키 앞에
//      "CapacitorStorage."를 붙여서, 기존 사용자 데이터를 못 찾게 된다.
// 키 이름은 앱·웹 모두 KEY_PREFIX("drover:data:") + key 로 같다.
// The artifact's built-in window.storage works on desktop but fails on the
// iOS Claude app ("Invalid response format"). So we try multiple backends in
// order and remember which one actually works:
//   1. localStorage  (works the same on desktop + most mobile webviews)
//   2. window.storage (the artifact API — desktop fallback)
//   3. in-memory     (last resort so the session at least stays consistent)
// ---------------------------------------------------------------------------
const memoryStore = {};
let activeBackend = "unknown";

const lsAvailable = (() => {
  try {
    if (typeof window === "undefined" || !window.localStorage) return false;
    const k = "__budget_test__";
    window.localStorage.setItem(k, "1");
    window.localStorage.removeItem(k);
    return true;
  } catch (e) {
    return false;
  }
})();

// Bump the number in this prefix when the data model changes in a way that
// old saved data can't be read. New prefix = old data ignored, fresh start.
// ⚠️⚠️⚠️ 절대 이 값을 바꾸지 마세요! ⚠️⚠️⚠️
// 이 이름표(KEY_PREFIX)가 바뀌면 모든 사용자의 저장 데이터가 사라집니다.
// 버전이 v5, v6, v10으로 올라가도 이 값은 항상 "drover:data:" 그대로 유지해야 합니다.
// 데이터 구조를 바꿀 때는 이 값을 바꾸지 말고, 아래 로드 로직에서 자동 변환(migration)으로 처리하세요.
const KEY_PREFIX = "drover:data:";

const storageSet = async (key, value) => {
  const json = JSON.stringify(value);
  if (IS_NATIVE) {
    try {
      await Preferences.set({ key: KEY_PREFIX + key, value: json });
      activeBackend = "preferences";
      return { ok: true, backend: "preferences" };
    } catch (e) {
      // 아주 드물게 네이티브 저장이 실패하면 아래 웹 방식으로라도 남긴다
    }
  }
  if (lsAvailable) {
    try {
      window.localStorage.setItem(KEY_PREFIX + key, json);
      activeBackend = "localStorage";
      return { ok: true, backend: "localStorage" };
    } catch (e) {
      // fall through
    }
  }
  if (typeof window !== "undefined" && window.storage) {
    try {
      await window.storage.set(key, json, false);
      activeBackend = "window.storage";
      return { ok: true, backend: "window.storage" };
    } catch (e) {
      // fall through
    }
  }
  memoryStore[key] = json;
  activeBackend = "memory";
  return { ok: true, backend: "memory" };
};

const storageGet = async (key) => {
  if (IS_NATIVE) {
    try {
      const res = await Preferences.get({ key: KEY_PREFIX + key });
      if (res && res.value != null) {
        activeBackend = "preferences";
        return JSON.parse(res.value);
      }
      // 폰 저장소에 없으면: 예전 localStorage 값이 있는지 보고, 있으면 옮겨 둔다
      if (lsAvailable) {
        const legacy = window.localStorage.getItem(KEY_PREFIX + key);
        if (legacy != null) {
          try {
            await Preferences.set({ key: KEY_PREFIX + key, value: legacy });
          } catch (e) {}
          activeBackend = "preferences";
          return JSON.parse(legacy);
        }
      }
      return null;
    } catch (e) {
      // 네이티브 읽기 실패 시 아래 웹 방식으로 시도
    }
  }
  if (lsAvailable) {
    try {
      const raw = window.localStorage.getItem(KEY_PREFIX + key);
      if (raw != null) {
        activeBackend = "localStorage";
        return JSON.parse(raw);
      }
    } catch (e) {
      // fall through
    }
  }
  if (typeof window !== "undefined" && window.storage) {
    try {
      const res = await window.storage.get(key, false);
      if (res && res.value != null) {
        activeBackend = "window.storage";
        return JSON.parse(res.value);
      }
    } catch (e) {
      // fall through
    }
  }
  if (memoryStore[key] != null) {
    activeBackend = "memory";
    try {
      return JSON.parse(memoryStore[key]);
    } catch (e) {
      return null;
    }
  }
  return null;
};

const won = (n) => n.toLocaleString("ko-KR") + "원";

// Turn raw user input into a digits-only string.
const sanitize = (str) => {
  if (str == null) return "";
  return String(str).replace(/[^0-9]/g, "");
};

// Add thousands separators for display in an input box, e.g. "30000" -> "30,000".
const withCommas = (raw) => {
  if (raw == null || raw === "") return "";
  const str = String(raw);
  // 보유 현금은 지출 차감으로 음수가 될 수 있으므로 앞의 - 부호를 유지.
  // (다른 금액 필드는 숫자만 들어오므로 영향 없음)
  const neg = str.trim().startsWith("-");
  const s = str.replace(/[^0-9]/g, "");
  if (s === "") return neg ? "-" : "";
  return (neg ? "-" : "") + s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
};

// Parse a possibly-comma string into an integer.
const toInt = (raw) => {
  if (raw == null || raw === "") return 0;
  const cleaned = String(raw).replace(/,/g, "");
  const n = parseInt(cleaned, 10);
  return isNaN(n) ? 0 : n;
};

// Generate a short unique id for a new list item.
const makeId = (prefix) =>
  prefix + Date.now() + Math.random().toString(36).slice(2, 6);

// ---------------------------------------------------------------------------
// 환율(달러 항목) 관련 헬퍼
// USD 항목은 { id, name, cur:"USD", usd:"22.72" } 형태. 원화값은 실시간 환율로 계산.
// ---------------------------------------------------------------------------
const DEFAULT_FX = 1450; // 환율을 한 번도 못 받았을 때 임시 기본값

// 달러 입력 정리: 숫자와 소수점 한 개만 허용 (예: "22.72")
const sanitizeUsd = (str) => {
  if (str == null) return "";
  let s = String(str).replace(/[^0-9.]/g, "");
  const parts = s.split(".");
  if (parts.length > 2) s = parts[0] + "." + parts.slice(1).join("");
  return s;
};

// 항목의 원화 환산값. USD 항목이면 달러×환율, 아니면 기존 amount(원).
const itemKRW = (it, fxRate) => {
  if (it && it.cur === "USD") {
    const u = parseFloat(String(it.usd || "").replace(/,/g, ""));
    if (isNaN(u)) return 0;
    return Math.round(u * (fxRate || 0));
  }
  return toInt(it ? it.amount : 0);
};

// ---------------------------------------------------------------------------
// 정렬 헬퍼
// 모드: amount_desc(금액 높은순) · amount_asc(금액 낮은순) · name_asc(가나다순)
// 정렬은 "지금 한 번 재배열"이라 결과가 그대로 저장됩니다.
// 이름이 비어있는 항목은 항상 맨 뒤로 보냅니다(새로 추가한 빈 줄이 위로 튀지 않게).
// ---------------------------------------------------------------------------
const sortItems = (items, mode, fxRate) => {
  const arr = [...items];
  if (mode === "amount_desc") {
    arr.sort((a, b) => itemKRW(b, fxRate) - itemKRW(a, fxRate));
  } else if (mode === "amount_asc") {
    arr.sort((a, b) => itemKRW(a, fxRate) - itemKRW(b, fxRate));
  } else if (mode === "name_asc") {
    arr.sort((a, b) => {
      const an = String(a.name || "").trim();
      const bn = String(b.name || "").trim();
      if (!an && !bn) return 0;
      if (!an) return 1;
      if (!bn) return -1;
      return an.localeCompare(bn, "ko");
    });
  }
  return arr;
};

// ---------------------------------------------------------------------------
// 구매 링크 (소모품 & 생활비)
// - 붙여넣은 글에서 첫 번째 http(s) 주소만 뽑아 "원본 그대로" 저장한다.
//   (단축/제휴 링크로 바꾸지 않음 — 나중에 어떤 제휴처와 붙든 바꿔 끼울 수 있게)
// - javascript: 같은 위험한 주소는 절대 저장하지 않는다.
// ---------------------------------------------------------------------------
const extractUrl = (text) => {
  if (!text) return "";
  const m = String(text).match(/https?:\/\/[^\s<>"'`]+/i);
  if (!m) return "";
  const url = m[0].replace(/[)\]}.,!?…]+$/, "");
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    if (!u.hostname || u.hostname.indexOf(".") < 0) return "";
    return url;
  } catch (e) {
    return "";
  }
};

// 쿠팡 앱 공유 문구에서 상품명 뽑기
//   쿠팡을 추천합니다!
//   식스밀 연어포함 5/10/15키트 단백질 다이어트 식단 ...
//   https://link.coupang.com/a/xxxx
// → "식스밀 연어포함" (검색용 단어가 길게 붙고 폰 이름칸이 좁으니 앞 두세 단어만)
const SHARE_HEADER = /쿠팡을\s*추천합니다!?|추천합니다!?$/;
const shortenName = (s, max = 10) => {
  if (s.length <= max) return s;
  let out = "";
  for (const w of s.split(" ")) {
    const next = out ? out + " " + w : w;
    if (next.length > max) break;
    out = next;
  }
  return out || s.slice(0, max);
};
const extractShareName = (text) => {
  if (!text) return "";
  const raw = String(text);
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/https?:\/\//i.test(l) && !SHARE_HEADER.test(l));
  let name = lines[0] || "";
  if (!name) {
    // 줄바꿈이 사라진 한 줄짜리 문구: 주소 앞부분에서 머리말만 떼고 사용
    name = raw.split(/https?:\/\//i)[0].replace(SHARE_HEADER, "");
  }
  name = name
    .replace(/^\[[^\]]*\]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (name.length < 2) return "";
  return shortenName(name);
};

const SHOP_NAMES = [
  ["coupang.com", "쿠팡"],
  ["coupa.ng", "쿠팡"],
  ["naver.com", "네이버"],
  ["naver.me", "네이버"],
  ["11st.co.kr", "11번가"],
  ["gmarket.co.kr", "G마켓"],
  ["auction.co.kr", "옥션"],
  ["kurly.com", "컬리"],
  ["oliveyoung.co.kr", "올리브영"],
  ["musinsa.com", "무신사"],
  ["ssg.com", "SSG"],
  ["emart.com", "이마트"],
  ["ohou.se", "오늘의집"],
  ["aliexpress.com", "알리"],
  ["temu.com", "테무"],
];

// 구매 링크 열기
// [웹] <a target="_blank"> 기본 동작 그대로 (새 탭 / 쿠팡 앱)
// [앱] 앱 안 웹뷰가 아니라 폰의 기본 방식으로 연다 → 쿠팡 앱이 있으면 쿠팡 앱으로.
//      (쿠팡 모바일 웹은 접근을 막는 경우가 있어서 앱으로 넘기는 게 안전)
const openExternal = (e, url) => {
  if (!IS_NATIVE || !url) return;
  if (e && e.preventDefault) e.preventDefault();
  AppLauncher.openUrl({ url }).catch(() => {
    try {
      window.open(url, "_blank");
    } catch (err) {}
  });
};

// 링크 주소 → "쿠팡" 같은 짧은 이름. 모르는 곳이면 도메인 그대로.
const shopLabel = (url) => {
  try {
    const h = new URL(url).hostname.replace(/^www\.|^m\./, "");
    for (const [d, n] of SHOP_NAMES) {
      if (h === d || h.endsWith("." + d)) return n;
    }
    return h;
  } catch (e) {
    return "링크";
  }
};

// 환율 수신 시각을 "11/1 20:24 기준" 형태로
const fxTimeLabel = (ts) => {
  if (!ts) return "";
  const d = new Date(ts);
  const mm = d.getMonth() + 1;
  const dd = d.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}/${dd} ${hh}:${mi} 기준`;
};

// ---------------------------------------------------------------------------
// 월(月) 관련 헬퍼
// 데이터는 월별로 저장됩니다: 예) "2026-10:fixed", "2026-10:monthly-income"
// month 문자열 형식은 "YYYY-MM".
// ---------------------------------------------------------------------------
const monthKey = (month, key) => month + ":" + key; // 저장 키 생성

// "YYYY-MM" → 현재 실제 연월
const currentMonthStr = () => {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
};

// "2026-10" → "2026년 10월"
const monthLabel = (month) => {
  const [y, m] = month.split("-");
  return y + "년 " + parseInt(m, 10) + "월";
};

// "2026-10" 기준 다음 달 "2026-11", 이전 달 "2026-09"
const shiftMonth = (month, delta) => {
  const [y, m] = month.split("-").map((n) => parseInt(n, 10));
  const d = new Date(y, m - 1 + delta, 1);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
};

// ---------------------------------------------------------------------------
// EditableSection
// A section whose items the user can freely add / edit / delete.
// Each item: { id, name, amount, active? }
//   - paid state lives in the shared `paid` map under `${payPrefix}_${id}`
//   - `hasActive` adds a per-item "이번 달 포함" toggle (used by the food/shopping
//     section) — inactive items are dimmed and excluded from the total.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// useFlipList — 순서가 바뀌면 각 줄이 위/아래로 "미끄러지듯" 이동하는 애니메이션.
// FLIP 기법: 바뀌기 전 위치를 기억해 두었다가, 새 위치로 그려진 직후에
// 옛 위치로 되돌려 놓고 0으로 transition → 눈에는 움직인 것처럼 보임.
// 항목 구성(아이디 집합)은 그대로인데 자리만 바뀐 경우에만 동작한다.
// (달 이동, 항목 추가/삭제처럼 목록 자체가 달라질 땐 조용히 넘어감)
// ---------------------------------------------------------------------------
function useFlipList(items) {
  const ref = React.useRef(null);
  const prevTops = React.useRef(null);
  const prevIds = React.useRef(null);

  const ids = items.map((x) => x.id).join("|");

  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) {
      prevTops.current = null;
      prevIds.current = ids;
      return;
    }

    let nodes = [];
    try {
      nodes = Array.prototype.slice.call(
        el.querySelectorAll("[data-flip-id]")
      );
    } catch (e) {
      nodes = [];
    }

    const tops = new Map();
    nodes.forEach((n) => {
      tops.set(n.getAttribute("data-flip-id"), n.offsetTop);
    });

    const sortedKey = (s) => (s || "").split("|").sort().join("|");
    const sameSet =
      prevIds.current != null &&
      prevIds.current !== ids &&
      sortedKey(prevIds.current) === sortedKey(ids);

    if (sameSet && prevTops.current) {
      nodes.forEach((n) => {
        const id = n.getAttribute("data-flip-id");
        const old = prevTops.current.get(id);
        const now = tops.get(id);
        if (old == null || now == null) return;
        const dy = old - now;
        if (Math.abs(dy) < 1) return;

        let done = false;
        const clear = () => {
          if (done) return;
          done = true;
          n.style.transition = "";
          n.style.transform = "";
          n.style.zIndex = "";
          n.style.position = "";
          try {
            n.removeEventListener("transitionend", clear);
          } catch (e) {}
        };

        n.style.transition = "none";
        n.style.transform = "translateY(" + dy + "px)";
        n.style.position = "relative";
        n.style.zIndex = "1";
        // 강제 리플로우 — 위 값이 "시작 상태"로 확정되게 한다
        void n.offsetHeight;
        n.style.transition = "transform 260ms cubic-bezier(.22,.68,.32,1)";
        n.style.transform = "translateY(0px)";

        n.addEventListener("transitionend", clear);
        setTimeout(clear, 400); // transitionend가 안 올 때 대비
      });
    }

    prevTops.current = tops;
    prevIds.current = ids;
  }, [ids]);

  return ref;
}

// ---------------------------------------------------------------------------
// SortBar — 섹션별 정렬 칩 + "순서 직접" 모드 토글.
// 항목이 2개 미만이면 보여줄 이유가 없으므로 숨깁니다.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 지불 완료 항목을 섹션 맨 아래로 — "보이는 순서"만 바꾼다.
// 저장된 순서는 그대로라서, 체크를 풀면 원래 자리로 돌아간다.
// 완료 항목끼리의 순서도 원래 순서를 유지한다.
// ---------------------------------------------------------------------------
const paidLast = (items, isDone) => {
  const top = [];
  const bottom = [];
  for (const it of items) (isDone(it) ? bottom : top).push(it);
  return bottom.length ? top.concat(bottom) : items;
};

// 정렬바 아래 작은 스위치: "완료 항목 아래로"
function PaidBottomSwitch({ color, on, onToggle }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      onClick={onToggle}
      title="지불 완료한 항목을 각 섹션 맨 아래로 모아요"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        background: "none",
        border: "none",
        padding: "2px 0",
        cursor: "pointer",
        fontSize: 11.5,
        fontWeight: 600,
        color: on ? color : "#999",
        lineHeight: 1,
      }}
    >
      완료 항목 아래로
      <span
        aria-hidden="true"
        style={{
          position: "relative",
          width: 26,
          height: 15,
          flexShrink: 0,
          borderRadius: 8,
          background: on ? color : "#d6d6d0",
          transition: "background 0.15s",
        }}
      >
        <span
          style={{
            position: "absolute",
            top: 2,
            left: on ? 13 : 2,
            width: 11,
            height: 11,
            borderRadius: "50%",
            background: "#fff",
            transition: "left 0.15s",
          }}
        />
      </span>
    </button>
  );
}

function SortBar({
  color,
  onSort,
  reorder,
  onToggleReorder,
  count,
  paidBottom,
  onTogglePaidBottom,
}) {
  if (!count || count < 2) return null;
  const chipStyle = {
    fontSize: 11.5,
    fontWeight: 600,
    color: "#666",
    background: "#fff",
    border: "1px solid #ddd",
    borderRadius: 14,
    padding: "5px 10px",
    cursor: "pointer",
    whiteSpace: "nowrap",
    lineHeight: 1,
  };
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 5,
        marginBottom: 10,
        flexWrap: "wrap",
      }}
    >
      {reorder ? (
        <span style={{ fontSize: 11.5, color: "#888", lineHeight: 1.4 }}>
          ▲▼ 로 순서를 바꾸세요
        </span>
      ) : (
        <>
          <button style={chipStyle} onClick={() => onSort("amount_desc")}>
            금액 높은순
          </button>
          <button style={chipStyle} onClick={() => onSort("amount_asc")}>
            금액 낮은순
          </button>
          <button style={chipStyle} onClick={() => onSort("name_asc")}>
            가나다순
          </button>
        </>
      )}
      <button
        onClick={onToggleReorder}
        style={{
          ...chipStyle,
          marginLeft: "auto",
          color: reorder ? "#fff" : color,
          background: reorder ? color : "#fff",
          border: "1px solid " + color,
        }}
      >
        {reorder ? "완료" : "순서 직접"}
      </button>
      {!reorder && onTogglePaidBottom && (
        <div
          style={{
            flexBasis: "100%",
            display: "flex",
            justifyContent: "flex-end",
            marginTop: 3,
          }}
        >
          <PaidBottomSwitch
            color={color}
            on={!!paidBottom}
            onToggle={onTogglePaidBottom}
          />
        </div>
      )}
    </div>
  );
}

// 항목을 한 칸씩 위/아래로 옮기는 ▲▼ 버튼 (순서 편집 모드에서만 표시)
// ---------------------------------------------------------------------------
// LinkIcon — 체인 모양 아이콘 (구매 링크 버튼용)
// ---------------------------------------------------------------------------
function LinkIcon({ size = 13 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5" />
      <path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// LinkEditor — 항목 아래에 펼쳐지는 "구매 링크 붙여넣기" 칸.
// 붙여넣는 순간 주소가 보이면 바로 저장하고 닫힌다.
// ---------------------------------------------------------------------------
function LinkEditor({ color, initial, onSave, onDelete, onClose }) {
  const [val, setVal] = useState(initial || "");
  const [err, setErr] = useState("");

  const commit = (text) => {
    const url = extractUrl(text);
    if (!url) {
      setErr("링크를 찾지 못했어요. http로 시작하는 주소를 붙여넣어 주세요.");
      return;
    }
    onSave(url, extractShareName(text));
  };

  return (
    <div
      style={{
        margin: "0 0 9px 28px",
        padding: "9px 10px",
        background: "#f7f7f4",
        border: "1px solid #e6e6e0",
        borderRadius: 8,
      }}
    >
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <input
          type="url"
          inputMode="url"
          autoFocus
          placeholder="쿠팡 등 상품 링크 붙여넣기"
          value={val}
          onChange={(e) => {
            setVal(e.target.value);
            setErr("");
          }}
          onPaste={(e) => {
            const t = e.clipboardData && e.clipboardData.getData("text");
            const u = extractUrl(t || "");
            if (u) {
              e.preventDefault();
              onSave(u, extractShareName(t || ""));
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit(val);
            if (e.key === "Escape") onClose();
          }}
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 12.5,
            border: "1px solid #ddd",
            borderRadius: 6,
            padding: "7px 8px",
            outline: "none",
            background: "#fff",
          }}
        />
        <button
          onClick={() => commit(val)}
          style={{
            flexShrink: 0,
            fontSize: 12,
            fontWeight: 700,
            color: "#fff",
            background: color,
            border: "none",
            borderRadius: 6,
            padding: "8px 11px",
            cursor: "pointer",
          }}
        >
          저장
        </button>
      </div>
      {err && (
        <p style={{ fontSize: 11.5, color: "#b4533b", margin: "6px 0 0", lineHeight: 1.45 }}>
          {err}
        </p>
      )}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginTop: 7,
        }}
      >
        <span style={{ fontSize: 11, color: "#9a9a90", lineHeight: 1.4 }}>
          쿠팡 공유 문구를 통째로 붙여넣으면 이름도 채워져요
        </span>
        <span style={{ display: "flex", gap: 10, flexShrink: 0 }}>
          {initial && (
            <button
              onClick={onDelete}
              style={{
                fontSize: 11.5,
                color: "#b4533b",
                background: "none",
                border: "none",
                padding: 0,
                cursor: "pointer",
              }}
            >
              링크 삭제
            </button>
          )}
          <button
            onClick={onClose}
            style={{
              fontSize: 11.5,
              color: "#888",
              background: "none",
              border: "none",
              padding: 0,
              cursor: "pointer",
            }}
          >
            닫기
          </button>
        </span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// PriceStrip — 금액을 한 번에 고치는 작은 띠.
//  mode "return": 링크로 쇼핑몰 다녀와서 돌아왔을 때 — "지난번 그대로인가요?"
//  mode "paid"  : 지출 완료를 체크했을 때 — "실제 결제 금액이 달랐다면 고쳐주세요"
// ---------------------------------------------------------------------------
function PriceStrip({ color, mode, prev, onApply, onClose }) {
  const [val, setVal] = useState("");
  const prevText = won(toInt(prev));

  return (
    <div
      role="group"
      aria-label="금액 확인"
      style={{
        margin: "0 0 9px 28px",
        padding: "10px 11px",
        background: "#fbf8ef",
        border: "1px solid #ebe3cc",
        borderRadius: 8,
      }}
    >
      <p style={{ fontSize: 12.5, color: "#55503f", margin: "0 0 8px", lineHeight: 1.5 }}>
        {mode === "return" ? (
          <>
            방금 확인한 가격, 지난번 <b>{prevText}</b> 그대로인가요?
          </>
        ) : (
          <>
            <b>{prevText}</b> 지출 완료로 뺐어요. 실제 결제 금액이 달랐다면 고쳐주세요.
          </>
        )}
      </p>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        {mode === "return" && (
          <button
            onClick={onClose}
            style={{
              flexShrink: 0,
              fontSize: 12,
              fontWeight: 700,
              color,
              background: "#fff",
              border: `1px solid ${color}`,
              borderRadius: 6,
              padding: "7px 10px",
              cursor: "pointer",
            }}
          >
            그대로예요
          </button>
        )}
        <input
          type="text"
          inputMode="numeric"
          placeholder="새 금액"
          aria-label="새 금액"
          value={withCommas(val)}
          onChange={(e) => setVal(sanitize(e.target.value))}
          onKeyDown={(e) => {
            if (e.key === "Enter" && val) onApply(val);
            if (e.key === "Escape") onClose();
          }}
          style={{
            flex: 1,
            minWidth: 0,
            textAlign: "right",
            fontSize: 13,
            fontWeight: 600,
            border: "1px solid #ddd",
            borderRadius: 6,
            padding: "7px 8px",
            outline: "none",
            background: "#fff",
            color,
          }}
        />
        <span style={{ fontSize: 12, color: "#888" }}>원</span>
        <button
          onClick={() => val && onApply(val)}
          disabled={!val}
          style={{
            flexShrink: 0,
            fontSize: 12,
            fontWeight: 700,
            color: "#fff",
            background: val ? color : "#cfcfc8",
            border: "none",
            borderRadius: 6,
            padding: "8px 11px",
            cursor: val ? "pointer" : "default",
          }}
        >
          반영
        </button>
        {mode === "paid" && (
          <button
            onClick={onClose}
            aria-label="닫기"
            style={{
              flexShrink: 0,
              width: 26,
              height: 28,
              fontSize: 15,
              color: "#999",
              background: "none",
              border: "none",
              cursor: "pointer",
            }}
          >
            ×
          </button>
        )}
      </div>
    </div>
  );
}

function ReorderArrows({ color, onUp, onDown, isFirst, isLast }) {
  const btn = (label, onClick, disabled) => (
    <button
      onClick={disabled ? undefined : onClick}
      disabled={disabled}
      aria-label={label === "▲" ? "위로" : "아래로"}
      style={{
        width: 28,
        height: 20,
        padding: 0,
        border: "1px solid " + (disabled ? "#eee" : "#d8d8d2"),
        background: disabled ? "#f7f7f5" : "#fff",
        color: disabled ? "#ccc" : color,
        borderRadius: 5,
        fontSize: 9,
        lineHeight: 1,
        cursor: disabled ? "default" : "pointer",
      }}
    >
      {label}
    </button>
  );
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 2,
        flexShrink: 0,
      }}
    >
      {btn("▲", onUp, isFirst)}
      {btn("▼", onDown, isLast)}
    </div>
  );
}

// 화면을 맨 위로 올리는 떠 있는 버튼. 조금 내려갔을 때만 나타납니다.
function ScrollTopButton() {
  const [show, setShow] = useState(false);
  useEffect(() => {
    const onScroll = () => setShow(window.scrollY > 300);
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  if (!show) return null;
  return (
    <button
      onClick={() => {
        try {
          window.scrollTo({ top: 0, behavior: "smooth" });
        } catch (e) {
          window.scrollTo(0, 0);
        }
      }}
      aria-label="맨 위로"
      title="맨 위로"
      style={{
        position: "fixed",
        right: "calc(16px + env(safe-area-inset-right))",
        bottom: "calc(20px + env(safe-area-inset-bottom))",
        width: 46,
        height: 46,
        borderRadius: "50%",
        border: "1px solid #d8d8d2",
        background: "rgba(255,255,255,0.95)",
        color: "#1a1a1a",
        fontSize: 18,
        lineHeight: 1,
        cursor: "pointer",
        boxShadow: "0 2px 10px rgba(0,0,0,0.12)",
        zIndex: 50,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      ↑
    </button>
  );
}

function EditableSection({
  title,
  color,
  items,
  paid,
  onTogglePaid,
  payPrefix,
  onAdd,
  onUpdateName,
  onUpdateAmount,
  onRemove,
  onFlush,
  hasActive = false,
  onToggleActive,
  namePlaceholder,
  emptyText,
  addLabel,
  // 달러 항목 지원 (고정지출에서만 사용)
  allowCurrency = false,
  fx = { rate: null, ts: null, source: "" },
  fxRate = DEFAULT_FX,
  fxLoading = false,
  onRefreshFx,
  onToggleCurrency,
  onUpdateUsd,
  // 정렬 / 순서 편집
  onSort,
  onMove,
  reorder = false,
  onToggleReorder,
  // 구매 링크 + 금액 확인 띠 (소모품 & 생활비에서만 사용)
  allowLink = false,
  onUpdateLink,
  onOpenLink,
  priceStrip = null,
  onStripApply,
  onStripClose,
  // 지불 완료 항목 아래로 (보이는 순서만)
  paidBottom = false,
  onTogglePaidBottom,
  paidHold = {},
}) {
  // 순서 편집 중에는 저장된 순서 그대로 보여준다 (▲▼가 헷갈리지 않게).
  // 막 체크한 항목(paidHold)과 금액 확인 띠가 열린 항목은 잠깐 제자리에 둔다.
  const viewItems =
    !paidBottom || reorder
      ? items
      : paidLast(items, (it) => {
          const k = payPrefix + "_" + it.id;
          if (!paid[k] || paidHold[k]) return false;
          if (hasActive && !it.active) return false;
          if (priceStrip && priceStrip.id === it.id) return false;
          return true;
        });
  const flipRef = useFlipList(viewItems);
  // 링크 입력칸이 열린 항목 id (한 번에 하나만)
  const [linkEdit, setLinkEdit] = useState(null);

  // 금액 확인 띠가 뜨면 그 항목이 화면에 보이도록 스크롤
  const stripId = priceStrip ? priceStrip.id : null;
  useEffect(() => {
    if (!stripId || !flipRef.current) return;
    let el = null;
    try {
      el = flipRef.current.querySelector(
        '[data-flip-id="' + String(stripId).replace(/"/g, "") + '"]'
      );
    } catch (e) {
      el = null;
    }
    if (el && el.scrollIntoView) {
      try {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      } catch (e) {
        el.scrollIntoView();
      }
    }
  }, [stripId]);
  // Only active items count toward the total (when hasActive is on).
  const total = items.reduce((s, it) => {
    if (hasActive && !it.active) return s;
    return s + itemKRW(it, fxRate);
  }, 0);
  const hasUsdItem = allowCurrency && items.some((it) => it.cur === "USD");
  const activeCount = hasActive
    ? items.filter((it) => it.active).length
    : items.length;

  return (
    <div style={{ marginBottom: 28 }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "baseline",
          marginBottom: 10,
          borderBottom: `2px solid ${color}`,
          paddingBottom: 6,
        }}
      >
        <h2
          style={{
            fontSize: 15,
            fontWeight: 700,
            color: "#2b2b2b",
            margin: 0,
            letterSpacing: "0.02em",
          }}
        >
          {title}
        </h2>
        <span style={{ fontSize: 14, fontWeight: 700, color }}>
          {won(total)}
        </span>
      </div>

      {/* 달러 항목이 있을 때: 현재 적용 환율 + 수신 시각 + 새로고침 */}
      {hasUsdItem && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "7px 10px",
            background: "#f3f6f8",
            border: "1px solid #dfe6ea",
            borderRadius: 8,
            marginBottom: 10,
          }}
        >
          <span style={{ fontSize: 11.5, color: "#5a6a72", flex: 1, lineHeight: 1.4 }}>
            {fx.rate
              ? `$1 = ${fx.rate.toLocaleString("ko-KR", {
                  maximumFractionDigits: 2,
                })}원`
              : "환율 불러오는 중…"}
            {fx.rate && (
              <span style={{ color: "#9aa7ad" }}>
                {" · "}
                {fx.source === "기본값"
                  ? "기본값 (새로고침 필요)"
                  : fxTimeLabel(fx.ts)}
              </span>
            )}
          </span>
          <button
            onClick={onRefreshFx}
            disabled={fxLoading}
            aria-label="환율 새로고침"
            title="환율 새로고침"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 4,
              fontSize: 11.5,
              fontWeight: 600,
              color: fxLoading ? "#aaa" : "#3b6e6e",
              background: "#fff",
              border: "1px solid #cdd8dd",
              borderRadius: 7,
              padding: "5px 9px",
              cursor: fxLoading ? "default" : "pointer",
              flexShrink: 0,
            }}
          >
            <span
              style={{
                display: "inline-block",
                fontSize: 12,
                transform: fxLoading ? "rotate(0deg)" : "none",
              }}
            >
              ↻
            </span>
            {fxLoading ? "갱신 중" : "새로고침"}
          </button>
        </div>
      )}

      <SortBar
        color={color}
        count={items.length}
        onSort={onSort}
        reorder={reorder}
        onToggleReorder={onToggleReorder}
        paidBottom={paidBottom}
        onTogglePaidBottom={onTogglePaidBottom}
      />

      {hasActive && items.length > 0 && (
        <p
          style={{
            fontSize: 11.5,
            color: "#999",
            margin: "0 0 8px",
            lineHeight: 1.5,
          }}
        >
          왼쪽 ○ = 지불완료 · 오른쪽 ● = 이번 달 살지 여부 ·{" "}
          {allowLink && "🔗 = 구매 링크 · "}
          {activeCount}/{items.length}개 구매 예정
        </p>
      )}

      {items.length === 0 ? (
        <p
          style={{
            fontSize: 12.5,
            color: "#aaa",
            margin: "4px 0 12px",
            textAlign: "center",
          }}
        >
          {emptyText}
        </p>
      ) : (
        <div ref={flipRef}>
          {viewItems.map((it, idx) => {
            const isActive = hasActive ? !!it.active : true;
            const isPaid = !!paid[payPrefix + "_" + it.id];
            const showPaid = isPaid && isActive;
            const hasLink = allowLink && !!it.link;
            const showStrip =
              !reorder && priceStrip && priceStrip.id === it.id;
            const showEditor = !reorder && allowLink && linkEdit === it.id;
            return (
              <div
                key={it.id}
                data-flip-id={it.id}
                style={{
                  borderBottom: "1px solid #eee",
                  opacity: isActive ? 1 : 0.5,
                  background: showPaid ? "#f5f8f5" : "transparent",
                }}
              >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  // 소모품은 🔗 버튼이 하나 더 들어가서 이름칸이 좁아지므로 간격을 살짝 줄임
                  gap: allowLink ? 6 : 8,
                  padding: "7px 2px",
                }}
              >
                {/* paid circle */}
                <span
                  onClick={() =>
                    isActive && onTogglePaid(payPrefix + "_" + it.id)
                  }
                  title={isPaid ? "지불완료" : "지불완료 체크"}
                  style={{
                    width: 20,
                    height: 20,
                    borderRadius: "50%",
                    border: showPaid
                      ? `1.5px solid ${color}`
                      : "1.5px solid #ccc",
                    background: showPaid ? color : "#fff",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                    cursor: isActive ? "pointer" : "default",
                  }}
                >
                  {showPaid && (
                    <svg
                      width="11"
                      height="11"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="#fff"
                      strokeWidth="3.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  )}
                </span>

                <input
                  type="text"
                  placeholder={namePlaceholder}
                  value={it.name}
                  onChange={(e) => onUpdateName(it.id, e.target.value)}
                  onBlur={onFlush}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    fontSize: 13,
                    border: "1px solid #ddd",
                    borderRadius: 6,
                    padding: "6px 8px",
                    outline: "none",
                    color: showPaid ? "#9aa79a" : "#222",
                    textDecoration: showPaid ? "line-through" : "none",
                  }}
                />

                {it.cur === "USD" ? (
                  // 달러 항목: 달러 입력 + 환산 원화(예상) 표시
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "flex-end",
                      gap: 2,
                    }}
                  >
                    <div
                      style={{ display: "flex", alignItems: "center", gap: 2 }}
                    >
                      <span style={{ fontSize: 12, color: "#888" }}>$</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        placeholder="0.00"
                        value={it.usd || ""}
                        onChange={(e) => onUpdateUsd(it.id, e.target.value)}
                        onBlur={onFlush}
                        style={{
                          width: 66,
                          textAlign: "right",
                          fontSize: 13,
                          fontWeight: 500,
                          border: "1px solid #ddd",
                          borderRadius: 6,
                          padding: "6px 7px",
                          outline: "none",
                          color: showPaid ? "#9aa79a" : isActive ? color : "#999",
                        }}
                      />
                    </div>
                    <span style={{ fontSize: 10.5, color: "#99a", whiteSpace: "nowrap" }}>
                      ≈ {won(itemKRW(it, fxRate))} <span style={{ color: "#bbb" }}>(예상)</span>
                    </span>
                  </div>
                ) : (
                  <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="0"
                      value={withCommas(it.amount)}
                      onChange={(e) => onUpdateAmount(it.id, e.target.value)}
                      onBlur={onFlush}
                      style={{
                        width: allowLink ? 70 : 88,
                        textAlign: "right",
                        fontSize: 13,
                        fontWeight: 500,
                        border: "1px solid #ddd",
                        borderRadius: 6,
                        padding: "6px 7px",
                        outline: "none",
                        color: showPaid ? "#9aa79a" : isActive ? color : "#999",
                      }}
                    />
                    <span style={{ fontSize: 12, color: "#888" }}>원</span>
                  </div>
                )}

                {/* 구매 링크 버튼 (소모품에서만) — 탭하면 링크 칸이 열림 */}
                {!reorder && allowLink && (
                  <button
                    onClick={() =>
                      setLinkEdit(linkEdit === it.id ? null : it.id)
                    }
                    aria-label={hasLink ? "구매 링크 수정" : "구매 링크 추가"}
                    title={hasLink ? "구매 링크 수정" : "구매 링크 추가"}
                    aria-expanded={showEditor}
                    style={{
                      width: 26,
                      height: 26,
                      flexShrink: 0,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      border: "1px solid " + (hasLink ? color : "#ddd"),
                      background: hasLink ? color : "#fff",
                      color: hasLink ? "#fff" : "#aaa",
                      borderRadius: 6,
                      padding: 0,
                      cursor: "pointer",
                    }}
                  >
                    <LinkIcon size={13} />
                  </button>
                )}

                {/* 순서 편집 모드: ▲▼ 로 한 칸씩 이동 */}
                {reorder && (
                  <ReorderArrows
                    color={color}
                    onUp={() => onMove(it.id, "up")}
                    onDown={() => onMove(it.id, "down")}
                    isFirst={idx === 0}
                    isLast={idx === items.length - 1}
                  />
                )}

                {/* 달러/원 전환 토글 (고정지출에서만) */}
                {!reorder && allowCurrency && (
                  <button
                    onClick={() => onToggleCurrency(it.id)}
                    aria-label={it.cur === "USD" ? "원화로 전환" : "달러로 전환"}
                    title={
                      it.cur === "USD"
                        ? "달러 항목 (탭하면 원화로)"
                        : "원화 항목 (탭하면 달러로)"
                    }
                    style={{
                      width: 26,
                      height: 26,
                      flexShrink: 0,
                      border: "1px solid " + (it.cur === "USD" ? "#3b6e6e" : "#ddd"),
                      background: it.cur === "USD" ? "#3b6e6e" : "#fff",
                      color: it.cur === "USD" ? "#fff" : "#999",
                      borderRadius: 6,
                      fontSize: 13,
                      fontWeight: 700,
                      lineHeight: 1,
                      cursor: "pointer",
                    }}
                  >
                    {it.cur === "USD" ? "$" : "₩"}
                  </button>
                )}

                {/* include-this-month dot (only for hasActive sections) */}
                {!reorder && hasActive && (
                  <button
                    onClick={() => onToggleActive(it.id)}
                    aria-label={isActive ? "이번 달 제외" : "이번 달 포함"}
                    title={
                      isActive
                        ? "이번 달 구매 (탭하면 제외)"
                        : "이번 달 제외 (탭하면 포함)"
                    }
                    style={{
                      width: allowLink ? 24 : 28,
                      height: 28,
                      flexShrink: 0,
                      border: "none",
                      background: "transparent",
                      cursor: "pointer",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      padding: 0,
                    }}
                  >
                    <span
                      style={{
                        width: 16,
                        height: 16,
                        flexShrink: 0,
                        boxSizing: "border-box",
                        borderRadius: "50%",
                        border: isActive
                          ? `1.5px solid ${color}`
                          : "1.5px solid #c4c4c4",
                        background: isActive ? color : "transparent",
                        display: "block",
                        transition: "all 0.12s",
                      }}
                    />
                  </button>
                )}

                {!reorder && (
                  <button
                    onClick={() => onRemove(it.id)}
                    aria-label="삭제"
                    style={{
                      width: allowLink ? 24 : 26,
                      height: 26,
                      flexShrink: 0,
                      border: "none",
                      background: "#f3f3f1",
                      borderRadius: 6,
                      color: "#999",
                      fontSize: 15,
                      lineHeight: 1,
                      cursor: "pointer",
                    }}
                  >
                    ×
                  </button>
                )}
              </div>

              {/* 링크가 있으면: 쇼핑몰로 바로 가는 줄 */}
              {hasLink && !reorder && !showEditor && (
                <div style={{ padding: "0 2px 8px 30px", marginTop: -2 }}>
                  <a
                    href={it.link}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(e) => {
                      onOpenLink && onOpenLink(it.id);
                      openExternal(e, it.link);
                    }}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      fontSize: 12,
                      fontWeight: 600,
                      color,
                      textDecoration: "none",
                      padding: "3px 0",
                    }}
                  >
                    <LinkIcon size={11} />
                    {shopLabel(it.link)}에서 가격 확인 ↗
                  </a>
                </div>
              )}

              {showEditor && (
                <LinkEditor
                  key={"le_" + it.id}
                  color={color}
                  initial={it.link || ""}
                  onSave={(url, suggestedName) => {
                    onUpdateLink && onUpdateLink(it.id, url, suggestedName);
                    setLinkEdit(null);
                  }}
                  onDelete={() => {
                    onUpdateLink && onUpdateLink(it.id, "");
                    setLinkEdit(null);
                  }}
                  onClose={() => setLinkEdit(null)}
                />
              )}

              {showStrip && (
                <PriceStrip
                  key={"ps_" + it.id + "_" + priceStrip.mode + "_" + (priceStrip.n || 0)}
                  color={color}
                  mode={priceStrip.mode}
                  prev={priceStrip.prev}
                  onApply={(raw) => onStripApply && onStripApply(it.id, raw)}
                  onClose={() => onStripClose && onStripClose()}
                />
              )}
              </div>
            );
          })}
        </div>
      )}

      <button
        onClick={onAdd}
        style={{
          marginTop: 12,
          width: "100%",
          padding: "10px 12px",
          fontSize: 13,
          fontWeight: 600,
          color: color,
          background: "#fff",
          border: `1.5px dashed ${color}`,
          borderRadius: 8,
          cursor: "pointer",
        }}
      >
        {addLabel}
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// DonutChart — category breakdown as an SVG donut with a legend.
// Props: data = [{ label, value, color }], total (number)
// ---------------------------------------------------------------------------
function DonutChart({ data, total }) {
  const size = 160;
  const stroke = 26;
  const radius = (size - stroke) / 2;
  const cx = size / 2;
  const cy = size / 2;
  const circumference = 2 * Math.PI * radius;

  const segments = data.filter((d) => d.value > 0);
  const hasData = total > 0 && segments.length > 0;

  // Build stroke-dash segments around the ring.
  let offsetAcc = 0;
  const arcs = segments.map((d) => {
    const frac = d.value / total;
    const len = frac * circumference;
    const seg = {
      color: d.color,
      dash: len,
      gap: circumference - len,
      offset: -offsetAcc,
    };
    offsetAcc += len;
    return seg;
  });

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 18,
        flexWrap: "wrap",
      }}
    >
      <div style={{ position: "relative", width: size, height: size, flexShrink: 0 }}>
        <svg width={size} height={size}>
          {/* track */}
          <circle
            cx={cx}
            cy={cy}
            r={radius}
            fill="none"
            stroke="#eee"
            strokeWidth={stroke}
          />
          {hasData &&
            arcs.map((a, i) => (
              <circle
                key={i}
                cx={cx}
                cy={cy}
                r={radius}
                fill="none"
                stroke={a.color}
                strokeWidth={stroke}
                strokeDasharray={`${a.dash} ${a.gap}`}
                strokeDashoffset={a.offset}
                transform={`rotate(-90 ${cx} ${cy})`}
                strokeLinecap="butt"
              />
            ))}
        </svg>
        {/* center total */}
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            textAlign: "center",
          }}
        >
          <span style={{ fontSize: 10, color: "#999", marginBottom: 2 }}>
            총 지출
          </span>
          <span style={{ fontSize: 15, fontWeight: 800, color: "#1a1a1a" }}>
            {hasData ? won(total) : "0원"}
          </span>
        </div>
      </div>

      {/* legend */}
      <div style={{ flex: 1, minWidth: 150 }}>
        {data.map((d) => {
          const pct = total > 0 ? (d.value / total) * 100 : 0;
          return (
            <div
              key={d.label}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                marginBottom: 7,
              }}
            >
              <span
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: 3,
                  background: d.color,
                  flexShrink: 0,
                }}
              />
              <span style={{ fontSize: 12, color: "#555", flex: 1 }}>
                {d.label}
              </span>
              <span
                style={{ fontSize: 12, color: "#888", fontVariantNumeric: "tabular-nums" }}
              >
                {pct.toFixed(1)}%
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Onboarding — a short 3-question intro shown on first launch.
// Steps: 0 welcome · 1 income · 2 cash · 3 one fixed expense · 4 summary
// Every step can be skipped; nothing is required.
// ---------------------------------------------------------------------------
function Onboarding({ onFinish, onSkip }) {
  const [step, setStep] = useState(0);
  const [salary, setSalary] = useState("");
  const [cash, setCash] = useState("");
  const [fixedName, setFixedName] = useState("");
  const [fixedAmount, setFixedAmount] = useState("");

  const TOTAL_INPUT_STEPS = 4; // welcome(0) 제외, 1~3 입력 + 4 요약

  const commonPage = {
    maxWidth: 480,
    margin: "0 auto",
    minHeight: "100vh",
    background: "#fafaf8",
    fontFamily:
      "'Pretendard', -apple-system, BlinkMacSystemFont, 'Apple SD Gothic Neo', sans-serif",
    display: "flex",
    flexDirection: "column",
    // 상하 safe-area: 다이나믹 아일랜드/노치/홈 제스처 바 피하기
    paddingTop: "env(safe-area-inset-top)",
    paddingBottom: "env(safe-area-inset-bottom)",
    paddingLeft: "calc(22px + env(safe-area-inset-left))",
    paddingRight: "calc(22px + env(safe-area-inset-right))",
    boxSizing: "border-box",
  };
  const primaryBtn = {
    width: "100%",
    padding: "15px",
    fontSize: 15,
    fontWeight: 700,
    color: "#fff",
    background: "#1a1a1a",
    border: "none",
    borderRadius: 12,
    cursor: "pointer",
  };
  const ghostBtn = {
    width: "100%",
    padding: "12px",
    fontSize: 13,
    fontWeight: 500,
    color: "#999",
    background: "transparent",
    border: "none",
    cursor: "pointer",
    marginTop: 4,
  };
  const inputBox = {
    width: "100%",
    boxSizing: "border-box",
    fontSize: 24,
    fontWeight: 700,
    textAlign: "center",
    border: "none",
    borderBottom: "2px solid #ddd",
    background: "transparent",
    padding: "10px 0",
    outline: "none",
    color: "#1a1a1a",
  };
  const label = {
    fontSize: 20,
    fontWeight: 800,
    color: "#1a1a1a",
    lineHeight: 1.4,
    margin: "0 0 8px",
  };
  const sub = { fontSize: 13.5, color: "#999", margin: "0 0 32px", lineHeight: 1.5 };

  // progress dots (steps 1..4)
  const Dots = () =>
    step >= 1 ? (
      <div style={{ display: "flex", gap: 6, justifyContent: "center", paddingTop: 40 }}>
        {[1, 2, 3, 4].map((n) => (
          <span
            key={n}
            style={{
              width: n === step ? 20 : 7,
              height: 7,
              borderRadius: 4,
              background: n === step ? "#1a1a1a" : n < step ? "#bbb" : "#e0e0e0",
              transition: "all 0.2s",
            }}
          />
        ))}
      </div>
    ) : (
      <div style={{ paddingTop: 40 }} />
    );

  const commonFixedPresets = ["월세", "통신비", "구독료", "보험"];

  // step 0 — welcome
  if (step === 0) {
    return (
      <div style={{ ...commonPage, justifyContent: "center", textAlign: "center" }}>
        <div style={{ fontSize: 44, marginBottom: 18 }}>👋</div>
        <h1 style={{ fontSize: 26, fontWeight: 800, color: "#1a1a1a", margin: "0 0 12px" }}>
          가계부 시작하기
        </h1>
        <p style={{ fontSize: 15, color: "#777", lineHeight: 1.6, margin: "0 0 40px" }}>
          딱 3가지만 여쭤볼게요.
          <br />
          1분이면 이번 달 가계부가 만들어져요.
        </p>
        <button style={primaryBtn} onClick={() => setStep(1)}>
          시작하기
        </button>
        <button style={ghostBtn} onClick={onSkip}>
          나중에 직접 채울게요
        </button>
      </div>
    );
  }

  // step 4 — summary
  if (step === 4) {
    const inc = toInt(salary);
    const fx = toInt(fixedAmount);
    const bal = inc - fx;
    return (
      <div style={{ ...commonPage }}>
        <Dots />
        <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "center" }}>
          <div style={{ textAlign: "center", marginBottom: 8 }}>
            <span style={{ fontSize: 40 }}>🎉</span>
          </div>
          <h1 style={{ fontSize: 23, fontWeight: 800, color: "#1a1a1a", textAlign: "center", margin: "0 0 6px" }}>
            벌써 이만큼 정리됐어요!
          </h1>
          <p style={{ fontSize: 13.5, color: "#999", textAlign: "center", margin: "0 0 28px" }}>
            나머지는 앱에서 천천히 채우면 돼요
          </p>

          <div
            style={{
              background: "#1a1a1a",
              color: "#fff",
              borderRadius: 16,
              padding: "22px 22px",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 16 }}>
              <div>
                <div style={{ fontSize: 11, color: "#999", marginBottom: 4 }}>이번 달 수입</div>
                <div style={{ fontSize: 17, fontWeight: 700, color: "#7fd9a3" }}>{won(inc)}</div>
              </div>
              <div style={{ textAlign: "right" }}>
                <div style={{ fontSize: 11, color: "#999", marginBottom: 4 }}>고정지출</div>
                <div style={{ fontSize: 17, fontWeight: 700, color: "#f0a0a0" }}>{won(fx)}</div>
              </div>
            </div>
            <div style={{ paddingTop: 14, borderTop: "1px solid #3a3a3a" }}>
              <div style={{ fontSize: 12, color: "#bbb", marginBottom: 4 }}>남는 금액 (예상)</div>
              <div style={{ fontSize: 26, fontWeight: 800, color: bal >= 0 ? "#7fd9a3" : "#f0a0a0" }}>
                {bal >= 0 ? "+" : ""}
                {won(bal)}
              </div>
            </div>
            {toInt(cash) > 0 && (
              <div style={{ marginTop: 14, paddingTop: 14, borderTop: "1px solid #3a3a3a" }}>
                <div style={{ fontSize: 12, color: "#bbb", marginBottom: 4 }}>💰 현재 보유 현금</div>
                <div style={{ fontSize: 18, fontWeight: 700, color: "#9ec9e8" }}>{won(toInt(cash))}</div>
              </div>
            )}
          </div>
        </div>

        <div style={{ paddingBottom: 34 }}>
          <button
            style={primaryBtn}
            onClick={() => onFinish({ salary, cash, fixedName, fixedAmount })}
          >
            내 가계부 시작하기
          </button>
        </div>
      </div>
    );
  }

  // steps 1–3 — single-question inputs
  const steps = {
    1: {
      emoji: "💵",
      title: "한 달에 얼마 버세요?",
      sub: "세금 떼고 실제로 통장에 들어오는 금액이요. 대략도 괜찮아요.",
      value: salary,
      onChange: setSalary,
      placeholder: "0",
      next: () => setStep(2),
    },
    2: {
      emoji: "🏦",
      title: "지금 가진 돈은 얼마예요?",
      sub: "통장·현금 등 지금 실제로 갖고 있는 총액이요. 월말 예상 잔액을 계산하는 데 써요.",
      value: cash,
      onChange: setCash,
      placeholder: "0",
      next: () => setStep(3),
    },
  };

  if (step === 1 || step === 2) {
    const s = steps[step];
    return (
      <div style={{ ...commonPage }}>
        <Dots />
        <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "center" }}>
          <div style={{ fontSize: 34, marginBottom: 14 }}>{s.emoji}</div>
          <h1 style={label}>{s.title}</h1>
          <p style={sub}>{s.sub}</p>
          <div style={{ display: "flex", alignItems: "baseline", gap: 8, justifyContent: "center" }}>
            <input
              type="text"
              inputMode="numeric"
              autoFocus
              placeholder={s.placeholder}
              value={withCommas(s.value)}
              onChange={(e) => s.onChange(sanitize(e.target.value))}
              style={inputBox}
            />
            <span style={{ fontSize: 20, fontWeight: 700, color: "#999", flexShrink: 0 }}>원</span>
          </div>
        </div>
        <div style={{ paddingBottom: 34 }}>
          <button style={primaryBtn} onClick={s.next}>
            다음
          </button>
          <button style={ghostBtn} onClick={s.next}>
            건너뛰기
          </button>
        </div>
      </div>
    );
  }

  // step 3 — one fixed expense (name + amount, with preset chips)
  return (
    <div style={{ ...commonPage }}>
      <Dots />
      <div style={{ flex: 1, display: "flex", flexDirection: "column", justifyContent: "center" }}>
        <div style={{ fontSize: 34, marginBottom: 14 }}>🏠</div>
        <h1 style={label}>매달 꼬박 나가는 것 하나만 적어볼까요?</h1>
        <p style={sub}>월세, 통신비처럼 매달 같은 날 빠져나가는 돈이요. 하나만 넣어도 충분해요.</p>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 20 }}>
          {commonFixedPresets.map((p) => {
            const on = fixedName === p;
            return (
              <button
                key={p}
                onClick={() => setFixedName(on ? "" : p)}
                style={{
                  padding: "8px 16px",
                  fontSize: 13.5,
                  fontWeight: 600,
                  borderRadius: 20,
                  border: on ? "1.5px solid #1a1a1a" : "1.5px solid #ddd",
                  background: on ? "#1a1a1a" : "#fff",
                  color: on ? "#fff" : "#666",
                  cursor: "pointer",
                }}
              >
                {p}
              </button>
            );
          })}
        </div>

        <input
          type="text"
          placeholder="항목 이름 (예: 월세)"
          value={fixedName}
          onChange={(e) => setFixedName(e.target.value)}
          style={{
            width: "100%",
            boxSizing: "border-box",
            fontSize: 15,
            border: "1px solid #ddd",
            borderRadius: 10,
            padding: "13px 14px",
            outline: "none",
            marginBottom: 10,
            color: "#1a1a1a",
          }}
        />
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <input
            type="text"
            inputMode="numeric"
            placeholder="0"
            value={withCommas(fixedAmount)}
            onChange={(e) => setFixedAmount(sanitize(e.target.value))}
            style={{
              flex: 1,
              boxSizing: "border-box",
              fontSize: 18,
              fontWeight: 700,
              textAlign: "right",
              border: "1px solid #ddd",
              borderRadius: 10,
              padding: "13px 14px",
              outline: "none",
              color: "#1a1a1a",
            }}
          />
          <span style={{ fontSize: 16, fontWeight: 700, color: "#999" }}>원</span>
        </div>
      </div>

      <div style={{ paddingBottom: 34 }}>
        <button style={primaryBtn} onClick={() => setStep(4)}>
          다음
        </button>
        <button style={ghostBtn} onClick={() => setStep(4)}>
          건너뛰기
        </button>
      </div>
    </div>
  );
}


export default function Budget() {
  // --- editable list sections (user adds/edits/removes freely) ---
  // fixed / loan: { id, name, amount }
  // food: { id, name, amount, active }
  const [fixed, setFixed] = useState([]);
  const [loans, setLoans] = useState([]);
  const [food, setFood] = useState([]);

  // variable spending: also a free list now { id, name, amount }
  const [variable, setVariable] = useState([]);

  const [income, setIncome] = useState({
    salary: "",
    cash: "",
  });
  // Additional income sources: free-form list (name + amount). Received
  // status tracked in the shared `paid` map under "incx_<id>".
  const [extraIncomes, setExtraIncomes] = useState([]);

  // Unpaid bills & wishlist: unchanged free-form lists.
  const [unpaid, setUnpaid] = useState([]);
  const [wishlist, setWishlist] = useState([]);

  // paid map: keys like fixed_<id>, loan_<id>, food_<id>, var_<id>,
  // unpaid_<id>, wish_<id>, inc_salary, incx_<id> (추가수입별).
  const [paid, setPaid] = useState({});

  const [loaded, setLoaded] = useState(false);
  // 온보딩: 첫 실행이면 true (환영 흐름 표시), 완료/건너뛰면 false
  const [showOnboarding, setShowOnboarding] = useState(false);
  // 현재 보고 있는 월 ("YYYY-MM"). 로드 시 결정됨.
  const [activeMonth, setActiveMonth] = useState(currentMonthStr());
  // 존재하는 월 목록 (오름차순). 달력 이동에 사용.
  const [monthList, setMonthList] = useState([]);
  // 다음 달 만들기 확인 화면 표시 여부
  const [showNextMonth, setShowNextMonth] = useState(false);
  // 섹션별 "순서 직접" 편집 모드 (화면 상태라 저장하지 않음)
  const [reorder, setReorder] = useState({});
  const toggleReorder = (key) =>
    setReorder((prev) => ({ ...prev, [key]: !prev[key] }));
  // 소모품 금액 확인 띠: { id, mode: "paid" | "return", prev, n } | null
  const [priceStrip, setPriceStrip] = useState(null);
  const stripSeq = React.useRef(0);
  // 구매 링크를 열고 나간 항목 (돌아왔을 때 물어보기 위해)
  const pendingLinkRef = React.useRef(null);
  // 지불 완료 항목을 섹션 맨 아래로 (전역 설정 "paid-to-bottom", 기본 켜짐)
  const [paidBottom, setPaidBottom] = useState(true);
  // 막 체크한 항목은 잠깐 제자리에 뒀다가 내려간다 (체크된 걸 눈으로 확인하게)
  const [paidHold, setPaidHold] = useState({});
  // 미납요금 / 위시리스트는 EditableSection을 안 쓰고 직접 그리므로
  // 보이는 순서와 순서 이동 애니메이션용 ref를 여기서 따로 만든다.
  const viewUnpaid =
    paidBottom && !reorder.unpaid
      ? paidLast(
          unpaid,
          (u) => !!paid["unpaid_" + u.id] && !paidHold["unpaid_" + u.id]
        )
      : unpaid;
  const viewWish =
    paidBottom && !reorder.wish
      ? paidLast(
          wishlist,
          (w) =>
            !!w.active && !!paid["wish_" + w.id] && !paidHold["wish_" + w.id]
        )
      : wishlist;
  const unpaidFlipRef = useFlipList(viewUnpaid);
  const wishFlipRef = useFlipList(viewWish);
  // 실시간 USD→KRW 환율. rate=숫자, ts=수신시각(ms), source=출처.
  // 월과 무관한 전역 값이라 "fx-rate" 전역 키에 저장.
  const [fx, setFx] = useState({ rate: null, ts: null, source: "" });
  const [fxLoading, setFxLoading] = useState(false);

  // refs mirror latest state for the flush-on-hide safety net.
  const fixedRef = React.useRef(fixed);
  const loansRef = React.useRef(loans);
  const foodRef = React.useRef(food);
  const variableRef = React.useRef(variable);
  const incomeRef = React.useRef(income);
  const extraIncomesRef = React.useRef(extraIncomes);
  const unpaidRef = React.useRef(unpaid);
  const wishlistRef = React.useRef(wishlist);
  const paidRef = React.useRef(paid);
  const activeMonthRef = React.useRef(activeMonth);
  fixedRef.current = fixed;
  loansRef.current = loans;
  foodRef.current = food;
  variableRef.current = variable;
  incomeRef.current = income;
  extraIncomesRef.current = extraIncomes;
  unpaidRef.current = unpaid;
  wishlistRef.current = wishlist;
  paidRef.current = paid;
  activeMonthRef.current = activeMonth;

  // Serialized, immediate writes per key so two rapid edits to the same key
  // never race (an earlier write could otherwise clobber a later one).
  const writeChains = React.useRef({});
  const persistRaw = React.useCallback((fullKey, value) => {
    const prev = writeChains.current[fullKey] || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        try {
          const result = await storageSet(fullKey, value);
          console.log(`[budget] saved ${fullKey} via ${result.backend}`);
          return result;
        } catch (e) {
          console.error(`[budget] 저장 실패 ${fullKey}`, e);
        }
      });
    writeChains.current[fullKey] = next;
    return next;
  }, []);

  // 월별 데이터 저장: 현재 활성 월을 접두사로 자동으로 붙임.
  // 예) persist("fixed", ...) → 실제 키 "2026-10:fixed"
  const persist = React.useCallback(
    (key, value) => persistRaw(monthKey(activeMonthRef.current, key), value),
    [persistRaw]
  );
  // 전역(월 무관) 저장: onboarding-done, month-list, active-month 등
  const persistGlobal = persistRaw;

  // 실시간 환율 가져오기. 절대 화면을 막지 않음 — 실패해도 조용히 넘어가고
  // 마지막으로 받아둔 값(캐시)을 유지. 각 API에 6초 타임아웃.
  const fetchFx = React.useCallback(async () => {
    setFxLoading(true);
    const sources = [
      {
        url: "https://open.er-api.com/v6/latest/USD",
        pick: (j) => j && j.rates && j.rates.KRW,
      },
      {
        url: "https://api.frankfurter.app/latest?from=USD&to=KRW",
        pick: (j) => j && j.rates && j.rates.KRW,
      },
    ];
    for (const s of sources) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 6000);
        const res = await fetch(s.url, { signal: ctrl.signal });
        clearTimeout(timer);
        const j = await res.json();
        const r = s.pick(j);
        if (r && r > 500 && r < 3000) {
          const next = { rate: r, ts: Date.now(), source: "실시간" };
          setFx(next);
          persistGlobal("fx-rate", next);
          setFxLoading(false);
          return true;
        }
      } catch (e) {
        // 실패 → 다음 소스 시도
      }
    }
    setFxLoading(false);
    return false;
  }, [persistGlobal]);

  // 특정 월의 데이터를 저장소에서 읽어 화면 상태로 세팅.
  const loadMonthIntoState = React.useCallback(async (month) => {
    const getArr = async (key) => {
      try {
        const v = await storageGet(monthKey(month, key));
        return Array.isArray(v) ? v : [];
      } catch (e) {
        return [];
      }
    };
    setFixed(await getArr("fixed"));
    setLoans(await getArr("loans"));
    setFood(await getArr("food"));
    setVariable(await getArr("variable"));
    setUnpaid(await getArr("unpaid-bills"));
    setWishlist(await getArr("wishlist"));
    setExtraIncomes(await getArr("extra-incomes"));
    try {
      const inc = await storageGet(monthKey(month, "monthly-income"));
      setIncome(inc && typeof inc === "object" ? { salary: "", cash: "", ...inc } : { salary: "", cash: "" });
    } catch (e) {
      setIncome({ salary: "", cash: "" });
    }
    try {
      const pd = await storageGet(monthKey(month, "paid-status"));
      setPaid(pd && typeof pd === "object" ? pd : {});
    } catch (e) {
      setPaid({});
    }
  }, []);

  // --- load once on mount ---
  useEffect(() => {
    (async () => {
      // 1) 월 목록 읽기
      let list = [];
      try {
        const ml = await storageGet("month-list");
        if (Array.isArray(ml)) list = ml;
      } catch (e) {}

      // 2) 최초 1회 마이그레이션: 예전 "한 덩어리" 데이터를 2026-09로 이동
      //    (month-list가 비어있고, 옛 키에 데이터가 남아있는 경우에만)
      if (list.length === 0) {
        const MIGRATE_TO = "2026-09"; // 기존 데이터는 9월 것
        let hadOld = false;
        const oldKeys = [
          "fixed", "loans", "food", "variable",
          "unpaid-bills", "wishlist", "extra-incomes",
          "monthly-income", "paid-status",
        ];
        for (const k of oldKeys) {
          try {
            const v = await storageGet(k); // 옛 키 (월 접두사 없음)
            if (v != null) {
              await persistRaw(monthKey(MIGRATE_TO, k), v); // 새 키로 복사
              hadOld = true;
            }
          } catch (e) {}
        }
        if (hadOld) {
          list = [MIGRATE_TO];
          await persistGlobal("month-list", list);
          await persistGlobal("active-month", MIGRATE_TO);
        }
      }

      // 3) 활성 월 결정: 저장된 active-month → 없으면 목록 마지막 → 없으면 현재 실제 월
      let active = null;
      try {
        const am = await storageGet("active-month");
        if (typeof am === "string" && am) active = am;
      } catch (e) {}
      if (!active) {
        active = list.length > 0 ? list[list.length - 1] : currentMonthStr();
      }
      // 목록에 활성 월이 없으면 추가 (첫 실행 등)
      if (!list.includes(active)) {
        list = [...list, active].sort();
        await persistGlobal("month-list", list);
      }

      setMonthList(list);
      setActiveMonth(active);
      activeMonthRef.current = active;
      await loadMonthIntoState(active);

      // 온보딩 완료 플래그 (전역)
      try {
        const done = await storageGet("onboarding-done");
        if (!done) setShowOnboarding(true);
      } catch (e) {}

      // "완료 항목 아래로" 설정 (전역, 저장된 적 없으면 켜짐)
      try {
        const pb = await storageGet("paid-to-bottom");
        if (pb === false) setPaidBottom(false);
      } catch (e) {}

      // 환율: 캐시된 값을 먼저 즉시 표시 (화면 안 막음)
      try {
        const cached = await storageGet("fx-rate");
        if (cached && cached.rate) {
          setFx({ ...cached, source: cached.source || "저장된 환율" });
        } else {
          // 캐시 없으면 임시 기본값 (표시는 "기본값 · 새로고침 필요")
          setFx({ rate: DEFAULT_FX, ts: null, source: "기본값" });
        }
      } catch (e) {
        setFx({ rate: DEFAULT_FX, ts: null, source: "기본값" });
      }

      setLoaded(true);

      // 최신 환율은 백그라운드로 (await 안 함 → 로딩 지연 없음)
      fetchFx();
    })();
  }, [persistRaw, persistGlobal, loadMonthIntoState, fetchFx]);

  // Flush everything when the page is hidden/closed/backgrounded. Mobile
  // webviews don't reliably fire every lifecycle event, so we listen broadly.
  useEffect(() => {
    const flushAllNow = () => {
      persist("fixed", fixedRef.current);
      persist("loans", loansRef.current);
      persist("food", foodRef.current);
      persist("variable", variableRef.current);
      persist("monthly-income", incomeRef.current);
      persist("extra-incomes", extraIncomesRef.current);
      persist("unpaid-bills", unpaidRef.current);
      persist("wishlist", wishlistRef.current);
      persist("paid-status", paidRef.current);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushAllNow();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flushAllNow);
    window.addEventListener("beforeunload", flushAllNow);
    window.addEventListener("blur", flushAllNow);
    document.addEventListener("freeze", flushAllNow);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flushAllNow);
      window.removeEventListener("beforeunload", flushAllNow);
      window.removeEventListener("blur", flushAllNow);
      document.removeEventListener("freeze", flushAllNow);
      flushAllNow();
    };
  }, [persist]);

  // --- generic list CRUD factory ---
  // Returns handlers bound to a given state list + storage key.
  const makeListHandlers = (list, setList, ref, storageKey, extraFields) => {
    const save = (nextList) => {
      setList(nextList);
      persist(storageKey, nextList);
    };
    return {
      add: () => {
        const entry = { id: makeId(storageKey[0]), name: "", amount: "", ...extraFields };
        save([...ref.current, entry]);
      },
      updateName: (id, name) =>
        save(ref.current.map((it) => (it.id === id ? { ...it, name } : it))),
      updateAmount: (id, rawValue) => {
        const raw = sanitize(rawValue);
        save(
          ref.current.map((it) => (it.id === id ? { ...it, amount: raw } : it))
        );
      },
      toggleActive: (id) =>
        save(
          ref.current.map((it) =>
            it.id === id ? { ...it, active: !it.active } : it
          )
        ),
      // 구매 링크 저장/삭제 (빈 문자열이면 링크 필드 자체를 지움)
      // suggestedName: 공유 문구에서 뽑은 상품명 — 이름이 비어 있을 때만 채움
      updateLink: (id, link, suggestedName) =>
        save(
          ref.current.map((it) => {
            if (it.id !== id) return it;
            if (link) {
              const keepName = String(it.name || "").trim();
              return keepName || !suggestedName
                ? { ...it, link }
                : { ...it, link, name: suggestedName };
            }
            const { link: _drop, ...rest } = it;
            return rest;
          })
        ),
      remove: (id) => save(ref.current.filter((it) => it.id !== id)),
      flush: () => persist(storageKey, ref.current),
      // 정렬: 지금 한 번 재배열하고 그대로 저장
      sortBy: (mode) =>
        save(sortItems(ref.current, mode, fx.rate || DEFAULT_FX)),
      // 수동 이동: 한 칸 위/아래로 자리 바꿈
      move: (id, dir) => {
        const arr = [...ref.current];
        const i = arr.findIndex((x) => x.id === id);
        if (i < 0) return;
        const j = dir === "up" ? i - 1 : i + 1;
        if (j < 0 || j >= arr.length) return;
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
        save(arr);
      },
    };
  };

  const fixedH = makeListHandlers(fixed, setFixed, fixedRef, "fixed", {});
  // 고정지출 전용: 달러/원 전환 + 달러 금액 입력
  const fixedToggleCurrency = (id) => {
    const next = fixedRef.current.map((it) => {
      if (it.id !== id) return it;
      if (it.cur === "USD") {
        // 달러 → 원: cur/usd 제거, amount는 현재 환산값으로 채워 자연스럽게
        const krw = itemKRW(it, fx.rate || DEFAULT_FX);
        const { cur, usd, ...rest } = it;
        return { ...rest, amount: krw ? String(krw) : "" };
      }
      // 원 → 달러: cur=USD, usd는 비움(사용자가 달러 입력)
      return { ...it, cur: "USD", usd: "" };
    });
    setFixed(next);
    persist("fixed", next);
  };
  const fixedUpdateUsd = (id, rawValue) => {
    const raw = sanitizeUsd(rawValue);
    const next = fixedRef.current.map((it) =>
      it.id === id ? { ...it, usd: raw } : it
    );
    setFixed(next);
    persist("fixed", next);
  };
  const loanH = makeListHandlers(loans, setLoans, loansRef, "loans", {});
  const foodH = makeListHandlers(food, setFood, foodRef, "food", {
    active: true,
  });
  const varH = makeListHandlers(variable, setVariable, variableRef, "variable", {});
  const unpaidH = makeListHandlers(unpaid, setUnpaid, unpaidRef, "unpaid-bills", {});
  const extraIncH = makeListHandlers(
    extraIncomes,
    setExtraIncomes,
    extraIncomesRef,
    "extra-incomes",
    {}
  );
  // 추가수입 금액을 바꿀 때, 이미 "받음" 상태면 보유 현금도 차액만큼 조정.
  const extraIncUpdateAmount = (id, rawValue) => {
    if (paidRef.current["incx_" + id]) {
      const oldAmt = toInt(
        (extraIncomesRef.current.find((x) => x.id === id) || {}).amount
      );
      const newAmt = toInt(sanitize(rawValue));
      const diff = newAmt - oldAmt;
      if (diff !== 0) {
        const nextCash = Math.max(0, toInt(incomeRef.current.cash) + diff);
        const nextIncome = { ...incomeRef.current, cash: String(nextCash) };
        setIncome(nextIncome);
        persist("monthly-income", nextIncome);
      }
    }
    extraIncH.updateAmount(id, rawValue);
  };
  // 추가수입을 삭제할 때, 받음 상태였다면 그 금액을 현금에서 빼고 플래그도 정리.
  const extraIncRemove = (id) => {
    if (paidRef.current["incx_" + id]) {
      const amt = toInt(
        (extraIncomesRef.current.find((x) => x.id === id) || {}).amount
      );
      if (amt !== 0) {
        const nextCash = Math.max(0, toInt(incomeRef.current.cash) - amt);
        const nextIncome = { ...incomeRef.current, cash: String(nextCash) };
        setIncome(nextIncome);
        persist("monthly-income", nextIncome);
      }
      const nextPaid = { ...paidRef.current };
      delete nextPaid["incx_" + id];
      setPaid(nextPaid);
      persist("paid-status", nextPaid);
    }
    extraIncH.remove(id);
  };

  // wishlist keeps its own handlers (starts inactive = "고민 중")
  const saveWishlist = (next) => {
    setWishlist(next);
    persist("wishlist", next);
  };
  const wishH = {
    add: () =>
      saveWishlist([
        ...wishlistRef.current,
        { id: makeId("w"), name: "", amount: "", active: false },
      ]),
    updateName: (id, name) =>
      saveWishlist(
        wishlistRef.current.map((w) => (w.id === id ? { ...w, name } : w))
      ),
    updateAmount: (id, rawValue) => {
      const raw = sanitize(rawValue);
      saveWishlist(
        wishlistRef.current.map((w) => (w.id === id ? { ...w, amount: raw } : w))
      );
    },
    toggleActive: (id) =>
      saveWishlist(
        wishlistRef.current.map((w) =>
          w.id === id ? { ...w, active: !w.active } : w
        )
      ),
    remove: (id) =>
      saveWishlist(wishlistRef.current.filter((w) => w.id !== id)),
    flush: () => persist("wishlist", wishlistRef.current),
    sortBy: (mode) =>
      saveWishlist(
        sortItems(wishlistRef.current, mode, fx.rate || DEFAULT_FX)
      ),
    move: (id, dir) => {
      const arr = [...wishlistRef.current];
      const i = arr.findIndex((x) => x.id === id);
      if (i < 0) return;
      const j = dir === "up" ? i - 1 : i + 1;
      if (j < 0 || j >= arr.length) return;
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
      saveWishlist(arr);
    },
  };

  // --- 월(月) 관리 핸들러 ---
  // 월을 목록에 등록 (없을 때만). 오름차순 정렬 유지.
  const ensureMonthRegistered = (month) => {
    setMonthList((prev) => {
      if (prev.includes(month)) return prev;
      const next = [...prev, month].sort();
      persistGlobal("month-list", next);
      return next;
    });
  };

  // 현재 화면 데이터를 즉시 저장 (월 이동 전에 호출).
  const flushCurrentMonth = () => {
    persist("fixed", fixedRef.current);
    persist("loans", loansRef.current);
    persist("food", foodRef.current);
    persist("variable", variableRef.current);
    persist("monthly-income", incomeRef.current);
    persist("extra-incomes", extraIncomesRef.current);
    persist("unpaid-bills", unpaidRef.current);
    persist("wishlist", wishlistRef.current);
    persist("paid-status", paidRef.current);
  };

  // 다른 달로 이동. 현재 달을 저장하고, 대상 달 데이터를 로드.
  const switchMonth = async (month) => {
    flushCurrentMonth();
    setActiveMonth(month);
    activeMonthRef.current = month;
    persistGlobal("active-month", month);
    await loadMonthIntoState(month);
  };

  // 이전/다음 달로 한 칸 이동. 목록에 없는 달이면 (아직 안 만든 미래달) 이동 막음.
  const goPrevMonth = () => {
    const target = shiftMonth(activeMonthRef.current, -1);
    if (monthList.includes(target)) switchMonth(target);
  };
  const goNextMonth = () => {
    const target = shiftMonth(activeMonthRef.current, +1);
    if (monthList.includes(target)) switchMonth(target);
  };

  // "다음 달 만들기": 현재 달 데이터를 규칙대로 다음 달로 복사 후 이동.
  const createNextMonth = async () => {
    const src = activeMonthRef.current;
    const dest = shiftMonth(src, +1);

    // 규칙대로 데이터 변환
    // 고정지출·대출: 금액까지 그대로 (id는 새로 발급해 월 간 충돌 방지)
    const copyAsIs = (arr) =>
      arr.map((it) => ({ ...it, id: makeId("c") }));
    // 소모품&생활비: 항목만, active는 유지하되 지불완료는 어차피 새 paid라 리셋됨
    const copyFood = (arr) =>
      arr.map((it) => ({ ...it, id: makeId("d") }));
    // 비고정지출: 항목 이름 유지, 금액 0
    const copyVarZero = (arr) =>
      arr.map((it) => ({ ...it, id: makeId("v"), amount: "" }));
    // 위시리스트: 아직 안 산 것만 (지불완료 안 된 것). paid는 wish_<id> 기준.
    const carryWishlist = (arr) =>
      arr
        .filter((w) => !paidRef.current["wish_" + w.id])
        .map((w) => ({ ...w, id: makeId("w") }));
    // 미납요금: 미납 섹션에 있는 것 중 아직 완납 안 된 것만 이월
    const carryUnpaid = (arr) =>
      arr
        .filter((u) => !paidRef.current["unpaid_" + u.id])
        .map((u) => ({ ...u, id: makeId("u") }));

    const destFixed = copyAsIs(fixedRef.current);
    const destLoans = copyAsIs(loansRef.current);
    const destFood = copyFood(foodRef.current);
    const destVariable = copyVarZero(variableRef.current);
    const destUnpaid = carryUnpaid(unpaidRef.current);
    const destWishlist = carryWishlist(wishlistRef.current);
    // 추가수입: 넘기지 않음 (매달 다름) — 빈 배열
    const destExtra = [];
    // 월급 유지, 보유현금 그대로
    const destIncome = {
      salary: incomeRef.current.salary || "",
      cash: incomeRef.current.cash || "",
    };
    // 지불완료: 전부 리셋 (빈 객체)
    const destPaid = {};

    // 대상 월에 저장 (persistRaw로 직접 월 키 지정)
    await persistRaw(monthKey(dest, "fixed"), destFixed);
    await persistRaw(monthKey(dest, "loans"), destLoans);
    await persistRaw(monthKey(dest, "food"), destFood);
    await persistRaw(monthKey(dest, "variable"), destVariable);
    await persistRaw(monthKey(dest, "unpaid-bills"), destUnpaid);
    await persistRaw(monthKey(dest, "wishlist"), destWishlist);
    await persistRaw(monthKey(dest, "extra-incomes"), destExtra);
    await persistRaw(monthKey(dest, "monthly-income"), destIncome);
    await persistRaw(monthKey(dest, "paid-status"), destPaid);

    // 현재 달 저장 후 목록 등록 + 대상 달로 이동
    flushCurrentMonth();
    ensureMonthRegistered(dest);
    setShowNextMonth(false);
    setActiveMonth(dest);
    activeMonthRef.current = dest;
    persistGlobal("active-month", dest);
    // 상태를 방금 만든 대상 월 데이터로 세팅
    setFixed(destFixed);
    setLoans(destLoans);
    setFood(destFood);
    setVariable(destVariable);
    setUnpaid(destUnpaid);
    setWishlist(destWishlist);
    setExtraIncomes(destExtra);
    setIncome(destIncome);
    setPaid(destPaid);
  };

  // --- income handlers ---
  const saveIncome = (next) => {
    setIncome(next);
    persist("monthly-income", next);
  };
  const handleIncomeChange = (key) => (e) => {
    const val = sanitize(e.target.value);
    // 월급이 "받음" 상태에서 금액을 바꾸면, 보유 현금도 차액만큼 조정
    if (key === "salary" && paidRef.current["inc_salary"]) {
      const oldAmt = toInt(incomeRef.current.salary);
      const newAmt = toInt(val);
      const diff = newAmt - oldAmt;
      const nextCash = Math.max(0, toInt(incomeRef.current.cash) + diff);
      saveIncome({ ...income, salary: val, cash: String(nextCash) });
      return;
    }
    saveIncome({ ...income, [key]: val });
  };
  const flushIncome = () => persist("monthly-income", incomeRef.current);

  // 수입 항목(월급/추가수입)을 "받음" 체크하면 그 금액이 보유 현금에 더해지고,
  // 해제하면 다시 빠집니다. (payKey: inc_salary 또는 incx_<id>)
  // 주의: 보유 현금은 "받기 전" 잔액을 기준으로 입력해야 이중 계산이 안 됩니다.
  const incomeAmountForKey = (payKey) => {
    if (payKey === "inc_salary") return toInt(incomeRef.current.salary);
    if (payKey.startsWith("incx_")) {
      const id = payKey.slice(5);
      const item = extraIncomesRef.current.find((x) => x.id === id);
      return item ? toInt(item.amount) : 0;
    }
    return 0;
  };

  // 지출 항목(고정/대출/소모품/비고정/미납/위시)의 원화 금액을 payKey로 찾음.
  // 고정지출의 달러 항목은 환율로 환산한 값을 사용.
  const expenseAmountForKey = (payKey) => {
    const rate = fx.rate || DEFAULT_FX;
    const byId = (arr, prefix) => {
      const id = payKey.slice(prefix.length);
      return arr.find((x) => x.id === id);
    };
    if (payKey.startsWith("fixed_")) {
      const it = byId(fixedRef.current, "fixed_");
      return it ? itemKRW(it, rate) : 0;
    }
    if (payKey.startsWith("loan_")) {
      const it = byId(loansRef.current, "loan_");
      return it ? toInt(it.amount) : 0;
    }
    if (payKey.startsWith("food_")) {
      const it = byId(foodRef.current, "food_");
      return it ? toInt(it.amount) : 0;
    }
    if (payKey.startsWith("var_")) {
      const it = byId(variableRef.current, "var_");
      return it ? toInt(it.amount) : 0;
    }
    if (payKey.startsWith("unpaid_")) {
      const it = byId(unpaidRef.current, "unpaid_");
      return it ? toInt(it.amount) : 0;
    }
    if (payKey.startsWith("wish_")) {
      const it = byId(wishlistRef.current, "wish_");
      return it ? toInt(it.amount) : 0;
    }
    return 0;
  };

  const togglePaid = (payKey) => {
    const wasPaid = !!paidRef.current[payKey];
    const next = { ...paidRef.current, [payKey]: !wasPaid };
    setPaid(next);
    persist("paid-status", next);

    // 체크하는 순간 바로 내려가면 뭘 눌렀는지 놓치므로 0.55초 제자리에 둔다
    if (!wasPaid) {
      setPaidHold((h) => ({ ...h, [payKey]: true }));
      setTimeout(() => {
        setPaidHold((h) => {
          if (!h[payKey]) return h;
          const n = { ...h };
          delete n[payKey];
          return n;
        });
      }, 550);
    } else {
      setPaidHold((h) => {
        if (!h[payKey]) return h;
        const n = { ...h };
        delete n[payKey];
        return n;
      });
    }

    const isIncome = payKey === "inc_salary" || payKey.startsWith("incx_");
    if (isIncome) {
      // 수입: "받음" 체크 → 현금 +, 해제 → 현금 -
      const amt = incomeAmountForKey(payKey);
      if (amt !== 0) {
        const curCash = toInt(incomeRef.current.cash);
        const nextCash = wasPaid ? curCash - amt : curCash + amt;
        const nextIncome = { ...incomeRef.current, cash: String(nextCash) };
        setIncome(nextIncome);
        persist("monthly-income", nextIncome);
      }
    } else {
      // 지출: "지출 완료" 체크 → 현금 -, 해제 → 현금 +
      const amt = expenseAmountForKey(payKey);
      if (amt !== 0) {
        const curCash = toInt(incomeRef.current.cash);
        const nextCash = wasPaid ? curCash + amt : curCash - amt;
        const nextIncome = { ...incomeRef.current, cash: String(nextCash) };
        setIncome(nextIncome);
        persist("monthly-income", nextIncome);
      }
    }

    // 소모품: 지출 완료를 체크하면 "실제 결제 금액이 달랐나요?" 띠를 띄움.
    // 체크를 풀면 그 띠도 닫음.
    if (payKey.startsWith("food_")) {
      const id = payKey.slice(5);
      if (!wasPaid) {
        const it = foodRef.current.find((x) => x.id === id);
        stripSeq.current += 1;
        setPriceStrip({
          id,
          mode: "paid",
          prev: it ? it.amount : "",
          n: stripSeq.current,
        });
      } else {
        setPriceStrip((cur) => (cur && cur.id === id ? null : cur));
      }
    }
  };

  // "완료 항목 아래로" 켜기/끄기 — 모든 섹션에 함께 적용, 전역으로 저장
  const togglePaidBottom = () => {
    setPaidBottom((prev) => {
      const next = !prev;
      persistGlobal("paid-to-bottom", next);
      return next;
    });
  };

  // ---------------------------------------------------------------------------
  // 지출 완료된 항목의 금액을 고칠 때 보유 현금도 차액만큼 맞춘다.
  // (이게 없으면: 체크 → 금액 수정 → 체크 해제 시 새 금액만큼 돌려받아 현금이 어긋남)
  // ---------------------------------------------------------------------------
  const adjustCashBy = (delta) => {
    if (!delta) return;
    const nextCash = toInt(incomeRef.current.cash) + delta;
    const nextIncome = { ...incomeRef.current, cash: String(nextCash) };
    setIncome(nextIncome);
    persist("monthly-income", nextIncome);
  };
  // 원화 금액 수정 (고정지출 원화 / 소모품 / 대출 / 비고정지출 공통)
  const paidAwareUpdateAmount = (prefix, handlers, ref) => (id, rawValue) => {
    if (paidRef.current[prefix + "_" + id]) {
      const it = ref.current.find((x) => x.id === id);
      const oldAmt = it ? toInt(it.amount) : 0;
      const newAmt = toInt(sanitize(rawValue));
      // 지출이 늘면 현금은 그만큼 더 줄고, 줄면 그만큼 돌아온다
      adjustCashBy(oldAmt - newAmt);
    }
    handlers.updateAmount(id, rawValue);
  };
  const fixedUpdateAmountPaid = paidAwareUpdateAmount("fixed", fixedH, fixedRef);
  const foodUpdateAmountPaid = paidAwareUpdateAmount("food", foodH, foodRef);
  const loanUpdateAmountPaid = paidAwareUpdateAmount("loan", loanH, loansRef);
  const varUpdateAmountPaid = paidAwareUpdateAmount("var", varH, variableRef);
  // 고정지출 달러 금액 수정도 같은 원리 (환산 원화 기준)
  const fixedUpdateUsdPaid = (id, rawValue) => {
    if (paidRef.current["fixed_" + id]) {
      const it = fixedRef.current.find((x) => x.id === id);
      if (it) {
        const rate = fx.rate || DEFAULT_FX;
        const oldKRW = itemKRW(it, rate);
        const newKRW = itemKRW({ ...it, usd: sanitizeUsd(rawValue) }, rate);
        adjustCashBy(oldKRW - newKRW);
      }
    }
    fixedUpdateUsd(id, rawValue);
  };

  // ---------------------------------------------------------------------------
  // 금액 확인 띠 (소모품)
  //  - "paid"  : 지출 완료 체크 직후
  //  - "return": 구매 링크로 쇼핑몰에 다녀와서 앱으로 돌아왔을 때
  // ---------------------------------------------------------------------------
  const stripApply = (id, raw) => {
    foodUpdateAmountPaid(id, raw);
    setPriceStrip(null);
    // 바로 저장 (onBlur를 거치지 않으므로)
    setTimeout(() => persist("food", foodRef.current), 0);
  };
  const stripClose = () => setPriceStrip(null);

  // 링크를 여는 순간 "어느 항목을 보러 갔는지" 기억해 둔다
  const openFoodLink = (id) => {
    const it = foodRef.current.find((x) => x.id === id);
    pendingLinkRef.current = {
      id,
      prev: it ? it.amount : "",
      at: Date.now(),
    };
    setPriceStrip(null);
  };

  // 앱으로 돌아오면(화면이 다시 보이면) 그 항목에 "그대로인가요?" 띠를 띄움
  useEffect(() => {
    const onBack = () => {
      try {
        if (document.visibilityState && document.visibilityState !== "visible")
          return;
      } catch (e) {}
      const p = pendingLinkRef.current;
      if (!p) return;
      const dt = Date.now() - p.at;
      if (dt < 800) return; // 아직 떠나지도 않은 상태 — 다음 복귀를 기다림
      pendingLinkRef.current = null;
      if (dt > 30 * 60 * 1000) return; // 30분 넘게 지났으면 묻지 않음
      if (!foodRef.current.some((x) => x.id === p.id)) return;
      stripSeq.current += 1;
      setPriceStrip({ id: p.id, mode: "return", prev: p.prev, n: stripSeq.current });
    };
    document.addEventListener("visibilitychange", onBack);
    window.addEventListener("focus", onBack);
    window.addEventListener("pageshow", onBack);
    // 앱에서는 OS가 알려 주는 "앱이 다시 앞으로 왔다" 신호도 함께 듣는다
    let appStateHandle = null;
    if (IS_NATIVE) {
      CapApp.addListener("appStateChange", (s) => {
        if (s && s.isActive) onBack();
      })
        .then((h) => {
          appStateHandle = h;
        })
        .catch(() => {});
    }
    return () => {
      document.removeEventListener("visibilitychange", onBack);
      window.removeEventListener("focus", onBack);
      window.removeEventListener("pageshow", onBack);
      if (appStateHandle) appStateHandle.remove();
    };
  }, []);

  // --- totals ---
  const fxRate = fx.rate || DEFAULT_FX;
  const fixedTotal = fixed.reduce((s, i) => s + itemKRW(i, fxRate), 0);
  const loanTotal = loans.reduce((s, i) => s + toInt(i.amount), 0);
  const foodTotal = food.reduce(
    (s, i) => (i.active ? s + toInt(i.amount) : s),
    0
  );
  const variableTotal = variable.reduce((s, i) => s + toInt(i.amount), 0);
  const unpaidTotal = unpaid.reduce((s, u) => s + toInt(u.amount), 0);
  const wishTotal = wishlist.reduce(
    (s, w) => (w.active ? s + toInt(w.amount) : s),
    0
  );

  const unpaidOutstanding = unpaid.reduce(
    (s, u) => (paid["unpaid_" + u.id] ? s : s + toInt(u.amount)),
    0
  );
  const unpaidOutstandingCount = unpaid.filter(
    (u) => !paid["unpaid_" + u.id] && toInt(u.amount) > 0
  ).length;
  const unpaidSettledCount = unpaid.filter(
    (u) => paid["unpaid_" + u.id]
  ).length;

  const grandTotal =
    fixedTotal + loanTotal + foodTotal + variableTotal + unpaidTotal + wishTotal;

  // --- paid / remaining breakdown ---
  let paidTotal = 0;
  fixed.forEach((i) => {
    if (paid["fixed_" + i.id]) paidTotal += itemKRW(i, fxRate);
  });
  loans.forEach((i) => {
    if (paid["loan_" + i.id]) paidTotal += toInt(i.amount);
  });
  food.forEach((i) => {
    if (i.active && paid["food_" + i.id]) paidTotal += toInt(i.amount);
  });
  variable.forEach((i) => {
    if (paid["var_" + i.id]) paidTotal += toInt(i.amount);
  });
  unpaid.forEach((u) => {
    if (paid["unpaid_" + u.id]) paidTotal += toInt(u.amount);
  });
  wishlist.forEach((w) => {
    if (w.active && paid["wish_" + w.id]) paidTotal += toInt(w.amount);
  });
  const remainingTotal = grandTotal - paidTotal;

  const salaryNum = toInt(income.salary);
  const extraIncomeTotal = extraIncomes.reduce(
    (s, x) => s + toInt(x.amount),
    0
  );
  const totalIncome = salaryNum + extraIncomeTotal;
  const balance = totalIncome - grandTotal;

  const receivedIncome =
    (paid["inc_salary"] ? salaryNum : 0) +
    extraIncomes.reduce(
      (s, x) => (paid["incx_" + x.id] ? s + toInt(x.amount) : s),
      0
    );
  const pendingIncome = totalIncome - receivedIncome;
  const cashNum = toInt(income.cash);
  const projectedCash = cashNum + pendingIncome - remainingTotal;

  // breakdown data for the donut
  const breakdown = [
    { label: "고정지출", value: fixedTotal, color: "#3b6e6e" },
    { label: "소모품 & 생활비", value: foodTotal, color: "#7a6a3f" },
    { label: "대출이자", value: loanTotal, color: "#a05a3a" },
    { label: "비고정지출", value: variableTotal, color: "#b04848" },
    { label: "미납요금", value: unpaidTotal, color: "#c0392b" },
    { label: "위시리스트", value: wishTotal, color: "#6d5a8a" },
  ];

  // 온보딩에서 "시작하기"를 누르면 입력값을 실제 state로 커밋.
  const finishOnboarding = ({ salary, cash, fixedName, fixedAmount }) => {
    if (salary || cash) {
      const nextIncome = {
        ...incomeRef.current,
        salary: salary || incomeRef.current.salary,
        cash: cash || incomeRef.current.cash,
      };
      setIncome(nextIncome);
      persist("monthly-income", nextIncome);
    }
    if (fixedName || fixedAmount) {
      const nextFixed = [
        ...fixedRef.current,
        {
          id: makeId("f"),
          name: fixedName || "고정지출",
          amount: fixedAmount || "",
        },
      ];
      setFixed(nextFixed);
      persist("fixed", nextFixed);
    }
    setShowOnboarding(false);
    persistGlobal("onboarding-done", true);
    ensureMonthRegistered(activeMonthRef.current);
  };

  const skipOnboarding = () => {
    setShowOnboarding(false);
    persistGlobal("onboarding-done", true);
    ensureMonthRegistered(activeMonthRef.current);
  };

  if (!loaded) {
    return (
      <div
        style={{
          maxWidth: 480,
          margin: "0 auto",
          padding:
            "calc(60px + env(safe-area-inset-top)) 18px calc(60px + env(safe-area-inset-bottom))",
          fontFamily:
            "'Pretendard', -apple-system, BlinkMacSystemFont, 'Apple SD Gothic Neo', sans-serif",
          background: "#fafaf8",
          minHeight: "100vh",
          textAlign: "center",
          color: "#999",
          fontSize: 13,
        }}
      >
        저장된 데이터 불러오는 중...
      </div>
    );
  }

  if (showOnboarding) {
    return <Onboarding onFinish={finishOnboarding} onSkip={skipOnboarding} />;
  }

  if (showNextMonth) {
    const dest = shiftMonth(activeMonth, +1);
    const carryUnpaidCount = unpaid.filter(
      (u) => !paid["unpaid_" + u.id]
    ).length;
    const carryWishCount = wishlist.filter(
      (w) => !paid["wish_" + w.id]
    ).length;
    const Row = ({ label, badge, tone }) => {
      const tones = {
        green: { bg: "#eef7ef", bd: "#a8d5ae", tx: "#2d7d46" },
        blue: { bg: "#eaf1fb", bd: "#a9cbe3", tx: "#1a5e8a" },
        gray: { bg: "#f3f3f1", bd: "#e0e0da", tx: "#888" },
        amber: { bg: "#fdf3e3", bd: "#e8c98a", tx: "#8a6a1a" },
      };
      const t = tones[tone];
      return (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "10px 12px",
            border: "1px solid " + t.bd,
            background: tone === "gray" ? "#fff" : t.bg,
            borderRadius: 9,
            gap: 8,
          }}
        >
          <span style={{ fontSize: 13.5, color: "#333" }}>{label}</span>
          <span
            style={{
              fontSize: 11.5,
              fontWeight: 600,
              color: t.tx,
              background: "#fff",
              border: "1px solid " + t.bd,
              borderRadius: 20,
              padding: "3px 9px",
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            {badge}
          </span>
        </div>
      );
    };
    return (
      <div
        style={{
          maxWidth: 480,
          margin: "0 auto",
          padding:
            "calc(24px + env(safe-area-inset-top)) calc(18px + env(safe-area-inset-right)) calc(40px + env(safe-area-inset-bottom)) calc(18px + env(safe-area-inset-left))",
          fontFamily:
            "'Pretendard', -apple-system, BlinkMacSystemFont, 'Apple SD Gothic Neo', sans-serif",
          background: "#fafaf8",
          minHeight: "100vh",
        }}
      >
        <div
          style={{
            background: "#fff",
            border: "1px solid #e5e5e0",
            borderRadius: 14,
            padding: "18px 18px",
          }}
        >
          <div style={{ fontSize: 18, fontWeight: 800, color: "#1a1a1a" }}>
            {monthLabel(dest)} 가계부 만들기
          </div>
          <p
            style={{
              fontSize: 12.5,
              color: "#888",
              margin: "4px 0 16px",
              lineHeight: 1.6,
            }}
          >
            {monthLabel(activeMonth)} 내용을 이렇게 가져올게요
          </p>

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <Row label="고정지출 · 대출이자" badge="금액까지 그대로" tone="green" />
            <Row label="소모품 & 생활비" badge="금액·링크까지 그대로" tone="green" />
            <Row label="비고정지출" badge="항목 유지, 0원부터" tone="blue" />
            <Row
              label={`미납요금 ${carryUnpaidCount > 0 ? "(" + carryUnpaidCount + "건)" : ""}`}
              badge={carryUnpaidCount > 0 ? "다음 달로 이월" : "없음"}
              tone={carryUnpaidCount > 0 ? "amber" : "gray"}
            />
            <Row
              label={`위시리스트 ${carryWishCount > 0 ? "(" + carryWishCount + "건)" : ""}`}
              badge="안 산 것만"
              tone="blue"
            />
            <Row label="월급 · 보유현금" badge="그대로 유지" tone="green" />
            <Row label="지불완료 체크" badge="새 달이라 초기화" tone="gray" />
          </div>

          <button
            onClick={createNextMonth}
            style={{
              width: "100%",
              marginTop: 18,
              padding: 14,
              fontSize: 14,
              fontWeight: 700,
              color: "#fff",
              background: "#1a1a1a",
              border: "none",
              borderRadius: 11,
              cursor: "pointer",
            }}
          >
            {monthLabel(dest)} 시작하기
          </button>
          <button
            onClick={() => setShowNextMonth(false)}
            style={{
              width: "100%",
              marginTop: 8,
              padding: 11,
              fontSize: 12.5,
              color: "#999",
              background: "none",
              border: "none",
              cursor: "pointer",
            }}
          >
            취소
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      style={{
        maxWidth: 480,
        margin: "0 auto",
        padding:
          "calc(24px + env(safe-area-inset-top)) calc(18px + env(safe-area-inset-right)) calc(60px + env(safe-area-inset-bottom)) calc(18px + env(safe-area-inset-left))",
        fontFamily:
          "'Pretendard', -apple-system, BlinkMacSystemFont, 'Apple SD Gothic Neo', sans-serif",
        background: "#fafaf8",
        minHeight: "100vh",
      }}
    >
      <div style={{ marginBottom: 20 }}>
        <p
          style={{
            fontSize: 11,
            letterSpacing: "0.12em",
            color: "#9a9a8f",
            margin: "0 0 8px",
            fontWeight: 600,
          }}
        >
          MONTHLY BUDGET
        </p>
        {/* 월 이동 바 */}
        {(() => {
          const prevMonth = shiftMonth(activeMonth, -1);
          const nextMonth = shiftMonth(activeMonth, +1);
          const hasPrev = monthList.includes(prevMonth);
          const hasNext = monthList.includes(nextMonth);
          return (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                background: "#fff",
                border: "1px solid #e5e5e0",
                borderRadius: 12,
                padding: "8px 10px",
              }}
            >
              <button
                onClick={goPrevMonth}
                disabled={!hasPrev}
                aria-label="이전 달"
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: 9,
                  border: "1px solid " + (hasPrev ? "#d8d8d2" : "#eee"),
                  background: hasPrev ? "#fafaf8" : "#f7f7f5",
                  color: hasPrev ? "#444" : "#ccc",
                  fontSize: 18,
                  cursor: hasPrev ? "pointer" : "default",
                  lineHeight: 1,
                  flexShrink: 0,
                }}
              >
                ‹
              </button>
              <div style={{ textAlign: "center", flex: 1, minWidth: 0 }}>
                <div
                  style={{
                    fontSize: 18,
                    fontWeight: 800,
                    color: "#1a1a1a",
                    lineHeight: 1.2,
                  }}
                >
                  {monthLabel(activeMonth)}
                </div>
                <div style={{ fontSize: 10.5, color: "#aaa", marginTop: 1 }}>
                  가계부
                </div>
              </div>
              {hasNext ? (
                <button
                  onClick={goNextMonth}
                  aria-label="다음 달"
                  style={{
                    width: 38,
                    height: 38,
                    borderRadius: 9,
                    border: "1px solid #d8d8d2",
                    background: "#fafaf8",
                    color: "#444",
                    fontSize: 18,
                    cursor: "pointer",
                    lineHeight: 1,
                    flexShrink: 0,
                  }}
                >
                  ›
                </button>
              ) : (
                <button
                  onClick={() => setShowNextMonth(true)}
                  aria-label="다음 달 만들기"
                  title="다음 달 만들기"
                  style={{
                    height: 38,
                    padding: "0 12px",
                    borderRadius: 9,
                    border: "1px solid #1a1a1a",
                    background: "#1a1a1a",
                    color: "#fff",
                    fontSize: 12.5,
                    fontWeight: 600,
                    cursor: "pointer",
                    lineHeight: 1,
                    flexShrink: 0,
                    whiteSpace: "nowrap",
                  }}
                >
                  다음 달 +
                </button>
              )}
            </div>
          );
        })()}
      </div>

      {/* Income section */}
      <div
        style={{
          marginBottom: 18,
          background: "#fff",
          border: "1px solid #e5e5e0",
          borderRadius: 12,
          padding: "14px 16px",
        }}
      >
        <h2
          style={{
            fontSize: 13,
            fontWeight: 700,
            color: "#555",
            margin: "0 0 4px",
          }}
        >
          이번 달 수입
        </h2>
        <p style={{ fontSize: 11, color: "#999", margin: "0 0 10px" }}>
          왼쪽 ○를 탭하면 "받음" 표시 · 받은 수입만 보유 현금 계산에서
          제외돼요
        </p>

        {/* 월급 (단일 행) */}
        {(() => {
          const got = !!paid["inc_salary"];
          return (
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "6px 2px",
                gap: 8,
              }}
            >
              <div
                onClick={() => togglePaid("inc_salary")}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  cursor: "pointer",
                  flex: 1,
                  minWidth: 0,
                }}
              >
                <span
                  style={{
                    width: 18,
                    height: 18,
                    borderRadius: "50%",
                    border: got ? "1.5px solid #2d7d46" : "1.5px solid #ccc",
                    background: got ? "#2d7d46" : "#fff",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  {got && (
                    <svg
                      width="11"
                      height="11"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="#fff"
                      strokeWidth="3.5"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <polyline points="20 6 9 17 4 12" />
                    </svg>
                  )}
                </span>
                <span style={{ fontSize: 13.5, color: "#444" }}>
                  월급 (실수령액)
                </span>
                {got && (
                  <span
                    style={{
                      flexShrink: 0,
                      fontSize: 10.5,
                      fontWeight: 700,
                      color: "#2d7d46",
                      background: "#dff0e2",
                      border: "1px solid #a8d5ae",
                      borderRadius: 20,
                      padding: "2px 7px",
                      lineHeight: 1,
                    }}
                  >
                    받음
                  </span>
                )}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                <input
                  type="text"
                  inputMode="numeric"
                  placeholder="0"
                  value={withCommas(income.salary)}
                  onChange={handleIncomeChange("salary")}
                  onBlur={flushIncome}
                  style={{
                    width: 105,
                    textAlign: "right",
                    fontSize: 13.5,
                    fontWeight: 500,
                    border: "1px solid #ddd",
                    background: "#fff",
                    borderRadius: 6,
                    padding: "5px 8px",
                    outline: "none",
                    color: got ? "#2d7d46" : "#222",
                  }}
                />
                <span style={{ fontSize: 13, color: "#888" }}>원</span>
              </div>
            </div>
          );
        })()}

        {/* 추가수입 (수입원별 자유 목록) */}
        <div style={{ marginTop: 2 }}>
          <div
            style={{
              fontSize: 11.5,
              color: "#2d6a4f",
              fontWeight: 600,
              margin: "8px 2px 2px",
            }}
          >
            + 추가수입 (수입원별로 입력)
          </div>
          {extraIncomes.length === 0 ? (
            <p style={{ fontSize: 12, color: "#aaa", margin: "4px 2px 6px" }}>
              추가수입이 있으면 아래 버튼으로 항목을 추가하세요
            </p>
          ) : (
            extraIncomes.map((x) => {
              const got = !!paid["incx_" + x.id];
              return (
                <div
                  key={x.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "6px 2px",
                  }}
                >
                  <span
                    onClick={() => togglePaid("incx_" + x.id)}
                    title={got ? "받음" : "받음 체크"}
                    style={{
                      width: 18,
                      height: 18,
                      borderRadius: "50%",
                      border: got ? "1.5px solid #2d7d46" : "1.5px solid #ccc",
                      background: got ? "#2d7d46" : "#fff",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                      cursor: "pointer",
                    }}
                  >
                    {got && (
                      <svg
                        width="11"
                        height="11"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="#fff"
                        strokeWidth="3.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    )}
                  </span>
                  <input
                    type="text"
                    placeholder="수입원 (예: 부업, 용돈, 환급)"
                    value={x.name}
                    onChange={(e) => extraIncH.updateName(x.id, e.target.value)}
                    onBlur={extraIncH.flush}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 13,
                      border: "1px solid #bfe3cf",
                      background: "#f3fbf6",
                      borderRadius: 6,
                      padding: "6px 8px",
                      outline: "none",
                      color: got ? "#2d7d46" : "#2d6a4f",
                    }}
                  />
                  {got && (
                    <span
                      style={{
                        flexShrink: 0,
                        fontSize: 10.5,
                        fontWeight: 700,
                        color: "#2d7d46",
                        background: "#dff0e2",
                        border: "1px solid #a8d5ae",
                        borderRadius: 20,
                        padding: "3px 8px",
                        lineHeight: 1,
                      }}
                    >
                      받음
                    </span>
                  )}
                  <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="0"
                      value={withCommas(x.amount)}
                      onChange={(e) =>
                        extraIncUpdateAmount(x.id, e.target.value)
                      }
                      onBlur={extraIncH.flush}
                      style={{
                        width: 92,
                        textAlign: "right",
                        fontSize: 13,
                        fontWeight: 600,
                        border: "1px solid #bfe3cf",
                        background: "#f3fbf6",
                        borderRadius: 6,
                        padding: "6px 7px",
                        outline: "none",
                        color: got ? "#2d7d46" : "#2d6a4f",
                      }}
                    />
                    <span style={{ fontSize: 12, color: "#888" }}>원</span>
                  </div>
                  <button
                    onClick={() => extraIncRemove(x.id)}
                    aria-label="삭제"
                    style={{
                      width: 26,
                      height: 26,
                      flexShrink: 0,
                      border: "none",
                      background: "#f3f3f1",
                      borderRadius: 6,
                      color: "#999",
                      fontSize: 15,
                      lineHeight: 1,
                      cursor: "pointer",
                    }}
                  >
                    ×
                  </button>
                </div>
              );
            })
          )}
          <button
            onClick={extraIncH.add}
            style={{
              marginTop: 6,
              width: "100%",
              padding: "8px 12px",
              fontSize: 12.5,
              fontWeight: 600,
              color: "#2d6a4f",
              background: "#fff",
              border: "1.5px dashed #a8d5ae",
              borderRadius: 8,
              cursor: "pointer",
            }}
          >
            + 추가수입 항목 추가
          </button>
        </div>

        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            marginTop: 10,
            paddingTop: 10,
            borderTop: "1px solid #eee",
          }}
        >
          <span style={{ fontSize: 13, fontWeight: 700, color: "#222" }}>
            총 수입
          </span>
          <span style={{ fontSize: 14, fontWeight: 800, color: "#2d6a4f" }}>
            {won(totalIncome)}
          </span>
        </div>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            fontSize: 11.5,
            color: "#888",
            marginTop: 4,
          }}
        >
          <span>받음 {won(receivedIncome)}</span>
          <span>받을 예정 {won(pendingIncome)}</span>
        </div>

        {/* cash on hand */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            marginTop: 12,
            paddingTop: 12,
            borderTop: "1px dashed #ddd",
            gap: 8,
          }}
        >
          <span style={{ fontSize: 13.5, fontWeight: 700, color: "#1a5e8a" }}>
            💰 현재 보유 현금
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
            <input
              type="text"
              inputMode="numeric"
              placeholder="0"
              value={withCommas(income.cash)}
              onChange={handleIncomeChange("cash")}
              onBlur={flushIncome}
              style={{
                width: 110,
                textAlign: "right",
                fontSize: 13.5,
                fontWeight: 700,
                border: "1px solid #a9cbe3",
                background: "#f2f8fc",
                borderRadius: 6,
                padding: "5px 8px",
                outline: "none",
                color: "#1a5e8a",
              }}
            />
            <span style={{ fontSize: 13, color: "#888" }}>원</span>
          </div>
        </div>
        <p style={{ fontSize: 11, color: "#999", margin: "4px 0 0" }}>
          통장·현금 등 지금 실제로 갖고 있는 총액을 입력하세요
        </p>
      </div>

      {/* Grand total card */}
      <div
        style={{
          background: "#1a1a1a",
          color: "#fff",
          borderRadius: 14,
          padding: "18px 20px",
          marginBottom: 26,
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            marginBottom: 14,
          }}
        >
          <div>
            <div style={{ fontSize: 11, color: "#999", marginBottom: 4 }}>
              총 수입
            </div>
            <div style={{ fontSize: 16, fontWeight: 700, color: "#7fd9a3" }}>
              {won(totalIncome)}
            </div>
          </div>
          <div style={{ textAlign: "right" }}>
            <div style={{ fontSize: 11, color: "#999", marginBottom: 4 }}>
              총 지출 (예상)
            </div>
            <div style={{ fontSize: 16, fontWeight: 700, color: "#f0a0a0" }}>
              {won(grandTotal)}
            </div>
          </div>
        </div>
        <div style={{ paddingTop: 12, borderTop: "1px solid #3a3a3a" }}>
          <div style={{ fontSize: 12, color: "#bbb", marginBottom: 4 }}>
            이번 달 예상 잔액
          </div>
          <div
            style={{
              fontSize: 28,
              fontWeight: 800,
              color: balance >= 0 ? "#7fd9a3" : "#f0a0a0",
            }}
          >
            {balance >= 0 ? "+" : ""}
            {won(balance)}
          </div>
        </div>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            marginTop: 14,
            paddingTop: 12,
            borderTop: "1px solid #3a3a3a",
          }}
        >
          <div>
            <div style={{ fontSize: 11, color: "#999", marginBottom: 3 }}>
              아직 안 낸 돈 (남은 지출)
            </div>
            <div style={{ fontSize: 18, fontWeight: 800, color: "#ffcf8b" }}>
              {won(remainingTotal)}
            </div>
          </div>
          <div style={{ textAlign: "right" }}>
            <div style={{ fontSize: 11, color: "#999", marginBottom: 3 }}>
              지불 완료
            </div>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#7fd9a3" }}>
              {won(paidTotal)}
            </div>
          </div>
        </div>

        {/* real cash flow forecast */}
        <div style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid #3a3a3a" }}>
          <div style={{ fontSize: 12, color: "#bbb", marginBottom: 6 }}>
            💰 월말 예상 현금
          </div>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              fontSize: 11.5,
              color: "#999",
              marginBottom: 8,
              flexWrap: "wrap",
              gap: 2,
            }}
          >
            <span>
              보유 <b style={{ color: "#9ec9e8" }}>{won(cashNum)}</b>
            </span>
            <span>
              + 받을 수입 <b style={{ color: "#7fd9a3" }}>{won(pendingIncome)}</b>
            </span>
            <span>
              − 남은 지출 <b style={{ color: "#ffcf8b" }}>{won(remainingTotal)}</b>
            </span>
          </div>
          <div
            style={{
              fontSize: 26,
              fontWeight: 800,
              color: projectedCash >= 0 ? "#7fd9a3" : "#f0a0a0",
            }}
          >
            {projectedCash >= 0 ? "= +" : "= "}
            {won(projectedCash)}
          </div>
          {cashNum === 0 && (
            <div style={{ fontSize: 11, color: "#888", marginTop: 4 }}>
              위 수입 카드에서 "현재 보유 현금"을 입력하면 정확해져요
            </div>
          )}
        </div>
      </div>

      {/* ===== Editable expense sections ===== */}
      <EditableSection
        title="고정지출"
        color="#3b6e6e"
        items={fixed}
        paid={paid}
        onTogglePaid={togglePaid}
        payPrefix="fixed"
        onAdd={fixedH.add}
        onUpdateName={fixedH.updateName}
        onUpdateAmount={fixedUpdateAmountPaid}
        onRemove={fixedH.remove}
        onFlush={fixedH.flush}
        namePlaceholder="항목명 (예: 월세, 통신비)"
        emptyText="아직 등록된 고정지출이 없어요. 아래 버튼으로 추가해보세요"
        addLabel="+ 고정지출 추가"
        onSort={(m) => fixedH.sortBy(m)}
        onMove={(id, d) => fixedH.move(id, d)}
        reorder={!!reorder.fixed}
        onToggleReorder={() => toggleReorder("fixed")}
        paidBottom={paidBottom}
        onTogglePaidBottom={togglePaidBottom}
        paidHold={paidHold}
        allowCurrency
        fx={fx}
        fxRate={fxRate}
        fxLoading={fxLoading}
        onRefreshFx={fetchFx}
        onToggleCurrency={fixedToggleCurrency}
        onUpdateUsd={fixedUpdateUsdPaid}
      />

      <EditableSection
        title="소모품 & 생활비"
        color="#7a6a3f"
        items={food}
        paid={paid}
        onTogglePaid={togglePaid}
        payPrefix="food"
        onAdd={foodH.add}
        onUpdateName={foodH.updateName}
        onUpdateAmount={foodUpdateAmountPaid}
        onRemove={foodH.remove}
        onFlush={foodH.flush}
        hasActive
        onToggleActive={foodH.toggleActive}
        namePlaceholder="항목명 (예: 닭가슴살, 비타민)"
        emptyText="등록된 항목이 없어요. 이번 달 살 것들을 추가해보세요"
        addLabel="+ 항목 추가"
        onSort={(m) => foodH.sortBy(m)}
        onMove={(id, d) => foodH.move(id, d)}
        reorder={!!reorder.food}
        onToggleReorder={() => toggleReorder("food")}
        paidBottom={paidBottom}
        onTogglePaidBottom={togglePaidBottom}
        paidHold={paidHold}
        allowLink
        onUpdateLink={foodH.updateLink}
        onOpenLink={openFoodLink}
        priceStrip={priceStrip}
        onStripApply={stripApply}
        onStripClose={stripClose}
      />

      <EditableSection
        title="대출이자"
        color="#a05a3a"
        items={loans}
        paid={paid}
        onTogglePaid={togglePaid}
        payPrefix="loan"
        onAdd={loanH.add}
        onUpdateName={loanH.updateName}
        onUpdateAmount={loanUpdateAmountPaid}
        onRemove={loanH.remove}
        onFlush={loanH.flush}
        namePlaceholder="항목명 (예: 전세대출 이자)"
        emptyText="등록된 대출이 없어요. 매달 나가는 이자가 있다면 추가하세요"
        addLabel="+ 대출 추가"
        onSort={(m) => loanH.sortBy(m)}
        onMove={(id, d) => loanH.move(id, d)}
        reorder={!!reorder.loans}
        onToggleReorder={() => toggleReorder("loans")}
        paidBottom={paidBottom}
        onTogglePaidBottom={togglePaidBottom}
        paidHold={paidHold}
      />

      <EditableSection
        title="비고정지출"
        color="#b04848"
        items={variable}
        paid={paid}
        onTogglePaid={togglePaid}
        payPrefix="var"
        onAdd={varH.add}
        onUpdateName={varH.updateName}
        onUpdateAmount={varUpdateAmountPaid}
        onRemove={varH.remove}
        onFlush={varH.flush}
        namePlaceholder="항목명 (예: 네이버 후불, 카드값)"
        emptyText="이번 달 그때그때 나간 지출을 추가해보세요"
        addLabel="+ 비고정지출 추가"
        onSort={(m) => varH.sortBy(m)}
        onMove={(id, d) => varH.move(id, d)}
        reorder={!!reorder.variable}
        onToggleReorder={() => toggleReorder("variable")}
        paidBottom={paidBottom}
        onTogglePaidBottom={togglePaidBottom}
        paidHold={paidHold}
      />

      {/* ===== Unpaid bills ===== */}
      <div style={{ marginBottom: 28 }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "baseline",
            marginBottom: 10,
            borderBottom: "2px solid #c0392b",
            paddingBottom: 6,
          }}
        >
          <h2
            style={{
              fontSize: 15,
              fontWeight: 700,
              color: "#2b2b2b",
              margin: 0,
              letterSpacing: "0.02em",
            }}
          >
            미납요금
          </h2>
          <span style={{ fontSize: 14, fontWeight: 700, color: "#c0392b" }}>
            {won(unpaidTotal)}
          </span>
        </div>

        {unpaidOutstanding > 0 ? (
          <div
            style={{
              background: "#fdecec",
              border: "1px solid #e7a3a3",
              borderRadius: 10,
              padding: "10px 14px",
              marginBottom: 12,
            }}
          >
            <div style={{ fontSize: 12, color: "#c0392b", fontWeight: 600, marginBottom: 2 }}>
              ⚠️ 아직 남은 미납
            </div>
            <div style={{ fontSize: 20, fontWeight: 800, color: "#c0392b" }}>
              {won(unpaidOutstanding)}
            </div>
            <div style={{ fontSize: 11, color: "#a05050", marginTop: 2 }}>
              {unpaidOutstandingCount}건 남음
              {unpaidSettledCount > 0
                ? ` · ${unpaidSettledCount}건은 완납했어요 👏`
                : " · 빨리 처리할수록 좋아요"}
            </div>
          </div>
        ) : unpaidTotal > 0 ? (
          <div
            style={{
              background: "#eef7ef",
              border: "1px solid #a8d5ae",
              borderRadius: 10,
              padding: "10px 14px",
              marginBottom: 12,
            }}
          >
            <div style={{ fontSize: 12, color: "#2d7d46", fontWeight: 600, marginBottom: 2 }}>
              🎉 모두 완납했어요!
            </div>
            <div style={{ fontSize: 20, fontWeight: 800, color: "#2d7d46" }}>
              {won(unpaidTotal)} 완납
            </div>
            <div style={{ fontSize: 11, color: "#4a8a5c", marginTop: 2 }}>
              {unpaidSettledCount}건 전부 처리 완료
            </div>
          </div>
        ) : null}

        <SortBar
          color="#c0392b"
          count={unpaid.length}
          onSort={(m) => unpaidH.sortBy(m)}
          reorder={!!reorder.unpaid}
          onToggleReorder={() => toggleReorder("unpaid")}
          paidBottom={paidBottom}
          onTogglePaidBottom={togglePaidBottom}
        />

        {unpaid.length === 0 ? (
          <p style={{ fontSize: 12.5, color: "#999", margin: "4px 0 12px", textAlign: "center" }}>
            미납된 요금이 없어요 👍
          </p>
        ) : (
          <div ref={unpaidFlipRef}>
            {viewUnpaid.map((u, uIdx) => {
              const isPaid = !!paid["unpaid_" + u.id];
              return (
                <div
                  key={u.id}
                  data-flip-id={u.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "7px 2px",
                    borderBottom: "1px solid #eee",
                    background: isPaid ? "#f5f8f5" : "transparent",
                  }}
                >
                  <span
                    onClick={() => togglePaid("unpaid_" + u.id)}
                    title={isPaid ? "완납됨" : "완납 체크"}
                    style={{
                      width: 20,
                      height: 20,
                      borderRadius: "50%",
                      border: isPaid ? "1.5px solid #3b6e6e" : "1.5px solid #ccc",
                      background: isPaid ? "#3b6e6e" : "#fff",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                      cursor: "pointer",
                    }}
                  >
                    {isPaid && (
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    )}
                  </span>
                  <input
                    type="text"
                    placeholder="항목명 (예: 관리비 연체분)"
                    value={u.name}
                    onChange={(e) => unpaidH.updateName(u.id, e.target.value)}
                    onBlur={unpaidH.flush}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 13,
                      border: "1px solid #ddd",
                      borderRadius: 6,
                      padding: "6px 8px",
                      outline: "none",
                      color: isPaid ? "#9aa79a" : "#222",
                      textDecoration: isPaid ? "line-through" : "none",
                    }}
                  />
                  <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="0"
                      value={withCommas(u.amount)}
                      onChange={(e) => unpaidH.updateAmount(u.id, e.target.value)}
                      onBlur={unpaidH.flush}
                      style={{
                        width: 88,
                        textAlign: "right",
                        fontSize: 13,
                        fontWeight: 500,
                        border: "1px solid #ddd",
                        borderRadius: 6,
                        padding: "6px 7px",
                        outline: "none",
                        color: isPaid ? "#9aa79a" : "#c0392b",
                      }}
                    />
                    <span style={{ fontSize: 12, color: "#888" }}>원</span>
                  </div>
                  {reorder.unpaid && (
                    <ReorderArrows
                      color="#c0392b"
                      onUp={() => unpaidH.move(u.id, "up")}
                      onDown={() => unpaidH.move(u.id, "down")}
                      isFirst={uIdx === 0}
                      isLast={uIdx === unpaid.length - 1}
                    />
                  )}
                  {!reorder.unpaid && (
                  <button
                    onClick={() => unpaidH.remove(u.id)}
                    aria-label="삭제"
                    style={{
                      width: 26,
                      height: 26,
                      flexShrink: 0,
                      border: "none",
                      background: "#f3f3f1",
                      borderRadius: 6,
                      color: "#999",
                      fontSize: 15,
                      lineHeight: 1,
                      cursor: "pointer",
                    }}
                  >
                    ×
                  </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <button
          onClick={unpaidH.add}
          style={{
            marginTop: 12,
            width: "100%",
            padding: "10px 12px",
            fontSize: 13,
            fontWeight: 600,
            color: "#c0392b",
            background: "#fff",
            border: "1.5px dashed #e7a3a3",
            borderRadius: 8,
            cursor: "pointer",
          }}
        >
          + 미납요금 추가
        </button>
      </div>

      {/* ===== Wishlist ===== */}
      <div style={{ marginBottom: 28 }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "baseline",
            marginBottom: 10,
            borderBottom: "2px solid #6d5a8a",
            paddingBottom: 6,
          }}
        >
          <h2
            style={{
              fontSize: 15,
              fontWeight: 700,
              color: "#2b2b2b",
              margin: 0,
              letterSpacing: "0.02em",
            }}
          >
            위시리스트
          </h2>
          <span style={{ fontSize: 14, fontWeight: 700, color: "#6d5a8a" }}>
            {won(wishTotal)}
          </span>
        </div>
        <p style={{ fontSize: 11.5, color: "#999", margin: "0 0 8px", lineHeight: 1.5 }}>
          사고 싶은 것을 적어두세요 · 오른쪽 ●을 켠 항목만 이번 달 지출에 반영 ·
          왼쪽 ○ = 결제완료
        </p>

        <SortBar
          color="#6d5a8a"
          count={wishlist.length}
          onSort={(m) => wishH.sortBy(m)}
          reorder={!!reorder.wish}
          onToggleReorder={() => toggleReorder("wish")}
          paidBottom={paidBottom}
          onTogglePaidBottom={togglePaidBottom}
        />

        {wishlist.length === 0 ? (
          <p style={{ fontSize: 12.5, color: "#999", margin: "4px 0 12px", textAlign: "center" }}>
            아직 담아둔 게 없어요. 아래 버튼으로 추가해보세요 ✨
          </p>
        ) : (
          <div ref={wishFlipRef}>
            {viewWish.map((w, wIdx) => {
              const isActive = !!w.active;
              const isPaid = !!paid["wish_" + w.id];
              const showPaid = isPaid && isActive;
              return (
                <div
                  key={w.id}
                  data-flip-id={w.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "7px 2px",
                    borderBottom: "1px solid #eee",
                    opacity: isActive ? 1 : 0.5,
                    background: showPaid ? "#f5f8f5" : "transparent",
                  }}
                >
                  <span
                    onClick={() => isActive && togglePaid("wish_" + w.id)}
                    title={isPaid ? "결제완료" : "결제완료 체크"}
                    style={{
                      width: 20,
                      height: 20,
                      borderRadius: "50%",
                      border: showPaid ? "1.5px solid #6d5a8a" : "1.5px solid #ccc",
                      background: showPaid ? "#6d5a8a" : "#fff",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                      cursor: isActive ? "pointer" : "default",
                    }}
                  >
                    {showPaid && (
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    )}
                  </span>
                  <input
                    type="text"
                    placeholder="항목명 (예: 새 운동화)"
                    value={w.name}
                    onChange={(e) => wishH.updateName(w.id, e.target.value)}
                    onBlur={wishH.flush}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 13,
                      border: "1px solid #ddd",
                      borderRadius: 6,
                      padding: "6px 8px",
                      outline: "none",
                      color: showPaid ? "#9aa79a" : "#222",
                      textDecoration: showPaid ? "line-through" : "none",
                    }}
                  />
                  <div style={{ display: "flex", alignItems: "center", gap: 3 }}>
                    <input
                      type="text"
                      inputMode="numeric"
                      placeholder="0"
                      value={withCommas(w.amount)}
                      onChange={(e) => wishH.updateAmount(w.id, e.target.value)}
                      onBlur={wishH.flush}
                      style={{
                        width: 82,
                        textAlign: "right",
                        fontSize: 13,
                        fontWeight: 500,
                        border: "1px solid #ddd",
                        borderRadius: 6,
                        padding: "6px 7px",
                        outline: "none",
                        color: showPaid ? "#9aa79a" : isActive ? "#6d5a8a" : "#999",
                      }}
                    />
                    <span style={{ fontSize: 12, color: "#888" }}>원</span>
                  </div>
                  {reorder.wish && (
                    <ReorderArrows
                      color="#6d5a8a"
                      onUp={() => wishH.move(w.id, "up")}
                      onDown={() => wishH.move(w.id, "down")}
                      isFirst={wIdx === 0}
                      isLast={wIdx === wishlist.length - 1}
                    />
                  )}
                  {!reorder.wish && (
                  <button
                    onClick={() => wishH.toggleActive(w.id)}
                    aria-label={isActive ? "이번 달 보류" : "이번 달 지름"}
                    title={isActive ? "이번 달 지름 (탭하면 보류)" : "보류 중 (탭하면 포함)"}
                    style={{
                      width: 28,
                      height: 28,
                      flexShrink: 0,
                      border: "none",
                      background: "transparent",
                      cursor: "pointer",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      padding: 0,
                    }}
                  >
                    <span
                      style={{
                        width: 16,
                        height: 16,
                        flexShrink: 0,
                        boxSizing: "border-box",
                        borderRadius: "50%",
                        border: isActive ? "1.5px solid #6d5a8a" : "1.5px solid #c4c4c4",
                        background: isActive ? "#6d5a8a" : "transparent",
                        display: "block",
                        transition: "all 0.12s",
                      }}
                    />
                  </button>
                  )}
                  {!reorder.wish && (
                  <button
                    onClick={() => wishH.remove(w.id)}
                    aria-label="삭제"
                    style={{
                      width: 26,
                      height: 26,
                      flexShrink: 0,
                      border: "none",
                      background: "#f3f3f1",
                      borderRadius: 6,
                      color: "#999",
                      fontSize: 15,
                      lineHeight: 1,
                      cursor: "pointer",
                    }}
                  >
                    ×
                  </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <button
          onClick={wishH.add}
          style={{
            marginTop: 12,
            width: "100%",
            padding: "10px 12px",
            fontSize: 13,
            fontWeight: 600,
            color: "#6d5a8a",
            background: "#fff",
            border: "1.5px dashed #b8a8cc",
            borderRadius: 8,
            cursor: "pointer",
          }}
        >
          + 위시 항목 추가
        </button>
      </div>

      {/* ===== Category breakdown (donut) ===== */}
      <div
        style={{
          marginTop: 28,
          padding: "18px 18px",
          background: "#fff",
          border: "1px solid #e5e5e0",
          borderRadius: 12,
        }}
      >
        <h3 style={{ fontSize: 13, fontWeight: 700, color: "#555", margin: "0 0 14px" }}>
          항목별 비중
        </h3>
        <DonutChart data={breakdown} total={grandTotal} />
      </div>

      {/* ===== 푸터: 방침 · 약관 ===== */}
      <div
        style={{
          marginTop: 28,
          paddingTop: 18,
          borderTop: "1px solid #e5e5e0",
          textAlign: "center",
          fontSize: 12.5,
          color: "#9a9a8f",
        }}
      >
        <a
          href="/privacy.html"
          style={{ color: "#9a9a8f", textDecoration: "none" }}
        >
          개인정보처리방침
        </a>
        <span style={{ margin: "0 7px" }}>·</span>
        <a
          href="/terms.html"
          style={{ color: "#9a9a8f", textDecoration: "none" }}
        >
          이용약관
        </a>
        <p style={{ margin: "10px 0 0", fontSize: 11.5, color: "#b5b5aa" }}>
          드로버 · 모든 기록은 이 기기에만 저장됩니다
        </p>
      </div>

      <ScrollTopButton />
    </div>
  );
}
