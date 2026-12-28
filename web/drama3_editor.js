// The Drama 3 Editor node: the editor core (editor_core.js) on a ComfyUI node. The node keeps the editor's settings
// and edits in its hidden "edits" widget and the names of its last take's preview files in its properties; the server
// plans edits at /drama3/editor/plan, and "Use these edits" queues the workflow, which renders the same plan.

import { EditorView, EditorWindow, TakePreview, injectStyle, loadTake } from "./editor_core.js";

const { app } = window.comfyAPI.app;
const { api } = window.comfyAPI.api;

function viewUrl(name, subfolder, type) {
  return api.apiURL(`/view?${new URLSearchParams({ filename: name, subfolder, type })}`);
}

function hideWidget(w) {
  if (!w) return;
  w.hidden = true;
  w.computeSize = () => [0, -4];
}

async function requestPlan(analysis, edits) {
  const response = await api.fetchApi("/drama3/editor/plan", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ analysis, edits }),
  });
  if (!response.ok) throw new Error(`plan: HTTP ${response.status}`);
  return response.json();
}

async function requestRegenerate(body) {
  const response = await api.fetchApi("/drama3/editor/regenerate", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `regenerate: HTTP ${response.status}`);
  return data;
}

async function requestAcceptRegenerate(file) {
  const response = await api.fetchApi("/drama3/editor/accept_regenerate", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ file }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `accept: HTTP ${response.status}`);
  return data;
}

async function requestInsert(body) {
  const response = await api.fetchApi("/drama3/editor/insert", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `insert: HTTP ${response.status}`);
  return data;
}

async function requestCheck(body) {
  const response = await api.fetchApi("/drama3/editor/analyse", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `check: HTTP ${response.status}`);
  return data;
}

async function requestExport(body) {
  const response = await api.fetchApi("/drama3/editor/export", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `export: HTTP ${response.status}`);
  return data;
}

// the finished export arrives as one zip: the editor fetches it after the job reports done, and the browser's Save As
// puts it wherever its user wants
async function requestExportZip(id) {
  const response = await api.fetchApi(`/drama3/editor/export_zip?id=${encodeURIComponent(id)}`);
  if (!response.ok) throw new Error(`export_zip: HTTP ${response.status}`);
  return response.blob();
}

// the export runs as a job: /export answers with the job's id at once and the editor polls this until the result or
// the error arrives, so the progress bar can say which file is being written right now
async function requestExportStatus(id) {
  const response = await api.fetchApi(`/drama3/editor/export_status?id=${encodeURIComponent(id)}`);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `export_status: HTTP ${response.status}`);
  return data;
}

async function requestVoices() {
  const response = await api.fetchApi("/drama3/voices");
  if (!response.ok) return [];
  const data = await response.json().catch(() => []);
  return Array.isArray(data) ? data : [];
}

async function requestUploadVoice(file) {
  const response = await api.fetchApi(`/drama3/voice_upload?name=${encodeURIComponent(file.name)}`, {
    method: "POST", body: file,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `voice_upload: HTTP ${response.status}`);
  return data;
}

// the reference voices' ▶: the server renders the voice's built-in track (or a sample) as WAV for the picker to play
async function requestVoicePreview(name) {
  const response = await api.fetchApi("/drama3/voice_preview", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const err = new Error(data.error || `voice_preview: HTTP ${response.status}`);
    err.noTrack = !!data.no_track;
    throw err;
  }
  return response.blob();
}

app.registerExtension({
  name: "Drama3.Editor",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== "Drama3Editor") return;
    injectStyle();
    const onNodeCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = onNodeCreated?.apply(this, arguments);
      const node = this;
      const editsW = this.widgets?.find((w) => w.name === "edits");
      hideWidget(editsW);
      const readEdits = () => { try { return JSON.parse(editsW?.value || "{}"); } catch { return {}; } };
      const writeEdits = (edits) => {
        if (!editsW) return;
        editsW.value = JSON.stringify(edits);
        editsW.callback?.(editsW.value);
        node.setDirtyCanvas?.(true, true);
      };
      const view = new EditorView({ readEdits, writeEdits, apply: () => queueOnlyNode(app, this), plan: requestPlan,
        regenerate: requestRegenerate, acceptRegenerate: requestAcceptRegenerate, insert: requestInsert,
        check: requestCheck, exporter: requestExport,
        exportStatus: requestExportStatus, exportZip: requestExportZip,
        listVoices: requestVoices, uploadVoice: requestUploadVoice,
        previewVoice: requestVoicePreview, viewUrl,
        takeName: () => (node.properties?.drama3_editor?.audio || "").replace(/\.wav$/, ""),
        modelConnected: () => (node.inputs || []).some((input) => input.name === "model" && input.link != null) });
      this.drama3View = view;
      let window_ = null;
      const preview = new TakePreview(view, {
        emptyText: "Run the workflow to hear, read and edit the take here.",
        onOpen: () => { if (!window_) window_ = new EditorWindow(view, () => { window_ = null; view.emit(); }); },
      });
      for (const type of ["pointerdown", "wheel"]) preview.root.addEventListener(type, (e) => e.stopPropagation());
      const widget = this.addDOMWidget("drama3_editor", "div", preview.root, { serialize: false, getMinHeight: () => 190 });
      widget.serialize = false;
      if (!this.size || this.size[0] < 420 || this.size[1] < 300) this.setSize([Math.max(this.size?.[0] ?? 0, 460), Math.max(this.size?.[1] ?? 0, 320)]);

      let loaded = null;
      const load = async (entry) => {
        if (loaded === entry.audio + entry.analysis) { await view.replan(); return; }
        preview.setStatus("Loading the take...");
        try {
          await loadTake(view, viewUrl(entry.analysis, entry.subfolder, entry.type), viewUrl(entry.audio, entry.subfolder, entry.type));
          loaded = entry.audio + entry.analysis;
          preview.setStatus(null);
          window_?.renderAll();
        } catch (err) {
          preview.setStatus("The take's preview is gone (ComfyUI empties its temp folder on restart). Run the workflow again.");
          console.warn("Drama 3 Editor:", err);
        }
      };

      const onExecuted = this.onExecuted;
      this.onExecuted = function (output) {
        onExecuted?.apply(this, arguments);
        const entry = output?.drama3_editor?.[0];
        if (!entry) return;
        this.properties = this.properties || {};
        this.properties.drama3_editor = entry;
        this.properties.drama3_voices = output?.drama3_voices || [];
        this.properties.drama3_regen = !!output?.drama3_regen?.[0];
        view.regen = this.properties.drama3_regen;
        // segments whose files are gone are reported so the editor can warn instead of silently keeping the take old
        view.regenSkipped = output?.drama3_regen_skipped || [];
        syncVoices(this, this.properties.drama3_voices);
        if (loaded === entry.audio + entry.analysis) view.syncEdits();
        else load(entry);
      };
      const onConfigure = this.onConfigure;
      this.onConfigure = function () {
        onConfigure?.apply(this, arguments);
        hideWidget(editsW);
        syncVoices(this, this.properties?.drama3_voices || []);
        view.regen = !!this.properties?.drama3_regen;
        const entry = this.properties?.drama3_editor;
        if (entry) load(entry);
      };
      const onRemoved = this.onRemoved;
      this.onRemoved = function () {
        onRemoved?.apply(this, arguments);
        window_?.close();
        view.destroy();
      };
      syncVoices(node, []);
      return r;
    };
  },
});


