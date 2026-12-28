// Drama 3 Editor core: a take on a timeline, the compact preview and the large view. No dependencies; the ComfyUI
// node (drama3_editor.js) and the standalone app hand it their storage and server:
//
//   const view = new EditorView({ readEdits, writeEdits, apply, plan: (analysis, edits) => Promise<plan>, applyText });
//   const preview = new TakePreview(view, { onOpen, emptyText });   // preview.root goes in the page
//   await loadTake(view, analysisUrl, audioUrl);                    // the take as the Python side analyzed it
//   new EditorWindow(view, onClose);                                // the large view, inset over the page
//
// Python owns the edit logic (drama3/editor.py): the view asks `plan` for the edit list whenever a setting changes,
// plays it with Web Audio from the unedited take, and draws it. `apply` renders the same list on the Python side.
//
// Layout: captions that follow playback (the line before, the line being spoken word by word, the line after), one
// track per voice as in ElevenLabs Studio and multitrack editors, the play controls under the tracks, silence presets
// in the spirit of Descript's "shorten word gaps" and Audacity's Truncate Silence, and a list of things to check.

const STYLE_ID = "drama3-editor-style";
const PALETTE = ["#4fc3f7", "#ffb74d", "#81c784", "#f06292", "#ba68c8", "#4db6ac", "#e57373", "#aed581",
  "#7986cb", "#ffd54f", "#a1887f", "#90a4ae", "#ff8a65", "#9575cd", "#4dd0e1", "#dce775"];
const DEFAULTS = {
  threshold_db: -50, trim_start: true, lead: 0.05, trim_end: true, tail: 0.15,
  pause_longer: 0.75, pause_to: 0.75, gap_min: 0.3, gap_max: 1.0,
  keep: [], cuts: [], inserts: [], replacements: [], splits: [], insertions: [], speakers: {}, normalize: false,
};
// "As generated" turns every automatic change off; "Natural" is DEFAULTS
const PRESETS = [
  { id: "generated", name: "As generated", hint: "Change nothing",
    values: { trim_start: false, trim_end: false, pause_longer: 60, pause_to: 60, gap_min: 0, gap_max: 60 } },
  { id: "natural", name: "Natural", hint: "Trim the ends, pauses at most 0.75 s, lines 0.3–1 s apart",
    values: { trim_start: true, lead: 0.05, trim_end: true, tail: 0.15, pause_longer: 0.75, pause_to: 0.75, gap_min: 0.3, gap_max: 1.0 } },
  { id: "tight", name: "Tight", hint: "Pauses at most 0.4 s, lines 0.2–0.6 s apart",
    values: { trim_start: true, lead: 0.05, trim_end: true, tail: 0.1, pause_longer: 0.4, pause_to: 0.4, gap_min: 0.2, gap_max: 0.6 } },
  { id: "custom", name: "Custom", hint: "Set every value yourself" },
];
const LONG_SILENCE = 1.5;  // seconds; longer silences are listed under Things to check
const PEAK_STEP = 0.005;   // seconds per waveform bucket
const TRACK_KEY = "drama3.editor.oneTrack";
const FADE = 0.004;
const HISTORY = 200;
// what "apply" means to the host: the ComfyUI node runs the workflow again
const APPLY_IN_COMFYUI = {
  label: "✓ Use these edits",
  title: "Re-run only this node and what hangs off it with these edits: the take itself is reused, the rest of the workflow is left alone (Ctrl+Enter)",
  done: "Re-running this node with your edits",
};
const EXPAND_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/></svg>';

const CSS = `
.d3e-node { position: relative; width: 100%; height: 100%; min-height: 180px; display: flex; flex-direction: column;
  gap: 5px; padding: 6px; box-sizing: border-box; background: #16161a; border-radius: 6px; color: #ddd;
  font: 12px/1.35 system-ui, sans-serif; }
.d3e-node canvas { width: 100%; flex: 1 1 0; min-height: 40px; border-radius: 4px; background: #0f0f12; cursor: pointer; }
.d3e-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.d3e-grow { flex: 1; min-width: 0; }
.d3e-time { font-variant-numeric: tabular-nums; color: #cfd8dc; white-space: nowrap; padding: 0 4px; }
.d3e-dim { color: #8d95a6; }
.d3e-btn { display: inline-flex; align-items: center; gap: 5px; background: #2a2a31; color: #e6e6e6; border: 1px solid #3a3a44;
  border-radius: 5px; padding: 3px 9px; font: inherit; cursor: pointer; white-space: nowrap; }
.d3e-btn svg { width: 12px; height: 12px; }
.d3e-btn:hover { background: #34343d; }
.d3e-btn.d3e-on { background: #3b4a6b; border-color: #5a77b3; }
.d3e-btn.d3e-primary { background: #2f6fd6; border-color: #2f6fd6; color: #fff; }
.d3e-btn.d3e-primary:hover { background: #3d7ff0; }
.d3e-btn:disabled { opacity: .45; cursor: default; }
.d3e-status { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; text-align: center;
  padding: 12px; color: #888; background: #16161a; border-radius: 6px; }
.d3e-cap { position: relative; overflow: hidden; min-width: 0; }
.d3e-node .d3e-cap { flex: 1 1 0; min-height: 58px; }
.d3e-reel { position: absolute; left: 0; right: 0; top: 0; display: flex; flex-direction: column; align-items: center; gap: 3px;
  transition: transform .4s ease; }
.d3e-cap-row { max-width: 86%; text-align: center; font-size: 11px; line-height: 1.4; cursor: pointer; opacity: 0;
  transition: opacity .4s ease, transform .4s ease; transform-origin: center; }
.d3e-cap-row.d3e-d0 { opacity: 1; transform: scale(1.14); cursor: default; }
.d3e-cap-row.d3e-d1 { opacity: .5; }
.d3e-cap-row.d3e-d2 { opacity: .3; }
.d3e-cap-row.d3e-d3 { opacity: .16; }
.d3e-cap-big { width: 100%; height: 100%; }
.d3e-cap-big .d3e-reel { gap: 10px; }
.d3e-cap-big .d3e-cap-row { font-size: 17px; max-width: 78%; }
.d3e-voice { font-weight: 600; margin-right: 6px; }
.d3e-word { border-radius: 3px; padding: 0 1px; cursor: pointer; color: #9aa0ad; }
.d3e-cap-row:not(.d3e-d0) .d3e-word, .d3e-untimed .d3e-word, .d3e-word.d3e-said { color: #f0f0f0; }
.d3e-cap-row:not(.d3e-d0) .d3e-word { background: none; cursor: inherit; }
.d3e-word.d3e-now { background: #f5c542; color: #111; }
.d3e-word.d3e-cut { text-decoration: line-through; color: #666; }
.d3e-cue { color: #8a8fa0; font-style: italic; }
.d3e-overlay { position: fixed; inset: 0; z-index: 10000; background: rgba(8, 8, 12, .55); padding: 3.5vh 3vw;
  box-sizing: border-box; display: flex; }
.d3e-window { position: relative; flex: 1; min-width: 0; min-height: 0; display: grid; outline: none; overflow: hidden;
  grid-template-columns: minmax(0, 1fr) 340px; grid-template-rows: auto auto minmax(120px, 1fr) minmax(120px, 1fr) auto auto;
  grid-template-areas: "bar bar" "presets presets" "captions checks" "tracks checks" "transport checks" "foot foot";
  background: #16161b; color: #ddd; border: 1px solid #34343e; border-radius: 10px; box-shadow: 0 12px 48px rgba(0, 0, 0, .6);
  font: 13px/1.4 system-ui, sans-serif; }
.d3e-bar { grid-area: bar; display: flex; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid #2c2c34;
  background: #1b1b21; flex-wrap: wrap; }
.d3e-title { font-weight: 600; }
.d3e-spacer { flex: 1; }
.d3e-sep { width: 1px; height: 20px; background: #33333b; margin: 0 2px; }
.d3e-presets { grid-area: presets; padding: 10px 12px 12px; border-bottom: 1px solid #2c2c34; }
.d3e-step { font-weight: 600; margin-bottom: 8px; color: #e6e6e6; }
.d3e-step small { font-weight: 400; color: #8d95a6; margin-left: 8px; }
.d3e-cards { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.d3e-card { border: 1px solid #34343e; border-radius: 8px; padding: 7px 10px; cursor: pointer; background: #1b1b21; }
.d3e-card:hover { border-color: #4a4a56; }
.d3e-card.d3e-on { border: 2px solid #2f6fd6; padding: 6px 9px; background: #1d2333; }
.d3e-card b { display: block; font-weight: 600; }
.d3e-card span { color: #8d95a6; font-size: 12px; }
.d3e-custom { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 10px; margin-top: 10px; }
.d3e-group { background: #1b1b21; border: 1px solid #2c2c34; border-radius: 8px; padding: 9px 11px; display: flex;
  flex-direction: column; gap: 7px; }
.d3e-group h5 { margin: 0; font-size: 12px; font-weight: 600; color: #e6e6e6; }
.d3e-group small { color: #8d95a6; font-size: 11px; line-height: 1.35; }
.d3e-field { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 24px; }
.d3e-unit { display: inline-flex; align-items: center; gap: 5px; color: #8d95a6; white-space: nowrap; }
.d3e-unit input[type=range] { width: 96px; }
.d3e-toggle { display: flex; align-items: center; gap: 7px; cursor: pointer; }
.d3e-window input[type=number]:disabled { opacity: .4; }
.d3e-window input[type=number] { width: 58px; background: #111; color: #ddd; border: 1px solid #333; border-radius: 4px; padding: 2px 4px; }
.d3e-window input[type=text] { width: 100%; box-sizing: border-box; background: #111; color: #ddd; border: 1px solid #5a77b3;
  border-radius: 4px; padding: 1px 4px; font: inherit; }
.d3e-captions { grid-area: captions; position: relative; min-height: 0; overflow: hidden; }
.d3e-captions > .d3e-cap { position: absolute; inset: 0; }
.d3e-tracks { grid-area: tracks; display: grid; grid-template-columns: 190px minmax(0, 1fr); border-top: 1px solid #2c2c34;
  /* many voices make the lanes taller than the window gives them: scroll them instead of pushing the transport and
     foot off-screen. The heads column scrolls with the canvas so a voice stays beside its own lane. */
  background: #0f0f12; min-height: 0; overflow-x: hidden; overflow-y: auto; }
.d3e-heads { background: #18181d; border-right: 1px solid #2c2c34; }
.d3e-ruler-gap { border-bottom: 1px solid #26262d; box-sizing: border-box; display: flex; align-items: center; padding: 0 6px; }
.d3e-chips { display: flex; flex-wrap: wrap; gap: 4px 10px; }
.d3e-chip { display: inline-flex; align-items: center; gap: 5px; }
.d3e-head { display: flex; flex-direction: column; justify-content: center; gap: 4px; padding: 0 8px; box-sizing: border-box;
  border-bottom: 1px solid #202027; overflow: hidden; }
.d3e-swatch { flex: none; display: inline-block; width: 10px; height: 10px; border-radius: 3px; }
.d3e-name { flex: 1; min-width: 0; cursor: text; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.d3e-name small { color: #8d95a6; margin-left: 4px; }
.d3e-head input[type=range] { flex: 1; min-width: 0; }
.d3e-head input[type=text] { flex: 1; min-width: 0; font-size: 11px; padding: 1px 5px; background: #111; color: #ddd;
  border: 1px solid #3a3a44; border-radius: 4px; }
.d3e-mini { padding: 1px 7px; font-size: 11px; }
.d3e-scroll { overflow-x: auto; overflow-y: hidden; position: relative; }
.d3e-scroll canvas { display: block; }
.d3e-transport { grid-area: transport; display: flex; align-items: center; gap: 6px; padding: 7px 12px; border-top: 1px solid #2c2c34;
  background: #1b1b21; flex-wrap: wrap; }
.d3e-checks { grid-area: checks; border-left: 1px solid #2c2c34; background: #141418; overflow: auto; padding: 10px 12px; }
.d3e-checks .d3e-step { margin-top: 4px; }
.d3e-item { display: grid; grid-template-columns: 18px minmax(0, 1fr) auto; gap: 6px; align-items: start; padding: 7px 4px;
  border-bottom: 1px solid #23232a; cursor: pointer; border-radius: 4px; }
.d3e-item:hover { background: #1d1d24; }
.d3e-item small { display: block; color: #8d95a6; }
.d3e-acts { display: flex; flex-direction: column; gap: 4px; align-items: flex-end; }
.d3e-warn { color: #ffb74d; }
.d3e-empty { color: #8d95a6; padding: 6px 4px 12px; }
.d3e-window.d3e-narrow { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto auto minmax(120px, 1fr) minmax(120px, 1fr) auto auto auto;
  grid-template-areas: "bar" "presets" "captions" "tracks" "transport" "checks" "foot"; }
.d3e-window.d3e-narrow .d3e-checks { border-left: none; border-top: 1px solid #2c2c34; max-height: 30vh; }
.d3e-window.d3e-narrow .d3e-cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.d3e-window.d3e-narrow .d3e-cap-big .d3e-cap-row { font-size: 15px; }
.d3e-foot { grid-area: foot; display: flex; gap: 16px; align-items: center; padding: 5px 12px; border-top: 1px solid #2c2c34;
  background: #18181d; color: #8d95a6; font-size: 12px; flex-wrap: wrap; }
.d3e-foot b { color: #cfd8dc; font-weight: 500; }
.d3e-key { display: inline-flex; align-items: center; gap: 5px; }
.d3e-key i { width: 10px; height: 10px; border-radius: 2px; display: inline-block; }
.d3e-toast { position: absolute; left: 50%; bottom: 46px; transform: translateX(-50%); z-index: 3; padding: 6px 12px; border-radius: 8px;
  background: rgba(20, 20, 24, .94); border: 1px solid #3f9a6c; pointer-events: none; opacity: 0; transition: opacity .2s; }
.d3e-toast.d3e-warn { border-color: #ffb74d; color: #ffd9a0; }
.d3e-toast.d3e-show { opacity: 1; }
.d3e-prog { height: 8px; border-radius: 4px; background: #111; border: 1px solid #2c2c34; overflow: hidden; }
.d3e-prog-fill { height: 100%; width: 0%; background: #5a77b3; transition: width .3s; }
.d3e-bar-fill.d3e-indet { width: 40%; animation: d3e-slide 1.2s ease-in-out infinite; }
@keyframes d3e-slide { 0% { margin-left: -40%; } 100% { margin-left: 100%; } }
.d3e-path { font-family: ui-monospace, monospace; font-size: 12px; color: #cfd8dc; background: #111; border: 1px solid #2c2c34;
  border-radius: 6px; padding: 6px 8px; word-break: break-all; }
.d3e-files { color: #8d95a6; font-size: 12px; word-break: break-all; }
.d3e-help { position: absolute; right: 16px; top: 46px; z-index: 4; width: 380px; background: #1c1c22; border: 1px solid #3a3a44;
  border-radius: 8px; padding: 12px 14px; box-shadow: 0 10px 30px rgba(0, 0, 0, .5); font-size: 12px; }
.d3e-help h4 { margin: 0 0 6px; font-size: 13px; }
.d3e-help table { width: 100%; border-collapse: collapse; margin-bottom: 10px; }
.d3e-help td { padding: 2px 4px; vertical-align: top; }
.d3e-help td:first-child { color: #f5c542; white-space: nowrap; font-family: ui-monospace, monospace; }
.d3e-regen { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); z-index: 6; width: min(600px, 94%);
  max-height: 92%; overflow: auto; background: #1c1c22; border: 1px solid #3a3a44; border-radius: 10px;
  box-shadow: 0 14px 44px rgba(0, 0, 0, .6); padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }
.d3e-regen h4 { margin: 0; font-size: 14px; }
.d3e-regen textarea { width: 100%; box-sizing: border-box; min-height: 88px; resize: vertical; background: #111; color: #ddd;
  border: 1px solid #3a3a44; border-radius: 6px; padding: 6px 8px; font: inherit; }
.d3e-regen textarea:focus { outline: none; border-color: #5a77b3; }
.d3e-regen audio { width: 100%; height: 36px; }
.d3e-regen-row { display: flex; align-items: center; gap: 8px; }
.d3e-regen input[type=text] { flex: 1; min-width: 0; background: #111; color: #ddd; border: 1px solid #3a3a44;
  border-radius: 4px; padding: 3px 6px; font: inherit; }
.d3e-regen input[type=text]:focus { outline: none; border-color: #5a77b3; }
.d3e-hear-row { display: flex; align-items: center; gap: 8px; font-size: 12px; color: #cfd8dc; cursor: pointer; user-select: none; }
.d3e-hear-row input { margin: 0; accent-color: #5a77b3; }
.d3e-regen input[type=number] { width: 110px; }
.d3e-regen-err { color: #ef5350; }
.d3e-refs { width: min(680px, 94%); }
.d3e-ref-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 8px; }
.d3e-ref-cell { display: flex; flex-direction: column; gap: 6px; background: #1b1b21; border: 1px solid #2c2c34;
  border-radius: 6px; padding: 8px 9px; min-width: 0; }
.d3e-ref-cell b { font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.d3e-ref-cell select { width: 100%; box-sizing: border-box; background: #111; color: #ddd; border: 1px solid #3a3a44;
  border-radius: 4px; padding: 3px 5px; font: inherit; font-size: 12px; }
.d3e-ref-cell select:focus { outline: none; border-color: #5a77b3; }
`;

function injectStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.append(style);
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value;
    else if (key === "style") node.style.cssText = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value !== undefined && value !== null && value !== false) node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

function icon(svg) {
  const holder = document.createElement("span");
  holder.innerHTML = svg;
  return holder.firstChild;
}

function fmt(seconds, precise = true) {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return `${m}:${rest.toFixed(precise ? 2 : 0).padStart(precise ? 5 : 2, "0")}`;
}

function speakerColor(speaker) {
  return PALETTE[speaker % PALETTE.length];
}

// view preferences live in the browser; storage can be missing (private windows, blocked site data)
function readSetting(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function writeSetting(key, value) {
  try { localStorage.setItem(key, value); } catch { /* the preference lasts for this page only */ }
}

// tokens of a spliced line for the local view: cues and tags do not get spoken, and the words carry no timing
// until the node runs the aligner over the new take
const LOCAL_NOT_SPOKEN = /\[[^\[\]]*\]|<\|[^|>]*\|>|<\/?[A-Za-z][\w-]*\b[^>]*>/g;
function localTokens(text) {
  const out = [];
  let position = 0;
  for (const match of text.matchAll(LOCAL_NOT_SPOKEN)) {
    for (const word of text.slice(position, match.index).split(/\s+/)) if (word) out.push({ text: word, spoken: true });
    out.push({ text: match[0], spoken: false });
    position = match.index + match[0].length;
  }
  for (const word of text.slice(position).split(/\s+/)) if (word) out.push({ text: word, spoken: true });
  return out;
}

// the loudness envelope of a spliced buffer, as drama3/editor.py computes it: dB per 0.01 s
function envelopeOf(buffer) {
  const step = Math.max(1, Math.round(0.01 * buffer.sampleRate));
  const data = buffer.getChannelData(0);
  const out = [];
  for (let i = 0; i < data.length; i += step) {
    const end = Math.min(data.length, i + step);
    let sum = 0;
    for (let j = i; j < end; j++) sum += data[j] * data[j];
    out.push(+(10 * Math.log10(sum / (end - i) + 1e-12)).toFixed(1));
  }
  return out;
}

// --------------------------------------------------------------------------------------------------------------
// Model: analysis + edits -> plan (from Python) -> time maps for playback and drawing

class Take {
  constructor(analysis, buffer) {
    this.analysis = analysis;
    this.buffer = buffer;
    this.lines = analysis.lines;
    this.speakers = analysis.speakers.length ? analysis.speakers : [0];
    this.texts = this.lines.map((line) => line.tokens.filter((t) => t.spoken).map((t) => t.text).join(" "));
    this.peaks = Take.peaks(buffer);
  }

  static peaks(buffer) {
    const data = buffer.getChannelData(0);
    const step = Math.max(1, Math.round(PEAK_STEP * buffer.sampleRate));
    const count = Math.ceil(data.length / step);
    const peaks = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      let lo = 0, hi = 0;
      const end = Math.min(data.length, (i + 1) * step);
      for (let j = i * step; j < end; j++) {
        const v = data[j];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      peaks[2 * i] = lo;
      peaks[2 * i + 1] = hi;
    }
    return peaks;
  }

  // the unedited take as a plan: every line once, nothing removed
  originalPlan() {
    const pieces = this.lines.length
      ? this.lines.map((line, i) => ({ src: [line.start, i + 1 < this.lines.length ? this.lines[i + 1].start : this.analysis.duration], line: i }))
      : [{ src: [0, this.analysis.duration], line: 0 }];
    return { pieces, pauses: [], duration: this.analysis.duration };
  }
}

// Edited-time layout of a plan: each piece's start in edited seconds, and maps between source and edited time.
class Layout {
  constructor(plan, take) {
    this.plan = plan;
    this.take = take;
    this.items = [];
    let t = 0;
    for (const piece of plan.pieces) {
      const length = piece.src ? piece.src[1] - piece.src[0] : piece.gap;
      this.items.push({ ...piece, start: t, end: t + length, speaker: this.speakerOf(piece) });
      t += length;
    }
    this.duration = t;
  }

  speakerOf(piece) {
    const line = this.take.lines[piece.line];
    return line ? line.speaker : 0;
  }

  // edited seconds -> source seconds (a gap maps to where its next audio starts)
  toSource(t) {
    for (const item of this.items) {
      if (t < item.end || item === this.items[this.items.length - 1]) {
        if (item.src) return item.src[0] + Math.min(Math.max(0, t - item.start), item.src[1] - item.src[0]);
        const next = this.items.find((i) => i.src && i.start >= item.end);
        return next ? next.src[0] : this.take.analysis.duration;
      }
    }
    return 0;
  }

  // source seconds -> edited seconds, or null when that moment was cut
  toEdited(s) {
    for (const item of this.items) {
      if (item.src && s >= item.src[0] && s < item.src[1]) return item.start + (s - item.src[0]);
    }
    return null;
  }

  // the cuts between pieces, at their edited positions, with the source length they removed
  cuts() {
    const out = [];
    let previous = null;
    for (const item of this.items) {
      if (!item.src) continue;
      if (previous && Math.abs(previous.src[1] - item.src[0]) > 1e-3 && item.src[0] > previous.src[1]) {
        out.push({ at: item.start, removed: item.src[0] - previous.src[1], from: previous.src[1], to: item.src[0] });
      }
      previous = item;
    }
    const first = this.items.find((i) => i.src);
    if (first && first.src[0] > 1e-3) out.unshift({ at: first.start, removed: first.src[0], from: 0, to: first.src[0] });
    return out;
  }
}

// --------------------------------------------------------------------------------------------------------------
// Playback of a layout with Web Audio: one buffer source per piece, short ramps at every join

class Player {
  constructor(onEnd) {
    this.ctx = null;
    this.nodes = [];
    this.playing = false;
    this.startedAt = 0;
    this.from = 0;
    this.until = null;
    this.onEnd = onEnd;
  }

  context() {
    if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    return this.ctx;
  }

  position() {
    if (!this.playing) return this.from;
    return this.from + (this.ctx.currentTime - this.startedAt);
  }

  stop(keepPosition = true) {
    if (keepPosition) this.from = this.position();
    for (const n of this.nodes) { try { n.stop(); } catch { /* already stopped */ } }
    this.nodes = [];
    this.playing = false;
    clearTimeout(this.endTimer);
  }

  // play `layout` from edited time `from` to `until` (or its end); gains maps speaker -> linear gain (0 mutes)
  play(layout, buffer, from, until, gains) {
    this.stop(false);
    const ctx = this.context();
    ctx.resume();
    const end = Math.min(until ?? layout.duration, layout.duration);
    if (from >= end - 1e-3) from = 0;
    const start = ctx.currentTime + 0.04;
    for (const item of layout.items) {
      if (!item.src || item.end <= from || item.start >= end) continue;
      const offset = Math.max(0, from - item.start);
      const length = Math.min(item.end, end) - item.start - offset;
      if (length <= 0) continue;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      const gain = ctx.createGain();
      const level = gains(item.speaker);
      const when = start + Math.max(0, item.start - from);
      gain.gain.setValueAtTime(0, when);
      gain.gain.linearRampToValueAtTime(level, when + FADE);
      gain.gain.setValueAtTime(level, Math.max(when + FADE, when + length - FADE));
      gain.gain.linearRampToValueAtTime(0, when + length);
      source.connect(gain).connect(ctx.destination);
      source.start(when, item.src[0] + offset, length);
      this.nodes.push(source);
    }
    this.from = from;
    this.startedAt = start;
    this.until = end;
    this.playing = true;
    this.endTimer = setTimeout(() => { this.stop(false); this.from = end; this.onEnd?.(); }, (end - from) * 1000 + 80);
  }
}

// --------------------------------------------------------------------------------------------------------------
// The editor

class EditorView {
  constructor({ readEdits, writeEdits, apply, plan, regenerate = null, viewUrl = null, takeName = () => "",
                modelConnected = null, acceptRegenerate = null, insert = null, check = null, exporter = null,
                exportStatus = null, exportZip = null, listVoices = null, uploadVoice = null,
                previewVoice = null, applyText = APPLY_IN_COMFYUI }) {
    this.readEdits = readEdits;
    this.writeEdits = writeEdits;
    this.applyWorkflow = apply;
    this.requestPlan = plan;
    // segment regeneration: the host hands the server call, the URL builder, the current take's name, a live
    // check of whether a model is wired to the node right now, and the call that accepts a segment for good
    this.requestRegenerate = regenerate;
    this.requestInsert = insert;
    this.requestCheck = check;
    this.requestExport = exporter;
    // the export's job polling and the zip it leaves behind: the export runs as a server job, and its result is one
    // zip the browser's Save As puts wherever the user wants
    this.requestExportStatus = exportStatus;
    this.requestExportZip = exportZip;
    // the voice files a track can reference for its regenerations and insertions, fetched once and cached
    this.requestVoices = listVoices;
    this.voiceFiles = null;
    this.voiceFilesLoading = false;
    // the reference voice's "…": the OS file dialog, whose pick the server stores in drama3_voices
    this.requestUploadVoice = uploadVoice;
    // the reference picker's ▶: plays a chosen voice through the server's voice_preview
    this.previewVoice = previewVoice;
    this.viewUrl = viewUrl || ((filename, subfolder, type) =>
      `/view?filename=${encodeURIComponent(filename)}&subfolder=${encodeURIComponent(subfolder || "")}&type=${type || ""}`);
    this.takeName = takeName;
    this.modelConnected = modelConnected;
    this.acceptRegenerate = acceptRegenerate;
    this.regenSkipped = [];    // lines whose regenerated segment file is gone, reported by the node
    this.regen = false;       // whether the node ran with a model connected
    this.applyText = applyText;
    this.oneTrack = readSetting(TRACK_KEY) === "1";
    this.take = null;
    this.edits = { ...DEFAULTS };
    this.plan = null;
    this.layout = null;
    this.original = false;
    this.selection = null;      // [a, b] edited seconds
    this.loop = false;
    this.zoom = null;           // px per second; null = fit
    this.undoStack = [];
    this.redoStack = [];
    this.preserveHistory = false;   // a take reload from an apply's node re-run keeps the history; any other load starts fresh
    this.player = new Player(() => this.onPlaybackEnd());
    this.listeners = new Set();
    this.raf = null;
  }

  subscribe(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const fn of this.listeners) fn(); }

  // the known voice files, fetched once for the reference-voice pickers; resolves to null when there is no lister
  ensureVoiceFiles() {
    if (this.voiceFiles) return Promise.resolve(this.voiceFiles);
    if (this.voiceFilesLoading || !this.requestVoices) return Promise.resolve(null);
    this.voiceFilesLoading = true;
    return this.requestVoices()
      .then((files) => { this.voiceFiles = Array.isArray(files) ? files : []; return this.voiceFiles; })
      .catch(() => { this.voiceFiles = []; return this.voiceFiles; })
      .finally(() => { this.voiceFilesLoading = false; });
  }

  async load(analysis, buffer) {
    this.player.stop(false);
    this.player.from = 0;
    // every line remembers the original line it came from; splits share it, generated fragments have none
    analysis.lines.forEach((line, i) => { if (line.orig === undefined) line.orig = i; });
    this.take = new Take(analysis, buffer);
    this.edits = { ...DEFAULTS, ...this.readEdits() };
    // applying a segment re-runs the node, which reloads the take: the history has to survive that reload, so the
    // undo of the apply has the state before it to go back to — every other load starts with an empty history
    if (!this.preserveHistory) { this.undoStack = []; this.redoStack = []; }
    this.preserveHistory = false;
    this.selection = null;
    await this.replan();
  }

  async replan() {
    if (!this.take) return;
    const token = (this.planToken = (this.planToken || 0) + 1);
    const plan = await this.requestPlan(this.take.analysis, this.edits);
    if (token !== this.planToken) return;
    this.plan = plan;
    this.relayout();
  }

  // re-read the edits widget and rebuild the layout: the node can change the widget behind the view's back
  syncEdits() {
    if (!this.take) return;
    this.edits = { ...DEFAULTS, ...this.readEdits() };
    this.relayout();
  }

  // splice a regenerated segment into the take on the spot, so applying an edit shows at once instead of only
  // after the node re-runs; the node still renders the same take for the workflow, and its server-side splice is
  // the exact one — this is the instant local preview of it
  async applyRegenLocally(line, data) {
    const take = this.take;
    if (!take) return;
    const ctx = this.player.context();
    const response = await fetch(this.viewUrl(data.audio.filename, data.audio.subfolder, data.audio.type));
    if (!response.ok) throw new Error("the segment's audio is gone");
    const segment = await ctx.decodeAudioData(await response.arrayBuffer());
    const old = take.buffer;
    const oldData = old.getChannelData(0);
    const segData = segment.getChannelData(0);
    // the line's present boundaries in this buffer's samples; the analysis is in source seconds
    const present = take.analysis.lines[line];
    const posA = Math.round(present.start * old.sampleRate);
    const posB = Math.round(present.end * old.sampleRate);
    const newLength = oldData.length - Math.max(0, posB - posA) + segData.length;
    const buffer = ctx.createBuffer(1, Math.max(1, newLength), old.sampleRate);
    const out = buffer.getChannelData(0);
    out.set(oldData.subarray(0, posA), 0);
    out.set(segData, posA);
    out.set(oldData.subarray(posB), posA + segData.length);
    // the analysis in source seconds: the line grows or shrinks and the lines after it shift
    const frameSeconds = 2048 / take.analysis.sample_rate;
    const delta = (data.frames - (data.end - data.start)) * frameSeconds;
    const lines = take.analysis.lines.map((l, i) => {
      if (i < line) return l;
      if (i > line) return { ...l, start: +(l.start + delta).toFixed(3), end: +(l.end + delta).toFixed(3) };
      return { ...l, end: +(l.start + data.frames * frameSeconds).toFixed(3), text: data.text, tokens: localTokens(data.text) };
    });
    this.take = new Take({ ...take.analysis, duration: +(take.analysis.duration + delta).toFixed(3), lines,
                           envelope: envelopeOf(buffer) }, buffer);
    this.player.stop(false);
    await this.replan();
  }

  // insert a generated fragment into the take on the spot: the new audio at the position, a new line for it, and
  // everything from there shifts — the instant local preview of the node's splice
  async applyInsertLocally(posSeconds, data) {
    const take = this.take;
    if (!take) return;
    const ctx = this.player.context();
    const response = await fetch(this.viewUrl(data.audio.filename, data.audio.subfolder, data.audio.type));
    if (!response.ok) throw new Error("the fragment's audio is gone");
    const segment = await ctx.decodeAudioData(await response.arrayBuffer());
    const old = take.buffer;
    const oldData = old.getChannelData(0);
    const segData = segment.getChannelData(0);
    const pos = Math.max(0, Math.min(oldData.length, Math.round(posSeconds * old.sampleRate)));
    const buffer = ctx.createBuffer(1, oldData.length + segData.length, old.sampleRate);
    const out = buffer.getChannelData(0);
    out.set(oldData.subarray(0, pos), 0);
    out.set(segData, pos);
    out.set(oldData.subarray(pos), pos + segData.length);
    const delta = segData.length / old.sampleRate;
    const at = +(pos / old.sampleRate).toFixed(3);
    const fragment = { speaker: data.speaker ?? 0, chunk: -1, start: at, end: +(at + delta).toFixed(3),
                       text: data.text, tokens: localTokens(data.text), orig: null };
    const lines = [];
    let inserted = false;
    for (const line of take.analysis.lines) {
      if (!inserted && line.end <= at + 1e-6) { lines.push(line); continue; }
      if (!inserted) { lines.push(fragment); inserted = true; }
      lines.push(line.start >= at - 1e-6
        ? { ...line, start: +(line.start + delta).toFixed(3), end: +(line.end + delta).toFixed(3) }
        : line);
    }
    if (!inserted) lines.push(fragment);
    this.take = new Take({ ...take.analysis, duration: +(take.analysis.duration + delta).toFixed(3), lines,
                           envelope: envelopeOf(buffer) }, buffer);
    this.player.stop(false);
    await this.replan();
  }

  // cut one line in two at the playhead: the audio stays, only the entry splits — the local preview of the node's split
  async splitLocally(lineIndex, at, a, b) {
    const take = this.take;
    if (!take) return;
    const lines = [];
    take.analysis.lines.forEach((line, i) => {
      if (i !== lineIndex) { lines.push(line); return; }
      lines.push({ ...line, end: +at.toFixed(3), text: a, tokens: localTokens(a) });
      lines.push({ ...line, start: +at.toFixed(3), text: b, tokens: localTokens(b) });
    });
    this.take = new Take({ ...take.analysis, lines }, take.buffer);
    this.player.stop(false);
    await this.replan();
  }

  relayout() {
    // no take, or no plan to lay out yet (the plan request failed and left the take set with plan null): keep the
    // old layout rather than building one from null and throwing
    if (!this.take) return;
    const plan = this.original ? this.take.originalPlan() : this.plan;
    if (!plan) return;
    const wasPlaying = this.player.playing;
    const source = this.layout ? this.layout.toSource(this.player.position()) : 0;
    this.layout = new Layout(plan, this.take);
    const edited = this.layout.toEdited(source);
    this.player.stop(false);
    this.player.from = edited ?? Math.min(this.player.from, this.layout.duration);
    if (wasPlaying) this.play();
    this.emit();
  }

  // settings and edits: every change goes through here, with undo. An undo step is the whole state a change can
  // touch — the edits and the take they are previewed on: splits, insertions and regenerations rewrite the take on
  // the spot, and undoing them has to put the take back too, not only the edit that made it
  snapshot() {
    return { edits: JSON.stringify(this.edits),
             analysis: this.take ? JSON.stringify(this.take.analysis) : null,
             buffer: this.take ? this.take.buffer : null };
  }

  restore(state) {
    this.edits = JSON.parse(state.edits);
    if (this.take && state.analysis) this.take = new Take(JSON.parse(state.analysis), state.buffer || this.take.buffer);
    this.writeEdits(this.edits);
    this.replan();
  }

  change(patch, { history = true } = {}) {
    if (history) {
      this.undoStack.push(this.snapshot());
      if (this.undoStack.length > HISTORY) this.undoStack.shift();
      this.redoStack = [];
    }
    this.edits = { ...this.edits, ...patch };
    this.writeEdits(this.edits);
    this.replan();
  }

  undo() {
    if (!this.undoStack.length) return;
    this.redoStack.push(this.snapshot());
    this.restore(this.undoStack.pop());
  }

  redo() {
    if (!this.redoStack.length) return;
    this.undoStack.push(this.snapshot());
    this.restore(this.redoStack.pop());
  }

  reset() {
    this.change({ ...DEFAULTS, cuts: this.edits.cuts, inserts: this.edits.inserts, keep: [],
                  replacements: this.edits.replacements, splits: this.edits.splits, insertions: this.edits.insertions });
  }

  setOneTrack(on) {
    this.oneTrack = on;
    writeSetting(TRACK_KEY, on ? "1" : "0");
    this.emit();
  }

  setOriginal(on) {
    if (this.original === on) return;
    this.original = on;
    this.selection = null;
    this.relayout();
  }

  gain(speaker) {
    const s = this.edits.speakers[String(speaker)] || {};
    if (s.mute) return 0;
    return Math.pow(10, (s.gain_db || 0) / 20);
  }

  // "Joe (Voice 0)" once the voice has a name: voice N is Generate's slot voiceN and <|speaker:N|>
  voiceLabel(speaker) {
    const name = (this.edits.speakers[String(speaker)] || {}).name;
    return name ? `${name} (Voice ${speaker})` : `Voice ${speaker}`;
  }

  jumpLine(direction) {
    if (!this.layout) return;
    const position = this.player.position();
    const starts = this.take.lines.map((line) => this.layout.toEdited(line.start)).filter((t) => t !== null);
    const target = direction < 0 ? starts.filter((t) => t < position - 0.3).pop() ?? 0 : starts.find((t) => t > position + 0.05);
    if (target !== undefined) this.seek(target);
  }

  play(from = null, until = null) {
    if (!this.layout) return;
    const start = from ?? this.player.position();
    const stop = until ?? (this.loop && this.selection ? this.selection[1] : null);
    this.player.play(this.layout, this.take.buffer, start, stop, (s) => this.gain(s));
    this.tick();
    this.emit();
  }

  pause() {
    this.player.stop(true);
    this.emit();
  }

  toggle() {
    if (this.player.playing) this.pause();
    else if (this.selection && (this.player.from < this.selection[0] || this.player.from >= this.selection[1])) this.play(this.selection[0]);
    else this.play();
  }

  seek(t, { keepPlaying = true } = {}) {
    if (!this.layout) return;
    const target = Math.max(0, Math.min(t, this.layout.duration));
    if (this.player.playing && keepPlaying) this.play(target);
    else { this.player.stop(false); this.player.from = target; this.emit(); }
  }

  onPlaybackEnd() {
    if (this.loop && this.selection) { this.play(this.selection[0]); return; }
    this.emit();
  }

  tick() {
    cancelAnimationFrame(this.raf);
    const step = () => {
      this.emit();
      if (this.player.playing) this.raf = requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  }

  // the source ranges the edited-time span [a, b] covers; the cuts are stored in source time
  cutRange(a, b) {
    const ranges = [];
    for (const item of this.layout.items) {
      if (!item.src || item.end <= a || item.start >= b) continue;
      const s0 = item.src[0] + Math.max(0, a - item.start);
      const s1 = item.src[0] + Math.min(item.end, b) - item.start;
      if (s1 > s0) ranges.push([+s0.toFixed(4), +s1.toFixed(4)]);
    }
    if (!ranges.length) return false;
    this.change({ cuts: [...this.edits.cuts, ...ranges] });
    return true;
  }

  // Delete: cut the manually selected part of the fragment(s)
  cutSelection() {
    if (!this.selection || this.original) return;
    const [a, b] = this.selection;
    if (!this.cutRange(a, b)) return;
    this.selection = null;
    this.seek(a, { keepPlaying: false });
  }

  // the fragment under a position in edited seconds: the whole clip on the timeline there - one line of the take
  // with its consecutive pieces and the silence up to the next line, exactly as the clip is drawn - and nothing
  // on the silence pieces between fragments; words never matter here
  fragmentAt(t) {
    if (!this.layout) return null;
    const items = this.layout.items;
    let i = items.findIndex((it) => it.src && t >= it.start && t < it.end);
    if (i < 0) return null;
    const line = items[i].line;
    let start = items[i].start, end = items[i].end;
    while (i > 0 && items[i - 1].src && items[i - 1].line === line) { start = items[i - 1].start; i--; }
    while (i + 1 < items.length && items[i + 1].src && items[i + 1].line === line) { end = items[i + 1].end; i++; }
    return [start, end];
  }

  // X selects the fragment under the playhead, C cuts it right away
  selectUnderPlayhead() {
    if (!this.layout || this.original) return;
    const span = this.fragmentAt(this.player.position());
    if (span) { this.selection = span; this.emit(); }
  }

  // C: cut the whole fragment under the playhead, from its start to its end. It never looks at the selection and
  // never changes it - cutting a selection is Delete's job
  cutUnderPlayhead() {
    if (!this.layout || this.original) return;
    const span = this.fragmentAt(this.player.position());
    if (span && this.cutRange(span[0], span[1])) this.seek(span[0], { keepPlaying: false });
  }

  insertSilence(seconds) {
    if (this.original || !this.layout) return;
    const at = this.layout.toSource(this.selection ? this.selection[0] : this.player.position());
    this.change({ inserts: [...this.edits.inserts, [+at.toFixed(4), seconds]] });
  }

  // the edit list's "Undo this one": the edit goes, and the change it made on the spot goes back too — a split
  // rejoins its line, an insertion loses its fragment, and a replacement can only come back through the node,
  // which re-renders the take without it
  removeEdit(kind, index) {
    const list = [...this.edits[kind]];
    const [removed] = list.splice(index, 1);
    this.change({ [kind]: list });
    if (kind === "splits") this.unsplitLocally(removed);
    else if (kind === "insertions") this.uninsertLocally(removed);
    else if (kind === "replacements") {
      this.preserveHistory = true;   // the re-run reloads the take; undo must survive the reload
      this.apply();
    }
  }

  // the generated fragments a split's two halves have between them: a fragment keeps the halves apart, so undoing
  // the split on its own would leave it behind with nothing to join — the window asks whether it goes with the split
  fragmentsBetween(split) {
    const take = this.take;
    if (!take || !split) return [];
    const lines = take.analysis.lines;
    let a = -1, b = -1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.orig !== split.line) continue;
      if (a < 0 && line.text === split.a) a = i;
      else if (b < 0 && line.text === split.b) b = i;
    }
    if (a < 0 || b < 0 || b <= a) return [];   // the halves are not both there and apart: nothing to protect
    return lines.slice(a + 1, b).filter((line) => line.orig === null);
  }

  // undoing a split that has generated fragments between its halves: the split and the fragments go together in one
  // undo step — the fragments' edits and audio come out, the halves rejoin, and the node re-renders the take without
  // them, so the saved take the Check listens to matches the timeline again
  removeSplitWithFragments(index, split, fragments) {
    if ((this.edits.splits || [])[index] !== split) return;   // the edit list moved on while the question was open
    const insertions = this.edits.insertions || [];
    const used = new Set();
    const doomed = [];
    for (const fragment of fragments) {
      let j = insertions.findIndex((ins, k) => !used.has(k) && ins.after === split.line
        && ins.text === fragment.text && (ins.speaker ?? 0) === (fragment.speaker ?? 0));
      if (j < 0) j = insertions.findIndex((ins, k) => !used.has(k)
        && ins.text === fragment.text && (ins.speaker ?? 0) === (fragment.speaker ?? 0));
      if (j >= 0) { used.add(j); doomed.push(insertions[j]); }
    }
    const splits = (this.edits.splits || []).filter((_, i) => i !== index);
    this.change({ splits, insertions: insertions.filter((_, k) => !used.has(k)) });
    // the fragments' audio comes out newest first, so the positions the earlier ones see stay right
    for (let i = doomed.length - 1; i >= 0; i--) this.uninsertLocally(doomed[i]);
    this.unsplitLocally(split);
    this.preserveHistory = true;   // the re-run below reloads the take; undo must survive the reload
    this.apply();
  }

  // the split's two halves back into one line, when they are still next to each other — a fragment generated between
  // them keeps them apart, and the node's re-render sorts that one out
  unsplitLocally(split) {
    const take = this.take;
    if (!take || !split) return false;
    const src = take.analysis.lines;
    const lines = [];
    let rejoined = false;
    for (let i = 0; i < src.length; i++) {
      const line = src[i];
      const next = src[i + 1];
      if (!rejoined && line.orig === split.line && line.text === split.a && next && next.orig === split.line && next.text === split.b) {
        const joined = `${line.text} ${next.text}`;
        lines.push({ ...line, end: next.end, text: joined, tokens: localTokens(joined) });
        rejoined = true;
        i++;   // the join consumed the second half — forEach would have visited it again and left a stray clip
      } else {
        lines.push(line);
      }
    }
    if (!rejoined) return false;
    this.take = new Take({ ...take.analysis, lines }, take.buffer);
    this.player.stop(false);
    this.replan();
    return true;
  }

  // the insertion's fragment back out of the take: its audio removed, its line gone, everything after it shifted back
  uninsertLocally(insert) {
    const take = this.take;
    if (!take || !insert) return false;
    const lines = take.analysis.lines;
    const i = lines.findIndex((l) => l.orig === null && l.text === insert.text && l.speaker === (insert.speaker ?? 0));
    if (i < 0) return false;
    const old = take.buffer;
    const ctx = this.player.context();
    const pos = Math.max(0, Math.min(old.length, Math.round(lines[i].start * old.sampleRate)));
    const posEnd = Math.max(pos, Math.min(old.length, Math.round(lines[i].end * old.sampleRate)));
    const buffer = ctx.createBuffer(1, Math.max(1, old.length - (posEnd - pos)), old.sampleRate);
    const src = old.getChannelData(0), dst = buffer.getChannelData(0);
    dst.set(src.subarray(0, pos), 0);
    dst.set(src.subarray(posEnd), pos);
    const delta = (posEnd - pos) / old.sampleRate;
    const rest = [];
    lines.forEach((line, idx) => {
      if (idx === i) return;
      rest.push(idx > i ? { ...line, start: +(line.start - delta).toFixed(3), end: +(line.end - delta).toFixed(3) } : line);
    });
    this.take = new Take({ ...take.analysis, duration: +(take.analysis.duration - delta).toFixed(3), lines: rest,
                           envelope: envelopeOf(buffer) }, buffer);
    this.player.stop(false);
    this.replan();
    return true;
  }

  toggleKeep(pauseId) {
    const keep = new Set(this.edits.keep);
    if (keep.has(pauseId)) keep.delete(pauseId); else keep.add(pauseId);
    this.change({ keep: [...keep] });
  }

  setSpeaker(speaker, patch) {
    const speakers = { ...this.edits.speakers, [String(speaker)]: { ...(this.edits.speakers[String(speaker)] || {}), ...patch } };
    this.change({ speakers });
  }

  apply() {
    this.writeEdits(this.edits);
    this.applyWorkflow();
  }

  destroy() {
    this.player.stop(false);
    cancelAnimationFrame(this.raf);
    this.player.ctx?.close();
    this.listeners.clear();
  }
}

