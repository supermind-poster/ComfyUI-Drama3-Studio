// Drama 3 Studio: the standalone app at /drama3. It drives the pack's own implementations — the timeline is
// editor_core.js, the same view the Drama 3 Editor node uses — over the app's server (app.py). A project lives in
// output/drama3_project/<project>: chapters/NN_Name folders for its chapters, exports/ for its zips, voices/ for
// its voices. Chapters are managed in the Project tab; Generate, Timeline and Check show them as a list on the left.

import { injectStyle, EditorView, EditorWindow, TakePreview, loadTake } from "/drama3/core/editor_core.js";

// ----------------------------------------------------------------------------------------------------------------------------------
// helpers

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value;
    else if (key === "style") node.style.cssText = value;
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
    else if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}
const $ = (sel) => document.querySelector(sel);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fmtSize = (bytes) => bytes > 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
  : bytes > 1024 ? `${(bytes / 1024).toFixed(0)} KB` : `${bytes} B`;
const fmtTime = (seconds) => {
  const s = Math.max(0, seconds || 0);
  return `${Math.floor(s / 60)}:${(s - Math.floor(s / 60) * 60).toFixed(2).padStart(5, "0")}`;
};

function toast(text, kind = "") {
  const node = $("#toast");
  node.textContent = text;
  node.className = `toast ${kind}`;
  node.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { node.hidden = true; }, kind ? 6000 : 3200);
}

// the header's busy line belongs to the job that runs right now; `entry` carries the progress its scale
// shows (done/total), when the job reports one
let busyEntry = null;
function setBusy(text, entry) {
  const node = $("#global-busy");
  const bar = $("#busy-bar"), fill = $("#busy-bar-fill");
  if (!text) { node.hidden = true; $("#busy-text").textContent = ""; if (bar) bar.hidden = true; return; }
  node.hidden = false;
  $("#busy-text").textContent = text;
  if (!bar) return;
  bar.hidden = false;
  if (entry && entry.total > 0) {
    const pct = Math.max(0, Math.min(100, Math.round((entry.done / entry.total) * 100)));
    bar.classList.remove("indeterminate");
    fill.style.width = `${pct}%`;
  } else {
    bar.classList.add("indeterminate");
    fill.style.width = "";
  }
}

function modal({ title, body, buttons }) {
  const root = el("div", { class: "modal-back" });
  const box = el("div", { class: "modal" }, el("h3", {}, title), body,
    el("div", { class: "row" }, el("span", { class: "grow" }), ...buttons));
  root.append(box);
  const close = () => root.remove();
  root.addEventListener("mousedown", (e) => { if (e.target === root) close(); });
  $("#modal-root").append(root);
  return { root, close };
}

function promptModal(title, placeholder, accept = "Create", defaultValue = "") {
  return new Promise((resolve) => {
    const input = el("input", { type: "text", placeholder, value: defaultValue });
    const done = (value) => { m.close(); resolve(value); };
    const m = modal({
      title, body: input,
      buttons: [el("button", { class: "btn", onclick: () => done(null) }, "Cancel"),
        el("button", { class: "btn primary", onclick: () => done(input.value.trim() || null) }, accept)],
    });
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") done(input.value.trim() || null); });
    input.focus();
    input.select();   // a pre-filled value is selected: type to replace it, or just press the accept button
  });
}

function confirmModal(title, text) {
  return new Promise((resolve) => {
    const done = (value) => { m.close(); resolve(value); };
    const m = modal({
      title, body: el("div", {}, text),
      buttons: [el("button", { class: "btn", onclick: () => done(false) }, "Cancel"),
        el("button", { class: "btn danger", onclick: () => done(true) }, "Delete")],
    });
  });
}

// ----------------------------------------------------------------------------------------------------------------------------------
// the server

async function api(path, body) {
  const options = body === undefined
    ? {}
    : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
  const response = await fetch("/drama3/app/" + path, options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `${path}: HTTP ${response.status}`);
  return data;
}

// every job the app started, so the queue panel can show what runs and what waits behind it — and drop either
const runningJobs = [];

// a long operation: the server answers with a job id, the app polls until it is finished
async function apiJob(path, body, onStage, label) {
  const { job } = await api(path, body);
  const entry = { id: job, label: label || path, stage: "", running: false, done: 0, total: null, runSince: null };
  runningJobs.push(entry);
  renderJobs();
  // the busy line shows the task that runs right now: a queued job stays out of it instead of making the
  // text blink through every task in the queue. The first job to hold the GPU takes the line over.
  const render = () => {
    if (busyEntry !== entry) return;
    const seconds = entry.runSince ? Math.round((Date.now() - entry.runSince) / 1000) : 0;
    const pct = entry.total > 0 ? ` — ${Math.round((entry.done / entry.total) * 100)}%` : "";
    setBusy(`${entry.stage || "Working"}… ${seconds}s${pct}`, entry);
    onStage?.(seconds, entry.stage);
  };
  const timer = setInterval(render, 1000);
  try {
    for (;;) {
      const status = await api(`job_status?id=${encodeURIComponent(job)}`);
      if (status.error) throw new Error(status.error);
      entry.stage = status.stage || "";
      entry.running = !!status.running;
      entry.done = status.done || 0;
      entry.total = status.total || null;
      if (entry.running && busyEntry !== entry) { busyEntry = entry; entry.runSince = Date.now(); }
      render();
      if (status.finished) return status.result;
      renderJobs();
      await sleep(600);
    }
  } finally {
    clearInterval(timer);
    if (busyEntry === entry) { busyEntry = null; setBusy(null); }
    const at = runningJobs.indexOf(entry);
    if (at >= 0) runningJobs.splice(at, 1);
    renderJobs();
  }
}

/** The queue panel: the running job (▶) and the ones queued behind it (⏳), each droppable with ✕. */
function renderJobs() {
  let panel = $("#job-panel");
  if (!runningJobs.length) { panel?.remove(); return; }
  if (!panel) {
    panel = el("div", { id: "job-panel", class: "job-panel" });
    document.body.append(panel);
  }
  panel.replaceChildren(
    el("div", { class: "job-panel-head" }, `Jobs (${runningJobs.length})`),
    ...runningJobs.map((entry) => el("div", { class: "job-row" },
      el("span", { class: "grow" }, `${entry.running ? "▶" : "⏳"} ${entry.label} — ${entry.stage || "queued"}`
        + (entry.running && entry.total > 0 ? ` (${Math.round((entry.done / entry.total) * 100)}%)` : "")),
      el("button", { class: "btn mini danger", title: "Drop this job", onclick: async () => {
        try { await api("cancel_job", { id: entry.id }); } catch (err) { toast(err.message, "bad"); }
      } }, "✕"))));
}

async function apiBlob(path, options = {}) {
  const response = await fetch("/drama3/app/" + path, options);
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `${path}: HTTP ${response.status}`);
  }
  return response.blob();
}

const postBlob = (path, body) => apiBlob(path, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

// /view answers without a Cache-Control header (ComfyUI sets it only on dangerous content types), so a file the
// app reuses by name — the timeline, re-rendered in place after every edit — comes back stale from the browser's
// heuristic cache: an inserted fragment or regeneration vanishes on the reload right after it was rendered. A unique
// token per call makes every load fetch what is on disk now.
let viewUrlSerial = 0;
function viewUrl(filename, subfolder, type) {
  const params = new URLSearchParams({ filename: filename || "", subfolder: subfolder || "", type: type || "output",
    v: `${Date.now().toString(36)}-${(viewUrlSerial += 1).toString(36)}` });
  return `/view?${params}`;
}

// One audio player for the whole app: a single clip at a time, the same button on the same clip toggles
// play/pause, and anything else stops the previous one — so repeated clicks never layer audio on top.
let audioState = { key: null, audio: null, url: null, button: null };

function stopAudio() {
  if (audioState.audio) audioState.audio.pause();
  if (audioState.url) URL.revokeObjectURL(audioState.url);
  if (audioState.button) { audioState.button.textContent = "▶"; audioState.button.title = "Play"; }
  audioState = { key: null, audio: null, url: null, button: null };
}

async function togglePlay(key, button, load) {
  // the same button on the same clip already loaded: just toggle play/pause, no re-fetch
  if (audioState.button === button && audioState.key === key && audioState.audio) {
    if (audioState.audio.paused) {
      audioState.audio.play();
      button.textContent = "⏸"; button.title = "Pause";
    } else {
      audioState.audio.pause();
      button.textContent = "▶"; button.title = "Play";
    }
    return;
  }
  // a different clip (or the same button on a newly picked voice): stop the previous one first, then play this
  stopAudio();
  const blob = await load();
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  audioState = { key, audio, url, button };
  button.textContent = "⏸"; button.title = "Pause";
  audio.onended = () => { if (audioState.audio === audio) stopAudio(); };
  await audio.play().catch(() => { /* the browser blocked it before any click */ });
}

// the project's saved generation settings over the defaults; an old version once saved the dialogue
// mode as null, and a null would beat the default, so the nulls are skipped
function generateSettingsOf(settings) {
  const clean = {};
  for (const [key, value] of Object.entries(settings?.generate || {})) {
    if (value !== null && value !== undefined) clean[key] = value;
  }
  return { ...state.options.defaults.generate, ...clean };
}

// ----------------------------------------------------------------------------------------------------------------------------------
// state

const state = {
  options: null,
  projects: [],
  project: null,          // the open project's name
  projectData: null,      // its project.json
  chapters: [],           // its chapters, in order
  current: null,          // the open chapter's folder id
  chapter: null,          // the open chapter's state
  edits: {},              // the editor's settings and edits, mirrored for EditorView
  models: null,           // the loaded models' status
  view: null,             // the editor_core EditorView
  preview: null,          // its compact preview
  editorWindow: null,
  tab: "project",
};

let savePending = null, saveTimer = null;
function queueSave(patch) {
  savePending = { ...(savePending || {}), ...patch };
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 400);
}
async function flushSave() {
  clearTimeout(saveTimer);
  if (!savePending || !state.project || !state.current) { savePending = null; return; }
  const patch = savePending;
  savePending = null;
  try {
    await api("chapter/save", { project: state.project, chapter: state.current, ...patch });
  } catch (err) {
    toast(`Could not save the chapter: ${err.message}`, "bad");
  }
}
window.addEventListener("beforeunload", () => {
  if (savePending && state.project && state.current) {
    fetch("/drama3/app/chapter/save", {
      method: "POST", headers: { "Content-Type": "application/json" }, keepalive: true,
      body: JSON.stringify({ project: state.project, chapter: state.current, ...savePending }),
    });
  }
});

async function queueProjectSave(patch) {
  if (!state.project) return;
  try {
    await api("project/save", { project: state.project, ...patch });
    state.projectData = await api("project/open", { name: state.project });
  } catch (err) {
    toast(`Could not save the project: ${err.message}`, "bad");
  }
}

// ----------------------------------------------------------------------------------------------------------------------------------
// projects and chapters

function renderProjectSelect() {
  const select = $("#project-select");
  select.replaceChildren(...state.projects.map((name) =>
    el("option", { value: name, selected: name === state.project }, name)));
  select.disabled = !state.projects.length;
}

async function openProject(name) {
  await flushSave();
  if (state.editorWindow) state.editorWindow.close();
  // open first, then point the state at it: a failed open must leave the old project in place, not half-switch
  const data = await api("project/open", { name });
  state.project = name;
  state.projectData = data;
  state.chapters = data.chapters;
  renderProjectSelect();
  if (data.current) await openChapter(data.current);
  else {
    state.current = null; state.chapter = null;
    state.models = await api("status");
    updateModelStatus();
    renderSection();
  }
}

async function createProject() {
  // the new-project window also carries Restore: a project can come back from one of its backups
  const name = await new Promise((resolve) => {
    const input = el("input", { type: "text", placeholder: "my_project" });
    const done = (value) => { m.close(); resolve(value); };
    const m = modal({
      title: "New project", body: input,
      buttons: [el("button", { class: "btn", onclick: () => done(null) }, "Cancel"),
        el("button", { class: "btn", onclick: () => { m.close(); resolve(null); restoreFromBackup(); } }, "Restore"),
        el("button", { class: "btn primary", onclick: () => done(input.value.trim() || null) }, "Create")],
    });
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") done(input.value.trim() || null); });
    input.focus();
  });
  if (!name) return;
  try {
    await api("project/create", { name });
    state.projects = await api("projects");
    await openProject(name);
    toast(`Project ${name} created`);
  } catch (err) {
    toast(err.message, "bad");
  }
}

async function restoreFromBackup() {
  let backups = [];
  try { backups = await api("backups"); } catch (err) { toast(err.message, "bad"); return; }
  await new Promise((resolve) => {
    const list = el("div", { style: "display:flex;flex-direction:column;gap:6px;max-height:340px;overflow:auto" });
    const m = modal({
      title: "Restore a project from a backup",
      body: el("div", {},
        el("div", { class: "hint" }, "Restoring rebuilds the project folder from the backup: the project comes back " +
          "the way it was when the backup was made. The backup files themselves stay untouched."),
        backups.length ? null : el("div", { class: "muted small" }, "There are no backups in the folder yet — load " +
          "one from a file below, or make one with 💾 in the Export tab."),
        list),
      buttons: [el("button", { class: "btn", onclick: () => { m.close(); resolve(); } }, "Cancel"),
        el("button", { class: "btn", title: "Restore a .bak file from your computer — a USB stick, another machine",
          onclick: () => { m.close(); resolve(); pickBackupFile(); } }, "📂 Load from file…")],
    });
    for (const backup of backups) {
      list.append(el("div", { class: "file-line" },
        el("span", { class: "grow" }, `${backup.project} · ${backup.name} · ${fmtSize(backup.size)} · ${backup.created.replace("T", " ")}`),
        el("button", { class: "btn danger", onclick: () => restoreBackup(backup, m, resolve) }, "Restore")));
    }
  });
}

