const $ = (id) => document.getElementById(id);

// Colours per theme. Statuses are grouped: everything that is not RESOLVED / VERIFIED / CLOSED counts as open.
const THEMES = {
  light: {
    priorities: { Critical: "#d93025", High: "#e8710a", Medium: "#1a73e8", Low: "#5f6368" },
    statuses: { open: "#188038", resolved: "#0b57d0", verified: "#9334e6", closed: "#5f6368" },
  },
  dark: {
    priorities: { Critical: "#f28b82", High: "#fdd663", Medium: "#8ab4f8", Low: "#9aa0a6" },
    statuses: { open: "#81c995", resolved: "#8ab4f8", verified: "#c58af9", closed: "#9aa0a6" },
  },
};
const PRIORITY_ORDER = Object.keys(THEMES.light.priorities);
const STATUS_LABELS = { open: "Open", resolved: "Resolved", verified: "Verified", closed: "Closed" };
const FIELD_LABELS = {
  "[Bug creation]": "Bug created", assigned_to: "Assignee", qa_contact: "QA contact", cc: "CC",
  status: "Status", resolution: "Resolution", priority: "Priority", bug_severity: "Severity",
  product: "Product", component: "Component", version: "Version", summary: "Summary",
  target_milestone: "Target milestone", keywords: "Keywords", whiteboard: "Whiteboard",
  dependson: "Depends on", blocked: "Blocks", url: "URL", op_sys: "OS", platform: "Platform",
  attachment: "Attachment", alias: "Alias", deadline: "Deadline", flagtypes: "Flags",
};
const THEME_KEY = "bugboard-theme";
const COLUMNS = 7;

let state = { settings: {}, last_refresh: "", bugs: [] };
let statusFilter = "all";
let priorityFilter = "all";
let theme = "light";
const expanded = new Set(); // bug ids whose change history is shown
const historyCache = new Map(); // bug id -> history entries from Bugzilla
let toastTimer = null;
const pendingNotes = new Map(); // bug id -> timer

// ---------------------------------------------------------------- helpers

async function api(method, url, body, contentType) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined && contentType ? { "Content-Type": contentType } : {},
    body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${method} ${url} failed (${res.status})`);
  return data;
}

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined) continue;
    if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (typeof v === "boolean") el[k] = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c !== null && c !== undefined) el.append(c);
  }
  return el;
}

const groupOf = (status) => {
  const s = (status || "").toUpperCase();
  return s === "RESOLVED" ? "resolved" : s === "VERIFIED" ? "verified" : s === "CLOSED" ? "closed" : "open";
};
const priorityColor = (p) => THEMES[theme].priorities[p] || THEMES[theme].priorities.Medium;
const statusColor = (status) => THEMES[theme].statuses[groupOf(status)];

function fmtTime(s) {
  if (!s) return "-";
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s
    : d.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

const isOverdue = (bug) => bug.deadline && bug.deadline < today() && groupOf(bug.status) === "open";
const baseUrl = () => state.settings.bugzilla_url.replace(/\/+$/, "");
const bugUrl = (id) => `${baseUrl()}/show_bug.cgi?id=${id}`;

function showToast(msg, isError) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  t.className = isError ? "toast error" : "toast";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2000);
}

function showMessage(msg) {
  const m = $("message");
  m.textContent = msg || "";
  m.hidden = !msg;
}

// Notes are saved shortly after typing stops (or immediately when the field loses focus).
function queueNote(bug, value) {
  clearTimeout(pendingNotes.get(bug.id));
  pendingNotes.set(bug.id, setTimeout(() => {
    pendingNotes.delete(bug.id);
    saveField(bug, "note", value);
  }, 800));
}

function grow(textarea) {
  textarea.style.height = "auto";
  textarea.style.height = `${textarea.scrollHeight}px`;
}

// ---------------------------------------------------------------- rendering

function matchesFilters(b) {
  return (priorityFilter === "all" || b.priority === priorityFilter)
    && (statusFilter === "all" || groupOf(b.status) === statusFilter);
}

function visibleBugs() {
  return state.bugs
    .filter(matchesFilters)
    .sort((a, b) =>
      (PRIORITY_ORDER.indexOf(a.priority) + 1 || 99) - (PRIORITY_ORDER.indexOf(b.priority) + 1 || 99) ||
      (a.deadline || "9999").localeCompare(b.deadline || "9999") ||
      Number(b.id) - Number(a.id));
}

function renderInfo() {
  $("refresh-info").textContent = state.last_refresh
    ? `Last refreshed ${fmtTime(state.last_refresh)}`
    : "Not refreshed yet";
}

function renderChips() {
  const counts = { all: state.bugs.length, open: 0, resolved: 0, verified: 0, closed: 0 };
  for (const b of state.bugs) counts[groupOf(b.status)]++;
  $("status-filter").replaceChildren(...["all", "open", "resolved", "verified", "closed"].map((key) =>
    h("button", {
      class: "chip" + (statusFilter === key ? " active" : ""),
      onclick: () => { statusFilter = key; renderChips(); renderBoard(); },
    }, key === "all" ? "All" : STATUS_LABELS[key], h("span", { class: "count" }, String(counts[key])))));
}

function paintRow(row, bug) {
  const color = priorityColor(bug.priority);
  row.style.setProperty("--pc", color);
  row.querySelector(".bug-id").style.color = color;
  row.querySelector(".overdue").hidden = !isOverdue(bug);
}

function renderRow(bug) {
  const meta = [bug.product, bug.component, bug.bug_severity, bug.version].filter(Boolean).join(" | ");
  const row = h("tr", { class: "bug-row", dataset: { id: bug.id } },
    h("td", {},
      h("a", { class: "bug-id", href: bugUrl(bug.id), target: "_blank", rel: "noopener", title: "Open in Bugzilla" }, `#${bug.id}`)),
    h("td", { class: "cell-title" },
      h("button", { class: "summary", title: "Show change history", onclick: () => toggleHistory(bug.id) },
        bug.summary || "(no summary)"),
      h("div", { class: "muted" }, meta)),
    h("td", {},
      h("span", { class: "badge", style: `background:${statusColor(bug.status)}` }, bug.status || STATUS_LABELS[groupOf(bug.status)]),
      bug.resolution ? h("div", { class: "muted" }, bug.resolution) : null),
    h("td", {},
      h("select", { "data-field": "priority" },
        PRIORITY_ORDER.map((p) => h("option", { value: p, selected: p === bug.priority }, p)))),
    h("td", { class: "nowrap" },
      h("input", { type: "date", "data-field": "deadline", value: bug.deadline }),
      h("div", {}, h("span", { class: "badge overdue", hidden: !isOverdue(bug) }, "Overdue"))),
    h("td", { class: "cell-note" },
      h("textarea", { class: "note", rows: 1, "data-field": "note", placeholder: "Describe the current status..." }, bug.note),
      h("div", { class: "muted note-time" }, bug.note_time ? `Note edited ${fmtTime(bug.note_time)}` : "")),
    h("td", { class: "muted nowrap" },
      fmtTime(bug.last_change_time),
      h("div", {}, `Reported ${fmtTime(bug.creation_time)}`)));
  paintRow(row, bug);
  return [row, ...(expanded.has(bug.id) ? [renderHistoryRow(bug)] : [])];
}

