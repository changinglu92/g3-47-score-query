(() => {
  "use strict";

  let STUDENTS = [];
  let scoreTrendChart = null;
  let rankTrendChart = null;

  const $ = (id) => document.getElementById(id);

  /** 站点当前展示的考试（成绩单 / 进退步看板 / 家长提示均以此为准）。 */
  const CURRENT_STAGE = "高三上 第三次综合考试";
  const CURRENT_EXAM_NAME = "第三次综合";
  // 本届高考日（北京时间）。
  const GAOKAO = { year: 2027, month: 6, day: 7 };

  let els = {};

  function bindEls() {
    els = {
      form: $("query-form"),
      name: $("name-input"),
      id: $("id-input"),
      btn: $("query-btn"),
      error: $("error-msg"),
      querySection: $("query-section"),
      resultSection: $("result-section"),
      backBtn: $("back-btn"),
      downloadBtn: $("download-btn"),
      studentName: $("student-name"),
      studentClass: $("student-class"),
      electives: $("electives"),
      totalBlock: $("total-block"),
      subjects: $("subjects"),
      historyBody: $("history-body"),
      examCount: $("exam-count"),
      langCol: $("lang-col"),
      scienceCol: $("science-col"),
      capture: $("capture-area"),
      trendCanvas: $("trend-chart"),
      trendEmpty: $("trend-empty"),
      rankTrendCanvas: $("rank-trend-chart"),
      rankTrendEmpty: $("rank-trend-empty"),
      progressBoard: $("progress-board"),
      parentTips: $("parent-tips"),
    };
    return els;
  }

  bindEls();

  function showError(msg) {
    els.error.hidden = false;
    els.error.textContent = msg;
  }

  function clearError() {
    els.error.hidden = true;
    els.error.textContent = "";
  }

  async function sha256Hex(text) {
    const data = new TextEncoder().encode(text.trim());
    const buf = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }

  /** 以北京时间日历日计算距高考的整天数（高考当天为 0）。 */
  function daysUntilGaokao() {
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    const [y, m, d] = today.split("-").map(Number);
    const start = Date.UTC(y, m - 1, d);
    const exam = Date.UTC(GAOKAO.year, GAOKAO.month - 1, GAOKAO.day);
    return Math.round((exam - start) / 86400000);
  }

  function renderGaokaoCountdown() {
    const days = daysUntilGaokao();
    const dateLabel = `${GAOKAO.year}年${GAOKAO.month}月${GAOKAO.day}日`;
    let inner;
    if (days > 0) {
      inner =
        `<div class="gaokao-kicker">距高考</div>` +
        `<div class="gaokao-days"><span>${days}</span><small>天</small></div>` +
        `<div class="gaokao-date">${dateLabel}</div>`;
    } else if (days === 0) {
      inner =
        `<div class="gaokao-kicker">今天是高考</div>` +
        `<div class="gaokao-date">${dateLabel}</div>`;
    } else {
      inner =
        `<div class="gaokao-kicker">高考已结束</div>` +
        `<div class="gaokao-date">${dateLabel}</div>`;
    }
    document.querySelectorAll("[data-gaokao-countdown]").forEach((el) => {
      el.innerHTML = inner;
    });
  }

  function isAbsentValue(v) {
    return typeof v === "string" && v.includes("缺考");
  }

  /** 该生是否有当前考试（第三次综合）的成绩记录（含缺考登记）。 */
  function hasCurrentExam(student) {
    if ((student.exams || []).some((e) => e && e["阶段"] === CURRENT_STAGE)) return true;
    const L = student.latest;
    return !!(L && isAbsentValue(L["总分"]));
  }

  /** 当前考试是否有可用分数（缺考或未登记则否）。 */
  function hasCurrentScores(student) {
    const L = student.latest;
    return !!(L && hasCurrentExam(student) && numOrNull(L["总分"]) !== null);
  }

  function isEmpty(v) {
    return v === null || v === undefined || v === "" || v === "-" || v === "—";
  }

  function numOrNull(v) {
    if (isEmpty(v)) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function fmt(v, digits) {
    if (isEmpty(v)) return "—";
    const n = Number(v);
    if (Number.isFinite(n)) {
      if (digits === 0 || Number.isInteger(n)) return String(Math.round(n));
      return String(Math.round(n * 100) / 100);
    }
    return String(v);
  }

  function fmtDelta(v) {
    if (isEmpty(v)) return { text: "—", short: "—", cls: "flat", dir: "flat", n: null };
    const n = Number(v);
    if (!Number.isFinite(n)) return { text: "—", short: "—", cls: "flat", dir: "flat", n: null };
    const abs = Math.abs(Math.round(n));
    if (n > 0) return { text: `进步 ${abs} 名`, short: `+${abs}`, cls: "up", dir: "up", n };
    if (n < 0) return { text: `退步 ${abs} 名`, short: `−${abs}`, cls: "down", dir: "down", n };
    return { text: "持平", short: "0", cls: "flat", dir: "flat", n: 0 };
  }

  function cell(v, kind) {
    if (isEmpty(v)) return `<td class="empty">—</td>`;
    const cls = kind === "rank" ? "rank-cell" : "num";
    return `<td class="${cls}">${fmt(v)}</td>`;
  }


  /** 选考第三科：含「化」用化学，否则用生物（全班几乎都是史生政，仅朱迪史化政）。 */
  function scienceElective(student) {
    const electives = (student.latest && student.latest["选考科目"]) || "";
    if (electives.includes("化")) {
      return {
        label: "化学",
        examScore: "化学",
        examRank: "化学级排",
        latestScore: (L) => L["化学"],
        latestRank: "化学级排",
        latestDelta: "化学进退步",
      };
    }
    return {
      label: "生物",
      examScore: "生物",
      examRank: "生物级排",
      latestScore: (L) => L["生物学"] ?? L["生物"],
      latestRank: "生物级排",
      latestDelta: "生物进退步",
    };
  }

  function renderHistory(student) {
    const exams = student.exams || [];
    const sci = scienceElective(student);
    els.examCount.textContent = String(exams.length);
    els.langCol.textContent = student.langLabel === "日语" ? "日语" : "英语";
    if (els.scienceCol) els.scienceCol.textContent = sci.label;
    els.historyBody.innerHTML = exams
      .map((e) => {
        return `<tr>
          <td class="stage-cell">${e["阶段"] || "—"}</td>
          ${cell(e["总分"])}
          ${cell(e["级排"], "rank")}
          ${cell(e["语文"])}
          ${cell(e["语文级排"], "rank")}
          ${cell(e["数学"])}
          ${cell(e["数学级排"], "rank")}
          ${cell(e["外语"])}
          ${cell(e["外语级排"], "rank")}
          ${cell(e["历史"])}
          ${cell(e["历史级排"], "rank")}
          ${cell(e["政治"])}
          ${cell(e["政治级排"], "rank")}
          ${cell(e[sci.examScore])}
          ${cell(e[sci.examRank], "rank")}
        </tr>`;
      })
      .join("");
  }

  function miniLine(label, score, rank, delta) {
    const d = fmtDelta(delta);
    return `<div class="eng-mini">
      <div class="eng-mini-top"><span class="eng-mini-name">${label}</span><span class="eng-mini-score">${isEmpty(score) ? "—" : fmt(score)}</span></div>
      <div class="eng-mini-meta">级排 ${isEmpty(rank) ? "—" : fmt(rank, 0)}</div>
      <div class="delta ${d.cls}"><span class="delta-label">进退步</span><span class="delta-value"><span class="delta-full">${d.text}</span><span class="delta-compact">${d.short}</span></span></div>
    </div>`;
  }

  function englishCard(L) {
    const d = fmtDelta(L["英语总分进退步"]);
    const empty = isEmpty(L["英语总分"]);
    const dirCls = empty ? "" : d.dir === "up" || d.dir === "down" ? d.dir : "";
    // 本次考试未拆分听说 / 英语笔试时，不展示空的拆分行。
    const hasSplit = [L["听说"], L["听说级排"], L["英语笔试"], L["英语笔试级排"]].some(
      (v) => !isEmpty(v)
    );
    const split = hasSplit
      ? `<div class="eng-split">
        ${miniLine("听说", L["听说"], L["听说级排"], L["听说进退步"])}
        ${miniLine("英语笔试", L["英语笔试"], L["英语笔试级排"], L["英语笔试进退步"])}
      </div>`
      : "";
    return `<div class="subject subject-eng ${dirCls}">
      <div class="name">英语总分</div>
      <div class="score">${empty ? "—" : fmt(L["英语总分"])}</div>
      <div class="rank">级排 ${isEmpty(L["英语总分级排"]) ? "—" : fmt(L["英语总分级排"], 0)}</div>
      <div class="delta ${d.cls}"><span class="delta-label">进退步</span><span class="delta-value"><span class="delta-full">${d.text}</span><span class="delta-compact">${d.short}</span></span></div>
      ${split}
    </div>`;
  }

  function subjectCard(name, score, rank, delta) {
    const d = fmtDelta(delta);
    const empty = isEmpty(score);
    const dirCls = empty ? "" : d.dir === "up" || d.dir === "down" ? d.dir : "";
    return `<div class="subject ${dirCls}">
      <div class="name">${name}</div>
      <div class="score">${empty ? "—" : fmt(score)}</div>
      <div class="rank">级排 ${isEmpty(rank) ? "—" : fmt(rank, 0)}</div>
      <div class="delta ${d.cls}"><span class="delta-label">进退步</span><span class="delta-value"><span class="delta-full">${d.text}</span><span class="delta-compact">${d.short}</span></span></div>
    </div>`;
  }

  /**
   * 2027届高三第一学期第三次统测分数线（参考）。
   * 本班为历史方向，选考总分对照「历史总分」线（不使用物理总分线）。
   * 本科线官方只公布了总分，没有单科线。
   */
  const CUT_LINES = {
    total: { label: "选考总分", double: 589, special: 528, undergrad: 323 },
    subjects: {
      语文: { double: 115, special: 106 },
      数学: { double: 124, special: 99 },
      英语: { double: 128, special: 105 },
      日语: { double: 132, special: 113 },
      历史: { double: 84, special: 75 },
      政治: { double: 92, special: 80 },
      生物: { double: 94, special: 83 },
      化学: { double: 91, special: 78 },
    },
  };

  /** 成绩与某条分数线的差距文案。 */
  function cutGap(score, line) {
    const diff = Math.round((score - line) * 100) / 100;
    if (diff > 0) return { text: `高出 ${diff} 分`, cls: "ahead" };
    if (diff < 0) return { text: `差 ${Math.abs(diff)} 分`, cls: "behind" };
    return { text: "刚好达到", cls: "even" };
  }

  function cutCell(lineName, line, score) {
    const g = cutGap(score, line);
    return `<div class="cut-cell ${g.cls}">
      <span class="cut-line-name">${lineName}</span>
      <span class="cut-line-num">${line}</span>
      <span class="cut-gap">${g.text}</span>
    </div>`;
  }

  function cutItem(label, score, lines, isTotal, sub) {
    const cells = [
      cutCell("双一流线", lines.double, score),
      cutCell("特控线", lines.special, score),
    ];
    if (isTotal && typeof lines.undergrad === "number") {
      cells.push(cutCell("本科线", lines.undergrad, score));
    }
    return `<div class="cut-item${isTotal ? " cut-item-total" : ""}">
      <div class="cut-item-head">
        <span class="cut-item-name">${label}${sub ? `<small>${sub}</small>` : ""}</span>
        <span class="cut-item-score"><small>本次</small>${fmt(score)}</span>
      </div>
      <div class="cut-cells cols-${cells.length}">${cells.join("")}</div>
    </div>`;
  }

  /** 分数线对照：只对照该生本次确实有成绩的项目。 */
  function renderCutLines(student) {
    const card = $("cutline-card");
    const body = $("cutline-body");
    if (!card || !body) return;
    const L = student.latest;
    if (!L || !hasCurrentScores(student)) {
      body.innerHTML = "";
      card.hidden = true;
      return;
    }

    const items = [];
    const total = numOrNull(L["总分"]);
    if (total !== null) {
      items.push(cutItem("选考总分", total, CUT_LINES.total, true, "历史方向"));
    }

    const isJp = student.langLabel === "日语";
    const sci = scienceElective(student);
    const subjects = [
      { label: "语文", score: L["语文"] },
      { label: "数学", score: L["数学"] },
      isJp ? { label: "日语", score: L["日语"] } : { label: "英语", score: L["英语总分"] },
      { label: "历史", score: L["历史"] },
      { label: "政治", score: L["政治"] },
      { label: sci.label, score: sci.latestScore(L) },
    ];
    for (const sub of subjects) {
      const score = numOrNull(sub.score);
      const lines = CUT_LINES.subjects[sub.label];
      if (score === null || !lines) continue;
      items.push(cutItem(sub.label, score, lines, false));
    }

    if (!items.length) {
      body.innerHTML = "";
      card.hidden = true;
      return;
    }
    body.innerHTML = items.join("");
    card.hidden = false;
  }

  function renderLatest(student) {
    const L = student.latest;
    if (!L || !hasCurrentScores(student)) {
      els.electives.textContent = L && L["选考科目"] ? `选考：${L["选考科目"]}` : "";
      els.totalBlock.innerHTML =
        `<div class="stat"><div class="label">提示</div><div class="value" style="font-size:1.1rem">本次缺考/暂无成绩</div><div class="sub">可在下方趋势图与成绩履历中查看以往考试</div></div>`;
      els.subjects.innerHTML = "";
      return;
    }

    els.electives.textContent = L["选考科目"] ? `选考：${L["选考科目"]}` : "";

    const totalDelta = fmtDelta(L["总分进退步"]);
    const ticket = L["准考证号"];
    const ticketLine = isEmpty(ticket) ? "" : `<div class="sub">准考证 ${ticket}</div>`;
    els.totalBlock.innerHTML = `
      <div class="stat ${totalDelta.dir}">
        <div class="label">总分</div>
        <div class="value">${fmt(L["总分"])}</div>
        <div class="sub delta ${totalDelta.cls}">${totalDelta.text}</div>
      </div>
      <div class="stat rank-stat">
        <div class="label">总分级排</div>
        <div class="value">${fmt(L["总分级排"], 0)}</div>
        <div class="sub">校方向名次</div>
      </div>
      <div class="stat">
        <div class="label">班级</div>
        <div class="value" style="font-size:1.15rem">${L["班级"] || "—"}</div>
        ${ticketLine}
      </div>
    `;

    const isJp = student.langLabel === "日语";
    const langCard = isJp
      ? subjectCard("日语", L["日语"], L["日语级排"], L["日语进退步"])
      : englishCard(L);

    const sci = scienceElective(student);
    const row1 = [
      subjectCard("语文", L["语文"], L["语文级排"], L["语文进退步"]),
      subjectCard("数学", L["数学"], L["数学级排"], L["数学进退步"]),
      langCard,
    ].join("");
    const row2 = [
      subjectCard("历史", L["历史"], L["历史级排"], L["历史进退步"]),
      subjectCard("政治", L["政治"], L["政治级排"], L["政治进退步"]),
      subjectCard(sci.label, sci.latestScore(L), L[sci.latestRank], L[sci.latestDelta]),
    ].join("");

    els.subjects.innerHTML = `<div class="subject-row">${row1}</div><div class="subject-row">${row2}</div>`;
  }

  /** Collect up to 10 exams with valid 总分 (skip empties). */
  function scoreSeries(student) {
    const exams = student.exams || [];
    const points = [];
    for (const e of exams) {
      const score = numOrNull(e["总分"]);
      if (score === null) continue;
      points.push({
        label: e["阶段"] || "—",
        score,
        rank: numOrNull(e["级排"]),
      });
    }
    return points.slice(-10);
  }

  /** Narrow phone (iPhone-class) — smaller chart fonts / padding. */
  function isNarrowScreen() {
    return typeof window !== "undefined" && window.matchMedia("(max-width: 640px)").matches;
  }

  function chartUiScale() {
    const narrow = isNarrowScreen();
    return {
      narrow,
      labelFontPx: narrow ? 10 : 11,
      tickFont: narrow ? 9 : 11,
      titleFont: narrow ? 10 : 12,
      layoutPad: narrow ? { top: 14, right: 4, left: 2, bottom: 2 } : { top: 18, right: 8 },
      labelOffset: narrow ? 6 : 8,
      pointLast: narrow ? 5 : 7,
      pointNormal: narrow ? 3 : 4,
      pointHover: narrow ? 6 : 8,
      borderWidth: narrow ? 2 : 2.5,
    };
  }

  /** Draw numeric labels above each point (no extra CDN plugin). */
  const valueLabelPlugin = {
    id: "valueLabels",
    afterDatasetsDraw(chart, _args, pluginOpts) {
      const { ctx } = chart;
      const color = (pluginOpts && pluginOpts.color) || "#1a2332";
      const ui = chartUiScale();
      const offset = (pluginOpts && pluginOpts.offset) || ui.labelOffset;
      const fontPx = (pluginOpts && pluginOpts.fontSize) || ui.labelFontPx;
      chart.data.datasets.forEach((dataset, di) => {
        const meta = chart.getDatasetMeta(di);
        if (meta.hidden) return;
        meta.data.forEach((el, index) => {
          const raw = dataset.data[index];
          if (raw === null || raw === undefined || Number.isNaN(Number(raw))) return;
          if (!el || typeof el.x !== "number" || typeof el.y !== "number") return;
          const text = String(Math.round(Number(raw)));
          ctx.save();
          ctx.font = `600 ${fontPx}px PingFang SC, Noto Sans SC, Microsoft YaHei, sans-serif`;
          ctx.fillStyle = color;
          ctx.textAlign = "center";
          ctx.textBaseline = "bottom";
          ctx.fillText(text, el.x, el.y - offset);
          ctx.restore();
        });
      });
    },
  };

  function destroyTrendCharts() {
    if (scoreTrendChart) {
      scoreTrendChart.destroy();
      scoreTrendChart = null;
    }
    if (rankTrendChart) {
      rankTrendChart.destroy();
      rankTrendChart = null;
    }
  }

  function baseLineOptions(yTitle, extraY) {
    const ui = chartUiScale();
    return {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      layout: { padding: ui.layoutPad },
      plugins: {
        legend: { display: false },
        valueLabels: { color: "#1a2332", offset: ui.labelOffset, fontSize: ui.labelFontPx },
      },
      scales: {
        x: {
          ticks: {
            maxRotation: 45,
            minRotation: 0,
            autoSkip: true,
            maxTicksLimit: ui.narrow ? 6 : 10,
            font: { size: ui.tickFont },
            color: "#6b7a90",
          },
          grid: { display: false },
        },
        y: Object.assign(
          {
            ticks: {
              font: { size: ui.tickFont },
              color: "#6b7a90",
              maxTicksLimit: ui.narrow ? 5 : 8,
            },
            grid: { color: "#e6ecf5" },
            title: {
              display: true,
              text: yTitle,
              color: "#6b7a90",
              font: { size: ui.titleFont },
            },
          },
          extraY || {}
        ),
      },
    };
  }

  function renderScoreTrend(points) {
    if (!points.length) {
      els.trendCanvas.hidden = true;
      els.trendEmpty.hidden = false;
      els.trendEmpty.textContent = "暂无足够的总分数据绘制趋势图。";
      return;
    }

    els.trendCanvas.hidden = false;
    els.trendEmpty.hidden = true;

    if (typeof Chart !== "function") {
      els.trendEmpty.hidden = false;
      els.trendEmpty.textContent = "图表组件加载中，请刷新后再试。";
      return;
    }

    const labels = points.map((p) => p.label);
    const scores = points.map((p) => p.score);
    const lastIdx = points.length - 1;
    const ui = chartUiScale();
    const pointRadius = points.map((_, i) => (i === lastIdx ? ui.pointLast : ui.pointNormal));
    const pointBg = points.map((_, i) => (i === lastIdx ? "#2563eb" : "#93c5fd"));
    const pointBorder = points.map((_, i) => (i === lastIdx ? "#1d4ed8" : "#60a5fa"));

    const opts = baseLineOptions("总分");
    opts.plugins.tooltip = {
      callbacks: {
        label(ctx) {
          const p = points[ctx.dataIndex];
          const rank =
            p && p.rank !== null ? `，级排 ${Math.round(p.rank)}` : "";
          return `总分 ${ctx.parsed.y}${rank}`;
        },
      },
    };

    const ctx = els.trendCanvas.getContext("2d");
    scoreTrendChart = new Chart(ctx, {
      type: "line",
      data: {
        labels,
        datasets: [
          {
            label: "总分",
            data: scores,
            borderColor: "#2563eb",
            backgroundColor: "rgba(37, 99, 235, 0.12)",
            borderWidth: ui.borderWidth,
            fill: true,
            tension: 0.25,
            pointRadius,
            pointHoverRadius: ui.pointHover,
            pointBackgroundColor: pointBg,
            pointBorderColor: pointBorder,
            pointBorderWidth: 2,
          },
        ],
      },
      options: opts,
      plugins: [valueLabelPlugin],
    });
  }

  function renderRankTrend(points) {
    // Prefer aligned labels with score series; null gaps for missing ranks.
    const hasAnyRank = points.some((p) => p.rank !== null);

    if (!hasAnyRank) {
      els.rankTrendCanvas.hidden = true;
      els.rankTrendEmpty.hidden = false;
      els.rankTrendEmpty.textContent = "暂无足够的级排数据绘制趋势图。";
      return;
    }

    els.rankTrendCanvas.hidden = false;
    els.rankTrendEmpty.hidden = true;

    if (typeof Chart !== "function") {
      els.rankTrendEmpty.hidden = false;
      els.rankTrendEmpty.textContent = "图表组件加载中，请刷新后再试。";
      return;
    }

    const labels = points.map((p) => p.label);
    const ranks = points.map((p) => p.rank);
    const lastIdx = points.length - 1;
    const ui = chartUiScale();
    const pointRadius = points.map((p, i) => {
      if (p.rank === null) return 0;
      return i === lastIdx ? ui.pointLast : ui.pointNormal;
    });
    const pointBg = points.map((p, i) => {
      if (p.rank === null) return "transparent";
      return i === lastIdx ? "#c2410c" : "#fdba74";
    });
    const pointBorder = points.map((p, i) => {
      if (p.rank === null) return "transparent";
      return i === lastIdx ? "#9a3412" : "#fb923c";
    });

    const opts = baseLineOptions("级排（越小越好）", { reverse: true });
    opts.plugins.valueLabels = { color: "#9a3412", offset: ui.labelOffset, fontSize: ui.labelFontPx };
    opts.plugins.tooltip = {
      callbacks: {
        label(ctx) {
          if (ctx.parsed.y === null || ctx.parsed.y === undefined) return "级排 —";
          return `级排 ${Math.round(ctx.parsed.y)}`;
        },
      },
    };

    const ctx = els.rankTrendCanvas.getContext("2d");
    rankTrendChart = new Chart(ctx, {
      type: "line",
      data: {
        labels,
        datasets: [
          {
            label: "级排",
            data: ranks,
            borderColor: "#ea580c",
            backgroundColor: "rgba(234, 88, 12, 0.10)",
            borderWidth: ui.borderWidth,
            fill: true,
            tension: 0.25,
            spanGaps: true,
            pointRadius,
            pointHoverRadius: ui.pointHover,
            pointBackgroundColor: pointBg,
            pointBorderColor: pointBorder,
            pointBorderWidth: 2,
          },
        ],
      },
      options: opts,
      plugins: [valueLabelPlugin],
    });
  }

  function renderTrend(student) {
    const points = scoreSeries(student);
    destroyTrendCharts();
    renderScoreTrend(points);
    renderRankTrend(points);
  }

  /** Subject deltas for progress board / tips. */
  function collectDeltas(student) {
    const L = student.latest || {};
    const isJp = student.langLabel === "日语";
    const sci = scienceElective(student);
    const items = [
      { name: "总分", delta: L["总分进退步"], kind: "total" },
      { name: "语文", delta: L["语文进退步"], kind: "subject" },
      { name: "数学", delta: L["数学进退步"], kind: "subject" },
      { name: "历史", delta: L["历史进退步"], kind: "subject" },
      { name: "政治", delta: L["政治进退步"], kind: "subject" },
      { name: sci.label, delta: L[sci.latestDelta], kind: "subject" },
    ];
    if (isJp) {
      items.push({ name: "日语", delta: L["日语进退步"], kind: "lang" });
    } else {
      items.push({ name: "英语总分", delta: L["英语总分进退步"], kind: "lang" });
      // 本次未拆分听说 / 笔试时不列入看板，避免出现“暂无进退步数据：听说、英语笔试”。
      if ([L["听说"], L["听说进退步"]].some((v) => !isEmpty(v))) {
        items.push({ name: "听说", delta: L["听说进退步"], kind: "eng-part" });
      }
      if ([L["英语笔试"], L["英语笔试进退步"]].some((v) => !isEmpty(v))) {
        items.push({ name: "英语笔试", delta: L["英语笔试进退步"], kind: "eng-part" });
      }
    }
    return items.map((it) => {
      const d = fmtDelta(it.delta);
      return { ...it, ...d };
    });
  }

  function renderProgressBoard(student) {
    if (!student.latest || !hasCurrentScores(student)) {
      els.progressBoard.innerHTML =
        `<p class="empty-hint">本次缺考/暂无成绩，暂无${CURRENT_EXAM_NAME}进退步数据。</p>`;
      return;
    }

    const items = collectDeltas(student);
    const up = items.filter((i) => i.dir === "up").sort((a, b) => b.n - a.n);
    const down = items.filter((i) => i.dir === "down").sort((a, b) => a.n - b.n);
    const flat = items.filter((i) => i.dir === "flat" && i.n === 0);
    const unknown = items.filter((i) => i.n === null);

    const barItem = (it, tone) => {
      const abs = Math.abs(Math.round(it.n));
      const maxAbs = Math.max(
        1,
        ...items.filter((x) => x.n !== null).map((x) => Math.abs(x.n))
      );
      const pct = Math.min(100, Math.round((abs / maxAbs) * 100));
      return `<div class="prog-item ${tone}">
        <div class="prog-head">
          <span class="prog-name">${it.name}</span>
          <span class="prog-delta">${it.text}</span>
        </div>
        <div class="prog-bar-track"><div class="prog-bar-fill" style="width:${pct}%"></div></div>
      </div>`;
    };

    const col = (title, list, tone, emptyText) => {
      const body =
        list.length > 0
          ? list.map((it) => barItem(it, tone)).join("")
          : `<p class="prog-empty">${emptyText}</p>`;
      return `<div class="prog-col ${tone}">
        <div class="prog-col-title">${title}</div>
        <div class="prog-list">${body}</div>
      </div>`;
    };

    let notes = "";
    if (flat.length) {
      notes += `<p class="prog-note">持平：${flat.map((i) => i.name).join("、")}</p>`;
    }
    if (unknown.length) {
      notes += `<p class="prog-note muted">暂无进退步数据：${unknown.map((i) => i.name).join("、")}</p>`;
    }
    if (!up.length && !down.length && !flat.length) {
      notes =
        '<p class="prog-note">本次各科暂无可用的校方向进退步数据，可结合履历表查看分数变化。</p>';
    }

    els.progressBoard.innerHTML = `
      <div class="prog-grid">
        ${col("进步科目", up, "up", "本次暂无明显进步科目")}
        ${col("需关注（退步）科目", down, "down", "本次暂无明显退步科目，继续保持！")}
      </div>
      ${notes}
    `;
  }

  function describeTrend(points) {
    if (points.length < 2) {
      return points.length === 1
        ? `目前只有 1 次有效总分记录（${points[0].label}：${fmt(points[0].score)} 分），后续考试会把曲线画得更完整。`
        : null;
    }
    const scores = points.map((p) => p.score);
    const last = scores[scores.length - 1];
    const prev = scores[scores.length - 2];
    const first = scores[0];
    const diffs = [];
    for (let i = 1; i < scores.length; i++) diffs.push(scores[i] - scores[i - 1]);
    const allUp = diffs.every((d) => d > 0);
    const allDown = diffs.every((d) => d < 0);
    const swing = Math.max(...scores) - Math.min(...scores);
    const recentUp = last > prev;
    const recentDown = last < prev;

    if (allUp) {
      return `总分曲线呈连续上升：从 ${fmt(first)} 分提到 ${fmt(last)} 分，说明这段时间的学习状态在稳步向好，值得肯定。`;
    }
    if (allDown) {
      return `总分曲线近期偏弱，从 ${fmt(first)} 分到 ${fmt(last)} 分。不必慌，先和孩子一起复盘薄弱环节，把下一阶段目标定具体一点。`;
    }
    if (swing >= 40 && recentUp) {
      return `总分波动较大（高低相差约 ${fmt(Math.round(swing))} 分），但最近一次已回升到 ${fmt(last)} 分。稳住节奏、减少起伏，比单纯追分更重要。`;
    }
    if (swing >= 40 && recentDown) {
      return `总分波动较大（高低相差约 ${fmt(Math.round(swing))} 分），最近一次略有回落。建议家长陪孩子看一眼哪几科拉分，避免一次性加压。`;
    }
    if (recentUp) {
      return `最近一次总分较上场回升（${fmt(prev)} → ${fmt(last)}），曲线有抬头迹象，鼓励孩子把好的方法坚持下去。`;
    }
    if (recentDown) {
      return `最近一次总分较上场略有回落（${fmt(prev)} → ${fmt(last)}）。波动很常见，重点是对照错题找原因，而不是只盯着数字。`;
    }
    return `总分整体在 ${fmt(Math.min(...scores))}–${fmt(Math.max(...scores))} 分区间波动，近期相对平稳。保持复盘习惯，小步前进即可。`;
  }

  function buildParentTips(student) {
    const tips = [];
    const name = student.name || "孩子";
    const L = student.latest;
    const points = scoreSeries(student);
    const isJp = student.langLabel === "日语";
    const items = collectDeltas(student);
    const subjectsOnly = items.filter(
      (i) => i.kind === "subject" || i.kind === "lang" || i.kind === "eng-part"
    );

    const trendTip = describeTrend(points);
    if (trendTip) tips.push(trendTip);

    if (L && !hasCurrentScores(student)) {
      tips.push(
        `本次缺考/暂无成绩。下方趋势图与成绩履历展示的是以往考试，可和孩子一起回顾之前的变化，了解目前的学习状态。`
      );
    } else if (L) {
      const totalD = fmtDelta(L["总分进退步"]);
      const rank = fmt(L["总分级排"], 0);
      if (totalD.dir === "up") {
        tips.push(
          `第三次综合总分级排第 ${rank} 名，校方向进步 ${Math.abs(Math.round(totalD.n))} 名。请当面表扬具体努力（如错题本、定时练），比空泛夸「真棒」更有力量。`
        );
      } else if (totalD.dir === "down") {
        tips.push(
          `第三次综合总分级排第 ${rank} 名，校方向退步 ${Math.abs(Math.round(totalD.n))} 名。先倾听孩子感受，再一起挑 1–2 个可改进点，避免翻旧账。`
        );
      } else if (totalD.n === 0) {
        tips.push(
          `第三次综合总分级排第 ${rank} 名，较上场持平。稳住现有节奏的同时，可给自己定一个小目标（比如薄弱科周练）。`
        );
      } else {
        tips.push(`第三次综合总分级排第 ${rank} 名。结合下方科目变化，和孩子一起看优势科与待加强科即可。`);
      }
    }

    const upSubs = subjectsOnly
      .filter((i) => i.dir === "up")
      .sort((a, b) => b.n - a.n);
    const downSubs = subjectsOnly
      .filter((i) => i.dir === "down")
      .sort((a, b) => a.n - b.n);

    if (upSubs.length) {
      const top = upSubs.slice(0, 2);
      const desc = top
        .map((i) => `${i.name}（进步 ${Math.abs(Math.round(i.n))} 名）`)
        .join("、");
      tips.push(`进步最明显的是 ${desc}。可请孩子分享这科怎么学的，把成功经验迁移到其他科目。`);
    }

    if (downSubs.length) {
      const worst = downSubs.slice(0, 2);
      const desc = worst
        .map((i) => `${i.name}（退步 ${Math.abs(Math.round(i.n))} 名）`)
        .join("、");
      tips.push(`需优先关注：${desc}。建议本周各安排一次短复盘（错因分类 + 同类题重做），比盲目加时更有效。`);
    }

    if (!isJp) {
      const written = items.find((i) => i.name === "英语笔试");
      const listen = items.find((i) => i.name === "听说");
      if (
        written &&
        written.dir === "down" &&
        Math.abs(written.n) >= 10 &&
        listen &&
        (listen.dir === "flat" || listen.n === null || Math.abs(listen.n || 0) <= 5)
      ) {
        tips.push(
          "英语方面：笔试名次回落较明显，听说基本持平。近期可把重心放在笔试（阅读精读、完形/改错错因、词汇滚动），听说维持日常即可。"
        );
      } else if (written && written.dir === "down" && Math.abs(written.n) >= 15) {
        tips.push(
          "英语笔试进退步幅度较大，建议对照最近两次卷面，把失分集中在 1–2 类题型上突破。"
        );
      }
    } else {
      const jp = items.find((i) => i.name === "日语");
      if (jp && jp.dir === "down" && Math.abs(jp.n) >= 5) {
        tips.push(
          `日语本次校方向退步 ${Math.abs(Math.round(jp.n))} 名，建议和日语老师沟通薄弱板块（词汇/语法/阅读），制定一周小目标。`
        );
      } else if (jp && jp.dir === "up") {
        tips.push(
          `日语本次进步 ${Math.abs(Math.round(jp.n))} 名，继续保持听力与阅读的每日输入，巩固优势。`
        );
      } else if (jp && jp.n !== null) {
        tips.push("日语作为选考外语，请继续关注日常听说与阅读输入，保持稳定输出。");
      }
    }

    const days = daysUntilGaokao();
    const dayBit = days > 0 ? `现在距高考还有 ${days} 天，` : "";
    if (downSubs.length) {
      const weak = downSubs
        .slice(0, 2)
        .map((i) => i.name)
        .join("、");
      tips.push(
        `${dayBit}正值高三一轮复习。建议把${weak}纳入每周固定时段：先回归课本和错题，再限时做同类题并订正，完成一个小闭环后再往下，避免只刷新卷、不加消化。`
      );
    } else {
      tips.push(
        `${dayBit}正值高三一轮复习。建议以教材和错题为本，每天固定一个科目走完「整理—限时练—订正」闭环，周末再做一套综合练习，比连续加时更有效。`
      );
    }

    tips.push(
      `建议亲子复盘：选一个轻松时段，让${name}自己讲「哪科最有把握、哪科最想突破」，家长只做提问与记录，共同定下周 1–2 个小行动。`
    );

    // Keep 3–7 tips so 一轮复习与亲子复盘都能保留
    let out = tips.filter(Boolean);
    if (out.length > 7) out = out.slice(0, 6).concat(out[out.length - 1]);
    while (out.length < 3) {
      out.push(
        "成绩只是阶段性反馈。保持作息与情绪稳定，比单次名次更重要；有需要随时和班主任沟通。"
      );
    }
    return out.slice(0, 7);
  }

  function renderParentTips(student) {
    const tips = buildParentTips(student);
    els.parentTips.innerHTML = tips.map((t) => `<li>${t}</li>`).join("");
  }

  // ---- 停留时长 / 是否保存（只上报姓名、随机 visitId、可见停留秒数、是否点过保存）----
  const VISIT_HEARTBEAT_MS = 15000;
  // 两次计时之间若间隔过大（如设备休眠、页面被冻结），这一段不计入停留。
  const VISIT_MAX_TICK_GAP_MS = 60000;
  let visit = null;

  function newVisitId() {
    const bytes = new Uint8Array(16);
    if (window.crypto && crypto.getRandomValues) {
      crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function pageIsVisible() {
    return document.visibilityState !== "hidden";
  }

  function visitTick() {
    if (!visit) return;
    const now = Date.now();
    if (visit.runningSince != null) {
      const gap = now - visit.lastTick;
      if (gap > 0 && gap <= VISIT_MAX_TICK_GAP_MS) visit.visibleMs += gap;
    }
    visit.lastTick = now;
  }

  function visitPause() {
    if (!visit) return;
    visitTick();
    visit.runningSince = null;
  }

  function visitResume() {
    if (!visit || !pageIsVisible() || visit.runningSince != null) return;
    visit.lastTick = Date.now();
    visit.runningSince = visit.lastTick;
  }

  function visitDwellSeconds() {
    if (!visit) return 0;
    visitTick();
    return Math.floor(visit.visibleMs / 1000);
  }

  function postJson(path, body, useBeacon) {
    const text = JSON.stringify(body);
    if (useBeacon && navigator.sendBeacon) {
      try {
        const blob = new Blob([text], { type: "application/json" });
        if (navigator.sendBeacon(path, blob)) return;
      } catch (e) {}
    }
    try {
      fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: text,
        credentials: "same-origin",
        keepalive: true,
      }).catch(() => {});
    } catch (e) {}
  }

  function sendVisitUpdate(useBeacon) {
    if (!visit || !visit.name) return;
    const body = {
      name: visit.name,
      visitId: visit.visitId,
      dwellSeconds: visitDwellSeconds(),
    };
    if (visit.saved) body.saved = true;
    postJson("api/log/update", body, useBeacon);
  }

  function startVisit(name) {
    endVisit(true);
    if (!name) return;
    const now = Date.now();
    visit = {
      name,
      visitId: newVisitId(),
      visibleMs: 0,
      lastTick: now,
      runningSince: pageIsVisible() ? now : null,
      saved: false,
    };
    postJson("api/log", { name, visitId: visit.visitId, tracked: true }, false);
  }

  function endVisit(sendFinal) {
    if (!visit) return;
    visitPause();
    if (sendFinal) sendVisitUpdate(true);
    visit = null;
  }

  function markVisitSaved() {
    if (!visit || visit.saved) return;
    visit.saved = true;
    sendVisitUpdate(false);
  }

  document.addEventListener("visibilitychange", () => {
    if (!visit) return;
    if (pageIsVisible()) {
      visitResume();
    } else {
      visitPause();
      sendVisitUpdate(true);
    }
  });
  window.addEventListener("pagehide", () => {
    if (!visit) return;
    visitPause();
    sendVisitUpdate(true);
  });
  window.addEventListener("pageshow", () => {
    visitResume();
  });
  setInterval(() => {
    if (!visit || visit.runningSince == null) return;
    sendVisitUpdate(false);
  }, VISIT_HEARTBEAT_MS);

  function renderStudent(student, opts) {
    opts = opts || {};
    bindEls();
    if (els.studentName) els.studentName.textContent = student.name;
    const klass = (student.latest && student.latest["班级"]) || "高三年级47班";
    if (els.studentClass) els.studentClass.textContent = klass;
    renderLatest(student);
    renderCutLines(student);
    renderTrend(student);
    renderProgressBoard(student);
    renderParentTips(student);
    renderHistory(student);
    if (opts.teacher) {
      if (els.resultSection) els.resultSection.hidden = false;
      renderGaokaoCountdown();
      return;
    }
    els.querySection.hidden = true;
    els.resultSection.hidden = false;
    document.body.classList.add("is-result");
    startVisit(student.name);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function resetView() {
    endVisit(true);
    destroyTrendCharts();
    els.resultSection.hidden = true;
    els.querySection.hidden = false;
    document.body.classList.remove("is-result");
    clearError();
    els.id.value = "";
    els.name.focus();
  }

  async function onSubmit(ev) {
    ev.preventDefault();
    clearError();

    const name = els.name.value.trim();
    const id = els.id.value.trim().toUpperCase();

    if (!name) {
      showError("请输入姓名。");
      return;
    }
    if (!/^\d{17}[\dX]$/.test(id)) {
      showError("请输入正确的18位身份证号。");
      return;
    }

    els.btn.disabled = true;
    els.btn.textContent = "查询中…";

    try {
      if (!STUDENTS.length) {
        showError("成绩数据尚未加载完成，请稍后再试。");
        return;
      }

      const hash = await sha256Hex(id);
      const student = STUDENTS.find((s) => s.name === name && s.idHash === hash);

      if (!student) {
        const nameHit = STUDENTS.some((s) => s.name === name);
        if (nameHit) {
          showError("姓名与身份证号不匹配，请核对后重试。");
        } else {
          showError("未找到该学生，请确认姓名拼写是否正确。");
        }
        return;
      }

      renderStudent(student);
    } catch (err) {
      console.error(err);
      showError("查询失败，请刷新页面后重试。");
    } finally {
      els.btn.disabled = false;
      els.btn.textContent = "查询成绩";
    }
  }

  let pendingSave = null;

  function isTouchDevice() {
    return "ontouchstart" in window || (navigator.maxTouchPoints || 0) > 0;
  }

  function closeSavePreview() {
    const modal = $("save-preview");
    const img = $("save-preview-img");
    if (modal) modal.hidden = true;
    document.body.classList.remove("save-preview-open");
    if (pendingSave && pendingSave.url) {
      URL.revokeObjectURL(pendingSave.url);
    }
    pendingSave = null;
    if (img) img.removeAttribute("src");
  }

  function showSavePreview(blob, filename) {
    const modal = $("save-preview");
    const img = $("save-preview-img");
    if (!modal || !img) return false;
    if (pendingSave && pendingSave.url) URL.revokeObjectURL(pendingSave.url);
    const url = URL.createObjectURL(blob);
    pendingSave = { blob, url, filename };
    img.src = url;
    modal.hidden = false;
    document.body.classList.add("save-preview-open");
    modal.scrollTop = 0;
    return true;
  }

  async function sharePendingSave() {
    if (!pendingSave) return;
    const { blob, url, filename } = pendingSave;
    const file = new File([blob], filename, { type: "image/png" });
    const canFileShare =
      typeof navigator.share === "function" &&
      (!navigator.canShare || navigator.canShare({ files: [file] }));
    if (canFileShare) {
      try {
        await navigator.share({ files: [file], title: filename });
        markVisitSaved();
        return;
      } catch (err) {
        if (err && err.name === "AbortError") return;
        console.error(err);
      }
    }
    // 分享不可用时，尝试触发下载；手机上仍可长按预览图保存
    try {
      const link = document.createElement("a");
      link.download = filename;
      link.href = url;
      link.click();
      markVisitSaved();
    } catch (err) {
      console.error(err);
    }
  }

  /** 文件名只保留姓名汉字/字母，避免带入身份证号或考号。 */
  function safeScoreFilename(name) {
    const cleaned = String(name || "")
      .replace(/[^\u4e00-\u9fff·•]/g, "")
      .slice(0, 20);
    return `${cleaned || "学生"}-第三次综合考试成绩.png`;
  }

  async function downloadPng() {
    if (typeof html2canvas !== "function") {
      alert("图片组件加载中，请稍后再试。");
      return;
    }
    bindEls();
    if (!els.capture) {
      alert("成绩内容尚未加载完成，请稍后再试。");
      return;
    }
    const name = (els.studentName && els.studentName.textContent) || "学生";
    const filename = safeScoreFilename(name);
    if (els.downloadBtn) {
      els.downloadBtn.disabled = true;
      els.downloadBtn.textContent = "生成中…";
    }
    const reportEl = document.querySelector(".teacher-report");
    const prevReportCss = reportEl ? reportEl.style.cssText : "";
    try {
      if (reportEl) reportEl.style.overflow = "visible";
      const canvas = await html2canvas(els.capture, {
        backgroundColor: "#f3f6fb",
        scale: Math.min(2, window.devicePixelRatio || 2),
        useCORS: true,
        logging: false,
        onclone: (doc) => {
          const clonedReport = doc.querySelector(".teacher-report");
          if (clonedReport) {
            clonedReport.style.overflow = "visible";
            clonedReport.style.position = "static";
            clonedReport.style.inset = "auto";
            clonedReport.style.height = "auto";
            clonedReport.style.maxHeight = "none";
          }
          const hideIds = ["score-close", "download-btn", "teacher-report-error"];
          hideIds.forEach((id) => {
            const el = doc.getElementById(id);
            if (el) el.style.display = "none";
          });
          const bar = doc.querySelector(".teacher-report-bar");
          if (bar) bar.style.display = "none";
        },
      });
      const blob = await new Promise((resolve, reject) => {
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("toBlob failed"))), "image/png");
      });
      if (isTouchDevice() && showSavePreview(blob, filename)) {
        return;
      }
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.download = filename;
      link.href = url;
      link.click();
      // 仅家长查询会话才会记「已保存」；教师后台不启动 visit。
      markVisitSaved();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (err) {
      console.error(err);
      alert("生成图片失败，请换个浏览器再试。");
    } finally {
      if (reportEl) reportEl.style.cssText = prevReportCss;
      if (els.downloadBtn) {
        els.downloadBtn.disabled = false;
        els.downloadBtn.textContent = "保存整页成绩图";
      }
    }
  }

  async function loadData() {
    const res = await fetch("data.json", { cache: "no-cache" });
    if (!res.ok) throw new Error("load failed");
    STUDENTS = await res.json();
  }

  renderGaokaoCountdown();

  function bindSaveUi() {
    if (els.downloadBtn) els.downloadBtn.addEventListener("click", downloadPng);
    const shareBtn = $("save-preview-share");
    const closeBtn = $("save-preview-close");
    const preview = $("save-preview");
    if (shareBtn) shareBtn.addEventListener("click", sharePendingSave);
    if (closeBtn) closeBtn.addEventListener("click", closeSavePreview);
    if (preview) {
      preview.addEventListener("click", (ev) => {
        if (ev.target === preview) closeSavePreview();
      });
    }
  }

  if (els.form) {
    els.form.addEventListener("submit", onSubmit);
    if (els.backBtn) els.backBtn.addEventListener("click", resetView);
    loadData().catch(() => {
      showError("无法加载成绩数据（data.json），请确认文件与页面在同一目录。");
    });
  }
  bindSaveUi();

  window.G347Report = {
    renderStudent,
    destroyTrendCharts,
    bindEls,
    renderGaokaoCountdown,
    downloadPng,
    closeSavePreview,
  };
  document.dispatchEvent(new Event("G347Ready"));
})();