async function restoreBackup(backup, picker, resolvePicker) {
  const ok = await new Promise((resolve) => {
    const c = modal({
      title: "Restore this backup?",
      body: el("div", {}, `${backup.name}: the project ${backup.project} is rebuilt from it — whatever its folder ` +
        "holds now is replaced by the backup's state."),
      buttons: [el("button", { class: "btn", onclick: () => { c.close(); resolve(false); } }, "Cancel"),
        el("button", { class: "btn danger", onclick: () => { c.close(); resolve(true); } }, "Restore")],
    });
  });
  if (!ok) return;
  try {
    await apiJob("restore", { backup: backup.name }, null, "Restore backup");
    picker.close(); resolvePicker();
    state.projects = await api("projects");
    renderProjectSelect();
    if (state.projects.includes(backup.project)) await openProject(backup.project);
    toast(`Project ${backup.project} restored from ${backup.name}`);
  } catch (err) {
    toast(err.message, "bad");
  }
}

// A backup that is not in the folder — on a USB stick, copied from another machine: the browser's file picker hands
// it over, the server checks it, keeps it in the backups folder and restores it from there.
function pickBackupFile() {
  const input = el("input", { type: "file", accept: ".bak" });
  input.style.display = "none";
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    input.remove();
    if (file) restoreUploadedBackup(file);
  });
  document.body.append(input);
  input.click();
}

async function restoreUploadedBackup(file) {
  const ok = await new Promise((resolve) => {
    const c = modal({
      title: "Restore this backup?",
      body: el("div", {}, `${file.name}: the project inside it is rebuilt from the backup — whatever its folder ` +
        "holds now is replaced by the backup's state."),
      buttons: [el("button", { class: "btn", onclick: () => { c.close(); resolve(false); } }, "Cancel"),
        el("button", { class: "btn danger", onclick: () => { c.close(); resolve(true); } }, "Restore")],
    });
  });
  if (!ok) return;
  try {
    const response = await fetch(`/drama3/app/restore_upload?name=${encodeURIComponent(file.name)}`,
      { method: "POST", body: file });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "the upload failed");
    // the restore runs as a job like every other long operation: poll it until the result or the error arrives
    const started = Date.now();
    setBusy(`Restoring ${data.project}… 0s`);
    for (;;) {
      const status = await api(`job_status?id=${encodeURIComponent(data.job)}`);
      if (status.error) throw new Error(status.error);
      if (status.finished) break;
      setBusy(`Restoring ${data.project}… ${Math.round((Date.now() - started) / 1000)}s`);
      await sleep(600);
    }
    setBusy(null);
    state.projects = await api("projects");
    renderProjectSelect();
    if (state.projects.includes(data.project)) await openProject(data.project);
    toast(`Project ${data.project} restored from ${file.name}`);
  } catch (err) {
    setBusy(null);
    toast(err.message, "bad");
  }
}

async function openChapter(id) {
  await flushSave();
  if (!id) { state.current = null; state.chapter = null; renderSection(); return; }
  // open first, then point the state at it, so a failed open leaves the old chapter selected
  const data = await api("chapter/open", { project: state.project, chapter: id });
  state.current = id;
  state.chapter = data.state;
  state.models = data.models;
  state.edits = { ...(data.state.edits || {}) };
  await loadChapterTake();
  updateModelStatus();
  renderSection();
}

// the chapter list on the left of Generate, Timeline and Check: switching between chapters to generate and edit
function chapterSidebar() {
  const list = el("div", { class: "chapter-list" });
  for (const chapter of state.chapters) {
    const on = chapter.id === state.current;
    list.append(el("div", { class: `chapter-item ${on ? "on" : ""}`, title: chapter.id,
      onclick: () => { if (!on) openChapter(chapter.id).catch((err) => toast(err.message, "bad")); } },
      el("span", { class: "num" }, String(chapter.number).padStart(2, "0")),
      el("span", { class: "title" }, chapter.name)));
  }
  if (!state.chapters.length) {
    list.append(el("div", { class: "muted small" }, "No chapters yet — add one in the Project tab."));
  }
  return el("div", { class: "card" }, el("h3", {}, "Chapters"), list);
}

// the Project tab's chapter manager: create, rename, delete and drag-to-reorder, and nowhere else
function chapterManager() {
  const list = el("div", { class: "chapter-list" });
  let dragIndex = null;
  const rows = [];
  state.chapters.forEach((chapter, index) => {
    const stats = chapter.take ? `${fmtTime(chapter.take.duration)} · ${chapter.takes.length} take(s)`
      : chapter.has_takes ? `${chapter.takes.length} take(s)` : "no takes yet";
    const rename = async () => {
      const name = await promptModal(`Rename chapter ${chapter.id}`, "the name behind the number", "Rename");
      if (!name) return;
      try {
        await api("chapter/rename", { project: state.project, chapter: chapter.id, name });
        await openProject(state.project);
      } catch (err) { toast(err.message, "bad"); }
    };
    const remove = async () => {
      if (!await confirmModal("Delete chapter?",
        `Chapter «${chapter.id}» will be deleted with all of its takes and timelines.`)) return;
      try {
        await api("chapter/delete", { project: state.project, chapter: chapter.id });
        await openProject(state.project);
      } catch (err) { toast(err.message, "bad"); }
    };
    // the reverse of merging: this chapter, copied out as a project of its own (the source keeps it)
    const toProject = async () => {
      const name = await promptModal("Chapter to project", `a name for the new project built from ${chapter.id}`, "Create");
      if (!name) return;
      try {
        await api("chapter_to_project", { project: state.project, chapter: chapter.id, new_project: name });
        state.projects = await api("projects");
        renderProjectSelect();
        toast(`Project ${name} created from chapter ${chapter.id}`);
      } catch (err) { toast(err.message, "bad"); }
    };
    const row = el("div", { class: "chapter-row", draggable: "true" },
      el("span", { class: "handle", title: "Drag to reorder" }, "⠿"),
      el("span", { class: "num" }, String(chapter.number).padStart(2, "0")),
      el("span", { class: "title", title: "Click to rename", onclick: rename }, chapter.name),
      el("span", { class: "stats" }, stats),
      el("button", { class: "btn mini", title: "Rename", onclick: rename }, "✎"),
      el("button", { class: "btn mini", title: "Turn this chapter into a separate project", onclick: toProject }, "⇱"),
      el("button", { class: "btn mini danger", title: "Delete the chapter", onclick: remove }, "✕"));
    row.addEventListener("dragstart", (e) => {
      dragIndex = index;
      row.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
    });
    row.addEventListener("dragend", () => {
      row.classList.remove("dragging");
      dragIndex = null;
      rows.forEach((r) => r.classList.remove("drag-over"));
    });
    row.addEventListener("dragover", (e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; row.classList.add("drag-over"); });
    row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
    row.addEventListener("drop", async (e) => {
      e.preventDefault();
      row.classList.remove("drag-over");
      if (dragIndex === null || dragIndex === index) return;
      const order = state.chapters.map((c) => c.id);
      const [moved] = order.splice(dragIndex, 1);
      order.splice(index, 0, moved);
      dragIndex = null;
      try {
        // the server redoes every folder's number (NN_Title) to match the new order
        await api("chapter/reorder", { project: state.project, order });
        await openProject(state.project);
      } catch (err) { toast(err.message, "bad"); }
    });
    rows.push(row);
    list.append(row);
  });
  const add = async () => {
    if (!state.project) { toast("Create a project first", "warn"); return; }
    await flushSave();
    const name = await promptModal("New chapter", "Intro / Chapter_1 / Ending", "Create");
    if (!name) return;
    try {
      const data = await api("chapter/create", { project: state.project, name });
      await openProject(state.project);
      await openChapter(data.chapter);
      toast(`Chapter ${data.chapter} created`);
    } catch (err) { toast(err.message, "bad"); }
  };
  return el("div", { class: "card" },
    el("h3", {}, "Chapters"),
    el("div", { class: "hint" }, "Drag a chapter to reorder it — the numbers on disk follow the list (01_, 02_, …). " +
      "Chapters are created, renamed and moved here only; Generate, Timeline and Check just switch between them."),
    list,
    el("div", { class: "row" }, el("button", { class: "btn", onclick: add }, "＋ Add chapter"),
      el("button", { class: "btn", onclick: mergeChaptersModal }, "⨉ Merge chapters…")));
}

// pick the chapters to merge, set their order, give the result a name — they join into one new timeline
function mergeChaptersModal() {
  if (state.chapters.length < 2) { toast("The project needs at least two chapters to merge", "warn"); return; }
  const order = state.chapters.map((c) => ({ id: c.id, checked: false }));
  const nameBox = el("input", { type: "text", placeholder: "the merged chapter's name" });
  const listBox = el("div", { style: "display:flex;flex-direction:column;gap:5px" });
  const render = () => listBox.replaceChildren(...order.map((item, i) => el("div", { class: "row" },
    el("input", { type: "checkbox", checked: item.checked,
      onchange: (e) => { item.checked = e.target.checked; } }),
    el("span", { class: "grow" }, item.id),
    el("button", { class: "btn mini", title: "Move up", onclick: () => {
      if (i > 0) { [order[i - 1], order[i]] = [order[i], order[i - 1]]; render(); } } }, "↑"),
    el("button", { class: "btn mini", title: "Move down", onclick: () => {
      if (i < order.length - 1) { [order[i + 1], order[i]] = [order[i], order[i + 1]]; render(); } } }, "↓"))));
  render();
  const deleteBox = el("input", { type: "checkbox" });
  const m = modal({
    title: "Merge chapters",
    body: el("div", { style: "display:flex;flex-direction:column;gap:10px" },
      el("div", { class: "hint" }, "Tick the chapters to merge and set their order with the arrows — their takes join " +
        "into one new timeline, a pause kept between each."),
      nameBox, listBox,
      el("label", { class: "row small", title: "Off: the source chapters stay. On: the merged chapter replaces them and they are removed." },
        deleteBox, el("span", {}, "Delete the source chapters after merging"))),
    buttons: [el("button", { class: "btn", onclick: () => m.close() }, "Cancel"),
      el("button", { class: "btn primary", onclick: doMerge }, "Merge")],
  });
  async function doMerge() {
    const chapters = order.filter((o) => o.checked).map((o) => o.id);
    if (chapters.length < 2) { toast("Tick at least two chapters", "warn"); return; }
    const name = nameBox.value.trim();
    if (!name) { toast("Give the merged chapter a name", "warn"); return; }
    m.close();
    try {
      const result = await apiJob("merge_chapters", { project: state.project, chapters, name, delete_sources: deleteBox.checked }, null, "Merge chapters");
      await openProject(state.project);
      if (result.chapter) await openChapter(result.chapter);
      toast(`Chapters merged into ${name}`);
    } catch (err) { toast(err.message, "bad"); }
  }
}

// pick the projects to merge into the open one; their chapters come across titled with their project
function mergeProjectsModal() {
  const others = state.projects.filter((p) => p !== state.project);
  if (!others.length) { toast("There is no other project to merge in", "warn"); return; }
  const picks = others.map((name) => ({ name, checked: false }));
  const deleteBox = el("input", { type: "checkbox" });
  const m = modal({
    title: `Merge projects into ${state.project}`,
    body: el("div", { style: "display:flex;flex-direction:column;gap:10px" },
      el("div", { class: "hint" }, "The chosen projects' chapters come into this one as they are, each titled with " +
        "the project it came from so nothing collides, and their voices come along under their own names."),
      el("div", { style: "display:flex;flex-direction:column;gap:5px" },
        ...picks.map((p) => el("label", { class: "row small" },
          el("input", { type: "checkbox", onchange: (e) => { p.checked = e.target.checked; } }),
          el("span", {}, p.name)))),
      el("label", { class: "row small", title: "Off: the other projects stay. On: their folders are removed once their chapters came across." },
        deleteBox, el("span", {}, "Delete the other projects after merging"))),
    buttons: [el("button", { class: "btn", onclick: () => m.close() }, "Cancel"),
      el("button", { class: "btn primary", onclick: doMerge }, "Merge")],
  });
  async function doMerge() {
    const sources = picks.filter((p) => p.checked).map((p) => p.name);
    if (!sources.length) { toast("Pick at least one project", "warn"); return; }
    m.close();
    try {
      await api("merge_projects", { project: state.project, sources, delete_sources: deleteBox.checked });
      await openProject(state.project);
      toast("Projects merged");
    } catch (err) { toast(err.message, "bad"); }
  }
}

// ----------------------------------------------------------------------------------------------------------------------------------
// the models' status

function updateModelStatus() {
  const button = $("#model-status");
  const m = state.models;
  button.className = "model-status";
  let text;
  if (!m || (!m.model && !m.codec)) { button.classList.add("bad"); text = "Models not loaded"; }
  else if (m.busy) { button.classList.add("part"); text = "Busy…"; }
  else if (!m.model || !m.codec) { button.classList.add("part"); text = "Models partially loaded"; }
  else { button.classList.add("ok"); text = "Models loaded"; }
  button.replaceChildren(el("span", { class: "dot" }), text);
  updateModelToggle(m);
}

// the header's one load/unload button: it offers the action the models are not already in
function updateModelToggle(m) {
  const toggle = $("#model-toggle");
  if (!toggle) return;
  toggle.hidden = false;
  const loaded = !!(m && (m.model || m.codec || m.asr || m.aligner));
  if (loaded) {
    toggle.replaceChildren("⏏ Unload models & cache");
    toggle.title = "Unload every model and free the GPU and the cache";
    toggle.disabled = false;
  } else {
    toggle.replaceChildren("⬇ Load models");
    toggle.title = state.project ? "Load the models this project is set to" : "Open a project first";
    toggle.disabled = !state.project;
  }
}