function changeCell(change) {
  const parts = [];
  if (change.removed) parts.push(h("span", { class: "removed" }, change.removed));
  if (change.removed && change.added) parts.push(" → ");
  if (change.added) parts.push(h("span", { class: "added" }, change.added));
  return parts;
}

function renderHistory(history) {
  const line = (when, who, field, change) => h("tr", {},
    h("td", { class: "nowrap muted" }, when),
    h("td", {}, who),
    h("td", {}, FIELD_LABELS[field] || field),
    h("td", {}, change ? changeCell(change) : "-"));
  return history.flatMap((entry) => {
    const changes = entry.changes || [];
    if (!changes.length) return [line(fmtTime(entry.when), entry.who || "-", "", null)];
    // Time and author are shown once per entry, on its first line.
    return changes.map((c, i) =>
      line(i === 0 ? fmtTime(entry.when) : "", i === 0 ? (entry.who || "-") : "", c.field_name || "", c));
  });
}

function renderHistoryRow(bug) {
  const body = h("div", { class: "history-body" }, "Loading history…");
  const row = h("tr", { class: "detail-row", dataset: { id: bug.id } },
    h("td", { colspan: COLUMNS },
      h("div", { class: "history-head" },
        h("strong", {}, `Change history of bug ${bug.id}`),
        h("a", { href: `${baseUrl()}/show_activity.cgi?id=${bug.id}`, target: "_blank", rel: "noopener" },
          "Open full history in Bugzilla")),
      body));
  row.style.setProperty("--pc", priorityColor(bug.priority));
  loadHistory(bug.id, body);
  return row;
}

function showHistory(history, body) {
  if (!history.length) {
    body.replaceChildren(h("div", { class: "muted" }, "No change history."));
    return;
  }
  body.replaceChildren(h("table", { class: "history-table" },
    h("thead", {}, h("tr", {}, ...["When", "Who", "Field", "Change"].map((t) => h("th", {}, t)))),
    h("tbody", {}, ...renderHistory(history))));
}

async function loadHistory(id, body) {
  if (historyCache.has(id)) return showHistory(historyCache.get(id), body);
  try {
    const history = (await api("GET", `/api/history/${id}`)).history || [];
    historyCache.set(id, history);
    // The row may have been collapsed or re-rendered while the request was running.
    if (body.isConnected) showHistory(history, body);
  } catch (e) {
    if (body.isConnected) body.replaceChildren(h("div", { class: "error-text" }, e.message));
  }
}

function toggleHistory(id) {
  if (expanded.has(id)) expanded.delete(id);
  else expanded.add(id);
  renderBoard();
}

