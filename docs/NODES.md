# The nodes this build adds

This pack is built on [PedroMarinhoDev/ComfyUI-Drama3](https://github.com/PedroMarinhoDev/ComfyUI-Drama3):
its nodes, settings, script syntax and measurements are all still here, documented in
[REFERENCE.md](REFERENCE.md). This build keeps them and adds four nodes, a playable track inside
every voice file, and a much bigger editor. This page is what changed.

## Voice Designer — a voice from widgets

![Drama 3 Voice Designer](../assets/node-voice-designer.png)

**Drama 3 Voice Designer** turns dropdowns — gender, language, emotion, intensity, character,
timbre, pace — into the prompt `<|speaker:N|> [style] speech`. Leave *speech* empty and the node
fills in a built-in test line for that emotion and language (Russian included), so you can hear a
voice before writing anything. Fill *style* and it overrides the assembled description entirely.
The prompt goes into **Generate Voice** or straight into **Generate**.

## Generate Voice — one node from prompt to a voice you keep

![Drama 3 Generate Voice](../assets/node-generate-voice.png)

**Drama 3 Generate Voice** generates the take, decodes it and plays it right on the node; the
result leaves as a voice — codes, transcript and a low-rate track, the same shape **Save Drama 3
Voice** writes to disk. Connect it to Save Voice or to another Generate's voice slot to speak more
in this voice. It replaces the Generate → Decode → Preview chain (and Encode/Save) when all you
want is a voice.

## Voice Loader and Voice Splitter — a grid for the cast

![Drama 3 Voice Loader](../assets/node-voice-loader.png)

**Drama 3 Voice Loader** is a 4×4 grid on the node: clicking a cell opens the picker for a
`.safetensors` voice, the file is copied into the pack's `drama3_voices` folder, and ▶ plays it.
The loader's **+ Add Voice Splitter** button spawns a **Drama 3 Voice Splitter** beside it and
wires the bundle in. **Drama 3 Voice Splitter** fans the bundle out into `voice0`…`voice15` for
**Generate**; an empty slot passes nothing, so a speaker without a voice stays voiceless.

## The editor grew up

The **Drama 3 Editor** node used to cut, add silence, name voices and set volumes. It now also:

- **Regenerate.** With **Load Drama 3** on `model`, the line under the playhead is spoken again in
  its own voice — the segment's codes go back into the prompt as the voice reference. Edit the
  prompt or the seed and generate again until it fits, then Apply.
- **Hear the segment before.** A checkbox on Regenerate and on inserts: the segment right before
  goes back into the prompt as context, the way generation's "hearing the line before" mode does.
- **A reference voice per track.** Each track head has a *Ref* field — type a path or a name, or
  use **…** to pick a voice file. That track's regenerations and insertions then speak in that
  voice instead of their own.
- **Insert.** The green **+** on a clip's edge generates a new fragment for any voice at that
  point.
- **Split (S).** Cuts the line under the playhead in two so a fragment can go between the halves.
  Undoing a split while a generated fragment sits between the halves asks whether the fragment
  should go with it, so an undo never leaves one orphaned behind.
- **Check over the whole timeline.** With Qwen3-ASR on `asr`, every line is transcribed and
  compared with its script; the lines that need attention (missed words, repeats, junk speech)
  are listed so you can jump to each and fix it by hand.
- **Export.** The mix, one stem per voice, an FCP XML — timed in frames at the timebase you
  pick, since Resolve reads XMEML's `<timebase>` as the sequence's frame rate, never as the audio
  rate — and the transcription as a text file, saved as one zip through the browser's own *Save As*,
  with a progress bar and a result panel listing what went in.

![The editor window](../assets/app-editor.png)

The editor window itself — the same editor the node opens and the studio runs.

## Smaller changes

- **Encode Voice** takes an optional model: the voice's track then becomes a take the model
  generates speaking the transcript in this voice, instead of the codec's reconstruction of the
  clip.
- **Save Drama 3 Voice** writes a low-rate track into the voice file, so voices play back in the
  grid, in the studio and in the editor.

## Where next

- [APP.md](APP.md) — the standalone studio.
- [REFERENCE.md](REFERENCE.md) — every node and setting, the script syntax, the measurements.