async function toggleModels() {
  const toggle = $("#model-toggle");
  const m = state.models;
  const loaded = !!(m && (m.model || m.codec || m.asr || m.aligner));
  if (!loaded && !state.project) { toast("Open a project first", "warn"); return; }
  toggle.disabled = true;
  try {
    if (loaded) {
      await apiJob("unload_models", {}, null, "Unload models");
      state.models = await api("status");
      toast("Models unloaded — the GPU and the cache are free");
    } else {
      await apiJob("load_models", { project: state.project }, null, "Load models");
      state.models = await api("status");
      toast("Models loaded");
    }
  } catch (err) {
    toast(err.message, "bad");
  } finally {
    updateModelStatus();
    // the Project tab's model hint reads state.models, so refresh it when the user is looking at it
    if (state.tab === "project") renderSection();
  }
}

// ----------------------------------------------------------------------------------------------------------------------------------
// the editor (editor_core.js, the node's own view) on the app's server

function createEditor() {
  state.view = new EditorView({
    readEdits: () => state.edits,
    writeEdits: (edits) => { state.edits = { ...edits }; queueSave({ edits: state.edits }); },
    apply: () => applyEdits(),
    plan: (analysis, edits) => api("plan", { analysis, edits }),
    regenerate: (body) => apiJob("regenerate", { project: state.project, chapter: state.current, ...body }, null, "Regenerate line"),
    acceptRegenerate: (file) => api("accept_regenerate", { project: state.project, chapter: state.current, file }),
    insert: (body) => apiJob("insert", { project: state.project, chapter: state.current, ...body }, null, "Insert fragment"),
    check: (body) => apiJob("check", { project: state.project, chapter: state.current, ...body }, null, "Check line"),
    exporter: (body) => api("export", { project: state.project, chapters: [state.current], parts: body.parts, edits: body.edits, fps: body.fps }),
    exportStatus: (id) => api(`job_status?id=${encodeURIComponent(id)}`),
    exportZip: (id) => apiBlob(`export_zip?id=${encodeURIComponent(id)}`),
    listVoices: async () => {
      if (!state.project) return [];
      const data = await api(`voices?project=${encodeURIComponent(state.project)}`);
      return [...(data.project || []), ...(data["global"] || [])];
    },
    uploadVoice: async (file) => {
      const response = await fetch(`/drama3/app/voice_upload?project=${encodeURIComponent(state.project)}&name=${encodeURIComponent(file.name)}`, { method: "POST", body: file });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "voice_upload: the upload failed");
      return data;
    },
    previewVoice: async (name) => postBlob("voice_preview", { project: state.project, name }),
    viewUrl,
    takeName: () => "timeline",
    modelConnected: () => !!(state.models?.model && state.models?.codec),
    applyText: { label: "✓ Render", title: "Render the timeline with these edits (Ctrl+Enter)", done: "Rendering the timeline…" },
  });
  state.preview = new TakePreview(state.view, {
    emptyText: "No take yet — generate one in the Generate tab.",
    onOpen: () => openEditorWindow(),
  });
}

function openEditorWindow() {
  if (state.editorWindow) return;
  state.editorWindow = new EditorWindow(state.view, () => { state.editorWindow = null; });
}

// the editor's "Render": splice the edits into the take, decode and analyse it, and reload it here
async function applyEdits() {
  if (!state.project || !state.current || !state.chapter?.take) return;
  state.view.preserveHistory = true;
  await apiJob("render", { project: state.project, chapter: state.current, edits: state.edits }, null, "Render timeline");
  await refreshChapter();
  await loadChapterTake();
  renderSection();   // the Current timeline and take list follow the render on their own — no manual Refresh needed
}

async function refreshChapter() {
  const data = await api("chapter/open", { project: state.project, chapter: state.current });
  state.chapter = data.state;
  state.models = data.models;
  state.edits = { ...(data.state.edits || {}) };
  return data;
}

async function loadChapterTake() {
  const view = state.view;
  const take = state.chapter?.take;
  if (!take) {
    view.take = null; view.layout = null; view.plan = null; view.player.stop(false); view.emit();
    state.preview?.setStatus("No take yet — generate one in the Generate tab.");
    return false;
  }
  state.preview?.setStatus("Loading the timeline…");
  try {
    await loadTake(view, viewUrl(take.analysis.filename, take.analysis.subfolder, take.analysis.type),
      viewUrl(take.audio.filename, take.audio.subfolder, take.audio.type));
    state.preview?.setStatus(null);
    return true;
  } catch (err) {
    state.preview?.setStatus(`The take failed to load: ${err.message}`);
    return false;
  }
}

// ----------------------------------------------------------------------------------------------------------------------------------
// the designer's prompt, assembled on the spot (mirrors voice_designer.py)

const DESIGN_LINES = {
  "English|calm": "It's a quiet evening, and there is a certain peace in it.",
  "English|joy": "It worked! I finally did it!",
  "English|sadness": "Sometimes I just feel sad, and I don't even know why.",
  "English|anger": "I asked you not to do that again!",
  "English|fear": "I think someone is behind the door...",
  "English|surprise": "What? No way! That can't be true!",
  "English|tiredness": "I'm so tired... I don't even have the strength to explain.",
  "English|irritation": "Are you ever going to finish?!",
  "English|irony": "Oh sure, this time it will definitely work out.",
  "English|tenderness": "You know, I really like you.",
  "English|being in love": "Every time I see you, my heart beats a little faster.",
  "English|anxiety": "Something feels wrong... I have a bad feeling about this.",
  "English|pride": "I'm proud of what we built together.",
  "English|despair": "I can't see any point in trying anymore.",
  "English|delight": "Incredible! This is simply incredible!",
  "Russian|calm": "Тихий вечер, и в этом есть какой-то особенный смысл.",
  "Russian|joy": "Получилось! Наконец-то у меня всё получилось!",
  "Russian|sadness": "Иногда мне просто грустно, и я даже не знаю почему.",
  "Russian|anger": "Я же просил больше так не делать!",
  "Russian|fear": "Мне кажется, за дверью кто-то есть...",
  "Russian|surprise": "Что? Да ладно? Не может быть!",
  "Russian|tiredness": "Я так устал... уже даже объяснять нет сил.",
  "Russian|irritation": "Ну когда ты уже закончишь?!",
  "Russian|irony": "Ага, конечно, точно в этот раз всё получится.",
  "Russian|tenderness": "Ты знаешь, ты мне очень нравишься.",
  "Russian|being in love": "Каждый раз, когда тебя вижу, сердце бьётся быстрее.",
  "Russian|anxiety": "Что-то мне не нравится... кажется, всё пойдёт не так.",
  "Russian|pride": "Я горжусь тем, что нам удалось это вместе.",
  "Russian|despair": "Уже не вижу смысла пробовать дальше.",
  "Russian|delight": "Невероятно! Это просто невероятно!",
};

function designPromptText(v) {
  let style;
  if ((v.style || "").trim()) style = v.style.trim();
  else {
    const bits = [v.gender];
    if (v.timbre !== "normal") bits.push(v.timbre);
    const parts = [bits.join(" ") + " voice, " + v.character + " personality",
      "Emotion: " + v.emotion + ", " + v.intensity];
    if (v.pace !== "normal") parts.push("Pace: " + v.pace);
    style = parts.join(". ") + ".";
  }
  const speech = (v.speech || "").trim()
    || DESIGN_LINES[v.language + "|" + v.emotion] || "This is just a simple test";
  return "<|speaker:0|> [" + style + "] " + speech;
}

// ----------------------------------------------------------------------------------------------------------------------------------
// sections

const TABS = [["project", "Project"], ["voices", "Voices"], ["generate", "Generate"],
              ["timeline", "Timeline"], ["check", "Check"], ["export", "Export"]];

function buildTabs() {
  $("#tabs").replaceChildren(...TABS.map(([id, label]) =>
    el("button", { class: state.tab === id ? "on" : "", onclick: () => switchTab(id) }, label)));
}

function switchTab(id) {
  state.tab = id;
  buildTabs();
  renderSection();
}

// Generate, Timeline and Check: the chapter list on the left, the chapter's content on the right
function renderSplit(section, renderContent) {
  const split = el("div", { class: "split" });
  split.append(el("div", { class: "chapter-side" }, chapterSidebar()));
  const content = el("div", { class: "chapter-content" });
  split.append(content);
  section.append(split);
  renderContent(content);
}

function renderNoChapter(content) {
  content.append(el("div", { class: "card" },
    el("h3", {}, "No chapters yet"),
    el("div", { class: "hint" }, "Create a chapter in the Project tab, then come back.")));
}

function renderSection() {
  // navigation clears the DOM: stop the clone clip's audio so it cannot keep playing in the background
  if (activeClipAudio) activeClipAudio.pause();
  const main = $("#main");
  main.replaceChildren();
  const section = el("div", { class: "section" });
  main.append(section);
  if (!state.project && state.tab !== "project") { renderNoProject(section); return; }
  ({ project: renderProject, voices: renderVoices, export: renderExport }[state.tab]
    || ((sec) => renderSplit(sec, state.tab === "generate" ? renderGenerate
      : state.tab === "timeline" ? renderTimeline : renderCheck)))(section);
}

function renderNoProject(section) {
  section.append(el("div", { class: "card" },
    el("h3", {}, "No projects yet"),
    el("div", { class: "hint" }, "A project is the folder output/drama3_project/<name>: its chapters, voices, takes and exports."),
    el("div", { class: "row" }, el("button", { class: "btn primary", onclick: createProject }, "＋ Create project"))));
}

// ---- Project: the models' connection, the generation defaults and the chapters

// a settings control's value: checkboxes are booleans, numbers are numbers, everything else a string
function settingValue(input) {
  if (input.type === "checkbox") return input.checked;
  if (input.type === "number") { const n = Number(input.value); return Number.isFinite(n) ? n : 0; }
  return input.value;
}