// --------------------------------------------------------------------------------------------------------------
// Drawing: the waveform tracks (large view) and the strips of the node

// item's source span drawn across [x0, x1]; only the columns in [clip0, clip1] are painted
function drawWaveform(ctx, take, item, x0, x1, top, height, color, clip0 = x0, clip1 = x1) {
  const peaks = take.peaks;
  const buckets = peaks.length / 2;
  const span = item.src[1] - item.src[0];
  const mid = top + height / 2;
  ctx.fillStyle = color;
  const width = Math.max(1, x1 - x0);
  for (let x = Math.max(0, Math.floor(Math.max(x0, clip0))); x < Math.ceil(Math.min(x1, clip1)); x++) {
    const a = item.src[0] + ((x - x0) / width) * span;
    const b = item.src[0] + ((x + 1 - x0) / width) * span;
    let lo = 0, hi = 0;
    for (let i = Math.floor(a / PEAK_STEP); i <= Math.min(buckets - 1, Math.floor(b / PEAK_STEP)); i++) {
      if (peaks[2 * i] < lo) lo = peaks[2 * i];
      if (peaks[2 * i + 1] > hi) hi = peaks[2 * i + 1];
    }
    const y0 = mid - hi * height * 0.48, y1 = mid - lo * height * 0.48;
    ctx.fillRect(x, y0, 1, Math.max(1, y1 - y0));
  }
}

function drawOverview(canvas, view) {
  const rect = canvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(rect.width * dpr)), h = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, w, h);
  const layout = view.layout;
  if (!layout) return;
  const scale = w / Math.max(layout.duration, 0.001);
  const speakers = view.take.speakers;
  const laneH = h / speakers.length;
  speakers.forEach((speaker, i) => {
    ctx.fillStyle = i % 2 ? "#121217" : "#141419";
    ctx.fillRect(0, i * laneH, w, laneH);
  });
  const spans = new Map();
  for (const item of layout.items) {
    if (!item.src) continue;
    const span = spans.get(item.line) ?? { start: item.start, end: item.end, speaker: item.speaker };
    span.start = Math.min(span.start, item.start);
    span.end = Math.max(span.end, item.end);
    spans.set(item.line, span);
  }
  for (const span of spans.values()) {
    const lane = Math.max(0, speakers.indexOf(span.speaker));
    ctx.fillStyle = speakerColor(span.speaker) + "22";
    ctx.fillRect(span.start * scale + dpr, lane * laneH + dpr, Math.max(1, (span.end - span.start) * scale - 2 * dpr), laneH - 2 * dpr);
  }
  for (const item of layout.items) {
    if (!item.src) continue;
    const lane = speakers.indexOf(item.speaker);
    drawWaveform(ctx, view.take, item, item.start * scale, item.end * scale, Math.max(0, lane) * laneH, laneH, speakerColor(item.speaker));
  }
  ctx.font = `${Math.round(10 * dpr)}px system-ui`;
  speakers.forEach((speaker, i) => {
    const label = view.voiceLabel(speaker);
    ctx.fillStyle = "rgba(15,15,18,.75)";
    ctx.fillRect(0, i * laneH, ctx.measureText(label).width + 8 * dpr, 14 * dpr);
    ctx.fillStyle = speakerColor(speaker);
    ctx.fillText(label, 4 * dpr, i * laneH + 10.5 * dpr);
  });
  ctx.fillStyle = "#ff5252";
  ctx.fillRect(Math.round(view.player.position() * scale), 0, Math.max(1, dpr), h);
}

