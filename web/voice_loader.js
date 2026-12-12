// Drama 3 Voice Loader: a 4x4 grid of the sixteen speaker slots on the node. Clicking a cell opens the file picker
// for its safetensors voice (or drop files onto the node); the file is copied into the pack's drama3_voices folder
// and assigned to that cell, ▶ plays the voice and ✕ empties the cell. The picks live in the node's hidden
// "voices" widget, so they travel with the workflow. "+ Add Voice Splitter" spawns a Drama 3 Voice Splitter
// next to the node and wires the bundle output into it.

const { app } = window.comfyAPI.app;
const { api } = window.comfyAPI.api;

const SLOTS = 16;
const SPLITTER_TYPE = "Drama3VoiceSplitter";

/** A short-lived message at the bottom of the screen. */
function toast(text) {
  const t = document.createElement("div");
  t.className = "d3vl-toast";
  t.textContent = text;
  document.body.append(t);
  setTimeout(() => t.remove(), 1800);
}

/** Nodes fed by this node's voices output, looking through Reroute nodes. */
function outputTargets(node) {
  const out = [];
  const seen = new Set();
  const walk = (n, slot, depth) => {
    if (!n || depth > 32 || seen.has(n.id)) return;
    seen.add(n.id);
    for (const id of n.outputs?.[slot]?.links || []) {
      const link = n.graph?.getLink?.(id);
      if (!link) continue;
      const t = n.graph?.getNodeById?.(link.target_id);
      if (!t) continue;
      if (/reroute/i.test(t.type || "")) walk(t, 0, depth + 1);
      else out.push(t);
    }
  };
  walk(node, 0, 0);
  return out;
}

/** Center the canvas on a node and select it, when the renderer allows it. */
function focusNode(node) {
  try {
    const canvas = app.canvas;
    if (!canvas || typeof canvas.centerOnNode !== "function" || node.graph !== canvas.graph) return;
    canvas.centerOnNode(node);
    if (typeof canvas.selectNode === "function") canvas.selectNode(node);
  } catch { /* the renderer may not support it */ }
}

/** Spawn a Voice Splitter beside this loader and wire the bundle into it. */
function addSplitter(node) {
  const existing = outputTargets(node).find((n) => n?.type === SPLITTER_TYPE);
  if (existing) {
    focusNode(existing);
    toast("Splitter is already connected");
    return existing;
  }
  let sp = null;
  try { sp = LiteGraph.createNode(SPLITTER_TYPE); } catch { sp = null; }
  if (!sp) {
    toast("Drama 3 Voice Splitter not found — restart ComfyUI");
    return null;
  }
  sp.pos = [node.pos[0] + (node.size?.[0] || 460) + 60, node.pos[1]];
  node.graph?.add?.(sp);
  try { node.connect(0, sp, 0); } catch { /* no graph to link on */ }
  node.graph?.setDirtyCanvas?.(true, true);
  node.setDirtyCanvas?.(true, true);
  toast("Splitter added — wire its voice slots into Drama 3 Generate");
  return sp;
}

const STYLE_ID = "drama3-voice-loader-style";

function injectStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
    .d3vl { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; padding: 6px; box-sizing: border-box;
      background: #16161a; border-radius: 6px; font-family: system-ui, sans-serif; }
    .d3vl-cell { display: flex; flex-direction: column; gap: 3px; background: #1b1b21; border: 1px solid #2c2c34;
      border-radius: 5px; padding: 4px; min-width: 0; }
    .d3vl-cell.d3vl-on { border-color: #2f6fd6; }
    .d3vl-cell.d3vl-drop { border-color: #58c26a; }
    .d3vl-cell small { color: #8d95a6; font: 9px system-ui; }
    .d3vl-name { background: none; border: 0; color: #8d95a6; font: 10px system-ui; cursor: pointer; padding: 2px 0;
      text-align: left; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .d3vl-name:hover { color: #7fb2ff; }
    .d3vl-name.d3vl-set { color: #cfe1ff; }
    .d3vl-row { display: flex; gap: 3px; }
    .d3vl-row button { flex: 1; background: #2a2a31; color: #e6e6e6; border: 1px solid #3a3a44; border-radius: 4px;
      font: 11px system-ui; cursor: pointer; padding: 2px 0; }
    .d3vl-row button:hover { background: #34343d; }
    .d3vl-row button.d3vl-on { background: #2f6fd6; border-color: #2f6fd6; color: #fff; }
    .d3vl-hint { grid-column: 1 / -1; color: #e0b34c; font: 10px system-ui; padding: 2px 4px; }
    .d3vl-toast { position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); z-index: 10060;
      background: #2b3140; color: #fff; border: 1px solid #4a5568; border-radius: 8px; padding: 8px 16px;
      font: 13px system-ui; }
  `;
  document.head.append(style);
}

app.registerExtension({
  name: "Drama3.VoiceLoader",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (nodeData.name !== "Drama3VoiceLoader") return;
    injectStyle();
    const onNodeCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = onNodeCreated?.apply(this, arguments);
      const node = this;
      const widget = this.widgets?.find((w) => w.name === "voices");
      if (widget) { widget.hidden = true; widget.computeSize = () => [0, -4]; }
      this.addWidget("button", "+ Add Voice Splitter", null, () => addSplitter(this));

      let audio = null;
      let playing = -1;
      const cells = [];

      const readSlots = () => {
        try { const v = JSON.parse(widget?.value || "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
      };
      const writeSlots = (slots) => {
        if (!widget) return;
        widget.value = JSON.stringify(slots);
        widget.callback?.(widget.value);
        node.setDirtyCanvas?.(true, true);
      };
      const setSlot = (i, name) => {
        const slots = readSlots();
        while (slots.length < SLOTS) slots.push(null);
        slots.length = SLOTS;
        slots[i] = name || null;
        writeSlots(slots);
        stop();
        render();
      };
      const stop = () => {
        if (audio) { audio.onended = null; audio.pause(); audio = null; }
        playing = -1;
        cells.forEach((c) => c.play.classList.remove("d3vl-on"));
      };
      const play = async (i) => {
        if (playing === i) { stop(); return; }
        stop();
        const name = readSlots()[i];
        if (!name) return;
        try {
          const response = await api.fetchApi("/drama3/voice_preview", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name }),
          });
          if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            if (data.no_track) hint(data.error || "This voice carries no built-in audio track");
            else console.warn("Drama 3 Voice Loader:", data.error || `HTTP ${response.status}`);
            return;
          }
          hint("");
          audio = new Audio(URL.createObjectURL(await response.blob()));
          playing = i;
          cells[i].play.classList.add("d3vl-on");
          audio.onended = stop;
          await audio.play();
        } catch (err) {
          console.warn("Drama 3 Voice Loader:", err);
        }
      };

      // ---- the file picker: one hidden input, opened by a cell click or the drop of nothing
      const picker = document.createElement("input");
      picker.type = "file";
      picker.accept = ".safetensors";
      picker.style.display = "none";
      let target = 0;
      const upload = async (file, slot) => {
        try {
          const response = await api.fetchApi("/drama3/voice_upload?name=" + encodeURIComponent(file.name), {
            method: "POST", body: file,
          });
          const data = await response.json();
          if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
          setSlot(slot, data.name);
        } catch (err) {
          console.warn("Drama 3 Voice Loader:", err);
        }
      };
      picker.onchange = () => {
        const file = picker.files?.[0];
        picker.value = "";
        if (file) upload(file, target);
      };
      const pick = (slot) => {
        target = slot;
        picker.click();
      };

      const hintBox = document.createElement("div");
      hintBox.className = "d3vl-hint";
      hintBox.hidden = true;
      let hintTimer = 0;
      const hint = (text) => {
        clearTimeout(hintTimer);
        hintBox.textContent = text;
        hintBox.hidden = !text;
        if (text) hintTimer = setTimeout(() => { hintBox.hidden = true; }, 8000);
      };

      const root = document.createElement("div");
      root.className = "d3vl";
      for (let i = 0; i < SLOTS; i++) {
        const box = document.createElement("div");
        box.className = "d3vl-cell";
        const label = document.createElement("small");
        label.textContent = `voice ${i}`;
        const name = document.createElement("button");
        name.className = "d3vl-name";
        name.title = "Choose the voice file for this slot";
        name.onclick = () => pick(i);
        const row = document.createElement("div");
        row.className = "d3vl-row";
        const playBtn = document.createElement("button");
        playBtn.title = "Play this voice";
        playBtn.textContent = "▶";
        playBtn.onclick = () => play(i);
        const clearBtn = document.createElement("button");
        clearBtn.title = "Empty this slot";
        clearBtn.textContent = "✕";
        clearBtn.onclick = () => setSlot(i, null);
        row.append(playBtn, clearBtn);
        box.append(label, name, row);
        root.append(box);
        cells.push({ box, name, play: playBtn, label });
      }
      root.append(picker, hintBox);
      const render = () => {
        const slots = readSlots();
        cells.forEach((cell, i) => {
          const name = slots[i] || "";
          cell.name.textContent = name || "— empty —";
          cell.name.classList.toggle("d3vl-set", Boolean(name));
          cell.box.classList.toggle("d3vl-on", Boolean(name));
        });
      };

      root.addEventListener("dragover", (e) => {
        e.preventDefault();
        const cell = e.target.closest?.(".d3vl-cell");
        cells.forEach((c) => c.box.classList.toggle("d3vl-drop", c.box === cell));
      });
      root.addEventListener("dragleave", () => cells.forEach((c) => c.box.classList.remove("d3vl-drop")));
      root.addEventListener("drop", (e) => {
        e.preventDefault();
        cells.forEach((c) => c.box.classList.remove("d3vl-drop"));
        const dropped = Array.from(e.dataTransfer?.files || []).filter((f) => f.name.endsWith(".safetensors"));
        if (!dropped.length) return;
        const cell = e.target.closest?.(".d3vl-cell");
        let slot = cell ? cells.findIndex((c) => c.box === cell) : readSlots().findIndex((s) => !s);
        if (slot < 0) slot = 0;
        // only as many files as there are slots left fit; the rest would write past the grid and be dropped silently
        const fitting = dropped.filter((_, i) => slot + i < SLOTS);
        if (fitting.length < dropped.length) {
          hint(`The grid holds ${SLOTS} voices — ${dropped.length - fitting.length} dropped file(s) did not fit.`);
        }
        fitting.forEach((file, i) => upload(file, slot + i));
      });

      const dom = this.addDOMWidget("d3vl_grid", "div", root, { serialize: false, getMinHeight: () => 240 });
      dom.serialize = false;
      if (!this.size || this.size[0] < 440 || this.size[1] < 320) {
        this.setSize([Math.max(this.size?.[0] ?? 0, 460), Math.max(this.size?.[1] ?? 0, 330)]);
      }
      render();
      const onConfigure = this.onConfigure;
      this.onConfigure = function () {
        onConfigure?.apply(this, arguments);
        render();
      };
      const onRemoved = this.onRemoved;
      this.onRemoved = function () {
        onRemoved?.apply(this, arguments);
        stop();
      };
      return r;
    };
  },
});