function renderProject(section) {
  if (!state.project) {
    section.append(el("div", { class: "card" },
      el("h3", {}, "New project"),
      el("div", { class: "hint" }, "A project is the folder output/drama3_project/<name>: its chapters, voices, takes and exports."),
      el("div", { class: "row" },
        el("input", { type: "text", id: "new-project-name", placeholder: "my_project", value: "" }),
        el("button", { class: "btn primary", onclick: async () => {
          const name = $("#new-project-name").value.trim();
          if (!name) return;
          try {
            await api("project/create", { name });
            state.projects = await api("projects");
            await openProject(name);
            toast(`Project ${name} created`);
          } catch (err) { toast(err.message, "bad"); }
        } }, "＋ Create"))));
    return;
  }
  const settings = state.projectData?.data?.settings || {};
  const generate = generateSettingsOf(settings);

  section.append(el("div", { class: "card" },
    el("h3", {}, `Project: ${state.project}`),
    el("div", { class: "hint" }, `Folder: output/${state.options.project_root === "" ? "" : state.options.project_root + "/"}${state.project} · ${state.chapters.length} chapter(s)${state.projectData?.data?.created ? ` · created ${state.projectData.data.created}` : ""}`),
    el("div", { class: "row" },
      el("button", { class: "btn", onclick: () => switchTab("export") }, "⇩ Export project"),
      el("button", { class: "btn", onclick: mergeProjectsModal }, "⨉ Merge projects…"),
      el("button", { class: "btn", onclick: () => switchTab("generate") }, "🎬 Go to Generate"))));

  section.append(chapterManager());

  // speaker → voice references live at the project level, so one speaker keeps the same voice across every
  // chapter. Speakers 0–15 (the model's maximum). «auto» means the voice is generated from that speaker's first
  // line at generation time and saved into the project.
  section.append(el("div", { class: "card" },
    el("h3", {}, "Speakers"),
    el("div", { class: "hint" }, "A voice for each speaker across the whole project. Pick one from the project's " +
      "voices, or leave it on «auto» — the voice is then generated from that speaker's first line and saved to the " +
      "project, so the speaker stays the same everywhere."),
    el("div", { class: "stacked", id: "speaker-list" }, el("div", { class: "muted small" }, "Loading voices…"))));
  (async () => {
    let voices = [];
    try { voices = (await api(`voices?project=${encodeURIComponent(state.project)}`)).project || []; } catch (_) {}
    const list = $("#speaker-list");
    if (!list) return;
    list.replaceChildren(...Array.from({ length: 16 }, (_, speaker) => {
      const current = (state.projectData?.data?.settings || {}).speaker_voices || {};
      const voiceSelect = el("select", { title: "This speaker's voice across the whole project" },
        el("option", { value: "", selected: !current[String(speaker)] }, "— auto: generated from the first speech —"),
        ...voices.map((name) => el("option", { value: name, selected: current[String(speaker)] === name }, name)));
      voiceSelect.addEventListener("change", () => {
        const now = (state.projectData?.data?.settings || {}).speaker_voices || {};
        const next = { ...now };
        if (voiceSelect.value) next[String(speaker)] = voiceSelect.value;
        else delete next[String(speaker)];
        queueProjectSave({ settings: { speaker_voices: next } });
      });
      return el("div", { class: "speaker-row" },
        el("span", { class: "tag" }, `<|speaker:${speaker}|>`), voiceSelect);
    }));
  })();

  const select = (key, folder, label, hint) => el("div", { class: "field" },
    el("label", { title: hint || "" }, label),
    el("select", { "data-setting": key },
      el("option", { value: "" }, "— none —"),
      ...(state.options[folder] || []).map((name) =>
        el("option", { value: name, selected: settings[key] === name }, name))));
  // the Load Drama 3 node's own model parameters — how the model is put on the GPU
  const paramField = (label, hint, control) => el("div", { class: control && control.type === "checkbox" ? "field inline" : "field" },
    el("label", { title: hint || "" }, label), control);
  const expertsSel = el("select", { "data-setting": "experts", title: "Where the routed experts live" },
    ...(state.options.experts || ["in RAM", "in VRAM"]).map((v) =>
      el("option", { value: v, selected: (settings.experts || "in RAM") === v }, v)));
  const cacheInput = el("input", { type: "number", "data-setting": "expert_cache_gb", step: "0.5", min: "0", max: "256",
    title: "VRAM for cached experts when they live in RAM; 0 uses whatever is free", value: settings.expert_cache_gb ?? 0 });
  const secondSel = el("select", { "data-setting": "second_gpu", title: "Run the last layers on a second GPU" },
    ...(state.options.second_gpu || ["none"]).map((v) =>
      el("option", { value: v, selected: (settings.second_gpu || "none") === v }, v)));
  const splitInput = el("input", { type: "number", "data-setting": "split_layer", step: "1", min: "0", max: "39",
    title: "First layer on the second GPU; 0 balances the two cards", value: settings.split_layer ?? 0 });
  const pinCheck = el("input", { type: "checkbox", "data-setting": "pin_experts",
    title: "Keep the experts in pinned host memory (voice_guidance and lines_at_once need it)",
    checked: settings.pin_experts ?? state.options.pin_experts_default });

  const modelCard = el("div", { class: "card" },
    el("h3", {}, "Model connection"),
    el("div", { class: "hint" }, "The same files the loader nodes take. After a change, press «Load models». " +
      "ComfyUI moves the models around the GPU itself."),
    el("div", { class: "stacked" },
      select("model", "diffusion_models", "Drama 3 (models/diffusion_models)"),
      select("codec", "vae", "Codec (models/vae)"),
      select("asr", "asr", "Qwen3-ASR (spoken-word check)"),
      select("aligner", "asr", "Qwen3-ForcedAligner (words on the timeline)")),
    el("div", { class: "hint", style: "margin-top:10px" }, "Model parameters — the Load Drama 3 node's own inputs."),
    el("div", { class: "stacked" },
      paramField("Experts", "Where the routed experts live", expertsSel),
      paramField("Expert cache (GB)", "VRAM for cached experts when they live in RAM", cacheInput),
      paramField("Second GPU", "Run the last layers on a second GPU", secondSel),
      paramField("Split layer", "First layer on the second GPU; 0 balances", splitInput),
      paramField("Pin experts", "Keep experts in pinned host memory", pinCheck)),
    el("div", { class: "row" },
      el("button", { class: "btn primary", id: "load-models" }, "⬇ Load models"),
      el("span", { class: "muted small", id: "load-status" }, modelsHint(settings))));

  const genCard = el("div", { class: "card" },
    el("h3", {}, "Default generation settings"),
    el("div", { class: "hint" }, "The defaults for every chapter; the Generate tab can still change them per take."),
    el("div", { class: "stacked" },
      el("div", { class: "field" }, el("label", {}, "Dialogue mode"),
        el("select", { "data-gen": "speakers" },
          ...state.options.speaker_modes.map((v) => el("option", { value: v, selected: generate.speakers === v }, v)))),
      el("div", { class: "field" }, el("label", {}, "temperature"),
        el("input", { type: "number", "data-gen": "temperature", step: "0.05", min: "0", max: "2", value: generate.temperature })),
      el("div", { class: "field" }, el("label", {}, "top_p"),
        el("input", { type: "number", "data-gen": "top_p", step: "0.05", min: "0.05", max: "1", value: generate.top_p })),
      el("div", { class: "field" }, el("label", {}, "top_k"),
        el("input", { type: "number", "data-gen": "top_k", step: "1", min: "0", max: "4096", value: generate.top_k })),
      el("div", { class: "field" }, el("label", {}, "max_frames"),
        el("input", { type: "number", "data-gen": "max_frames", step: "1", min: "0", max: "8192", value: generate.max_frames })),
      el("div", { class: "field" }, el("label", {}, "voice_guidance"),
        el("input", { type: "number", "data-gen": "voice_guidance", step: "0.25", min: "0", max: "3", value: generate.voice_guidance })),
      el("div", { class: "field inline" }, el("label", {}, "Split long text"),
        el("input", { type: "checkbox", "data-gen": "split_long_text", checked: !!generate.split_long_text }))));

  // the output audio quality: the format the export's audio - the mix, the stems, the timeline download -
  // is encoded to, with its weight per hour; WAV by default
  const audioFormats = state.options.audio_formats || [];
  const audioFormatBox = el("select", { "data-audio": "audio_format",
    title: "The format the export's audio is encoded to" },
    ...audioFormats.map((f) => el("option", { value: f.id,
      selected: (settings.audio_format || "wav") === f.id },
      f.label + (f.default ? " (default)" : ""))));
  const audioWeight = el("div", { class: "muted small" });
  const updateAudioWeight = () => {
    const f = audioFormats.find((x) => x.id === audioFormatBox.value) || audioFormats.find((x) => x.default);
    audioWeight.textContent = f
      ? `Weight: ≈ ${fmtSize(f.hour_bytes)} per hour of audio, ≈ ${fmtSize(f.ten_hour_bytes)} per ten hours`
      : "";
  };
  audioFormatBox.addEventListener("change", updateAudioWeight);
  updateAudioWeight();
  const audioCard = el("div", { class: "card" },
    el("h3", {}, "Output audio quality"),
    el("div", { class: "hint" }, "The format the export's audio - the mix, the voice stems and the timeline download - is encoded to. Lossy formats and FLAC are encoded with ffmpeg; WAV is uncompressed, heavy, and always available."),
    audioFormatBox, audioWeight,
    state.options.ffmpeg ? null
      : el("div", { class: "warn-text small" }, "ffmpeg was not found: only WAV can be exported until it is installed."));

  // one block on the left, two on the right: the generation defaults over the output audio quality, their
  // combined height matching the Model connection block; the pair shares one line when there is room for it,
  // and stacks when there is not
  section.append(el("div", { class: "project-cols" }, modelCard,
    el("div", { class: "right-col" }, genCard, audioCard)));

  section.querySelectorAll("[data-setting]").forEach((input) => {
    input.addEventListener("change", () => {
      const key = input.getAttribute("data-setting");
      const value = settingValue(input);
      settings[key] = value;
      queueProjectSave({ settings: { ...state.projectData.data.settings, [key]: value } });
      updateModelStatus();
    });
  });
  $("#load-models").addEventListener("click", async () => {
    const current = { ...settings };
    section.querySelectorAll("[data-setting]").forEach((input) => {
      current[input.getAttribute("data-setting")] = settingValue(input);
    });
    await queueProjectSave({ settings: current });
    const button = $("#load-models");
    button.disabled = true;
    try {
      await apiJob("load_models", { project: state.project, settings: current }, null, "Load models");
      state.models = await api("status");
      toast("Models loaded");
    } catch (err) {
      toast(err.message, "bad");
    } finally {
      button.disabled = false;
      updateModelStatus();
      renderSection();
    }
  });

  section.querySelectorAll("[data-audio]").forEach((input) => {
    input.addEventListener("change", () => {
      const merged = { ...state.projectData.data.settings, audio_format: input.value };
      state.projectData.data.settings = merged;
      queueProjectSave({ settings: merged });
    });
  });
  section.querySelectorAll("[data-gen]").forEach((input) => {
    input.addEventListener("change", () => {
      const key = input.getAttribute("data-gen");
      // the dialogue mode is a string; the rest are numbers — an old version turned the mode into null
      const value = input.type === "checkbox" ? input.checked : key === "speakers" ? input.value : Number(input.value);
      const merged = { ...state.projectData.data.settings.generate, [key]: value };
      state.projectData.data.settings.generate = merged;
      queueProjectSave({ settings: { ...state.projectData.data.settings, generate: merged } });
    });
  });
}

function modelsHint() {
  const m = state.models;
  if (!m) return "";
  const parts = [];
  parts.push(m.model ? "model ✓" : "model ✗");
  parts.push(m.codec ? "codec ✓" : "codec ✗");
  if (m.asr) parts.push("ASR ✓");
  if (m.aligner) parts.push("aligner ✓");
  return parts.join(" · ");
}

// ---- Voices: the project's voices — listen, import, design, clone

// the waveform trim player redraws itself on window resize; the listener is bound once and
// pointed at whichever canvas is current, so re-rendering the tab never stacks listeners
let waveDrawFn = null;
let waveResizeBound = false;
// the clone clip's hidden <audio>, so navigating away can stop it instead of leaving it playing
let activeClipAudio = null;
function bindWaveResize() {
  if (waveResizeBound) return;
  waveResizeBound = true;
  window.addEventListener("resize", () => { if (waveDrawFn) waveDrawFn(); });
}