function renderBoard() {
  const bugs = visibleBugs();
  const empty = h("tr", {}, h("td", { class: "empty", colspan: COLUMNS },
    state.bugs.length ? "No bugs match the current filters."
      : "No bugs. Set the Bugzilla URL and assignee, then click Save & Refresh."));
  $("board").replaceChildren(...(bugs.length ? bugs.flatMap(renderRow) : [empty]));
  $("board").querySelectorAll(".note").forEach(grow);
}

function render() {
  renderInfo();
  renderChips();
  renderBoard();
}

// ---------------------------------------------------------------- actions

function applyTheme(newTheme) {
  theme = newTheme;
  document.documentElement.dataset.bugboardTheme = theme;
  $("theme-select").value = theme;
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch (e) {
    /* storage unavailable: the theme is kept for this session only */
  }
  render();
}

function fillSettings() {
  $("set-url").value = state.settings.bugzilla_url || "";
  $("set-assignee").value = state.settings.assigned_to || "";
  $("set-key").value = state.settings.api_key || "";
  $("set-username").value = state.settings.username || "";
  $("set-password").value = state.settings.password || "";
}

async function refresh() {
  const btn = $("btn-refresh");
  btn.disabled = true;
  btn.textContent = "Refreshing…";
  showMessage("");
  try {
    state = await api("POST", "/api/refresh");
    historyCache.clear(); // the bugs changed, so their history may have changed too
    render();
  } catch (e) {
    showMessage(e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = "Refresh";
  }
}

function findBug(id) {
  return state.bugs.find((b) => b.id === id);
}

function rowOf(id) {
  return $("board").querySelector(`.bug-row[data-id="${id}"]`);
}

async function saveField(bug, field, value) {
  try {
    const updated = await api("PUT", "/api/bug", JSON.stringify({ id: bug.id, [field]: value }));
    Object.assign(bug, updated);
    // A row whose priority no longer matches the filter leaves the list.
    if (field === "priority" && !matchesFilters(bug)) renderBoard();
    const row = rowOf(bug.id);
    if (row) {
      if (field === "note") row.querySelector(".note-time").textContent = `Note edited ${fmtTime(updated.note_time)}`;
      else paintRow(row, bug);
    }
    showToast("Saved");
  } catch (e) {
    showToast(e.message, true);
  }
}

function init() {
  const board = $("board");
  board.addEventListener("change", (e) => {
    const field = e.target.dataset.field;
    if (field !== "priority" && field !== "deadline") return;
    const bug = findBug(e.target.closest(".bug-row").dataset.id);
    if (bug && bug[field] !== e.target.value) saveField(bug, field, e.target.value);
  });
  board.addEventListener("input", (e) => {
    if (e.target.dataset.field !== "note") return;
    grow(e.target);
    queueNote(findBug(e.target.closest(".bug-row").dataset.id), e.target.value);
  });
  board.addEventListener("focusout", (e) => {
    if (e.target.dataset.field !== "note") return;
    const bug = findBug(e.target.closest(".bug-row").dataset.id);
    if (pendingNotes.has(bug.id)) {
      clearTimeout(pendingNotes.get(bug.id));
      pendingNotes.delete(bug.id);
      saveField(bug, "note", e.target.value);
    }
  });

  $("priority-filter").addEventListener("change", (e) => {
    priorityFilter = e.target.value;
    renderBoard();
  });
  $("theme-select").addEventListener("change", (e) => applyTheme(e.target.value));
  $("btn-refresh").addEventListener("click", refresh);

  $("btn-save").addEventListener("click", async () => {
    try {
      state.settings = await api("PUT", "/api/settings", JSON.stringify({
        bugzilla_url: $("set-url").value.trim(),
        assigned_to: $("set-assignee").value.trim(),
        api_key: $("set-key").value.trim(),
        username: $("set-username").value.trim(),
        password: $("set-password").value,
      }), "application/json");
      await refresh();
    } catch (e) {
      showMessage(e.message);
    }
  });

  $("btn-export").addEventListener("click", () => { window.location.href = "/api/export"; });

  $("btn-import").addEventListener("click", () => $("file-import").click());
  $("file-import").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file || !confirm("Importing replaces all current data. Continue?")) return;
    try {
      state = await api("POST", "/api/import", await file.arrayBuffer(), "application/xml");
      fillSettings();
      historyCache.clear();
      render();
      showToast("Imported");
      if (state.settings.bugzilla_url && state.settings.assigned_to) refresh();
    } catch (err) {
      showMessage(err.message);
    }
  });

  (async () => {
    let saved = null;
    try {
      saved = localStorage.getItem(THEME_KEY);
    } catch (e) {
      /* storage unavailable */
    }
    const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    applyTheme(saved === "dark" || saved === "light" ? saved : prefersDark ? "dark" : "light");

    try {
      state = await api("GET", "/api/state");
      fillSettings();
      render();
      if (state.settings.bugzilla_url && state.settings.assigned_to) refresh();
    } catch (e) {
      showMessage(e.message);
    }
  })();
}

init();