// --------------------------------------------------------------------------------------------------------------
// Captions: a reel of the take's lines that glides to the line being spoken, with up to three lines before and after it
// where there is room; the current line follows the voice word by word when an aligner timed it.

class Captions {
  constructor(view, big = false) {
    this.view = view;
    this.reel = el("div", { class: "d3e-reel" });
    this.root = el("div", { class: `d3e-cap${big ? " d3e-cap-big" : ""}` }, this.reel);
    this.rows = [];
    this.index = null;
    this.builtFor = null;
    new ResizeObserver(() => this.place(false)).observe(this.root);
  }

  build() {
    const v = this.view;
    this.rows = v.take.lines.map((line, i) => {
      const words = [];
      const row = el("div", { class: "d3e-cap-row", title: "Click to go to this line" },
        el("span", { class: "d3e-voice", style: `color:${speakerColor(line.speaker)}` }, v.voiceLabel(line.speaker)));
      for (const token of line.tokens) {
        if (!token.spoken) { row.append(el("span", { class: "d3e-cue" }, token.text), " "); continue; }
        const span = el("span", { class: "d3e-word" }, token.text);
        span.addEventListener("click", (e) => {
          if (i !== this.index) return;
          e.stopPropagation();
          const at = v.layout.toEdited(token.start ?? line.start);
          if (at !== null) v.seek(at);
        });
        words.push({ span, token });
        row.append(span, " ");
      }
      row.addEventListener("click", () => {
        const at = v.layout.toEdited(line.start);
        if (at !== null) v.seek(at);
      });
      return { row, words };
    });
    this.reel.replaceChildren(...this.rows.map(({ row }) => row));
    this.root.classList.toggle("d3e-untimed", !v.take.analysis.aligned);
    this.index = null;
  }

  // centre the current line; without `animate` the reel jumps there (a new take, a resize)
  place(animate = true) {
    const current = this.rows[this.index]?.row;
    if (!current) return;
    this.reel.style.transition = animate ? "" : "none";
    const y = this.root.clientHeight / 2 - (current.offsetTop + current.offsetHeight / 2);
    this.reel.style.transform = `translateY(${Math.round(y)}px)`;
    if (!animate) {
      void this.reel.offsetHeight;
      this.reel.style.transition = "";
    }
  }

  update() {
    const v = this.view;
    if (!v.layout || !v.take.lines.length) return;
    if (this.builtFor !== v.layout) {
      this.builtFor = v.layout;
      this.build();
    }
    const source = v.layout.toSource(v.player.position());
    let index = 0;
    v.take.lines.forEach((line, i) => { if (source >= line.start - 1e-3) index = i; });
    if (index !== this.index) {
      const animate = this.index !== null;
      this.index = index;
      this.rows.forEach(({ row }, i) => { row.className = `d3e-cap-row d3e-d${Math.min(Math.abs(i - index), 4)}`; });
      this.place(animate);
    }
    const cuts = v.original ? [] : v.edits.cuts;
    for (const { span, token } of this.rows[index].words) {
      if (token.start === undefined) continue;
      span.classList.toggle("d3e-now", source >= token.start && source < token.end);
      span.classList.toggle("d3e-said", source >= token.end);
      span.classList.toggle("d3e-cut", cuts.some(([a, b]) => token.start >= a - 0.02 && token.end <= b + 0.02));
    }
  }
}

// --------------------------------------------------------------------------------------------------------------
// The large view: an inset window over ComfyUI

class EditorWindow {
  static RULER = 24;
  static LANE = 64;
  static ONE_TRACK = 90;
  static PAD = 8;

  // one lane per voice, or a single lane holding every voice's clips
  lanes() {
    return this.view.oneTrack ? [null] : this.view.take.speakers;
  }

  laneHeight() {
    return this.view.oneTrack ? EditorWindow.ONE_TRACK : EditorWindow.LANE;
  }

  // each line as a clip: its audio pieces, from the first to the last, in edited time
  clips() {
    const byLine = new Map();
    for (const item of this.view.layout.items) {
      if (!item.src) continue;
      const clip = byLine.get(item.line);
      if (clip) {
        clip.start = Math.min(clip.start, item.start);
        clip.end = Math.max(clip.end, item.end);
        clip.items.push(item);
      } else {
        byLine.set(item.line, { line: item.line, speaker: item.speaker, start: item.start, end: item.end, items: [item] });
      }
    }
    return [...byLine.values()];
  }

  constructor(view, onClose) {
    this.view = view;
    this.onClose = onClose;
    this.drag = null;
    this.helpOpen = false;
    this.customOpen = false;
    this.window = el("div", { class: "d3e-window", tabindex: "0" });
    this.root = el("div", { class: "d3e-overlay" }, this.window);
    this.root.addEventListener("mousedown", (e) => { if (e.target === this.root) this.close(); });
    this.build();
    this.unsubscribe = view.subscribe(() => this.update());
    this.window.addEventListener("keydown", (e) => this.onKey(e));
    // narrow windows put Things to check under the tracks, as SceneCut's viewer does below 900 px
    this.resize = new ResizeObserver(() => {
      this.window.classList.toggle("d3e-narrow", this.window.clientWidth < 1100);
      this.drawTimeline();
    });
    this.resize.observe(this.window);
    document.body.append(this.root);
    this.window.focus();
    this.renderAll();
  }

  build() {
    const v = this.view;
    const button = (label, title, onclick, cls = "") =>
      el("button", { class: `d3e-btn ${cls}`, title, onclick: (e) => { onclick(e); this.window.focus(); } }, label);
    this.undoBtn = button("↶ Undo", "Undo the last change (Ctrl+Z)", () => v.undo());
    this.redoBtn = button("↷ Redo", "Redo (Ctrl+Shift+Z)", () => v.redo());
    const bar = el("div", { class: "d3e-bar" },
      el("span", { class: "d3e-title" }, "Drama 3 Editor"),
      el("span", { class: "d3e-dim" }, "Tidy the silences, check each line, cut what you don't want."),
      el("span", { class: "d3e-spacer" }), this.undoBtn, this.redoBtn,
      button("? Help", "Keyboard shortcuts and what the colours mean (?)", () => this.toggleHelp()),
      button(v.applyText.label, v.applyText.title, () => { v.apply(); this.toast(v.applyText.done); }, "d3e-primary"),
      button("✕ Close", "Close the editor; your edits stay on the node (Esc)", () => this.close()));
    this.presets = el("div", { class: "d3e-presets" });
    this.captions = new Captions(v, true);
    this.heads = el("div", { class: "d3e-heads" });
    this.canvas = el("canvas");
    this.scroll = el("div", { class: "d3e-scroll" }, this.canvas);
    this.playBtn = button("▶ Play", "Play or pause (Space)", () => v.toggle(), "d3e-primary");
    this.timeLabel = el("span", { class: "d3e-time" });
    this.afterBtn = button("After", "Hear and see the take with your edits (A switches)", () => v.setOriginal(false));
    this.beforeBtn = button("Before", "Hear and see the take as it was generated (A switches)", () => v.setOriginal(true));
    this.loopBtn = button("⟲ Loop", "Play the selection over and over (L)", () => { v.loop = !v.loop; this.update(); });
    this.cutBtn = button("✂ Cut selection", "Remove the selected part: drag across the tracks to select (Delete)", () => v.cutSelection());
    this.silenceBtn = button("+ Add silence", "Add 0.5 s of silence at the playhead, or at the start of the selection (I)", () => v.insertSilence(0.5));
    this.regenBtn = button("⟳ Regenerate", "Regenerate the line under the playhead: the model speaks it again in the same voice", () => this.openRegen());
    this.splitBtn = button("✁ Split", "Cut the line under the playhead in two, so a fragment can be generated between the halves (S)", () => this.splitUnderPlayhead());
    this.checkBtn = button("🗣 Check", "Check the whole timeline against its script in one run: Qwen3-ASR listens to every line and flags missed words, repeats and junk speech to fix by hand", () => this.openCheck());
    const transport = el("div", { class: "d3e-transport" },
      button("⏮", "Back to the start (Home)", () => v.seek(0)),
      button("◀ Line", "Previous line (↑)", () => v.jumpLine(-1)),
      this.playBtn,
      button("Line ▶", "Next line (↓)", () => v.jumpLine(1)),
      this.timeLabel, el("span", { class: "d3e-sep" }),
      el("span", { class: "d3e-dim" }, "Hear"), this.afterBtn, this.beforeBtn, this.loopBtn, el("span", { class: "d3e-sep" }),
      this.cutBtn, this.silenceBtn, this.regenBtn, this.splitBtn, this.checkBtn, el("span", { class: "d3e-spacer" }),
      el("span", { class: "d3e-dim" }, "Zoom"),
      button("−", "Zoom out (−)", () => this.zoomBy(1 / 1.5)),
      button("Fit", "Show the whole take (0)", () => { v.zoom = null; this.drawTimeline(); }),
      button("+", "Zoom in (+)", () => this.zoomBy(1.5)));
    this.checks = el("div", { class: "d3e-checks" });
    this.foot = el("div", { class: "d3e-foot" });
    this.toastEl = el("div", { class: "d3e-toast" });
    this.window.append(bar, this.presets, el("div", { class: "d3e-captions" }, this.captions.root),
      el("div", { class: "d3e-tracks" }, this.heads, this.scroll), transport, this.checks, this.foot, this.toastEl);
    this.bindTimeline();
  }

  close() {
    this.closeConfirm();
    this.closeExport();
    this.closeRegen();
    this.closeInsert();
    this.closeCheck();
    this.closeRefs();
    this.voicePicker?.remove();
    this.voicePicker = null;
    this.view.pause();
    this.unsubscribe();
    this.resize.disconnect();
    this.root.remove();
    this.onClose();
  }