function renderVoices(section) {
  if (!state.project) { renderNoProject(section); return; }

  // ---- the project's voices
  const listCard = el("div", { class: "card" }, el("h3", {}, "Project voices"),
    el("div", { class: "hint" }, "Voices live in output/drama3_project/<project>/voices. Play one to hear it before " +
      "you choose it; import one you already have from any folder."),
    el("div", { class: "voice-grid", id: "voice-grid" }, el("div", { class: "muted" }, "Loading…")),
    el("div", { class: "row" }, importVoiceButton()));
  section.append(listCard);

  // ---- designing
  const d = state.options.designer;
  const designSelect = (key, label, options) => el("div", { class: "field" },
    el("label", {}, label),
    el("select", { "data-design": key }, ...options.map((v) => el("option", { value: v }, v))));
  const styleBox = el("textarea", { rows: "2", placeholder: "A full style description — it overrides what the dropdowns assemble" });
  const speechBox = el("textarea", { rows: "2", placeholder: "What the voice says. Empty: a built-in test line for this emotion and language." });
  const seedBox = el("input", { type: "number", min: "0", placeholder: "random" });
  const promptPreview = el("div", { class: "prompt-preview" });
  const designResult = el("div");
  let draft = null;
  const designParams = () => ({
    gender: $('[data-design="gender"]').value, language: $('[data-design="language"]').value,
    emotion: $('[data-design="emotion"]').value, intensity: $('[data-design="intensity"]').value,
    character: $('[data-design="character"]').value, timbre: $('[data-design="timbre"]').value,
    pace: $('[data-design="pace"]').value, style: styleBox.value, speech: speechBox.value,
    seed: seedBox.value.trim() === "" ? null : Number(seedBox.value),
  });
  // the prompt follows every change of the dropdowns and the two boxes, on the spot
  const updatePromptPreview = () => { promptPreview.textContent = designPromptText(designParams()); };
  styleBox.addEventListener("input", updatePromptPreview);
  speechBox.addEventListener("input", updatePromptPreview);

  const clearDesignResult = () => { draft = null; designResult.replaceChildren(); };
  const designButton = el("button", { class: "btn primary" }, "🎨 Generate preview");
  designButton.addEventListener("click", async () => {
    designButton.disabled = true;
    try {
      const result = await apiJob("design_voice", { project: state.project, ...designParams() }, null, "Design voice");
      draft = result.draft;
      const save = el("button", { class: "btn primary mini", onclick: async () => {
        const name = await promptModal("Save voice", "the name you will know this voice by", "Save");
        if (!name) return;
        try {
          const data = await api("voice_commit", { project: state.project, draft: result.draft, name });
          draft = null;
          designResult.replaceChildren(el("div", { class: "good-text" }, `Voice ${data.voice} saved to the project.`));
          refreshVoiceList();
          toast(`Voice ${name} saved`);
        } catch (err) { toast(err.message, "bad"); }
      } }, "💾 Save voice…");
      const discard = el("button", { class: "btn mini", onclick: async () => {
        try { await api("voice_discard", { project: state.project, draft: result.draft }); } catch { /* gone anyway */ }
        clearDesignResult();
      } }, "Discard");
      designResult.replaceChildren(
        el("div", { class: "good-text" }, `Preview ready (seed ${result.seed}) — listen, then regenerate or save it.`),
        ...(result.preview ? [el("audio", { controls: "controls", src: viewUrl(result.preview.filename, result.preview.subfolder, result.preview.type) })] : []),
        el("div", { class: "row" }, el("span", { class: "grow" }), save, discard));
    } catch (err) {
      toast(err.message, "bad");
    } finally {
      designButton.disabled = false;
    }
  });
  const designCard = el("div", { class: "card" },
    el("h3", {}, "Design a voice"),
    el("div", { class: "hint" }, "Pick the voice's traits — the prompt assembles live below them. Generate a preview, " +
      "listen to it, then generate again with another seed or save it under a name."),
    el("div", { class: "stacked" },
      designSelect("gender", "Gender", d.genders), designSelect("language", "Language", d.languages),
      designSelect("emotion", "Emotion", d.emotions), designSelect("intensity", "Intensity", d.intensities),
      designSelect("character", "Character", d.characters), designSelect("timbre", "Timbre", d.timbres),
      designSelect("pace", "Pace", d.paces)),
    styleBox, speechBox,
    el("div", { class: "row" },
      el("div", { class: "field" }, el("label", {}, "Seed"), seedBox),
      el("div", { class: "field", style: "flex:1" }, el("label", {}, "Prompt"), promptPreview)),
    el("div", { class: "row" }, designButton),
    designResult);

  // ---- cloning
  const transcriptBox = el("textarea", { rows: "3", placeholder: "What the clip says, word for word. «Transcribe» writes it with Qwen3-ASR." });
  const cloneStatus = el("div", { class: "muted small" });
  const fileInput = el("input", { type: "file", accept: "audio/*,video/*" });
  let cloneFile = null;
  // ---- cloning: a waveform trim player. One player, nothing duplicated: a visible waveform,
  // trim handles you drag by hand (hearing the sound under them) and a playhead that scrubs with
  // sound. The <audio> element is playback-only and hidden — no second set of native controls.
  let trimStart = null, trimEnd = null, clipDuration = 0, playhead = 0, isPlaying = false;
  let wavePeaks = null, dragMode = null, snippetTarget = null;
  const clipAudio = el("audio", { style: "display:none" });
  activeClipAudio = clipAudio;
  const waveCanvas = el("canvas", { class: "wave-canvas", title: "Drag the handles to trim, drag the playhead to scrub" });
  const playBtn = el("button", { class: "btn mini", title: "Play / pause the selected segment" }, "▶ Play");
  const trimInfo = el("div", { class: "muted small", style: "flex:1" });
  const resetTrimBtn = el("button", { class: "btn mini", title: "Clone the whole clip instead" }, "Whole clip");
  const clipPlayer = el("div", { class: "trim-player", hidden: true },
    clipAudio, waveCanvas,
    el("div", { class: "row" }, playBtn, trimInfo, resetTrimBtn));

  const fmt = (t) => `${t.toFixed(1)}s`;
  const updateTrimInfo = () => {
    const s = trimStart ?? 0, e = trimEnd ?? clipDuration;
    trimInfo.textContent = clipDuration
      ? `${fmt(playhead)} / ${fmt(clipDuration)} · segment ${fmt(s)}–${fmt(e)} (${fmt(Math.max(0, e - s))})`
      : "—";
  };
  const drawWave = () => {
    const dpr = window.devicePixelRatio || 1;
    const cssW = waveCanvas.clientWidth || 520, cssH = 90;
    waveCanvas.width = Math.max(1, Math.round(cssW * dpr));
    waveCanvas.height = Math.round(cssH * dpr);
    const ctx = waveCanvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#111114";
    ctx.fillRect(0, 0, cssW, cssH);
    const mid = cssH / 2;
    const s = clipDuration ? (trimStart ?? 0) / clipDuration : 0;
    const e = clipDuration ? (trimEnd ?? clipDuration) / clipDuration : 1;
    if (wavePeaks && clipDuration > 0) {
      const n = wavePeaks.length;
      for (let x = 0; x < cssW; x++) {
        const t = x / cssW;
        const amp = wavePeaks[Math.min(n - 1, Math.floor(t * n))] * (mid - 5);
        ctx.fillStyle = t >= s && t <= e ? "#3d7ff0" : "#45454f";
        ctx.fillRect(x, mid - amp, 1, amp * 2);
      }
    }
    ctx.fillStyle = "rgba(0,0,0,.5)";
    ctx.fillRect(0, 0, s * cssW, cssH);
    ctx.fillRect(e * cssW, 0, (1 - e) * cssW, cssH);
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#8ab4ff";
    ctx.beginPath(); ctx.moveTo(s * cssW, 0); ctx.lineTo(s * cssW, cssH); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(e * cssW, 0); ctx.lineTo(e * cssW, cssH); ctx.stroke();
    if (clipDuration) {
      const ph = (playhead / clipDuration) * cssW;
      ctx.strokeStyle = "#ffb020";
      ctx.beginPath(); ctx.moveTo(ph, 0); ctx.lineTo(ph, cssH); ctx.stroke();
    }
  };
  waveDrawFn = drawWave;
  bindWaveResize();

  const computePeaks = (buffer, buckets) => {
    const data = buffer.getChannelData(0);
    const peaks = new Float32Array(buckets);
    const per = Math.max(1, Math.floor(data.length / buckets));
    const step = Math.max(1, Math.floor(per / 256));
    for (let b = 0; b < buckets; b++) {
      let max = 0;
      for (let i = b * per; i < (b + 1) * per && i < data.length; i += step) {
        const v = Math.abs(data[i]);
        if (v > max) max = v;
      }
      peaks[b] = max;
    }
    return peaks;
  };

  const waveTimeAt = (clientX) => {
    const rect = waveCanvas.getBoundingClientRect();
    return Math.min(clipDuration, Math.max(0, ((clientX - rect.left) / rect.width) * clipDuration));
  };
  const scrubTo = (t) => {
    if (dragMode === "in") trimStart = Math.min(t, (trimEnd ?? clipDuration) - 0.05);
    else if (dragMode === "out") trimEnd = Math.max(t, (trimStart ?? 0) + 0.05);
    playhead = t;                       // while dragging, the playhead lives under the cursor
    clipAudio.currentTime = t;
    snippetTarget = t + 2;             // …and only a ~2s fragment from here ever plays, never the whole track
    drawWave();
    updateTrimInfo();
  };
  waveCanvas.addEventListener("pointerdown", (e) => {
    if (!clipDuration) return;
    const rect = waveCanvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const sPx = ((trimStart ?? 0) / clipDuration) * rect.width;
    const ePx = ((trimEnd ?? clipDuration) / clipDuration) * rect.width;
    const phPx = (playhead / clipDuration) * rect.width;
    const near = [["in", Math.abs(x - sPx)], ["out", Math.abs(x - ePx)], ["play", Math.abs(x - phPx)]];
    near.sort((a, b) => a[1] - b[1]);
    dragMode = near[0][1] <= 10 ? near[0][0] : "play";
    try { waveCanvas.setPointerCapture(e.pointerId); } catch (_) {}
    scrubTo(waveTimeAt(e.clientX));
    clipAudio.play().catch(() => {});   // hear the sound under the handle / playhead while dragging
  });
  waveCanvas.addEventListener("pointermove", (e) => {
    if (!dragMode || !clipDuration) return;
    scrubTo(waveTimeAt(e.clientX));
    clipAudio.play().catch(() => {});   // resume if the fragment had paused while the cursor was held still
  });
  const endDrag = (e) => {
    if (!dragMode) return;
    dragMode = null;
    snippetTarget = null;
    clipAudio.pause();
    try { waveCanvas.releasePointerCapture(e.pointerId); } catch (_) {}
  };
  waveCanvas.addEventListener("pointerup", endDrag);
  waveCanvas.addEventListener("pointercancel", endDrag);

  playBtn.addEventListener("click", () => {
    if (!clipDuration) return;
    if (isPlaying) { clipAudio.pause(); return; }
    const s = trimStart ?? 0;
    if (playhead < s || playhead >= (trimEnd ?? clipDuration) - 0.05) { playhead = s; clipAudio.currentTime = s; }
    clipAudio.play().catch(() => {});
  });
  clipAudio.addEventListener("play", () => { isPlaying = true; playBtn.textContent = "⏸ Pause"; });
  clipAudio.addEventListener("pause", () => { isPlaying = false; playBtn.textContent = "▶ Play"; });
  clipAudio.addEventListener("timeupdate", () => {
    if (dragMode) {
      // while dragging: the playhead stays under the cursor (scrubTo owns it), and the fragment
      // stops once it has played its ~2s — the rest of the track never plays
      if (snippetTarget !== null && clipAudio.currentTime >= snippetTarget) clipAudio.pause();
      drawWave();
      updateTrimInfo();
      return;
    }
    playhead = clipAudio.currentTime;
    if (trimEnd !== null && playhead >= trimEnd) {   // the segment's end: stop and rewind to its start
      clipAudio.pause();
      playhead = trimStart ?? 0;
      clipAudio.currentTime = playhead;
    }
    drawWave();
    updateTrimInfo();
  });
  clipAudio.addEventListener("loadedmetadata", () => {
    if (!clipDuration && clipAudio.duration && isFinite(clipAudio.duration)) {
      clipDuration = clipAudio.duration; drawWave(); updateTrimInfo();
    }
  });
  resetTrimBtn.addEventListener("click", () => {
    trimStart = trimEnd = null; playhead = 0;
    if (clipDuration) clipAudio.currentTime = 0;
    drawWave(); updateTrimInfo();
  });

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    if (!file) return;
    cloneStatus.textContent = "Uploading the clip…";
    try {
      const response = await fetch(`/drama3/app/upload_audio?project=${encodeURIComponent(state.project)}&name=${encodeURIComponent(file.name)}`, { method: "POST", body: file });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "the upload failed");
      cloneFile = data.name;
      cloneStatus.textContent = `Clip: ${data.name} · ${data.duration}s`;
      const url = `/drama3/app/upload_audio_file?project=${encodeURIComponent(state.project)}&name=${encodeURIComponent(data.name)}`;
      trimStart = trimEnd = null; playhead = 0; wavePeaks = null; clipDuration = 0;
      clipAudio.src = url;
      clipPlayer.hidden = false;
      drawWave(); updateTrimInfo();
      try {   // decode for the waveform picture; if a format will not decode, the player still trims and plays
        const buf = await (await fetch(url)).arrayBuffer();
        const actx = new (window.AudioContext || window.webkitAudioContext)();
        const decoded = await actx.decodeAudioData(buf);
        clipDuration = decoded.duration;
        wavePeaks = computePeaks(decoded, 700);
        actx.close();
      } catch (_) { /* no waveform picture */ }
      drawWave(); updateTrimInfo();
    } catch (err) { cloneStatus.textContent = ""; clipPlayer.hidden = true; toast(err.message, "bad"); }
  });
  const transcribeButton = el("button", { class: "btn", title: "Qwen3-ASR writes the clip's transcript (needs the ASR model loaded)" }, "📝 Transcribe");
  transcribeButton.addEventListener("click", async () => {
    if (!cloneFile) { toast("Pick a clip first", "warn"); return; }
    transcribeButton.disabled = true;
    try {
      const result = await apiJob("transcribe", { project: state.project, file: cloneFile }, null, "Transcribe clip");
      transcriptBox.value = result.text;
      toast(result.language ? `Transcript ready (${result.language})` : "Transcript ready");
    } catch (err) { toast(err.message, "bad"); }
    finally { transcribeButton.disabled = false; }
  });
  const cloneResult = el("div");
  const cloneButton = el("button", { class: "btn primary" }, "＋ Create voice");
  cloneButton.addEventListener("click", async () => {
    if (!cloneFile) { toast("Pick a clip first", "warn"); return; }
    const transcript = transcriptBox.value.trim();
    if (!transcript) { toast("The clip needs its transcript", "warn"); return; }
    const name = await promptModal("Save voice", "the name you will know this voice by", "Save");
    if (!name) return;
    cloneButton.disabled = true;
    try {
      const result = await apiJob("clone_voice", { project: state.project, file: cloneFile, transcript,
        name, trim_start: trimStart, trim_end: trimEnd }, null, "Clone voice");
      cloneResult.replaceChildren(el("div", { class: "good-text" }, `Voice ${result.voice} saved to the project.`),
        ...(result.preview ? [el("audio", { controls: "controls", src: viewUrl(result.preview.filename, result.preview.subfolder, result.preview.type) })] : []));
      refreshVoiceList();
      toast(`Voice ${name} saved`);
    } catch (err) { toast(err.message, "bad"); }
    finally { cloneButton.disabled = false; }
  });
  const cloneCard = el("div", { class: "card" },
    el("h3", {}, "Clone a voice"),
    el("div", { class: "hint" }, "A 10–30 second clip of clean speech. Listen to it and mark the segment the voice is " +
      "cloned from — or leave it whole, and its silent edges are cut as Load Reference Audio does. The voice is saved " +
      "in the project under the name you give, and a take of the model speaking the transcript is baked into its file, " +
      "so you can hear how the voice was generated."),
    el("div", { class: "row" }, fileInput, transcribeButton),
    cloneStatus,
    clipPlayer,
    transcriptBox,
    el("div", { class: "row" }, cloneButton),
    cloneResult);

  // design and clone share one line when there is room for them, and stack when there is not
  section.append(el("div", { class: "two-col" }, designCard, cloneCard));
  // the dropdowns are in the document now: their changes refresh the prompt on the spot
  section.querySelectorAll("[data-design]").forEach((input) => input.addEventListener("change", updatePromptPreview));
  updatePromptPreview();

  refreshVoiceList();
}

// «Import voice»: a voice file from another folder, copied into the project's voices under a name
function importVoiceButton() {
  const input = el("input", { type: "file", accept: ".safetensors", style: "display:none" });
  const button = el("button", { class: "btn", title: "Add an existing voice file from another folder to the project" }, "⇧ Import voice");
  button.addEventListener("click", () => input.click());
  input.addEventListener("change", async () => {
    const file = input.files[0];
    if (!file) return;
    // pre-fill the voice name with the file's own name (without the extension): edit it if you must,
    // or just press Import to keep it
    const suggested = file.name.replace(/\.safetensors$/i, "");
    const name = await promptModal("Import voice", "the name for this voice in the project", "Import", suggested);
    if (!name) { input.value = ""; return; }
    try {
      const response = await fetch(`/drama3/app/voice_import?project=${encodeURIComponent(state.project)}&name=${encodeURIComponent(name)}`, { method: "POST", body: file });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || "the import failed");
      toast(`Voice ${name} imported`);
      refreshVoiceList();
    } catch (err) { toast(err.message, "bad"); }
    input.value = "";
  });
  return el("span", { class: "row" }, input, button);
}

