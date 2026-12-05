(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const loginCard = $("login-card");
  const board = $("board");
  const report = $("result-section");
  const err = $("login-error");
  const reportError = $("teacher-report-error");

  function showError(msg) {
    err.hidden = !msg;
    err.textContent = msg || "";
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function fmtDwell(sec) {
    if (sec == null || !Number.isFinite(Number(sec))) return "—";
    sec = Math.max(0, Math.round(Number(sec)));
    if (sec < 60) return `${sec}秒`;
    const m = Math.floor(sec / 60);
    const r = sec % 60;
    if (m < 60) return r ? `${m}分${r}秒` : `${m}分`;
    const h = Math.floor(m / 60);
    const mm = m % 60;
    return mm ? `${h}小时${mm}分` : `${h}小时`;
  }

  function savedTag(v, yesText) {
    if (v === true) return `<span class="tag yes">${yesText || "已保存"}</span>`;
    if (v === false) return '<span class="tag no">未保存</span>';
    return '<span class="tag unknown" title="开始记录之前的查询">—</span>';
  }

  function visitsOf(s) {
    if (Array.isArray(s.visits) && s.visits.length) return s.visits;
    return (s.times || []).map((t) => ({ at: t, dwellSeconds: null, saved: null }));
  }

  function render(data) {
    $("stat-total").textContent = data.totalQueries || 0;
    $("stat-queried").textContent = data.queriedCount || 0;
    $("stat-pending").textContent = data.pendingCount || 0;
    const box = $("queried-list");
    const queried = data.queried || [];
    if (!queried.length) {
      box.innerHTML = '<p class="admin-empty">还没有成功查询记录。</p>';
    } else {
      box.innerHTML = queried.map((s) => {
        const visits = visitsOf(s).slice().reverse();
        const last = visits[0] || {};
        const lastDwell = s.lastDwellSeconds !== undefined ? s.lastDwellSeconds : last.dwellSeconds;
        const lastSaved = s.lastSaved !== undefined ? s.lastSaved : last.saved;
        const everSaved = s.everSaved === true && lastSaved !== true;
        const items = visits.map((v, i) =>
          `<li>${fmtTime(v.at)}${i === 0 ? "（最近）" : ""} · <span class="v-dwell">停留 ${fmtDwell(v.dwellSeconds)}</span> · ${savedTag(v.saved)}</li>`
        ).join("");
        return `<details class="query-row"><summary><button type="button" class="name-btn who" data-student-name="${esc(s.name)}">${esc(s.name)}</button><span class="meta">` +
          `<span class="line">查询 ${Number(s.count) || 0} 次 · 最近 ${fmtTime(s.lastAt)}</span>` +
          `<span class="line">最近停留 ${fmtDwell(lastDwell)} · ${savedTag(lastSaved)}${everSaved ? " · 曾保存" : ""}</span>` +
          `</span></summary><ol class="visit-list">${items}</ol></details>`;
      }).join("");
    }
    const pending = data.pending || [];
    $("pending-list").innerHTML = pending.length
      ? pending.map((n) => `<li class="pending-item"><button type="button" class="name-btn" data-student-name="${esc(n)}">${esc(n)}</button></li>`).join("")
      : '<li class="admin-empty" style="border:none;background:none">都已查询过。</li>';
    $("generated-at").textContent = data.generatedAt ? `更新时间 ${fmtTime(data.generatedAt)}` : "";
  }

  async function loadStats() {
    const res = await fetch("api/stats", { cache: "no-store", credentials: "same-origin" });
    if (res.status === 401) return false;
    if (!res.ok) throw new Error("load failed");
    const data = await res.json();
    render(data);
    return true;
  }

  async function showBoard() {
    closeStudentReport();
    loginCard.hidden = true;
    board.hidden = false;
    document.title = "查询记录";
    document.body.classList.remove("teacher-report-open");
    await loadStats();
  }

  function showLogin() {
    closeStudentReport();
    board.hidden = true;
    loginCard.hidden = false;
    document.title = "请输入密码";
    document.body.classList.remove("teacher-report-open");
  }

  function closeStudentReport() {
    if (window.G347Report && typeof G347Report.closeSavePreview === "function") {
      G347Report.closeSavePreview();
    }
    if (window.G347Report && typeof G347Report.destroyTrendCharts === "function") {
      G347Report.destroyTrendCharts();
    }
    if (reportError) {
      reportError.hidden = true;
      reportError.textContent = "";
    }
    if (report) report.hidden = true;
    document.body.classList.remove("teacher-report-open");
    if (board && !board.hidden) board.removeAttribute("aria-hidden");
  }

  function toPublicStudent(data) {
    return {
      name: data.name,
      langLabel: data.langLabel,
      latest: data.latestRecord || {},
      exams: Array.isArray(data.exams) ? data.exams : [],
    };
  }

  async function openStudentScore(name) {
    if (!report) return;
    if (reportError) {
      reportError.hidden = true;
      reportError.textContent = "";
    }
    report.hidden = false;
    document.body.classList.add("teacher-report-open");
    if (board) board.setAttribute("aria-hidden", "true");
    report.scrollTop = 0;
    const title = $("student-name");
    if (title) title.textContent = name || "学生成绩";
    const klass = $("student-class");
    if (klass) klass.textContent = "加载中…";
    const total = $("total-block");
    if (total) total.innerHTML = "";
    const subjects = $("subjects");
    if (subjects) subjects.innerHTML = "";

    try {
      const res = await fetch(`api/student?name=${encodeURIComponent(name)}`, {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (res.status === 401) {
        closeStudentReport();
        showLogin();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        if (klass) klass.textContent = "";
        if (reportError) {
          reportError.hidden = false;
          reportError.textContent = "暂时无法加载该生成绩。";
        }
        return;
      }
      if (!window.G347Report || typeof G347Report.renderStudent !== "function") {
        if (reportError) {
          reportError.hidden = false;
          reportError.textContent = "成绩组件尚未加载完成，请刷新后再试。";
        }
        return;
      }
      G347Report.bindEls();
      G347Report.renderStudent(toPublicStudent(data), { teacher: true });
      report.scrollTop = 0;
    } catch (e) {
      if (klass) klass.textContent = "";
      if (reportError) {
        reportError.hidden = false;
        reportError.textContent = "网络异常，请稍后重试。";
      }
    }
  }

  $("login-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    showError("");
    const btn = $("login-btn");
    const password = $("password-input").value;
    btn.disabled = true;
    try {
      const res = await fetch("api/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 429) {
        showError("尝试次数过多，请稍后再试。");
        return;
      }
      if (!res.ok || !data.ok) {
        showError("密码不正确，请重试。");
        return;
      }
      $("password-input").value = "";
      await showBoard();
    } catch (e) {
      showError("登录失败，请稍后重试。");
    } finally {
      btn.disabled = false;
    }
  });

  $("logout-btn").addEventListener("click", async () => {
    closeStudentReport();
    try {
      await fetch("api/logout", { method: "POST", credentials: "same-origin" });
    } catch (e) {}
    showLogin();
  });

  $("queried-list").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-student-name]");
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    openStudentScore(btn.getAttribute("data-student-name"));
  });
  $("pending-list").addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-student-name]");
    if (!btn) return;
    ev.preventDefault();
    openStudentScore(btn.getAttribute("data-student-name"));
  });
  $("score-close").addEventListener("click", closeStudentReport);
  document.addEventListener("keydown", (ev) => {
    if (ev.key !== "Escape") return;
    const preview = $("save-preview");
    if (preview && !preview.hidden) {
      if (window.G347Report && typeof G347Report.closeSavePreview === "function") {
        G347Report.closeSavePreview();
      }
      ev.preventDefault();
      return;
    }
    if (report && !report.hidden) closeStudentReport();
  });

  loadStats()
    .then((ok) => { if (ok) showBoard(); })
    .catch(() => {});
})();