  toast(text, warn = false) {
    this.toastEl.textContent = text;
    this.toastEl.classList.toggle("d3e-warn", warn);
    this.toastEl.classList.add("d3e-show");
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => this.toastEl.classList.remove("d3e-show"), warn ? 5000 : 2400);
  }

  toggleHelp() {
    const v = this.view;
    this.helpOpen = !this.helpOpen;
    this.help?.remove();
    this.help = null;
    if (!this.helpOpen) return;
    const rows = [["Space", "Play or pause (plays the selection when there is one)"], ["↑ ↓", "Previous / next line"],
      ["← →", "Back / forward 1 s (Shift: 5 s)"], ["Home End", "Start / end"], ["Click", "Move the playhead (tracks or a word)"],
      ["Drag", "Select a part on the tracks; drag its edges to move them"], ["X", "Select the fragment under the playhead"],
      ["C", "Cut the fragment under the playhead"], ["Delete", "Cut the selection"], ["I", "Add 0.5 s of silence"], ["L", "Loop the selection"],
      ["A", "Hear after / before your edits"], ["Ctrl+Z", "Undo (Ctrl+Shift+Z redo)"], ["+ − 0", "Zoom in / out / fit"],
      ["Ctrl+wheel", "Zoom at the pointer"], ["Ctrl+Enter", v.applyText.label.replace(/^\W+/, "")], ["Esc", "Clear the selection, then close"]];
    const key = (color, text) => el("div", { class: "d3e-key", style: "display:flex;margin:3px 0" }, el("i", { style: `flex:none;background:${color}` }), text);
    this.help = el("div", { class: "d3e-help" }, el("h4", {}, "Keys"),
      el("table", {}, rows.map(([k, d]) => el("tr", {}, el("td", {}, k), el("td", {}, d)))),
      el("h4", {}, "Colours on the tracks"),
      key("#6d4c1f", "A pause the settings shortened (click its label to leave it as generated)"),
      key("#2e7d4f", "Silence added between lines that ran into each other"),
      key("#455a64", "A pause you left as generated"), key("#ef5350", "Audio removed here"),
      key("rgba(90,130,220,.6)", "Your selection"));
    this.window.append(this.help);
  }

  onKey(e) {
    const v = this.view;
    // the split-undo question is modal: Escape answers it like Cancel, nothing else reaches the editor underneath
    if (this.confirmEl) {
      if (e.key === "Escape") { this.closeConfirm(); e.preventDefault(); e.stopPropagation(); }
      return;
    }
    if (e.target.matches?.("input, textarea, select")) return;
    if (this.regenEl?.contains?.(e.target) || this.refsEl?.contains?.(e.target)) return;
    const ctrl = e.ctrlKey || e.metaKey;
    let handled = true;
    if (e.key === " ") v.toggle();
    else if (e.key === "Escape") {
      if (this.regenEl) this.closeRegen();
      else if (this.refsEl) this.closeRefs();
      else if (this.insertEl) this.closeInsert();
      else if (this.checkEl) this.closeCheck();
      else if (this.exportEl) this.closeExport();
      else if (this.helpOpen) this.toggleHelp();
      else if (v.selection) { v.selection = null; this.update(); }
      else this.close();
    }
    else if (ctrl && e.key.toLowerCase() === "z") e.shiftKey ? v.redo() : v.undo();
    else if (ctrl && e.key.toLowerCase() === "y") v.redo();
    else if (ctrl && e.key === "Enter") { v.apply(); this.toast(v.applyText.done); }
    else if (e.key === "Delete" || e.key === "Backspace") v.cutSelection();
    else if (e.key === "ArrowUp") v.jumpLine(-1);
    else if (e.key === "ArrowDown") v.jumpLine(1);
    else if (e.key === "ArrowLeft") v.seek(v.player.position() - (e.shiftKey ? 5 : 1));
    else if (e.key === "ArrowRight") v.seek(v.player.position() + (e.shiftKey ? 5 : 1));
    else if (e.key === "Home") v.seek(0);
    else if (e.key === "End") v.seek(v.layout?.duration ?? 0);
    else if (e.key.toLowerCase() === "i" && !ctrl) v.insertSilence(0.5);
    else if (!ctrl && (e.code === "KeyX" || e.key.toLowerCase() === "x")) v.selectUnderPlayhead();
    else if (!ctrl && (e.code === "KeyC" || e.key.toLowerCase() === "c")) v.cutUnderPlayhead();
    else if (!ctrl && (e.code === "KeyS" || e.key.toLowerCase() === "s")) { if (!e.repeat) this.splitUnderPlayhead(); }
    else if (e.key.toLowerCase() === "l" && !ctrl) { v.loop = !v.loop; this.update(); }
    else if (e.key.toLowerCase() === "a" && !ctrl) v.setOriginal(!v.original);
    else if (e.key === "+" || e.key === "=") this.zoomBy(1.5);
    else if (e.key === "-") this.zoomBy(1 / 1.5);
    else if (e.key === "0") { v.zoom = null; this.drawTimeline(); }
    else if (e.key === "?") this.toggleHelp();
    else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  }

  // ---- 1 · silence presets, and every value under Custom
  renderPresets() {
    const v = this.view;
    const e = v.edits;
    const matching = PRESETS.find((p) => p.values && Object.entries(p.values).every(([key, value]) => e[key] === value))?.id;
    const chosen = this.customOpen || !matching ? "custom" : matching;
    const cards = el("div", { class: "d3e-cards" }, PRESETS.map((preset) => el("div", {
      class: `d3e-card ${chosen === preset.id ? "d3e-on" : ""}`,
      onclick: () => {
        this.customOpen = !preset.values;
        if (preset.values) v.change(preset.values);
        else this.renderPresets();
      },
    }, el("b", {}, preset.name), el("span", {}, preset.hint))));
    const shortened = v.plan.pauses.filter((p) => p.action === "shortened").length;
    const added = v.plan.pieces.filter((piece) => piece.gap).length - e.inserts.length;
    this.presets.replaceChildren(...[
      el("div", { class: "d3e-step" }, "1 · How should the silences sound?",
        el("small", {}, `${shortened} pause${shortened === 1 ? "" : "s"} shortened · space added between ${added} pair${added === 1 ? "" : "s"} of lines · ` +
          `${fmt(v.take.analysis.duration)} → ${fmt(v.plan.duration)}`)),
      cards, chosen === "custom" ? this.customSettings() : null].filter(Boolean));
  }

  customSettings() {
    const v = this.view;
    const e = v.edits;
    const number = (key, min, max, step, disabled = false) => el("input", { type: "number", min, max, step, value: e[key], disabled,
      onchange: (ev) => v.change({ [key]: +ev.target.value }) });
    const seconds = (input) => el("span", { class: "d3e-unit" }, input, "s");
    const toggle = (key, label) => el("label", { class: "d3e-toggle" },
      el("input", { type: "checkbox", checked: e[key], onchange: (ev) => v.change({ [key]: ev.target.checked }) }), label);
    const field = (label, control) => el("div", { class: "d3e-field" }, el("span", {}, label), control);
    const group = (title, hint, ...rows) => el("div", { class: "d3e-group" }, el("h5", {}, title), ...rows, el("small", {}, hint));
    return el("div", { class: "d3e-custom" },
      group("Start and end", "Cuts the silence before the first word and after the last, leaving a little.",
        toggle("trim_start", "Trim the start"), field("Keep before the first word", seconds(number("lead", 0, 2, 0.05, !e.trim_start))),
        toggle("trim_end", "Trim the end"), field("Keep after the last word", seconds(number("tail", 0, 3, 0.05, !e.trim_end)))),
      group("Pauses inside a line", "The middle of a long pause goes, so the end of the word and the next breath stay.",
        field("Shorten pauses longer than", seconds(number("pause_longer", 0.1, 60, 0.05))),
        field("down to", seconds(number("pause_to", 0, 60, 0.05)))),
      group("Space between lines", "Lines that run into each other get the minimum; longer gaps are cut to the maximum.",
        field("At least", seconds(number("gap_min", 0, 10, 0.05))),
        field("At most", seconds(number("gap_max", 0, 60, 0.05)))),
      group("Silence and loudness", "Lower counts only true silence as silence; higher also counts breaths and room noise.",
        field("Silence is quieter than", el("span", { class: "d3e-unit" },
          el("input", { type: "range", min: -75, max: -25, step: 1, value: e.threshold_db, onchange: (ev) => v.change({ threshold_db: +ev.target.value }) }),
          `${e.threshold_db} dB`)),
        toggle("normalize", "Make it as loud as possible without clipping")));
  }

  // ---- voices: one head per track beside the tracks, or every voice on the single track's head
  renderHeads() {
    const v = this.view;
    const toggle = el("button", { class: "d3e-btn d3e-mini", title: v.oneTrack ? "Give each voice its own track" : "Show every voice on one track",
      onclick: () => v.setOneTrack(!v.oneTrack) }, v.oneTrack ? "Track per voice" : "One track");
    this.heads.replaceChildren(el("div", { class: "d3e-ruler-gap", style: `height:${EditorWindow.RULER}px` },
      el("div", { class: "d3e-row", style: "gap:5px" }, toggle)));
    const mute = (speaker, s) => el("button", { class: `d3e-btn d3e-mini ${s.mute ? "d3e-on" : ""}`,
      title: s.mute ? "Hear this voice again" : "Silence this voice", onclick: () => v.setSpeaker(speaker, { mute: !s.mute }) }, s.mute ? "Muted" : "Mute");
    const name = (speaker, s) => {
      const label = el("span", { class: "d3e-name", title: "Click to name this voice" },
        s.name || `Voice ${speaker}`, s.name ? el("small", {}, `(Voice ${speaker})`) : null);
      label.addEventListener("click", () => this.rename(speaker, label));
      return label;
    };
    if (v.oneTrack) {
      this.heads.append(el("div", { class: "d3e-head", style: `height:${EditorWindow.ONE_TRACK}px` },
        el("span", { class: "d3e-dim" }, "All voices"),
        el("div", { class: "d3e-chips", style: "flex:1;min-height:0;overflow-y:auto" }, v.take.speakers.map((speaker) => {
          const s = v.edits.speakers[String(speaker)] || {};
          return el("span", { class: "d3e-chip" }, el("span", { class: "d3e-swatch", style: `background:${speakerColor(speaker)}` }), name(speaker, s), mute(speaker, s));
        }))));
      return;
    }
    for (const speaker of v.take.speakers) {
      const s = v.edits.speakers[String(speaker)] || {};
      const gain = s.gain_db || 0;
      const vol = el("div", { class: "d3e-row", title: "This voice's volume" }, el("span", { class: "d3e-dim" }, "Vol"),
        el("input", { type: "range", min: -18, max: 12, step: 0.5, value: gain, onchange: (ev) => v.setSpeaker(speaker, { gain_db: +ev.target.value }) }),
        el("span", { class: "d3e-dim", style: "width:58px;text-align:right;white-space:nowrap" }, `${gain >= 0 ? "+" : ""}${gain.toFixed(1)} dB`));
      this.heads.append(el("div", { class: "d3e-head", style: `height:${EditorWindow.LANE}px` },
        el("div", { class: "d3e-row" }, el("span", { class: "d3e-swatch", style: `background:${speakerColor(speaker)}` }), name(speaker, s), mute(speaker, s)),
        vol));
    }
  }

  // the reference voice's "…" button: the browser's own file dialog (the OS one), whose pick is uploaded into
  // drama3_voices — a page cannot hand the server a path on your disk, so the file itself goes over and is stored
  pickVoice(speaker) {
    const v = this.view;
    if (!v.requestUploadVoice) return;
    this.voiceTarget = speaker;
    this.voicePicker ??= (() => {
      const input = el("input", { type: "file", accept: ".safetensors", style: "display:none" });
      input.onchange = async () => {
        const file = input.files?.[0];
        input.value = "";
        if (!file) return;
        const target = this.voiceTarget;
        try {
          const data = await v.requestUploadVoice(file);
          v.voiceFiles = null;   // the new voice belongs in the picker's list
          v.setSpeaker(target, { ref: data.name });
          await v.ensureVoiceFiles();
          this.renderHeads();
          if (this.refsEl) this.renderRefs();
          this.toast(data.reused
            ? `${v.voiceLabel(target)} references ${data.name} — that voice is already in drama3_voices`
            : `${v.voiceLabel(target)} now references ${data.name} for regenerations and insertions`);
        } catch (err) {
          this.toast(err.message || "Could not add that voice file.", true);
        }
      };
      this.window.append(input);
      return input;
    })();
    this.voicePicker.click();
  }

  rename(speaker, nameEl) {
    const input = el("input", { type: "text", value: (this.view.edits.speakers[String(speaker)] || {}).name || "", placeholder: `Voice ${speaker}` });
    let done = false;
    const commit = (save) => {
      if (done) return;
      done = true;
      if (save) this.view.setSpeaker(speaker, { name: input.value.trim() });
      else this.renderHeads();
      this.window.focus();
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") commit(true);
      else if (e.key === "Escape") commit(false);
      e.stopPropagation();
    });
    input.addEventListener("blur", () => commit(true));
    nameEl.replaceWith(input);
    input.focus();
    input.select();
  }

  // ---- 2 · things to check: lines whose pace looks wrong, long silences, and your own edits
  findings() {
    const v = this.view;
    const lines = v.take.lines;
    const items = [];
    const lineName = (i) => `Line ${i + 1} (${v.voiceLabel(lines[i].speaker)})`;
    lines.forEach((line, i) => {
      const spoken = line.tokens.filter((t) => t.spoken).length;
      const length = line.end - line.start;
      const item = { at: line.start, until: Math.max(line.end, line.start + 2) };
      if (length < 0.05) items.push({ ...item, text: `${lineName(i)} has no audio of its own`, hint: "The take ran it into the line before: listen there." });
      else if (spoken && length / spoken < 0.12) items.push({ ...item, text: `${lineName(i)} is short for its words`, hint: "A word may be missing." });
      else if (spoken && length / spoken > 1.4) items.push({ ...item, text: `${lineName(i)} is long for its words`, hint: "It may hold a long silence or a stall." });
    });
    for (const pause of v.plan.pauses) {
      const length = pause.end - pause.start;
      if (length < LONG_SILENCE || (pause.kind !== "inside" && pause.kind !== "between")) continue;
      const i = lines.findIndex((line) => pause.start < line.end);
      // i is the line the pause falls in or after; -1 when it starts past the last line, so say where it really is
      const where = i < 0 ? "after the last line"
        : pause.kind === "inside" ? `inside line ${i + 1}` : `between lines ${i} and ${i + 1}`;
      const kept = pause.action === "kept by you";
      items.push({
        at: Math.max(0, pause.start - 1), until: pause.end + 1, pause, silence: true,
        text: `${length.toFixed(1)} s of silence ${where}`,
        hint: kept ? "Left as generated." : pause.action === "kept" ? "Your settings keep it." : `Shortened to ${pause.to.toFixed(2)} s.`,
      });
    }
    return items.sort((a, b) => a.at - b.at);
  }

  hear(from, until) {
    const v = this.view;
    const start = v.layout.toEdited(from) ?? v.layout.toEdited(Math.max(0, from - 0.5));
    if (start === null) return;
    const end = v.layout.toEdited(Math.max(from, until - 0.01));
    v.play(start, end !== null && end > start ? end : null);
  }

  // ---- regenerate a line: the model hears the segment's own codes as the voice reference, so the voice stays
  // the line under an edited-time position, through its pieces and the silence up to the next one; null on nothing
  lineAt(t) {
    const item = this.view.layout?.items.find((it) => t >= it.start && t < it.end);
    return item ? item.line : null;
  }

  openRegen() {
    const v = this.view;
    if (!v.layout || !v.take) {
      this.toast("Run the workflow first: the editor needs a take to regenerate from.", true);
      return;
    }
    // the button works always; a missing model is a warning, not a dead button
    if (!v.modelConnected || !v.modelConnected()) {
      this.toast("No model: connect Load Drama 3 to the editor's model input and run the node once.", true);
      return;
    }
    const line = this.lineAt(v.player.position());
    if (line === null) {
      this.toast("Move the playhead onto a line of the take, then press Regenerate again.", true);
      return;
    }
    this.closeRegen();
    const analysisLine = v.take.analysis.lines[line] || {};
    if (analysisLine.orig === null) {
      this.toast("This fragment was generated by you; regenerate the lines around it instead.", true);
      return;
    }
    const promptBox = el("textarea", { rows: "4", spellcheck: "false", title: "The line's prompt; edit it and generate again" },
      analysisLine.text || v.take.texts[line] || "");
    const seedBox = el("input", { type: "number", min: "0", placeholder: "random",
      title: "Empty picks a new seed every time; a number regenerates reproducibly" });
    const dice = el("button", { class: "d3e-btn d3e-mini", title: "A new random seed",
      onclick: () => { seedBox.value = String(Math.floor(Math.random() * (1 << 31))); } }, "🎲");
    const hearBox = el("input", { type: "checkbox", title: "Feed the segment before this one back into the prompt as context, so the new segment continues its voice and pace — like “hearing the line before” in generation" });
    const status = el("div", { class: "d3e-dim" });
    const result = el("div", { style: "display:flex;flex-direction:column;gap:8px" });
    const generate = el("button", { class: "d3e-btn d3e-primary", title: "Generate the line again in this voice" }, "⟳ Generate");
    let timer = null;
    generate.addEventListener("click", async () => {
      const text = promptBox.value.trim();
      if (!text) { status.className = "d3e-regen-err"; status.textContent = "The prompt is empty."; return; }
      const seed = seedBox.value.trim() === "" ? null : Math.max(0, Math.floor(Number(seedBox.value)));
      generate.disabled = true;
      dice.disabled = true;
      result.replaceChildren();
      let elapsed = 0;
      status.className = "d3e-dim";
      status.textContent = "Generating the take… 0:00";
      timer = setInterval(() => { elapsed += 1; status.textContent = `Generating the take… ${fmt(elapsed)}`; }, 1000);
      try {
        const ref = (v.edits.speakers[String(analysisLine.speaker ?? 0)] || {}).ref;
        const data = await v.requestRegenerate({ take: v.takeName(), line, text, seed, hear_before: hearBox.checked, ref_voice: ref || null });
        status.textContent = "";
        const audio = el("audio", { controls: "controls" });
        const url = v.viewUrl(data.audio.filename, data.audio.subfolder, data.audio.type);
        audio.src = URL.createObjectURL(await (await fetch(url)).blob());
        const apply = el("button", { class: "d3e-btn d3e-primary",
          title: "Replace the line with this take: the timeline shows it at once, and the node re-renders the audio",
          onclick: async () => {
            apply.disabled = true;
            try {
              // accepting moves the candidate out of the temp folder into output/drama3_regen, so the edit outlives restarts
              if (v.acceptRegenerate) await v.acceptRegenerate(data.codes);
              // the edit anchors to the original line, so the node puts the segment back where it belongs; it is
              // recorded before the take is spliced, so the undo step holds the state before the segment went in
              const orig = analysisLine.orig ?? line;
              const replacements = (v.edits.replacements || []).filter((r) => r.line !== orig);
              replacements.push({ line: orig, file: data.codes, text: data.text });
              v.change({ replacements });
              try {
                await v.applyRegenLocally(line, data);
              } catch (err) {
                console.warn("Drama 3 Editor: the timeline could not be spliced on the spot; the node re-run will show it.", err);
              }
              v.preserveHistory = true;   // the re-run below reloads the take; undo must survive the reload
              v.apply();
              this.toast("Segment applied — the timeline shows it now; the node re-renders the final audio");
              this.closeRegen();
            } catch (err) {
              apply.disabled = false;
              status.className = "d3e-regen-err";
              status.textContent = err.message || "Could not apply the segment.";
            }
          } }, "Apply");
        result.replaceChildren(
          el("div", {}, audio),
          el("div", { class: "d3e-regen-row" },
            el("small", { class: "d3e-dim" }, `Seed ${data.seed} · ${fmt(data.duration)} · the voice is this segment's own`),
            el("span", { class: "d3e-spacer" }), apply));
      } catch (err) {
        status.className = "d3e-regen-err";
        status.textContent = err.message || "Regeneration failed.";
      } finally {
        clearInterval(timer);
        timer = null;
        generate.disabled = false;
        dice.disabled = false;
      }
    });
    this.regenEl = el("div", { class: "d3e-regen" },
      el("div", { class: "d3e-regen-row" },
        el("h4", {}, `Regenerate line ${line + 1} · ${v.voiceLabel(analysisLine.speaker ?? 0)}`),
        el("span", { class: "d3e-spacer" }),
        el("button", { class: "d3e-btn d3e-mini", title: "Close (Esc)", onclick: () => this.closeRegen() }, "✕")),
      el("small", { class: "d3e-dim" },
        "The model hears this segment's own take as the voice reference, so the voice stays. Generate, listen, apply — " +
        "or change the seed or the prompt and generate again."),
      promptBox,
      el("label", { class: "d3e-hear-row", title: "Feed the segment before this one back into the prompt as context, so the new segment continues its voice and pace" },
        hearBox, el("span", {}, "Hear the segment before")),
      el("div", { class: "d3e-regen-row" },
        el("span", { class: "d3e-dim" }, "Seed"), seedBox, dice, el("span", { class: "d3e-spacer" }), generate),
      status, result);
    this.window.append(this.regenEl);
    this.regenTimer = () => clearInterval(timer);
    promptBox.focus();
    promptBox.select();
  }

  closeRegen() {
    this.regenTimer?.();
    this.regenTimer = null;
    this.regenEl?.remove();
    this.regenEl = null;
    this.window.focus();
  }

  // ---- reference voices: a Voice-Loader-like window where each track picks the voice its regenerations and
  // insertions borrow their timbre from; ▶ auditions a voice, the pick lives in edits.speakers[].ref
  openRefs() {
    const v = this.view;
    if (!v.take) {
      this.toast("Run the workflow first: the editor needs a take to reference voices for.", true);
      return;
    }
    this.closeRefs();
    this.refsBody = el("div", { class: "d3e-ref-grid" });
    this.refsEl = el("div", { class: "d3e-regen d3e-refs" },
      el("div", { class: "d3e-regen-row" },
        el("h4", {}, "Reference voices"),
        el("span", { class: "d3e-spacer" }),
        el("button", { class: "d3e-btn d3e-mini", title: "Close (Esc)", onclick: () => this.closeRefs() }, "✕")),
      el("small", { class: "d3e-dim" },
        "A reference voice gives the model this voice's timbre for regenerations and inserted fragments. Left to itself, " +
        "a voice keeps the timbre of the take. ▶ auditions a voice; ＋ adds one from your computer."),
      this.refsBody);
    this.window.append(this.refsEl);
    this.renderRefs();
    v.ensureVoiceFiles().then(() => this.renderRefs());
  }

  renderRefs() {
    const v = this.view;
    if (!this.refsBody || !v.take) return;
    const files = v.voiceFiles || [];
    const stop = () => this.stopRefsPreview();
    const cells = v.take.speakers.map((speaker) => {
      const s = v.edits.speakers[String(speaker)] || {};
      const ref = s.ref || "";
      const select = el("select", { title: "The voice this track borrows its timbre from for regenerations and insertions" },
        el("option", { value: "" }, "— this voice's own —"));
      if (ref && !files.includes(ref)) select.append(el("option", { value: ref }, ref));
      for (const f of files) select.append(el("option", { value: f }, f));
      select.value = ref;
      select.addEventListener("change", () => { stop(); v.setSpeaker(speaker, { ref: select.value.trim() }); });
      const play = el("button", { class: "d3e-btn d3e-mini", title: "Play this reference voice",
        onclick: () => this.previewRef(select) }, "▶");
      const clear = el("button", { class: "d3e-btn d3e-mini", title: "Let this voice keep the take's own timbre",
        onclick: () => { stop(); select.value = ""; v.setSpeaker(speaker, { ref: "" }); } }, "✕");
      const upload = el("button", { class: "d3e-btn d3e-mini", title: "Add a voice file from your computer and reference it here",
        onclick: () => this.pickVoice(speaker) }, "＋");
      return el("div", { class: "d3e-ref-cell" },
        el("div", { class: "d3e-row" },
          el("span", { class: "d3e-swatch", style: `background:${speakerColor(speaker)}` }),
          el("b", {}, v.voiceLabel(speaker))),
        select,
        el("div", { class: "d3e-row" }, play, clear, upload));
    });
    this.refsBody.replaceChildren(...cells);
  }

  previewRef(select) {
    const v = this.view;
    const name = select.value.trim();
    if (!name) {
      this.toast("Pick a reference voice first.", true);
      return;
    }
    if (!v.previewVoice) return;
    this.stopRefsPreview();
    v.previewVoice(name).then((blob) => {
      const audio = new Audio(URL.createObjectURL(blob));
      this.refsAudio = audio;
      audio.onended = () => this.stopRefsPreview();
      audio.play().catch(() => this.stopRefsPreview());
    }).catch((err) => this.toast(err.message || "Could not play that voice.", true));
  }

  stopRefsPreview() {
    if (this.refsAudio) {
      this.refsAudio.onended = null;
      this.refsAudio.pause();
      this.refsAudio = null;
    }
  }

  closeRefs() {
    this.stopRefsPreview();
    this.refsEl?.remove();
    this.refsEl = null;
    this.refsBody = null;
    this.window.focus();
  }

  // where a plus at a clip edge belongs: {after, piece} in original line numbers — the node puts the fragment
  // there; piece 999 means "after the whole line", which the node clamps to its last piece
  insertAnchor(edge, clip) {
    const lines = this.view.take.analysis.lines;
    const entry = lines[clip.line];
    if (!entry) return null;
    const orig = entry.orig ?? clip.line;
    const group = lines.filter((l) => (l.orig ?? -2) === orig);
    const piece = group.indexOf(entry);
    if (edge === "end" && piece < group.length - 1) return { after: orig, piece };
    if (edge === "start" && piece > 0) return { after: orig, piece: piece - 1 };
    if (edge === "end") return { after: orig, piece: 999 };
    for (let i = clip.line - 1; i >= 0; i--) {
      const prev = lines[i];
      if (prev.orig !== null && prev.orig !== undefined) return { after: prev.orig, piece: 999 };
    }
    return { after: -1, piece: 0 };
  }

  // the green plus at a clip edge: generate a new fragment for a voice and put it at this point of the timeline
  openInsert(clip, edge) {
    const v = this.view;
    if (!v.layout || !v.take) {
      this.toast("Run the workflow first: the editor needs a take to insert into.", true);
      return;
    }
    if (!v.modelConnected || !v.modelConnected()) {
      this.toast("No model: connect Load Drama 3 to the editor's model input and run the node once.", true);
      return;
    }
    if (!v.requestInsert) return;
    const anchor = this.insertAnchor(edge, clip);
    if (!anchor) return;
    // the edge's position in the take's audio: the fragment lands there
    const posSeconds = edge === "end"
      ? Math.max(...clip.items.map((it) => (it.src ? it.src[1] : it.end)))
      : Math.min(...clip.items.map((it) => (it.src ? it.src[0] : it.start)));
    const neighbour = v.take.analysis.lines[edge === "end" ? clip.line : clip.line - 1]
      || v.take.analysis.lines[clip.line] || {};
    this.closeInsert();
    const promptBox = el("textarea", { rows: "4", spellcheck: "false",
      placeholder: "What should the new fragment say?", title: "The words the voice speaks" }, "");
    const voiceBox = el("select", { title: "Whose voice speaks the new fragment" },
      v.take.speakers.map((speaker) => el("option", { value: String(speaker),
        selected: speaker === (neighbour.speaker ?? clip.speaker) }, v.voiceLabel(speaker))));
    const seedBox = el("input", { type: "number", min: "0", placeholder: "random",
      title: "Empty picks a new seed every time; a number regenerates reproducibly" });
    const dice = el("button", { class: "d3e-btn d3e-mini", title: "A new random seed",
      onclick: () => { seedBox.value = String(Math.floor(Math.random() * (1 << 31))); } }, "🎲");
    const hearBox = el("input", { type: "checkbox", title: "Feed the segment before the insertion point back into the prompt as context, so the fragment continues its voice and pace — like “hearing the line before” in generation" });
    const status = el("div", { class: "d3e-dim" });
    const result = el("div", { style: "display:flex;flex-direction:column;gap:8px" });
    const generate = el("button", { class: "d3e-btn d3e-primary",
      title: "Generate the fragment in the chosen voice" }, "✚ Generate");
    let timer = null;
    generate.addEventListener("click", async () => {
      const text = promptBox.value.trim();
      if (!text) { status.className = "d3e-regen-err"; status.textContent = "The prompt is empty."; return; }
      const speaker = Number(voiceBox.value);
      const seed = seedBox.value.trim() === "" ? null : Math.max(0, Math.floor(Number(seedBox.value)));
      generate.disabled = true;
      dice.disabled = true;
      result.replaceChildren();
      let elapsed = 0;
      status.className = "d3e-dim";
      status.textContent = "Generating the fragment… 0:00";
      timer = setInterval(() => { elapsed += 1; status.textContent = `Generating the fragment… ${fmt(elapsed)}`; }, 1000);
      try {
        const ref = (v.edits.speakers[String(speaker)] || {}).ref;
        const data = await v.requestInsert({ take: v.takeName(), speaker, text, seed, at: posSeconds, hear_before: hearBox.checked, ref_voice: ref || null });
        status.textContent = "";
        const audio = el("audio", { controls: "controls" });
        const url = v.viewUrl(data.audio.filename, data.audio.subfolder, data.audio.type);
        audio.src = URL.createObjectURL(await (await fetch(url)).blob());
        const apply = el("button", { class: "d3e-btn d3e-primary",
          title: "Insert this fragment: the timeline shows it at once, and the node re-renders the audio",
          onclick: async () => {
            apply.disabled = true;
            try {
              // accepting moves the candidate out of the temp folder into output/drama3_regen, so the edit outlives restarts
              if (v.acceptRegenerate) await v.acceptRegenerate(data.codes);
              // recorded before the take is spliced, so the undo step holds the state before the fragment went in
              v.change({ insertions: [...(v.edits.insertions || []),
                { ...anchor, file: data.codes, text: data.text, speaker }] });
              try {
                await v.applyInsertLocally(posSeconds, { ...data, speaker });
              } catch (err) {
                console.warn("Drama 3 Editor: the timeline could not be spliced on the spot; the node re-run will show it.", err);
              }
              v.preserveHistory = true;   // the re-run below reloads the take; undo must survive the reload
              v.apply();
              this.toast("Fragment inserted — the timeline shows it now; the node re-renders the final audio");
              this.closeInsert();
            } catch (err) {
              apply.disabled = false;
              status.className = "d3e-regen-err";
              status.textContent = err.message || "Could not insert the fragment.";
            }
          } }, "Apply");
        result.replaceChildren(
          el("div", {}, audio),
          el("div", { class: "d3e-regen-row" },
            el("small", { class: "d3e-dim" }, `Seed ${data.seed} · ${fmt(data.duration)} · ${v.voiceLabel(speaker)}'s voice`),
            el("span", { class: "d3e-spacer" }), apply));
      } catch (err) {
        status.className = "d3e-regen-err";
        status.textContent = err.message || "Generation failed.";
      } finally {
        clearInterval(timer);
        timer = null;
        generate.disabled = false;
        dice.disabled = false;
      }
    });
    this.insertEl = el("div", { class: "d3e-regen" },
      el("div", { class: "d3e-regen-row" },
        el("h4", {}, edge === "end" ? `Insert after line ${clip.line + 1}` : `Insert before line ${clip.line + 1}`),
        el("span", { class: "d3e-spacer" }),
        el("button", { class: "d3e-btn d3e-mini", title: "Close (Esc)", onclick: () => this.closeInsert() }, "✕")),
      el("small", { class: "d3e-dim" },
        "The model hears the closest segment of the chosen voice as the voice reference, so the fragment speaks in " +
        "that voice. Generate, listen, apply — the fragment goes in at this point of the timeline."),
      el("div", { class: "d3e-regen-row" }, el("span", { class: "d3e-dim" }, "Voice"), voiceBox),
      promptBox,
      el("label", { class: "d3e-hear-row", title: "Feed the segment before the insertion point back into the prompt as context, so the fragment continues its voice and pace" },
        hearBox, el("span", {}, "Hear the segment before")),
      el("div", { class: "d3e-regen-row" },
        el("span", { class: "d3e-dim" }, "Seed"), seedBox, dice, el("span", { class: "d3e-spacer" }), generate),
      status, result);
    this.window.append(this.insertEl);
    this.insertTimer = () => clearInterval(timer);
    promptBox.focus();
  }

  closeInsert() {
    this.insertTimer?.();
    this.insertTimer = null;
    this.insertEl?.remove();
    this.insertEl = null;
    this.window.focus();
  }

  // the split row's "Undo this one": when a generated fragment sits between the halves the split cannot simply
  // rejoin, so the question below decides whether the fragment goes with it — the undo never leaves it orphaned
  undoSplit(index) {
    const v = this.view;
    const split = (v.edits.splits || [])[index];
    const between = split ? v.fragmentsBetween(split) : [];
    if (!between.length) { v.removeEdit("splits", index); return; }
    this.confirmSplitUndo(index, split, between);
  }

  // "Delete the split along with the generated segment?": Yes takes the split and the fragments out together,
  // Cancel leaves the timeline exactly as it is
  confirmSplitUndo(index, split, fragments) {
    const v = this.view;
    this.closeConfirm();
    const many = fragments.length > 1;
    this.confirmEl = el("div", { class: "d3e-regen" },
      el("h4", {}, many ? "Delete the split along with the generated segments?"
                        : "Delete the split along with the generated segment?"),
      el("small", { class: "d3e-dim" },
        many
          ? `${fragments.length} fragments you generated sit between the halves. Undoing the split on its own would leave them behind; Yes removes them together with the split, Cancel keeps everything.`
          : "A fragment you generated sits between the halves. Undoing the split on its own would leave it behind; Yes removes it together with the split, Cancel keeps everything."),
      el("div", { class: "d3e-regen-row" },
        el("span", { class: "d3e-spacer" }),
        el("button", { class: "d3e-btn d3e-primary", title: "Remove the split and its generated fragment(s) in one undo step; the node re-renders the take",
          onclick: () => {
            v.removeSplitWithFragments(index, split, fragments);
            this.closeConfirm();
            this.toast(many ? "Split undone — the generated fragments went with it"
                            : "Split undone — the generated fragment went with it");
          } }, "Yes"),
        el("button", { class: "d3e-btn", title: "Keep the split and the fragment as they are",
          onclick: () => this.closeConfirm() }, "Cancel")));
    this.window.append(this.confirmEl);
  }

  closeConfirm() {
    this.confirmEl?.remove();
    this.confirmEl = null;
    this.window.focus();
  }

  // cut the line under the playhead in two, so a fragment can be generated between the halves
  async splitUnderPlayhead() {
    if (this.splitBusy) return;
    const v = this.view;
    if (!v.layout || !v.take) return;
    const source = v.layout.toSource(v.player.position());
    const lineIndex = v.take.analysis.lines.findIndex((l) => source > l.start + 0.02 && source < l.end - 0.02);
    if (lineIndex < 0) {
      this.toast("Put the playhead inside a line, away from its edges, then split again.", true);
      return;
    }
    const entry = v.take.analysis.lines[lineIndex];
    const orig = entry.orig ?? lineIndex;
    if (orig === null) {
      this.toast("This fragment was generated by you; split the lines around it instead.", true);
      return;
    }
    // where the words divide: the boundary nearest the playhead when aligned, half the words otherwise
    const words = (entry.tokens || []).filter((t) => t.spoken);
    if (!words.length) {
      this.toast("This line has no words to split.", true);
      return;
    }
    let splitWord = words.findIndex((w) => w.end !== undefined && w.end > source);
    if (splitWord < 0) splitWord = words.length;
    if (splitWord === 0) splitWord = 1;
    splitWord = Math.min(splitWord, words.length - 1);
    // the line's style cues ([calm, precise]…) are not spoken words, so the halves must carry them over: the
    // first half keeps them, or the prompt of the pieces that follow loses what the line had
    const cues = (entry.text || "").match(/^\s*(?:\[[^\]]*\]\s*)+/);
    const a = (cues ? cues[0].trim() + " " : "") + words.slice(0, splitWord).map((w) => w.text).join(" ");
    const b = words.slice(splitWord).map((w) => w.text).join(" ");
    this.splitBusy = true;
    try {
      v.change({ splits: [...(v.edits.splits || []), { line: orig, at: +source.toFixed(3), a, b }] });
      await v.splitLocally(lineIndex, source, a, b);
    } finally {
      this.splitBusy = false;
    }
    this.toast("Line split in two — use the plus between the halves to generate a fragment there");
  }

  // check the whole timeline against its script in one run: Qwen3-ASR transcribes every line, the spoken words are
  // compared with the script's bare words, and the lines that do not match come back for a manual fix
  openCheck() {
    const v = this.view;
    if (!v.layout || !v.take) {
      this.toast("Run the workflow first: the editor needs a take to check.", true);
      return;
    }
    if (!v.requestCheck) return;
    const lines = v.take.analysis.lines;
    this.closeCheck();
    const status = el("div", { class: "d3e-dim" });
    const body = el("div", { style: "display:flex;flex-direction:column;gap:6px;max-height:46vh;overflow:auto" });
    const runBtn = el("button", { class: "d3e-btn d3e-primary",
      title: "Transcribe every line and compare it with the script — one run, then fix what it flags by hand" },
      `🗣 Check all ${lines.length} lines`);
    const run = async () => {
      runBtn.disabled = true;
      body.replaceChildren();
      const results = [];
      let done = 0, elapsed = 0;
      status.className = "d3e-dim";
      status.textContent = `Checking line 0 / ${lines.length}… 0:00`;
      const timer = setInterval(() => { elapsed += 1; status.textContent = `Checking line ${done} / ${lines.length}… ${fmt(elapsed)}`; }, 1000);
      try {
        for (let i = 0; i < lines.length; i++) {
          done = i + 1;
          try {
            results.push(await v.requestCheck({ take: v.takeName(), line: i }));
          } catch (err) {
            results.push({ line: i, error: err.message || "checking failed" });
          }
        }
      } finally {
        clearInterval(timer);
      }
      status.textContent = "";
      runBtn.disabled = false;
      this.renderCheckResults(results);
    };
    this.checkEl = el("div", { class: "d3e-regen" },
      el("div", { class: "d3e-regen-row" },
        el("h4", {}, "Check the timeline"),
        el("span", { class: "d3e-spacer" }),
        el("button", { class: "d3e-btn d3e-mini", title: "Close (Esc)", onclick: () => this.closeCheck() }, "✕")),
      el("small", { class: "d3e-dim" },
        "Qwen3-ASR listens to every line and compares what it hears with the script's bare words (tags are not spoken, " +
        "so they do not count). One run flags the lines to fix by hand — regenerate, split, or insert a fragment."),
      el("div", { class: "d3e-regen-row" }, runBtn),
      status, body);
    this.checkBody = body;
    this.window.append(this.checkEl);
    runBtn.addEventListener("click", run);
    run();
  }

  renderCheckResults(results) {
    const v = this.view;
    const flagged = results.filter((r) => r.error || (r.missing && (r.missing.length || r.extra.length || r.repeated.length)));
    const row = (r) => {
      const line = v.take.analysis.lines[r.line] || {};
      const goSource = () => { const t = v.layout.toEdited(line.start ?? 0); if (t !== null) v.seek(t, { keepPlaying: false }); };
      const findings = [];
      if (r.error) {
        findings.push(el("div", { class: "d3e-regen-err" }, r.error));
      } else {
        if (r.missing.length) findings.push(el("div", { class: "d3e-warn" }, `Missed: ${r.missing.join(", ")}`));
        if (r.extra.length) findings.push(el("div", { class: "d3e-warn" }, `Added: ${r.extra.join(", ")}`));
        if (r.repeated.length) findings.push(el("div", { class: "d3e-warn" }, `Repeated: ${r.repeated.join(", ")}`));
      }
      return el("div", { class: "d3e-item" },
        el("div", {},
          el("b", {}, `Line ${(r.line ?? 0) + 1} · ${v.voiceLabel(line.speaker ?? 0)}`),
          r.error ? null : el("span", { class: "d3e-dim" }, ` · coverage ${(r.ratio * 100).toFixed(0)}%`),
          ...findings),
        el("div", { class: "d3e-acts" },
          el("button", { class: "d3e-btn d3e-mini", title: "Jump to this line", onclick: goSource }, "▶ Go"),
          el("button", { class: "d3e-btn d3e-mini", title: "Regenerate this line in its own voice",
            onclick: () => { this.closeCheck(); goSource(); this.openRegen(); } }, "⟳ Regen")));
    };
    this.checkBody.replaceChildren(
      el("div", {}, el("b", {}, `Checked ${results.length} line${results.length === 1 ? "" : "s"}`),
        flagged.length ? el("span", { class: "d3e-warn" }, ` · ${flagged.length} need${flagged.length === 1 ? "s" : ""} attention`)
          : el("span", { class: "d3e-dim" }, " · every line matches its script")),
      ...flagged.map(row),
      flagged.length ? null : el("div", { class: "d3e-empty" }, "Nothing to fix: every line says what its script says."));
  }

  closeCheck() {
    this.checkEl?.remove();
    this.checkEl = null;
    this.checkBody = null;
    this.window.focus();
  }

  // the export's choices: tick what the editing suite should receive — the mix, the voice stems, the FCP XML. Where
  // the zip lands is the browser's own Save As, raised when the export runs; no folder is typed or browsed here.
  openExport() {
    const v = this.view;
    if (!v.layout || !v.take) {
      this.toast("Run the workflow first: the editor needs a take to export.", true);
      return;
    }
    this.closeExport();
    const boxes = {};
    const row = (key, label, hint) => {
      const box = el("input", { type: "checkbox", checked: true, title: hint });
      boxes[key] = box;
      return el("label", { class: "d3e-hear-row", title: hint }, box, el("span", {}, label));
    };
    // the XML's timebase: Resolve reads <timebase> as the sequence's frame rate — never as the audio rate — so the
    // export is timed in frames at the rate the editing project runs at
    const rateBox = el("select", { title: "The XMEML timebase — Resolve reads <timebase> as the sequence's frame rate, " +
      "so every clip's frames are timed at this rate; pick the frame rate of the editing project" });
    for (const fps of [24, 25, 30, 48, 50, 60]) {
      rateBox.append(el("option", { value: fps, selected: fps === 25 }, `${fps} fps`));
    }
    this.exportEl = el("div", { class: "d3e-regen" },
      el("h4", {}, "Export the timeline"),
      el("small", { class: "d3e-dim" }, "Tick what the editing suite should receive — it all goes into one zip, and the browser asks where to save it."),
      row("mix", "Mix", "Every voice together, on one track"),
      row("voices", "Voices (one stem per voice)", "Each voice on its own track, ready to mix"),
      row("xml", "FCP XML", "The timeline in the dialect Resolve writes: one track per speaker, one clip per line, all pointing into the mix"),
      row("txt", "Transcription (TXT)", "One line per segment: [#number start-end] <speaker_N> the segment's prompt, the times in seconds of the take"),
      el("div", { class: "d3e-hear-row" }, rateBox,
        el("span", {}, "XML timebase — the frame rate the timeline is timed at")),
      el("div", { class: "d3e-regen-row" },
        el("span", { class: "d3e-spacer" }),
        el("button", { class: "d3e-btn", title: "Close (Esc)", onclick: () => this.closeExport() }, "Cancel"),
        el("button", { class: "d3e-btn d3e-primary", title: "Export the ticked parts as one zip through the browser's Save As",
          onclick: () => {
            const parts = {};
            for (const [key, box] of Object.entries(boxes)) parts[key] = box.checked;
            if (!Object.values(parts).some(Boolean)) { this.toast("Tick at least one part to export.", true); return; }
            this.closeExport();
            this.runExport(parts, parseInt(rateBox.value, 10) || 25);
          } }, "⇩ Export")));
    this.window.append(this.exportEl);
  }

  closeExport() {
    clearTimeout(this.exportTimer);
    this.exportTimer = null;
    this.exportDismissed = true;
    this.exportHidden = false;
    this.exportEl?.remove();
    this.exportEl = null;
    this.window.focus();
  }

  // hand the ticked timeline to an editing suite as one zip. The browser's own Save As asks where it goes first, then
  // the export runs as a server job — a progress bar shows which file is being rendered — and the finished zip is
  // fetched from the server and written to the chosen place, or downloaded when the browser has no picker.
  async runExport(parts, fps) {
    const v = this.view;
    if (!v.layout || !v.take || !v.requestExport) return;
    // the picker must run inside the click itself; when the user closes it, nothing is exported
    let handle = null;
    if (window.showSaveFilePicker) {
      try {
        handle = await window.showSaveFilePicker({
          suggestedName: `${v.takeName()}.zip`,
          types: [{ description: "ZIP archive", accept: { "application/zip": ["zip"] } }],
        });
      } catch (err) {
        if (err && err.name === "AbortError") return; // the Save As was closed — nothing to do
      }
    }
    clearTimeout(this.exportTimer);
    this.exportDismissed = false;
    this.exportHidden = false;
    const stage = el("small", { class: "d3e-dim" }, "Starting the export…");
    const fill = el("div", { class: "d3e-prog-fill d3e-indet" });
    this.exportEl = el("div", { class: "d3e-regen" },
      el("h4", {}, "Exporting the timeline"), stage, el("div", { class: "d3e-prog" }, fill),
      el("div", { class: "d3e-regen-row" }, el("span", { class: "d3e-spacer" }),
        el("button", { class: "d3e-btn", title: "Hide the panel — the export keeps running and the result comes back",
          onclick: () => { this.exportHidden = true; this.exportEl.remove(); } }, "Hide")));
    this.window.append(this.exportEl);
    // put the panel back on screen after a Hide, until the result brings it back by itself
    const back = () => {
      if (!this.exportDismissed && this.exportEl && !this.exportEl.isConnected && !this.exportHidden) this.window.append(this.exportEl);
    };
    let job;
    try {
      job = (await v.requestExport({ take: v.takeName(), edits: v.edits, parts, fps: fps || 25 })).job;
    } catch (err) {
      this.exportFail(err.message || "Export failed.", back);
      return;
    }
    const poll = async () => {
      if (this.exportDismissed) return;
      back();
      let s;
      try { s = await v.requestExportStatus(job); }
      catch (err) { this.exportFail(err.message || "Lost contact with the export.", back); return; }
      if (s.result) { this.saveExport(job, s.result, handle, back); return; }
      if (s.error) { this.exportFail(s.error, back); return; }
      if (s.total) {
        fill.classList.remove("d3e-indet");
        fill.style.width = `${Math.round((100 * s.done) / s.total)}%`;
        stage.textContent = `${s.stage} — ${s.done} of ${s.total} files`;
      } else stage.textContent = s.stage;
      this.exportTimer = setTimeout(poll, 500);
    };
    this.exportTimer = setTimeout(poll, 500);
  }

  // the job is done: fetch the zip and put it where the user wants — written into the handle the Save As handed back,
  // or downloaded when the browser has no picker; the result panel stays until it is closed and says what was saved
  async saveExport(job, result, handle, back) {
    let blob;
    try { blob = await this.view.requestExportZip(job); }
    catch (err) { this.exportFail(err.message || "The export finished, but its zip could not be fetched.", back); return; }
    try {
      if (handle) {
        const writable = await handle.createWritable();
        await writable.write(blob);
        await writable.close();
      } else {
        const url = URL.createObjectURL(blob);
        const link = el("a", { href: url, download: result.zip || "timeline.zip" });
        link.style.display = "none";
        this.window.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      }
    } catch (err) {
      this.exportFail(`The export finished, but the zip could not be saved (${err.message || err}).`, back);
      return;
    }
    this.exportDone(result, back);
  }

  // the result panel stays until it is closed: the zip's name and size, the file list — nothing is a guess
  exportDone(result, back) {
    this.exportHidden = false;
    back();
    const size = result.size || 0;
    const sizeText = size >= 1048576 ? `${(size / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(size / 1024))} KB`;
    this.exportEl.replaceChildren(
      el("h4", {}, "✔ Export saved"),
      el("small", { class: "d3e-dim" }, `${fmt(result.duration)} of timeline — ${result.files.length} ` +
        `file${result.files.length === 1 ? "" : "s"} in one zip (${sizeText})`),
      el("div", { class: "d3e-path" }, result.zip || "timeline.zip"),
      el("div", { class: "d3e-files" }, result.files.join(" · ")),
      el("div", { class: "d3e-regen-row" }, el("span", { class: "d3e-spacer" }),
        el("button", { class: "d3e-btn", onclick: () => this.closeExport() }, "Close")));
    this.toast(`Export finished — ${result.files.length} file${result.files.length === 1 ? "" : "s"} in ${result.zip || "the zip"}.`);
  }

  exportFail(message, back) {
    this.exportHidden = false;
    back();
    this.exportEl.replaceChildren(
      el("h4", {}, "✖ Export failed"),
      el("small", { class: "d3e-regen-err" }, message),
      el("div", { class: "d3e-regen-row" }, el("span", { class: "d3e-spacer" }),
        el("button", { class: "d3e-btn", onclick: () => this.closeExport() }, "Close")));
    this.toast(`Export failed: ${message}`, true);
  }

  renderChecks() {
    const v = this.view;
    const e = v.edits;
    const items = this.findings();
    const row = (iconText, iconClass, text, hint, actions, onclick) => el("div", { class: "d3e-item", onclick },
      el("span", { class: iconClass }, iconText), el("div", {}, text, el("small", {}, hint)), el("div", { class: "d3e-acts" }, actions));
    const play = (from, until) => el("button", { class: "d3e-btn d3e-mini", title: "Hear this part",
      onclick: (ev) => { ev.stopPropagation(); this.hear(from, until); } }, "▶ Hear");
    const go = (at) => () => { const t = v.layout.toEdited(at); if (t !== null) v.seek(t, { keepPlaying: false }); };
    const edits = [
      ...e.cuts.map(([a, b], i) => row("✂", "d3e-dim", `${(b - a).toFixed(2)} s cut at ${fmt(a)}`, "Removed by you.",
        [el("button", { class: "d3e-btn d3e-mini", onclick: (ev) => { ev.stopPropagation(); v.removeEdit("cuts", i); } }, "Undo this one")], go(Math.max(0, a - 0.5)))),
      ...e.inserts.map(([at, s], i) => row("+", "d3e-dim", `${s.toFixed(2)} s of silence at ${fmt(at)}`, "Added by you.",
        [el("button", { class: "d3e-btn d3e-mini", onclick: (ev) => { ev.stopPropagation(); v.removeEdit("inserts", i); } }, "Undo this one")], go(at))),
      ...(e.replacements || []).map((r, i) => row("⟳", "d3e-dim", `Line ${(r.line ?? 0) + 1} regenerated`,
        "Replaces that line on every run; it stays until you drop it.",
        [el("button", { class: "d3e-btn d3e-mini", title: "Drop this regenerated segment",
          onclick: (ev) => { ev.stopPropagation(); v.removeEdit("replacements", i); } }, "Undo this one")],
        go(Math.max(0, v.take.lines.find((l) => l.orig === r.line)?.start ?? 0)))),
      ...(e.splits || []).map((s, i) => row("✁", "d3e-dim", `Line ${(s.line ?? 0) + 1} split in two`,
        "The halves stay as generated; a fragment can go between them.",
        [el("button", { class: "d3e-btn d3e-mini", title: "Join the halves again",
          onclick: (ev) => { ev.stopPropagation(); this.undoSplit(i); } }, "Undo this one")], go(s.at))),
      ...(e.insertions || []).map((ins, i) => {
        const anchorLine = ins.after < 0 ? null : v.take.lines.find((l) => l.orig === ins.after);
        return row("✚", "d3e-dim", `${v.voiceLabel(ins.speaker ?? 0)} fragment inserted`,
          "Generated by you; it stays until you drop it.",
          [el("button", { class: "d3e-btn d3e-mini", title: "Drop this fragment",
            onclick: (ev) => { ev.stopPropagation(); v.removeEdit("insertions", i); } }, "Undo this one")],
          go(anchorLine ? anchorLine.end : 0));
      }),
    ];
    this.checks.replaceChildren(...[
      el("div", { class: "d3e-step" }, `2 · Things to check (${items.length})`),
      items.length ? items.map((item) => row(item.silence ? "⏸" : "⚠", "d3e-warn", item.text, item.hint, [
        play(item.at, item.until),
        item.pause && item.pause.action !== "kept" ? el("button", { class: "d3e-btn d3e-mini",
          title: item.pause.action === "kept by you" ? "Shorten it again with your settings" : "Undo this change and keep the silence as generated",
          onclick: (ev) => { ev.stopPropagation(); v.toggleKeep(item.pause.id); } },
        item.pause.action === "kept by you" ? "Shorten it" : "Leave as generated") : null,
      ], go(item.at)))
        : el("div", { class: "d3e-empty" }, `Nothing to check: every line has a normal pace and no silence lasts ${LONG_SILENCE} s or more.`),
      el("div", { class: "d3e-step", style: "margin-top:14px" }, `Your edits (${edits.length})`),
      edits.length ? edits : el("div", { class: "d3e-empty" }, "Drag across the tracks to select a part, then Cut selection or Add silence."),
    ].flat());
  }

  // ---- timeline geometry
  pxPerSecond() {
    const width = this.scroll.clientWidth - 2 * EditorWindow.PAD;
    const fit = width / Math.max(this.view.layout?.duration || 1, 0.5);
    return this.view.zoom ?? fit;
  }

  zoomBy(factor, anchorX = null) {
    const before = this.pxPerSecond();
    const anchor = anchorX ?? this.scroll.clientWidth / 2;
    const t = (this.scroll.scrollLeft + anchor - EditorWindow.PAD) / before;
    this.view.zoom = Math.min(2000, Math.max(5, before * factor));
    this.drawTimeline();
    this.scroll.scrollLeft = t * this.view.zoom + EditorWindow.PAD - anchor;
  }

  timeAt(clientX) {
    const rect = this.canvas.getBoundingClientRect();
    return Math.max(0, (clientX - rect.left - EditorWindow.PAD) / this.pxPerSecond());
  }

  // the selection edge under a canvas x coordinate, so it can be dragged; null when the pointer is away from both
  selectionEdgeAt(x) {
    const sel = this.view.selection;
    if (!sel || this.view.original) return null;
    const pps = this.pxPerSecond();
    if (Math.abs(x - (EditorWindow.PAD + sel[0] * pps)) <= 5) return "start";
    if (Math.abs(x - (EditorWindow.PAD + sel[1] * pps)) <= 5) return "end";
    return null;
  }

  // the green plus at a clip edge under the pointer, so a fragment can be generated there; null away from edges
  plusAt(x, y) {
    const v = this.view;
    if (v.original || !v.layout || y <= EditorWindow.RULER) return null;
    const pps = this.pxPerSecond();
    const LANE = this.laneHeight();
    const lanes = this.lanes();
    for (const clip of this.clips()) {
      const lane = v.oneTrack ? 0 : Math.max(0, v.take.speakers.indexOf(clip.speaker));
      if (lane >= lanes.length) continue;
      const cy = EditorWindow.RULER + lane * LANE + LANE / 2;
      if (Math.abs(y - cy) > LANE / 2) continue;
      const x0 = EditorWindow.PAD + clip.start * pps, x1 = EditorWindow.PAD + clip.end * pps;
      if (Math.abs(x - x0) <= 7) return { clip, edge: "start", x: x0, y: cy };
      if (Math.abs(x - x1) <= 7) return { clip, edge: "end", x: x1, y: cy };
    }
    return null;
  }

  bindTimeline() {
    this.canvas.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      const rect = this.canvas.getBoundingClientRect();
      const plus = this.plusAt(e.clientX - rect.left, e.clientY - rect.top);
      if (plus) { this.openInsert(plus.clip, plus.edge); return; }
      const hit = this.hitPause(e.clientX - rect.left, e.clientY - rect.top);
      if (hit) { this.view.toggleKeep(hit.id); return; }
      const t = this.timeAt(e.clientX);
      const edge = this.selectionEdgeAt(e.clientX - rect.left);
      this.drag = edge ? { resize: edge } : { start: t, moved: false };
      const move = (ev) => {
        if (this.drag.resize) {
          // dragging a selection edge: the other edge stays where it is, the dragged one follows the pointer
          const now = Math.min(Math.max(this.timeAt(ev.clientX), 0), this.view.layout.duration);
          const [a, b] = this.view.selection;
          this.view.selection = this.drag.resize === "start" ? [Math.min(now, b), b] : [a, Math.max(now, a)];
          this.update();
          return;
        }
        const now = this.timeAt(ev.clientX);
        if (Math.abs(now - this.drag.start) * this.pxPerSecond() > 3) this.drag.moved = true;
        if (this.drag.moved) {
          this.view.selection = [Math.min(this.drag.start, now), Math.min(Math.max(this.drag.start, now), this.view.layout.duration)];
          this.update();
        }
      };
      const up = () => {
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
        // a plain click only moves the playhead: the selection is its own thing, it stays until Esc or a new drag
        if (this.drag.resize) this.view.seek(this.view.selection[0], { keepPlaying: false });
        else if (!this.drag.moved) this.view.seek(this.drag.start);
        else this.view.seek(this.view.selection[0], { keepPlaying: false });
        this.drag = null;
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    });
    this.scroll.addEventListener("wheel", (e) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        this.zoomBy(e.deltaY < 0 ? 1.25 : 0.8, e.clientX - this.scroll.getBoundingClientRect().left);
      } else if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault();
        this.scroll.scrollLeft += e.deltaY;
      }
    }, { passive: false });
    this.scroll.addEventListener("scroll", () => this.drawTimeline());
    this.canvas.addEventListener("mousemove", (e) => {
      const rect = this.canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const hit = this.hitPause(x, e.clientY - rect.top);
      const cut = hit ? null : this.cutsShown?.find((c) => Math.abs(c.x - x) <= 4);
      const edge = hit ? null : this.selectionEdgeAt(x);
      const plus = hit ? null : this.plusAt(x, e.clientY - rect.top);
      const plusKey = plus ? `${plus.clip.line}:${plus.edge}` : null;
      if (plusKey !== (this.hoverPlusKey ?? null)) {
        this.hoverPlusKey = plusKey;
        this.hoverPlus = plus;
        this.drawTimeline();
      }
      this.canvas.style.cursor = plus || hit ? "pointer" : edge ? "ew-resize" : "text";
      this.canvas.title = plus ? "Click to generate a fragment at this point"
        : hit ? this.describePause(hit) : cut ? `${cut.removed.toFixed(2)} s removed here`
        : edge ? "Drag to move this edge of the selection" : "Click to move the playhead, drag to select";
    });
  }

  describePause(pause) {
    const kind = pause.kind === "inside" ? "Pause inside a line" : "Space between lines";
    const length = (pause.end - pause.start).toFixed(2);
    if (pause.action === "kept by you") return `${kind}: left as generated (${length} s). Click to apply your settings again.`;
    return `${kind}: was ${length} s, now ${pause.to.toFixed(2)} s. Click to leave it as generated.`;
  }

  // pause labels sit on the ruler
  hitPause(x, y) {
    if (y > EditorWindow.RULER || !this.badges) return null;
    return this.badges.find((b) => x >= b.x0 && x <= b.x1)?.pause ?? null;
  }

  drawTimeline() {
    const v = this.view;
    if (!v.layout) return;
    const { RULER, PAD } = EditorWindow;
    const LANE = this.laneHeight();
    const pps = this.pxPerSecond();
    const speakers = v.take.speakers;
    const lanes = this.lanes();
    const width = v.zoom === null ? this.scroll.clientWidth : Math.ceil(2 * PAD + v.layout.duration * pps);
    const height = RULER + lanes.length * LANE;
    const dpr = window.devicePixelRatio || 1;
    const viewWidth = Math.max(width, this.scroll.clientWidth);
    this.canvas.style.width = `${viewWidth}px`;
    this.canvas.style.height = `${height}px`;
    this.scroll.style.height = `${height + (width > this.scroll.clientWidth ? 12 : 0)}px`;
    if (this.canvas.width !== Math.round(viewWidth * dpr) || this.canvas.height !== Math.round(height * dpr)) {
      this.canvas.width = Math.round(viewWidth * dpr);
      this.canvas.height = Math.round(height * dpr);
    }
    const ctx = this.canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, viewWidth, height);
    const left = this.scroll.scrollLeft, right = left + this.scroll.clientWidth;
    const X = (t) => PAD + t * pps;
    const laneTop = (i) => RULER + i * LANE;

    lanes.forEach((_, i) => {
      ctx.fillStyle = i % 2 ? "#121217" : "#141419";
      ctx.fillRect(0, laneTop(i), viewWidth, LANE);
      ctx.fillStyle = "#202027";
      ctx.fillRect(0, laneTop(i) + LANE - 1, viewWidth, 1);
    });
    if (v.selection) {
      ctx.fillStyle = "rgba(90,130,220,.22)";
      ctx.fillRect(X(v.selection[0]), RULER, (v.selection[1] - v.selection[0]) * pps, height - RULER);
      // handles on the edges, so the selection can be dragged back into shape
      ctx.fillStyle = "#6f97e8";
      for (const t of v.selection) ctx.fillRect(X(t) - 1.5, RULER + 2, 3, height - RULER - 4);
    }
    for (const item of v.layout.items) {
      if (!item.gap) continue;
      const x0 = X(item.start), x1 = X(item.end);
      if (x1 < left - 4 || x0 > right + 4) continue;
      ctx.fillStyle = "rgba(120,200,140,.10)";
      ctx.fillRect(x0, RULER, x1 - x0, height - RULER);
      ctx.fillStyle = "#7fc69a";
      ctx.font = "10px system-ui";
      if (x1 - x0 > 34) ctx.fillText(`+${item.gap.toFixed(2)} s`, x0 + 3, height - 5);
    }
    // each line as its own clip: a tinted block with the voice and the words on top and its waveform below
    const position = v.player.position();
    for (const clip of this.clips()) {
      const x0 = X(clip.start), x1 = X(clip.end);
      if (x1 < left - 4 || x0 > right + 4) continue;
      const lane = v.oneTrack ? 0 : Math.max(0, speakers.indexOf(clip.speaker));
      const top = laneTop(lane) + 3, h = LANE - 7;
      const color = speakerColor(clip.speaker);
      const muted = (v.edits.speakers[String(clip.speaker)] || {}).mute;
      const current = position >= clip.start && position < clip.end;
      ctx.beginPath();
      ctx.roundRect(x0 + 0.5, top + 0.5, Math.max(1, x1 - x0 - 1), h, 4);
      ctx.fillStyle = color + (current ? "33" : "1f");
      ctx.fill();
      ctx.lineWidth = current ? 2 : 1;
      ctx.strokeStyle = color + (current ? "ff" : "88");
      ctx.stroke();
      ctx.save();
      ctx.beginPath();
      ctx.rect(x0 + 2, top, Math.max(0, x1 - x0 - 4), h);
      ctx.clip();
      ctx.fillStyle = color + "40";
      ctx.fillRect(x0, top, x1 - x0, 15);
      ctx.fillStyle = "#f0f0f0";
      ctx.font = "11px system-ui";
      ctx.fillText(`${v.voiceLabel(clip.speaker)} · ${v.take.texts[clip.line] ?? ""}`, x0 + 5, top + 11);
      ctx.restore();
      for (const item of clip.items) {
        drawWaveform(ctx, v.take, item, X(item.start), X(item.end), top + 17, h - 19, muted ? "#55555f" : color, Math.max(left - 2, x0 + 1), Math.min(right + 2, x1 - 1));
      }
    }
    // the green plus where a new fragment can be generated, while the pointer hovers a clip edge
    if (this.hoverPlus) {
      const { x, y } = this.hoverPlus;
      ctx.beginPath();
      ctx.arc(x, y, 8, 0, Math.PI * 2);
      ctx.fillStyle = "#2e7d4f";
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "#b2dfdb";
      ctx.stroke();
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x - 4, y);
      ctx.lineTo(x + 4, y);
      ctx.moveTo(x, y - 4);
      ctx.lineTo(x, y + 4);
      ctx.stroke();
    }
    // where audio was removed
    this.cutsShown = [];
    for (const cut of v.layout.cuts()) {
      const x = X(cut.at);
      this.cutsShown.push({ x, removed: cut.removed });
      ctx.fillStyle = "#ef5350";
      ctx.fillRect(x - 1, RULER, 2, height - RULER);
      ctx.beginPath();
      ctx.moveTo(x - 5, RULER);
      ctx.lineTo(x + 5, RULER);
      ctx.lineTo(x, RULER + 7);
      ctx.fill();
    }
    // ruler
    ctx.fillStyle = "#18181d";
    ctx.fillRect(0, 0, viewWidth, RULER);
    ctx.fillStyle = "#26262d";
    ctx.fillRect(0, RULER - 1, viewWidth, 1);
    const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60];
    const major = steps.find((s) => s * pps >= 70) ?? 60;
    ctx.fillStyle = "#8d95a6";
    ctx.font = "10px system-ui";
    for (let t = Math.floor(Math.max(0, (left - PAD) / pps) / major) * major; X(t) < right + 50; t += major) {
      ctx.fillRect(X(t), RULER - 6, 1, 6);
      ctx.fillText(major < 1 ? t.toFixed(2) : fmt(t, false), X(t) + 3, 13);
    }
    // what the settings did to each pause: a label where there is room, a dot where it would cover the one before
    this.badges = [];
    if (!v.original) {
      let lastEnd = -Infinity;
      const dots = [];
      for (const pause of v.plan.pauses) {
        if (pause.action === "kept" || pause.kind === "lead" || pause.kind === "tail") continue;
        const at = v.layout.toEdited(Math.max(pause.start, 0));
        if (at === null) continue;
        const length = pause.end - pause.start;
        const label = pause.action === "kept by you" ? "as generated" : `${length.toFixed(2)} → ${pause.to.toFixed(2)} s`;
        const color = pause.action === "kept by you" ? "#455a64" : pause.action === "lengthened" ? "#2e7d4f" : "#6d4c1f";
        const w = ctx.measureText(label).width + 8;
        if (X(at) < lastEnd + 2) {
          dots.push({ x: X(at), color, pause });
          continue;
        }
        ctx.fillStyle = color;
        ctx.fillRect(X(at), 3, w, 15);
        ctx.fillStyle = "#fff";
        ctx.fillText(label, X(at) + 4, 14);
        this.badges.push({ x0: X(at), x1: X(at) + w, pause });
        lastEnd = X(at) + w;
      }
      for (const dot of dots) {
        ctx.beginPath();
        ctx.arc(dot.x + 5, 10, 5, 0, Math.PI * 2);
        ctx.fillStyle = dot.color;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = "#0f0f12";
        ctx.stroke();
        this.badges.unshift({ x0: dot.x, x1: dot.x + 10, pause: dot.pause });
      }
    }
    const p = X(v.player.position());
    ctx.fillStyle = "#ff5252";
    ctx.fillRect(p - 1, 0, 2, height);
  }

  renderFoot() {
    const v = this.view;
    const take = v.take;
    const before = take.analysis.duration, after = v.plan.duration;
    const key = (color, text) => el("span", { class: "d3e-key" }, el("i", { style: `background:${color}` }), text);
    const sel = v.selection;
    this.foot.replaceChildren(...[
      el("span", {}, "Take ", el("b", {}, fmt(before)), " → with your edits ", el("b", {}, fmt(after)),
        ` (${after <= before ? "−" : "+"}${Math.abs(before - after).toFixed(1)} s) · ${take.lines.length} lines · ${take.speakers.length} voice${take.speakers.length > 1 ? "s" : ""}`),
      sel ? el("span", {}, el("b", {}, `Selected ${fmt(sel[0])} – ${fmt(sel[1])}`), " · Delete cuts it, drag its edges to adjust, I adds silence, L loops it")
        : el("span", {}, v.original ? "You are hearing the take as generated: press After for your edits." : "Click the tracks to move the playhead, drag to select; X selects the fragment under the playhead, C cuts it."),
      el("span", { class: "d3e-spacer" }),
      take.analysis.aligned ? null : el("span", { class: "d3e-warn" }, "Connect Qwen3-ForcedAligner to the aligner input to follow each word."),
      key("#6d4c1f", "shortened"), key("#2e7d4f", "space added"), key("#ef5350", "removed")].filter(Boolean));
  }

  renderAll() {
    if (!this.view.layout) return;
    this.layoutShown = null;
    this.update();
  }

  update() {
    const v = this.view;
    if (!v.layout) return;
    if (this.planShown !== v.plan || this.editsShown !== v.edits || this.layoutShown !== v.layout || this.oneTrackShown !== v.oneTrack) {
      this.planShown = v.plan;
      this.editsShown = v.edits;
      this.layoutShown = v.layout;
      this.oneTrackShown = v.oneTrack;
      this.renderPresets();
      this.renderHeads();
      this.renderChecks();
    }
    this.playBtn.textContent = v.player.playing ? "⏸ Pause" : "▶ Play";
    this.timeLabel.textContent = `${fmt(v.player.position())} / ${fmt(v.layout.duration)}`;
    this.afterBtn.classList.toggle("d3e-on", !v.original);
    this.beforeBtn.classList.toggle("d3e-on", v.original);
    this.undoBtn.disabled = !v.undoStack.length;
    this.redoBtn.disabled = !v.redoStack.length;
    this.loopBtn.classList.toggle("d3e-on", v.loop);
    this.cutBtn.disabled = !v.selection || v.original;
    this.silenceBtn.disabled = v.original;
    if (this.skippedShown !== v.regenSkipped) {
      this.skippedShown = v.regenSkipped;
      if (v.regenSkipped.length) {
        const lines = v.regenSkipped.map((l) => l + 1).join(", ");
        const many = v.regenSkipped.length > 1;
        this.toast(`Regenerated segment${many ? "s" : ""} for line${many ? "s" : ""} ${lines} ${many ? "are" : "is"} gone — ` +
          `regenerate ${many ? "them" : "it"} again.`, true);
      }
    }
    if (this.selectionShown !== v.selection || this.originalShown !== v.original || this.footFor !== v.plan) {
      this.selectionShown = v.selection;
      this.originalShown = v.original;
      this.footFor = v.plan;
      this.renderFoot();
    }
    this.drawTimeline();
    this.captions.update();
    if (v.player.playing) this.follow();
  }

  // keep the playhead in view while playing
  follow() {
    const x = EditorWindow.PAD + this.view.player.position() * this.pxPerSecond();
    const left = this.scroll.scrollLeft, width = this.scroll.clientWidth;
    if (x > left + width - 60 || x < left) this.scroll.scrollLeft = x - 40;
  }
}