async function refreshVoiceList() {
  const grid = $("#voice-grid");
  if (!grid || !state.project) return;
  try {
    const data = await api(`voices?project=${encodeURIComponent(state.project)}`);
    const names = data.project || [];
    if (!names.length) {
      grid.replaceChildren(el("div", { class: "muted" }, "The project has no voices yet — design one, clone one or import one."));
      return;
    }
    grid.replaceChildren(...names.map((name) => {
      const play = el("button", { class: "btn mini", title: "Play this voice" }, "▶");
      play.addEventListener("click", async () => {
        try { await togglePlay(name, play, () => postBlob("voice_preview", { project: state.project, name })); }
        catch (err) { toast(err.message, "warn"); }
      });
      const info = el("div", { class: "transcript", hidden: true });
      const toggle = el("button", { class: "btn mini", title: "Show the transcript", onclick: async () => {
        if (!info.hidden) { info.hidden = true; return; }
        try {
          const result = await api("voice_info", { project: state.project, name });
          info.textContent = result.transcript || "(no transcript)";
          info.hidden = false;
        } catch (err) { toast(err.message, "bad"); }
      } }, "T");
      const rename = el("button", { class: "btn mini", title: "Rename the voice", onclick: async () => {
        const current = name.replace(/\.safetensors$/, "");
        const next = await promptModal("Rename voice", "the name you will know this voice by", "Rename");
        if (!next || next === current) return;
        try {
          await api("voice_rename", { project: state.project, name, new_name: next });
          refreshVoiceList();
          toast(`Voice renamed to ${next}`);
        } catch (err) { toast(err.message, "bad"); }
      } }, "✎");
      const del = el("button", { class: "btn mini danger", title: "Delete the voice from the project", onclick: async () => {
        if (!await confirmModal("Delete voice?", `Voice ${name} will be deleted from the project.`)) return;
        try { await api("voice_delete", { project: state.project, name }); refreshVoiceList(); }
        catch (err) { toast(err.message, "bad"); }
      } }, "✕");
      return el("div", { class: "voice-card" },
        el("div", { class: "name" }, name.replace(/\.safetensors$/, "")), info,
        el("div", { class: "acts" }, play, toggle, rename, el("span", { class: "grow" }), del));
    }));
  } catch (err) {
    grid.replaceChildren(el("div", { class: "error-text" }, err.message));
  }
}

// ---- Generate: the script, the voices per speaker, the settings, the take