// Re-run just this node, nothing else. /prompt accepts any subgraph: we keep the node and whatever feeds into it
// (the server cache skips those without recomputing - their inputs did not change) and drop everything downstream,
// so no later node runs at all. Only the edited node executes; its outputs are stored server-side and the nodes
// wired after it pick them up on the next normal Queue run. Falls back to a normal queue if anything about the
// frontend differs from what we expect.
async function queueOnlyNode(app, node) {
  try {
    const full = await app.graphToPrompt();
    const keep = new Set();
    const visit = (id) => {
      id = String(id);
      if (keep.has(id) || !full.output[id]) return;
      keep.add(id);
      for (const value of Object.values(full.output[id].inputs || {})) {
        if (Array.isArray(value)) visit(value[0]);
      }
    };
    visit(node.id);
    if (!keep.has(String(node.id)) || keep.size > 64) throw new Error("subgraph too complex");
    const prompt = {};
    for (const id of keep) prompt[id] = full.output[id];
    const response = await app.api.fetchApi("/prompt", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, client_id: app.api.client_id }),
    });
    if (!response.ok) throw new Error(`queue: HTTP ${response.status} ${await response.text()}`);
  } catch (err) {
    console.warn("Drama 3 Editor: running the node alone failed, queueing the workflow instead", err);
    app.queuePrompt(0, 1);
  }
}


// Dynamic voice outputs: the schema registers the transcription, the timeline and a ceiling of EDITOR_VOICES voice
// slots, but the node only shows as many voice slots as the take actually has (at least one, so there is always a
// socket to grab); the editor adds and removes the slots here, exactly like the MultiTrackAudio timeline does. The
// voice slots are the node's last outputs — they grow and shrink at the end, so the fixed transcription and timeline
// in front of them are never touched. A wired slot is never removed, so links keep working. The backend always
// returns all registered slots; the extras are simply unused.
const EDITOR_VOICES = 16; // matches EDITOR_VOICES in nodes.py

function connectedVoiceSlots(node) {
  let m = 0;
  const outputs = node.outputs || [];
  // the voice slots start at index 2, behind the transcription and the timeline; a connected slot at index i
  // needs at least i - 1 slots for it to exist
  outputs.forEach((o, i) => {
    if (i > 1 && (o.links?.length ?? 0) > 0) m = Math.max(m, i - 1);
  });
  return m;
}

function syncVoices(node, voices) {
  voices = voices || [];
  if (!node.outputs || node.outputs.length < 2) return;
  const want = Math.min(Math.max(voices.length, connectedVoiceSlots(node), 1), EDITOR_VOICES);
  // the voice slots are the outputs behind the transcription and the timeline; they grow and shrink at the
  // node's end, the way the MultiTrackAudio timeline does, and never touch the two fixed outputs in front
  while (node.outputs.length - 2 < want) node.addOutput(`voice_${node.outputs.length - 2}`, "AUDIO");
  while (node.outputs.length - 2 > want) {
    const slot = node.outputs[node.outputs.length - 1];
    if ((slot.links?.length ?? 0) > 0) break; // never cut a connected output
    node.removeOutput(node.outputs.length - 1);
  }
  for (let i = 2; i < node.outputs.length; i++) {
    const voice = voices[i - 2];
    node.outputs[i].label = voice ? (voice.name || `Voice ${voice.speaker}`) : `Voice ${i - 2}`;
  }
  node.setDirtyCanvas?.(true, true);
}