// --------------------------------------------------------------------------------------------------------------
// The compact preview (the node, the app's take): captions, one strip per voice, play controls and the Edit button

class TakePreview {
  constructor(view, { onOpen, emptyText }) {
    this.view = view;
    this.captions = new Captions(view);
    this.canvas = el("canvas", { title: "Click to move the playhead · double-click to open the editor" });
    this.playBtn = el("button", { class: "d3e-btn d3e-primary", title: "Play or pause", onclick: () => view.toggle() }, "▶");
    this.time = el("span", { class: "d3e-time" });
    this.status = el("div", { class: "d3e-status" }, emptyText);
    this.root = el("div", { class: "d3e-node" }, this.captions.root, this.canvas,
      el("div", { class: "d3e-row" },
        el("button", { class: "d3e-btn", title: "Back to the start", onclick: () => view.seek(0) }, "⏮"), this.playBtn, this.time,
        el("span", { class: "d3e-grow" }),
        el("button", { class: "d3e-btn", title: "Open the editor: tidy the silences, check each line, cut and name voices",
          onclick: () => view.layout && onOpen() }, icon(EXPAND_ICON), "Edit")),
      this.status);
    this.canvas.addEventListener("dblclick", () => view.layout && onOpen());
    this.canvas.addEventListener("click", (e) => {
      if (!view.layout) return;
      const rect = this.canvas.getBoundingClientRect();
      view.seek(((e.clientX - rect.left) / rect.width) * view.layout.duration);
    });
    this.unsubscribe = view.subscribe(() => this.update());
    new ResizeObserver(() => drawOverview(this.canvas, view)).observe(this.canvas);
  }

  setStatus(text) {
    this.status.textContent = text ?? "";
    this.status.style.display = text ? "flex" : "none";
  }

  update() {
    const view = this.view;
    if (!view.layout) return;
    this.playBtn.textContent = view.player.playing ? "⏸" : "▶";
    this.time.textContent = `${fmt(view.player.position())} / ${fmt(view.layout.duration)}`;
    this.captions.update();
    drawOverview(this.canvas, view);
  }
}

// the take as the Python side wrote it: its analysis (JSON) and the unedited audio
async function loadTake(view, analysisUrl, audioUrl) {
  const [analysisRes, audioRes] = await Promise.all([fetch(analysisUrl), fetch(audioUrl)]);
  if (!analysisRes.ok || !audioRes.ok) throw new Error(`take not found (HTTP ${analysisRes.status}/${audioRes.status})`);
  const analysis = await analysisRes.json();
  const buffer = await view.player.context().decodeAudioData(await audioRes.arrayBuffer());
  await view.load(analysis, buffer);
}

export { injectStyle, EditorView, EditorWindow, TakePreview, loadTake };