function speakersOf(text) {
  // always in numeric order (0, 1, 2 …), never the order they first appear in the script — a stable order avoids mix-ups
  return [...new Set([...String(text || "").matchAll(/<\|speaker:(\d+)\|>/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
}

function renderGenerate(section) {
  const chapter = state.chapter;
  if (!chapter) { renderNoChapter(section); return; }
  const scriptBox = el("textarea", { id: "script", spellcheck: "false",
    placeholder: "<|speaker:0|> Hello everyone! [small laugh] ...\n<|speaker:1|> Where does this effect come from?" });
  scriptBox.value = chapter.script || "";
  const lintBox = el("div", { class: "column", style: "display:flex;flex-direction:column;gap:5px" });
  const speakersBox = el("div", { style: "display:flex;flex-direction:column;gap:7px" });
  const progress = el("div", { class: "progress", hidden: true },
    el("div", { class: "stage", id: "gen-stage" }), el("div", { class: "bar" }, el("div")));

  let lintTimer = null;
  const runLint = () => {
    clearTimeout(lintTimer);
    lintTimer = setTimeout(async () => {
      try {
        const result = await api("check_script", { text: scriptBox.value });
        lintBox.replaceChildren(...(result.issues.length ? result.issues.map((issue) =>
          el("div", { class: "lint-item" },
            el("span", { class: `mark ${issue.level === "error" ? "error-text" : "warn-text"}` }, issue.level === "error" ? "✖" : "⚠"),
            el("span", {}, issue.message)))
          : [el("div", { class: "good-text small" }, "The script has no errors ✓")]));
      } catch { /* linting is a convenience */ }
    }, 400);
  };

  const voiceOptions = async () => {
    const data = await api(`voices?project=${encodeURIComponent(state.project)}`);
    // only the project's own voices — generation draws its speakers from the project, nothing else
    return data.project || [];
  };

  const rebuildSpeakers = async () => {
    const speakers = speakersOf(scriptBox.value);
    const voices = await voiceOptions().catch(() => []);
    const map = chapter.speakers || {};
    speakersBox.replaceChildren(...speakers.map((speaker) => {
      const select = el("select", { title: "This speaker's voice, from the project's voices folder" },
        el("option", { value: "" }, "— no voice (the model invents one) —"),
        ...voices.map((name) => el("option", { value: name, selected: map[String(speaker)]?.voice === name }, name)));
      // listen to the voice before choosing it
      const play = el("button", { class: "btn mini", title: "Play the selected voice" }, "▶");
      play.addEventListener("click", async () => {
        if (!select.value) { toast("Pick a voice first", "warn"); return; }
        try { await togglePlay(select.value, play, () => postBlob("voice_preview", { project: state.project, name: select.value })); }
        catch (err) { toast(err.message, "warn"); }
      });
      select.addEventListener("change", () => {
        const speakers = { ...(state.chapter?.speakers || {}) };
        speakers[String(speaker)] = { ...(speakers[String(speaker)] || {}), voice: select.value || "" };
        if (state.chapter) state.chapter.speakers = speakers;
        queueSave({ speakers });
      });
      return el("div", { class: "speaker-row" },
        el("span", { class: "tag" }, `<|speaker:${speaker}|>`), select, play);
    }));
    if (!speakers.length) {
      speakersBox.replaceChildren(el("div", { class: "muted small" },
        "The script carries no <|speaker:N|> tags yet — the text will be voiced as speaker 0."));
    }
  };

  scriptBox.addEventListener("input", () => {
    queueSave({ script: scriptBox.value });
    runLint();
    rebuildSpeakers();
  });

  const generateSettings = generateSettingsOf(state.projectData?.data?.settings);
  const seedBox = el("input", { type: "number", min: "0", placeholder: "random" });
  const dice = el("button", { class: "btn mini", title: "Random seed", onclick: () => { seedBox.value = String(Math.floor(Math.random() * (1 << 31))); } }, "🎲");
  const modeBox = el("select", {}, ...state.options.speaker_modes.map((v) =>
    el("option", { value: v, selected: (generateSettings.speakers || "one take per line") === v }, v)));
  const numberField = (key, label, step, min, max) => el("div", { class: "field" },
    el("label", {}, label),
    el("input", { type: "number", "data-gs": key, step, min, max, value: generateSettings[key] ?? 0 }));
  const splitBox = el("input", { type: "checkbox", checked: !!generateSettings.split_long_text });
  // "As default settings": while it is checked the generation runs on the project's defaults and the
  // per-take fields stay hidden; Seed is the one field always on screen
  const defaultBox = el("input", { type: "checkbox", checked: true,
    title: "Use the project's default generation settings and hide the per-take fields" });

  const collectSettings = () => {
    const seed = seedBox.value.trim() === "" ? null : Number(seedBox.value);
    // the checkbox on: the per-take fields are hidden, so the project's defaults go as they are
    if (defaultBox.checked) return { ...generateSettings, seed };
    const settings = {};
    section.querySelectorAll("[data-gs]").forEach((input) => { settings[input.getAttribute("data-gs")] = Number(input.value); });
    settings.speakers = modeBox.value;
    settings.split_long_text = splitBox.checked;
    settings.seed = seed;
    return settings;
  };

  const generateButton = el("button", { class: "btn primary" }, "🎬 Generate");
  const continueButton = el("button", { class: "btn", title: "Generate a new block as a continuation of the current take: the model hears its end" }, "⤵ Continue");
  continueButton.disabled = !chapter.base_take;

  const doGenerate = async (continueFrom) => {
    await flushSave();
    const text = scriptBox.value.trim();
    if (!text) { toast("The script is empty", "warn"); return; }
    // speakers without a voice: offer to generate and save one from their first line, so they stay the same
    // across the whole project; «No» leaves the model's improvised voice as it is
    const projectVoices = (state.projectData?.data?.settings || {}).speaker_voices || {};
    const chapterVoices = chapter.speakers || {};
    const voiceless = speakersOf(text).filter((speaker) =>
      !projectVoices[String(speaker)] && !(chapterVoices[String(speaker)] || {}).voice);
    let saveGeneratedVoices = false;
    if (voiceless.length) {
      saveGeneratedVoices = await new Promise((resolve) => {
        const m = modal({
          title: "Save generated voices?",
          body: el("div", {}, `Speaker(s) ${voiceless.map((s) => `<|speaker:${s}|>`).join(", ")} have no voice yet. ` +
            "Generate and save a voice for them from their first line, so the speaker keeps the same voice across " +
            "the whole project?"),
          buttons: [el("button", { class: "btn", onclick: () => { m.close(); resolve(false); } }, "No, leave it random"),
            el("button", { class: "btn primary", onclick: () => { m.close(); resolve(true); } }, "Yes, save voices")],
        });
      });
    }
    generateButton.disabled = continueButton.disabled = true;
    progress.hidden = false;
    $("#gen-stage").textContent = "Generating…";
    try {
      const result = await apiJob("generate", { project: state.project, chapter: state.current, text, settings: collectSettings(), continue_from: continueFrom || null, save_generated_voices: saveGeneratedVoices },
        (seconds, stage) => { $("#gen-stage").textContent = `${stage || "Generating"}… ${seconds}s`; },
        continueFrom ? "Continue" : "Generate");
      if (saveGeneratedVoices) {
        // the generation saved new voices into the project: reload its data so the Speakers list shows them at once
        state.projectData = await api("project/open", { name: state.project });
      }
      toast(`Done: ${result.take} · seed ${result.seed}`);
      await refreshChapter();
      await loadChapterTake();
      switchTab("timeline");
    } catch (err) {
      toast(err.message, "bad");
    } finally {
      generateButton.disabled = continueButton.disabled = false;
      progress.hidden = true;
    }
  };
  generateButton.addEventListener("click", () => doGenerate(null));
  continueButton.addEventListener("click", () => doGenerate(chapter.base_take));

  section.append(el("div", { class: "card" },
    el("h3", {}, "Script"),
    el("div", { class: "hint" }, "Tags <|speaker:N|>, cues [sighs], [laughs], styles [with bright excitement]. Errors appear right here, below."),
    scriptBox, lintBox));
  // the per-speaker voice assignment moved to the Project tab (Speakers, under Chapters): one voice per speaker
  // across the whole project, instead of a per-chapter list here
  // the detail fields group into one compact column; the "As default settings" checkbox hides them
  const detailFields = el("div", { style: "display:flex;flex-direction:column;gap:8px" },
    el("div", { class: "field" }, el("label", {}, "Dialogue mode"), modeBox),
    numberField("temperature", "temperature", "0.05", "0", "2"),
    numberField("top_p", "top_p", "0.05", "0.05", "1"),
    numberField("top_k", "top_k", "1", "0", "4096"),
    numberField("max_frames", "max_frames", "1", "0", "8192"),
    numberField("voice_guidance", "voice_guidance", "0.25", "0", "3"),
    el("div", { class: "field inline" }, el("label", {}, "Split long text"), splitBox));
  const applyDefaultView = () => { detailFields.hidden = defaultBox.checked; };
  defaultBox.addEventListener("change", applyDefaultView);
  applyDefaultView();

  section.append(el("div", { class: "card" },
    el("h3", {}, "Generation settings"),
    el("div", { class: "row" }, defaultBox,
      el("label", { class: "small" }, "As default settings"),
      el("span", { class: "muted small" }, "the project's defaults are used — untick to adjust them per take")),
    el("div", { class: "gen-settings" },
      el("div", { class: "field" }, el("label", {}, "Seed"), el("div", { class: "row" }, seedBox, dice)),
      detailFields),
    el("div", { class: "row" }, generateButton, continueButton, progress)));

  runLint();
  rebuildSpeakers();
}

// ---- Timeline: the editor core's preview and window, the chapter's takes

// bake all of a chapter's segment edits into one take — the edited timeline as if the model had generated it whole
async function bakeTimeline() {
  if (!state.project || !state.current || !state.chapter?.take) { toast("This chapter has no timeline to bake", "warn"); return; }
  try {
    const result = await apiJob("bake", { project: state.project, chapter: state.current }, null, "Bake");
    const skipped = result.skipped && result.skipped.length ? ` · ${result.skipped.length} could not go in` : "";
    toast(`Baked ${result.baked} edit(s) into one take${skipped}`);
    // baking commits the edits into the take for good: the undo history must not reach back before it, so clear it
    // and let the reload read the now-spent edits as the new starting point (preserveHistory off, so the reload
    // itself does not keep an old history either)
    state.view.preserveHistory = false;
    state.view.undoStack = [];
    state.view.redoStack = [];
    await refreshChapter();
    await loadChapterTake();
    renderSection();
  } catch (err) { toast(err.message, "bad"); }
}

// one voice's whole track over again on the current timeline: a batch of the per-line regenerations — the timeline's
// structure and the other voices stay as they are. The popup picks the track first, then the voice to regenerate it
// with: one of the project's voices, or the one the track already carries; after the regeneration the track is
// assigned the voice that spoke it.
async function regenerateSpeakerModal() {
  const chapter = state.chapter;
  if (!chapter || !chapter.take) { toast("This chapter has no timeline to regenerate", "warn"); return; }
  const speakers = chapter.take.speakers || [];
  if (!speakers.length) { toast("The timeline has no voices", "warn"); return; }
  const projectVoices = (state.projectData?.data?.settings || {}).speaker_voices || {};
  const chapterVoices = chapter.speakers || {};
  const voiceOf = (speaker) => (chapterVoices[String(speaker)] || {}).voice || projectVoices[String(speaker)] || "";
  let projectVoiceNames = [];
  try { projectVoiceNames = (await api(`voices?project=${encodeURIComponent(state.project)}`)).project || []; }
  catch (_) {}
  const speakerBox = el("select", {});
  for (const speaker of speakers) {
    const voice = voiceOf(speaker);
    speakerBox.append(el("option", { value: speaker },
      `Speaker ${speaker} — ${voice || "no voice (each line keeps its own audio as the reference)"}`));
  }
  const keepOption = el("option", { value: "" });
  const voiceBox = el("select", { title: "The voice the track is regenerated with — one of the project's voices, " +
    "or the one the track already carries" }, keepOption,
    ...projectVoiceNames.map((name) => el("option", { value: name }, name)));
  // the first option follows the chosen track: its current voice when it has one, its own audio when it has none
  const syncKeepOption = () => {
    const voice = voiceOf(parseInt(speakerBox.value, 10));
    keepOption.textContent = voice ? `— the track's voice (${voice}) —` : "— no voice: each line keeps its own audio —";
    voiceBox.value = "";
  };
  speakerBox.addEventListener("change", syncKeepOption);
  syncKeepOption();
  const hearBox = el("input", { type: "checkbox", checked: true });
  const seedBox = el("input", { type: "number", placeholder: "random" });
  const m = modal({
    title: "Regenerate a voice's track",
    body: el("div", { style: "display:flex;flex-direction:column;gap:10px" },
      el("div", { class: "hint" }, "Every line the chosen track speaks is generated again, one line after " +
        "another in a single run — each hearing the ones before it, on the project's generation settings, so " +
        "the voice stays the same across the whole track. A conform take is created first: everything the " +
        "timeline does now is baked into it, the regeneration goes in on top, the undo history starts clean and " +
        "holds this regeneration alone — and the chapter switches to the new take when the pass is done. The " +
        "other voices stay as they are; afterwards the track keeps the voice that spoke it."),
      el("div", { class: "field" }, el("label", {}, "Track"), speakerBox),
      el("div", { class: "field" }, el("label", {}, "Voice"), voiceBox),
      el("label", { class: "row small" }, hearBox,
        el("span", {}, "Hear the line before — the line right before the track's first one also goes in as context; within the pass every take already hears the ones before it")),
      el("div", { class: "field" }, el("label", {}, "Seed"), seedBox)),
    buttons: [el("button", { class: "btn", onclick: () => m.close() }, "Cancel"),
      el("button", { class: "btn primary", onclick: doRegen }, "Regenerate")],
  });
  async function doRegen() {
    const speaker = parseInt(speakerBox.value, 10);
    if (Number.isNaN(speaker)) { toast("Pick a voice", "warn"); return; }
    const seedText = seedBox.value.trim();
    const seed = seedText === "" ? null : parseInt(seedText, 10);
    // the chosen voice wins; without one the track's current voice regenerates it, and without that the first
    // generated line stands in for a voice
    const used = voiceBox.value.trim() || voiceOf(speaker) || null;
    m.close();
    // the server bakes the timeline into a conform take first: the undo history starts clean and holds this
    // regeneration alone. The timeline as it is now becomes that one undo step back
    const preState = state.view?.take ? {
      edits: "{}",
      analysis: JSON.stringify(state.view.take.analysis),
      buffer: state.view.take.buffer,
    } : null;
    try {
      const result = await apiJob("regenerate_speaker", { project: state.project, chapter: chapter.id,
        speaker, ref_voice: used, seed, hear_before: hearBox.checked }, null, "Regenerate a voice");
      toast(`Regenerated ${result.lines} line(s) for speaker ${speaker}`
        + (used ? ` — the track now carries ${used}` : "")
        + (result.take ? ` — the timeline is now take ${result.take}` : ""));
      // the assignment lives in the project's settings: reload them so the Speakers card shows the new voice
      if (used) { try { state.projectData = await api("project/open", { name: state.project }); } catch (_) {} }
      await refreshChapter();
      await loadChapterTake();
      // the conform take is the chapter's current take now; the undo window holds the regeneration alone
      state.view.preserveHistory = false;
      state.view.undoStack = preState ? [preState] : [];
      state.view.redoStack = [];
      state.view.emit();
      renderSection();
    } catch (err) {
      toast(err.message, "bad");
      // the server may have baked the conform take before it failed: re-read the chapter so the screen agrees
      try { await refreshChapter(); await loadChapterTake(); renderSection(); } catch (_) {}
    }
  }
}

function renderTimeline(section) {
  const chapter = state.chapter;
  if (!chapter) { renderNoChapter(section); return; }
  section.append(el("div", { class: "card", id: "timeline-holder" },
    el("h3", {}, `Chapter: ${chapter.id}`),
    el("div", { class: "hint" }, "The player below is the editor itself: «Edit» opens the full window (tracks per voice, " +
      "pauses, Cut/Regenerate/Split, Check, Export)."),
    state.preview.root));

  if (chapter.take) {
    const tlInfo = el("span", {}, `Duration: ${fmtTime(chapter.take.duration)} · lines: ${chapter.take.lines} · voices: ${chapter.take.speakers.length}`);
    // the download decodes the timeline from the take's codes in the project's audio quality — full
    // quality, not the light working copy the editor keeps
    const af = (state.projectData?.data?.settings || {}).audio_format || "wav";
    const afExt = (state.options.audio_formats || []).find((f) => f.id === af)?.ext || "wav";
    const tlWav = el("a", { class: "btn", href: `/drama3/app/timeline_audio?project=${encodeURIComponent(state.project)}&chapter=${encodeURIComponent(chapter.id)}&af=${encodeURIComponent(af)}`, download: `timeline.${afExt}` }, `⇩ timeline.${afExt}`);
    const tlOpen = el("button", { class: "btn primary", onclick: openEditorWindow }, "✎ Open the editor");
    const tlRegen = el("button", { class: "btn", onclick: regenerateSpeakerModal,
      title: "Regenerate every line of one voice in that voice's reference — the timeline keeps its structure" },
      "⟳ Regenerate a voice");
    const tlBake = el("button", { class: "btn", onclick: bakeTimeline,
      title: "Bake all the edits — regenerations, splits, cuts, insertions — into one new take, as if the model had " +
        "generated the edited timeline in a single run. The edits go into the baked codes." },
      "🔥 Bake");
    // the Refresh button is gone: the timeline and the Current timeline block follow edits on their own
    section.append(el("div", { class: "card" },
      el("h3", {}, "Current timeline"),
      el("div", { class: "row" }, tlInfo, el("span", { class: "grow" }), tlWav),
      el("div", { class: "row" }, tlOpen, tlRegen, tlBake)));
  }

  const takes = chapter.takes || [];
  if (takes.length) {
    const mergeButton = el("button", { class: "btn mini", title: "Join several takes into one new take, in the order listed" }, "⨉ Merge takes…");
    mergeButton.addEventListener("click", () => mergeTakesModal(takes, chapter));
    section.append(el("div", { class: "card" },
      el("h3", {}, "Chapter takes"),
      el("div", { class: "hint" }, "Every generation is kept; an older take can come back — the segment edits (Regenerate/Insert) reset with it."),
      el("div", { class: "row" }, mergeButton),
      el("div", { class: "take-list" }, ...takes.map((take) => {
        const on = take === chapter.base_take;
        return el("div", { class: `take-item ${on ? "on" : ""}` },
          el("span", { class: "grow" }, take + (on ? " · current" : "")),
          on ? null : el("button", { class: "btn mini", onclick: async () => {
            try {
              await apiJob("chapter/set_take", { project: state.project, chapter: chapter.id, take }, null, "Switch take");
              await refreshChapter();
              await loadChapterTake();
              renderSection();
              toast("The take is current again");
            } catch (err) { toast(err.message, "bad"); }
          } }, "Make current"),
          el("button", { class: "btn mini danger", title: "Delete this take for good", onclick: async () => {
            if (!await confirmModal("Delete take", `Delete ${take} for good?` +
              (on ? " The newest take left becomes current; with no takes left the chapter has no timeline." : ""))) return;
            try {
              await apiJob("chapter/delete_take", { project: state.project, chapter: chapter.id, take }, null, "Delete take");
              await refreshChapter();
              await loadChapterTake();
              renderSection();
              toast("The take is deleted");
            } catch (err) { toast(err.message, "bad"); }
          } }, "✕"));
      }))));
  }
}

/** Join the checked takes into one new take: the codes concatenate in the order they are listed, the chapter's own
 *  edits go in with the take they were made on, and the merged take becomes current. */
function mergeTakesModal(takes, chapter) {
  const boxes = takes.map((take) => el("input", { type: "checkbox" }));
  const deleteBox = el("input", { type: "checkbox" });
  const m = modal({
    title: "Merge takes",
    body: el("div", { style: "display:flex;flex-direction:column;gap:6px" },
      el("div", { class: "muted small" }, "The checked takes join into one new take, in the order they are listed. " +
        "The merged take becomes the chapter's current one and its timeline is rendered."),
      ...takes.map((take, i) => el("label", { class: "row small" }, boxes[i],
        el("span", {}, take + (take === chapter.base_take ? " · current" : "")))),
      el("label", { class: "row small" }, deleteBox, el("span", {}, "Remove the merged takes afterwards"))),
    buttons: [el("button", { class: "btn", onclick: () => m.close() }, "Cancel"),
      el("button", { class: "btn primary", onclick: async () => {
        const picked = takes.filter((_, i) => boxes[i].checked);
        if (picked.length < 2) { toast("Pick at least two takes to merge", "warn"); return; }
        m.close();
        try {
          await apiJob("chapter/merge_takes", { project: state.project, chapter: chapter.id,
            takes: picked, delete_sources: deleteBox.checked }, null, "Merge takes");
          await refreshChapter();
          await loadChapterTake();
          renderSection();
          toast("The takes are merged into one");
        } catch (err) { toast(err.message, "bad"); }
      } }, "Merge")],
  });
}

// ---- Check: the script's own errors and Qwen3-ASR's, each playable and regeneratable

function renderCheck(section) {
  const chapter = state.chapter;
  if (!chapter) { renderNoChapter(section); return; }
  // the script the check listens against: built from the timeline itself, not typed by hand — inserted fragments
  // and a continuation are part of what the timeline speaks, so the field shows exactly that and stays read-only
  const scriptBox = el("textarea", { rows: "6", spellcheck: "false", readOnly: true });
  const scriptNote = el("div", { class: "muted small" });
  const scriptIssues = el("div", { style: "display:flex;flex-direction:column;gap:5px" });

  const runScriptCheck = async (text) => {
    try {
      const result = await api("check_script", { text });
      scriptIssues.replaceChildren(...(result.issues.length ? result.issues.map((issue) =>
        el("div", { class: "lint-item" },
          el("span", { class: `mark ${issue.level === "error" ? "error-text" : "warn-text"}` }, issue.level === "error" ? "✖" : "⚠"),
          el("span", {}, issue.message)))
        : [el("div", { class: "good-text small" }, "The script has no errors ✓")]));
    } catch (err) { scriptIssues.replaceChildren(el("div", { class: "error-text" }, err.message)); }
  };
  section.append(el("div", { class: "card" },
    el("h3", {}, "Script errors"),
    el("div", { class: "hint" }, "The timeline's own script — every line the timeline speaks, so inserted fragments " +
      "and a continuation are in it. Not editable: the Generate tab owns the script. Checked: speaker tags, " +
      "structural tokens, unclosed <cue>...</cue> notes and lines without a tag in a dialogue."),
    scriptBox, scriptNote, scriptIssues));
  (async () => {
    try {
      const info = await api(`timeline_script?project=${encodeURIComponent(state.project)}&chapter=${encodeURIComponent(chapter.id)}`);
      scriptBox.value = info.script || "";
      scriptNote.textContent = info.source === "timeline"
        ? `Built from the current timeline — ${info.lines} line(s).`
        : "The chapter has no rendered timeline yet — its script is shown.";
      if (info.script) await runScriptCheck(info.script);
      else scriptIssues.replaceChildren(el("div", { class: "muted small" }, "Nothing to check yet."));
    } catch (err) { scriptNote.textContent = err.message; }
  })();

  const resultsBox = el("div", { style: "display:flex;flex-direction:column;gap:9px" });
  const statusBox = el("div", { class: "muted small" });
  const runButton = el("button", { class: "btn primary", title: "Qwen3-ASR listens to every line and compares it with the script" }, "🗣 Check the voice-over");
  runButton.addEventListener("click", async () => {
    if (!chapter.take) { toast("Generate the timeline first", "warn"); return; }
    runButton.disabled = true;
    resultsBox.replaceChildren();
    const lines = chapter.take.lines;
    const results = [];
    try {
      for (let i = 0; i < lines; i++) {
        statusBox.textContent = `Checking line ${i + 1} / ${lines}…`;
        try {
          results.push(await apiJob("check", { project: state.project, chapter: chapter.id, line: i }, null, "Check voice-over"));
        } catch (err) {
          results.push({ line: i, error: err.message });
        }
      }
    } finally {
      runButton.disabled = false;
      statusBox.textContent = "";
    }
    const flagged = results.filter((r) => r.error || (r.missing?.length || r.extra?.length || r.repeated?.length));
    resultsBox.replaceChildren(
      el("div", {}, el("b", {}, `Lines checked: ${results.length}`),
        flagged.length ? el("span", { class: "warn-text" }, ` · need attention: ${flagged.length}`)
          : el("span", { class: "good-text" }, " · every line matches the script")),
      ...flagged.map(renderCheckItem));
  });
  section.append(el("div", { class: "card" },
    el("h3", {}, "Spoken-word errors (ASR)"),
    el("div", { class: "hint" }, "Every flagged line can be played or regenerated right here."),
    el("div", { class: "row" }, runButton, statusBox),
    resultsBox));

  function renderCheckItem(result) {
    const line = result.line ?? 0;
    const play = el("button", { class: "btn mini", title: "Play the line" }, "▶");
    play.addEventListener("click", async () => {
      try {
        await togglePlay(`${chapter.id}:${line}`, play,
          () => apiBlob(`line_audio?project=${encodeURIComponent(state.project)}&chapter=${encodeURIComponent(chapter.id)}&line=${line}`));
      } catch (err) { toast(err.message, "bad"); }
    });
    const regen = el("button", { class: "btn mini", title: "Regenerate the line in its voice", onclick: () => openInlineRegen(result, panel) }, "⟳ Regenerate");
    const findings = [];
    if (result.error) findings.push(el("div", { class: "error-text small" }, result.error));
    else {
      if (result.missing?.length) findings.push(el("div", { class: "warn-text small" }, `Missing: ${result.missing.join(", ")}`));
      if (result.extra?.length) findings.push(el("div", { class: "warn-text small" }, `Added: ${result.extra.join(", ")}`));
      if (result.repeated?.length) findings.push(el("div", { class: "warn-text small" }, `Repeated: ${result.repeated.join(", ")}`));
    }
    const panel = el("div");
    return el("div", { class: "check-item" },
      el("div", { class: "row" },
        el("b", {}, `Line ${line + 1}`),
        result.error ? null : el("span", { class: "muted small" }, `coverage ${(result.ratio * 100).toFixed(0)}%`),
        el("span", { class: "grow" }), play, regen),
      el("div", { class: "words small" }, "Script: ", el("span", {}, result.expected || "—")),
      result.spoken ? el("div", { class: "spoken small" }, "Heard: ", result.spoken) : null,
      ...findings, panel);
  }

  // the inline regeneration: a candidate the user listens to before it replaces the line
  async function openInlineRegen(result, panel) {
    const line = result.line ?? 0;
    const promptBox = el("textarea", { rows: "3" });
    promptBox.value = result.expected || "";
    const seedBox = el("input", { type: "number", min: "0", placeholder: "random" });
    const status = el("div", { class: "muted small" });
    const resultArea = el("div");
    const generate = el("button", { class: "btn primary mini" }, "⟳ Generate");
    generate.addEventListener("click", async () => {
      generate.disabled = true;
      resultArea.replaceChildren();
      try {
        const data = await apiJob("regenerate", { project: state.project, chapter: state.current, line,
          text: promptBox.value.trim(), seed: seedBox.value.trim() === "" ? null : Number(seedBox.value) }, null, "Regenerate line");
        const accept = el("button", { class: "btn primary mini", onclick: async () => {
          accept.disabled = true;
          try {
            await api("accept_regenerate", { project: state.project, chapter: state.current, file: data.codes });
            const replacements = (state.edits.replacements || []).filter((r) => r.line !== (result.orig ?? line));
            replacements.push({ line: result.orig ?? line, file: data.codes, text: data.text });
            state.edits = { ...state.edits, replacements };
            await apiJob("render", { project: state.project, chapter: state.current, edits: state.edits }, null, "Render timeline");
            await refreshChapter();
            await loadChapterTake();
            toast("The line is regenerated");
            panel.replaceChildren();
          } catch (err) { toast(err.message, "bad"); accept.disabled = false; }
        } }, "✓ Apply");
        resultArea.replaceChildren(
          el("div", {}, el("audio", { controls: "controls", src: viewUrl(data.audio.filename, data.audio.subfolder, data.audio.type) })),
          el("div", { class: "row" }, el("span", { class: "muted small" }, `seed ${data.seed} · ${fmtTime(data.duration)}`),
            el("span", { class: "grow" }), generate, accept));
      } catch (err) {
        status.textContent = err.message;
        resultArea.replaceChildren(generate);
      } finally {
        generate.disabled = false;
      }
    });
    panel.replaceChildren(
      el("div", { class: "regen-panel" },
        el("div", { class: "muted small" }, "The model hears this segment's codes as its voice reference — the voice stays. " +
          "The text or the seed can change."),
        promptBox,
        el("div", { class: "row" }, el("span", { class: "muted small" }, "Seed"), seedBox,
          el("button", { class: "btn mini", onclick: () => { seedBox.value = String(Math.floor(Math.random() * (1 << 31))); } }, "🎲"),
          el("span", { class: "grow" }), generate),
        status, resultArea,
        el("div", { class: "row" }, el("span", { class: "grow" }),
          el("button", { class: "btn mini", onclick: () => panel.replaceChildren() }, "Close"))));
  }

  runScriptCheck();
}

// ---- Export: what goes out, where it lands, and how much it weighs

function backupCard() {
  const listBox = el("div", { style: "display:flex;flex-direction:column;gap:6px" });
  const refreshList = async () => {
    let backups = [];
    try { backups = (await api("backups")) || []; } catch (_) { backups = []; }
    const mine = backups.filter((b) => b.project === state.project);
    listBox.replaceChildren(...(mine.length
      ? mine.map((b) => el("div", { class: "file-line" },
          el("span", { class: "grow" }, `${b.name} · ${fmtSize(b.size)} · ${b.created.replace("T", " ")}`)))
      : [el("div", { class: "muted small" }, "No backups of this project yet.")]));
  };
  const button = el("button", { class: "btn", onclick: async () => {
    button.disabled = true;
    try {
      const result = await apiJob("backup", { project: state.project }, null, "Backup project");
      toast(`Backup created: ${result.name}`);
      await refreshList();
    } catch (err) { toast(err.message, "bad"); }
    finally { button.disabled = false; }
  } }, "💾 Create backup");
  const card = el("div", { class: "card" },
    el("h3", {}, "Backup"),
    el("div", { class: "hint" }, "The whole project as one compact file in output/drama3_project/backups, named " +
      "<project>_NNN.bak: project.json, the chapters and the voices. Exports can be rebuilt from the chapters, so " +
      "they are left out to keep the backup small. A backup is restored from the Restore window (＋ Project), which " +
      "can also load a .bak file from anywhere — a USB stick, another machine."),
    el("div", { class: "row" }, button),
    listBox);
  refreshList();
  return card;
}

function renderExport(section) {
  const chapters = state.chapters.filter((c) => c.id !== undefined);
  const scopeBoxes = {};
  const scope = (id, label, checked = false) => {
    const box = el("input", { type: "radio", name: "export-scope", checked });
    scopeBoxes[id] = box;
    return el("label", { class: "row small" }, box, el("span", {}, label));
  };
  const chaptersBox = el("div", { style: "display:flex;flex-direction:column;gap:6px" });
  const chapterChecks = chapters.map((chapter) => {
    const box = el("input", { type: "checkbox", checked: chapter.id === state.current });
    return { chapter, box, row: el("label", { class: "export-chapter" }, box,
      el("span", { class: "grow" }, `${chapter.id}`),
      el("span", { class: "muted small" }, chapter.take ? `${fmtTime(chapter.take.duration)} · ${chapter.take.speakers.length} voice(s)` : "no take")) };
  });
  chaptersBox.replaceChildren(...chapterChecks.map((c) => c.row));

  const parts = {};
  const partBox = (key, label) => {
    const box = el("input", { type: "checkbox", checked: true });
    parts[key] = box;
    return el("label", { class: "row small" }, box, el("span", {}, label));
  };
  // the XML's timebase: Resolve reads <timebase> as the sequence's frame rate — never as the audio rate — so the
  // export is timed in frames at the rate the editing project runs at
  const rateBox = el("select", { title: "The XMEML timebase — Resolve reads <timebase> as the sequence's frame rate, " +
    "so every clip's frames are timed at this rate; pick the frame rate of the editing project" });
  for (const fps of [24, 25, 30, 48, 50, 60]) {
    rateBox.append(el("option", { value: fps, selected: fps === 25 }, `${fps} fps`));
  }
  const estimate = el("div", { class: "muted small" });
  // the estimate follows the project's output audio quality: the format's own weight per hour, not the
  // uncompressed WAV one
  const audioFormatOf = () => (state.projectData?.data?.settings || {}).audio_format || "wav";
  const bytesPerSecond = () => {
    const f = (state.options.audio_formats || []).find((x) => x.id === audioFormatOf());
    return (f ? f.hour_bytes : 44100 * 2 * 3600) / 3600;
  };
  const updateEstimate = () => {
    const selected = selectedChapters();
    const second = bytesPerSecond();
    let bytes = 0;
    for (const { chapter } of selected) {
      const take = chapter.take;
      if (!take) continue;
      const one = take.duration * second;
      if (parts.mix.checked || parts.xml.checked) bytes += one;
      if (parts.voices.checked) bytes += one * Math.max(1, take.speakers.length);
      if (parts.xml.checked) bytes += 4096;
    }
    const format = audioFormatOf();
    estimate.textContent = `Approximate size: ≈ ${fmtSize(Math.round(bytes * 1.02))} in ${format.toUpperCase()}`
      + (format === "wav" ? " (a zip barely compresses WAV)" : "");
  };
  const selectedChapters = () => {
    // the whole-project scope exports every chapter, whatever the checkboxes say
    if (scopeBoxes.project.checked) return chapterChecks.slice();
    return chapterChecks.filter((c) => c.box.checked);
  };

  const resultBox = el("div", { class: "export-result" });
  const exportButton = el("button", { class: "btn primary" }, "⇩ Export");
  exportButton.addEventListener("click", async () => {
    const selected = selectedChapters();
    if (!selected.length) { toast("Pick at least one chapter", "warn"); return; }
    const partsValue = {};
    for (const [key, box] of Object.entries(parts)) partsValue[key] = box.checked;
    if (!Object.values(partsValue).some(Boolean)) { toast("Tick at least one part", "warn"); return; }
    exportButton.disabled = true;
    try {
      const result = await apiJob("export", { project: state.project,
        chapters: selected.map((c) => c.chapter.id), whole: scopeBoxes.project.checked, parts: partsValue,
        fps: parseInt(rateBox.value, 10) || 25 }, null, "Export");
      const download = (zipName) => el("a", { class: "btn mini", href: `/drama3/app/download?project=${encodeURIComponent(state.project)}&file=${encodeURIComponent("exports/" + zipName)}`, download: zipName }, "⇩ download");
      resultBox.replaceChildren(
        el("div", { class: "good-text" }, "Export ready — the archive is saved in the project's exports " +
          "folder and available here:"),
        ...(result.zips || []).map((zip) => el("div", { class: "file-line" },
          el("span", { class: "grow" }, `exports/${zip.name} · ${fmtSize(zip.size)}`
            + (zip.duration ? ` · ${fmtTime(zip.duration)}` : "")
            + ` · ${(zip.chapters || []).length} chapter(s)`),
          download(zip.name))),
        ...((result.skipped?.length || result.project?.skipped?.length)
          ? [el("div", { class: "muted small" },
              `No timeline to export, left out: ${[...(result.skipped || []), ...(result.project?.skipped || [])].join(", ")}`)]
          : []),
        el("div", { class: "muted small" }, `Project folder: output/${state.options.project_root}/${state.project}`));
      toast("Export ready");
    } catch (err) {
      toast(err.message, "bad");
    } finally {
      exportButton.disabled = false;
    }
  });

  section.append(el("div", { class: "card" },
    el("h3", {}, "What to export"),
    el("div", { class: "hint" }, "Every export is one archive in output/drama3_project/<project>/exports named " +
      "<project>_YYMMDD_HHMM.zip - archives of earlier exports stay. Inside, each chapter carries " +
      "<chapter>_mix, <chapter>_timeline, <chapter>_speakerN and <chapter>_transcription files: one chapter sits at the zip's root, " +
      "several chapters each in their own folder."),
    el("div", { class: "row" }, scope("selected", "Selected chapters (each in its own zip)", true), scope("project", "Whole project (one zip, a folder per chapter)")),
    chaptersBox,
    el("div", { class: "row" }, partBox("mix", "Mix (mix.wav)"), partBox("voices", "Voices (one stem per voice)"), partBox("xml", "FCP XML (timeline.xml)"), partBox("txt", "Transcription (txt)")),
    el("div", { class: "row small" }, el("span", {}, "XML timebase — the frame rate the timeline is timed at"), rateBox),
    estimate,
    el("div", { class: "row" }, exportButton),
    resultBox));
  // the radios and checkboxes exist now; wire them to the estimate
  [scopeBoxes.selected, scopeBoxes.project, ...chapterChecks.map((c) => c.box),
   ...Object.values(parts)].forEach((box) => box.addEventListener("change", updateEstimate));
  updateEstimate();
  section.append(backupCard());
}

// ----------------------------------------------------------------------------------------------------------------------------------
// boot

async function boot() {
  injectStyle();
  createEditor();
  $("#btn-new-project").addEventListener("click", createProject);
  // rescan the drama3_project folder: reload the project list and reopen the open project, so anything
  // that did not show up (a project added outside, a stale view) comes back
  $("#btn-refresh").addEventListener("click", async () => {
    const button = $("#btn-refresh");
    button.disabled = true;
    try {
      state.projects = await api("projects");
      renderProjectSelect();
      if (state.project && state.projects.includes(state.project)) await openProject(state.project);
      else if (state.projects.length) await openProject(state.projects[state.projects.length - 1]);
      toast(`Rescanned output/drama3_project — ${state.projects.length} project(s)`);
    } catch (err) { toast(err.message, "bad"); }
    finally { button.disabled = false; }
  });
  $("#project-select").addEventListener("change", async (e) => {
    try { await openProject(e.target.value); }
    catch (err) { toast(err.message, "bad"); e.target.value = state.project; }
  });
  $("#model-status").addEventListener("click", () => switchTab("project"));
  $("#model-toggle").addEventListener("click", toggleModels);
  $("#busy-cancel").addEventListener("click", async () => {
    const button = $("#busy-cancel");
    button.disabled = true;
    try {
      await api("cancel", {});
      toast("Cancelling — the job stops at its next step");
    } catch (err) {
      toast(err.message, "warn");
    } finally {
      button.disabled = false;
    }
  });
  buildTabs();
  try {
    state.options = await api("options");
    state.projects = await api("projects");
    renderProjectSelect();
    if (state.projects.length) {
      await openProject(state.projects[state.projects.length - 1]);
    } else {
      state.tab = "project";
      buildTabs();
      renderSection();
    }
  } catch (err) {
    toast(`Drama 3 Studio: ${err.message}`, "bad");
  }
}

boot();