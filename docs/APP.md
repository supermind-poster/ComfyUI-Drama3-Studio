# Drama 3 Studio

A voice-over studio served by ComfyUI at **http://localhost:8188/drama3**. It is built on the
pack's own nodes and implementations — `app.py` imports and calls them and changes none of them —
so everything behaves like the graph, with a timeline and a file layout you can keep.

![The studio's editor](../assets/app-editor.png)

## Project

The models' connection (Drama 3 file, codec, Qwen3-ASR, forced aligner), the generation defaults,
and the chapters. Chapters are a list; drag one to reorder it and the folders on disk are
renumbered to match.

![Project tab](../assets/app-project.png)

## Voices

Each voice is playable before you choose it.

- **Design** — the Voice Designer's dropdowns assemble the prompt live as you change them;
  generate a preview, listen, then generate again with another seed or save it under a name you
  give.
- **Clone** — upload a clip, transcribe it with Qwen3-ASR, encode it (trimmed and normalised,
  like Encode Voice), save under a name.
- **Import** — add a voice file you already have from any folder into the project's `voices/`.

![Voices tab](../assets/app-voices.png)

## Generate

The chapter list on the left, the script with `<|speaker:N|>` tags and cues, a voice per speaker
(project and `drama3_voices` files, each with a play button), the dialogue mode and sampling
settings. «Generate» makes a new take; «Continue» generates a block as the continuation of the
current one (the model hears its last line). Script errors are listed inline.

![Generate tab](../assets/app-generate.png)

## Timeline and the editor

The timeline shows the rendered take with captions following the words. «Open the editor» opens
the editor window — the same one the **Drama 3 Editor** node opens: cut, add silence, split,
insert, regenerate in a voice (optionally another track's reference voice), check the lines
against the script, then Render. **⟳ Regenerate a voice** regenerates one track's whole line
batch: pick the track, then the voice it speaks in — one of the project's voices, or the one the
track already carries — and after the regeneration the track keeps the voice that spoke it.

![Timeline tab](../assets/app-timeline.png)

The **Chapter takes** card keeps every generation: an older take can come back, a take can be
deleted (✕ — the current one included; the newest take left becomes current), and **Merge takes…**
joins the checked takes into one new take, in the order listed, carrying the chapter's own edits
with the take they were made on. **Continue** does not mint a new take — it extends the current one
in place.

## Check

The script field is the timeline's own script, built from what the timeline actually speaks — so
inserted fragments and a continuation are in it — and it is not editable: the Generate tab owns the
script. Its own errors are checked first (tags, structural tokens, unclosed cues, untagged dialogue
lines), then, with Qwen3-ASR loaded, every line against its script. Each flagged line can be played
or regenerated in place.

![Check tab](../assets/app-check.png)

## Export

An export carries the result and nothing of the project's workings — no takes, no analysis, no
regeneration candidates; those are backed up, not exported. Tick the mix, the voice stems, the FCP
XML and the transcription, and pick the XML's timebase — the frame rate the timeline is timed at:
Resolve reads XMEML's `<timebase>` as the sequence's frame rate, never as the audio rate, so every
clip's frames are the line's seconds as frames at that rate. The transcription is one text file, a
line per segment: `[#number start-end] <speaker_N> the segment's prompt`, the times in seconds of
the take. A chapter without a timeline has nothing to export and is left out of the batch (a single
picked chapter says so); the rendered timeline is reused only when it was made after the last edits,
otherwise the export decodes it again.

**Selected chapters** exports the checked chapters, each in its own `<project>_<chapter>.zip` in
the project's `exports/` (exporting a chapter again replaces its zip). **Whole project** exports
`<project>_project.zip` with a folder per chapter — `chapters/<chapter>/` holding the mix, the
chapter's own `timeline.xml` and the voice stems — and nothing else, no nested archives.

![Export tab](../assets/app-export.png)

## Merging

Two merges live in the studio:

- **Merge chapters** joins several chapters into one, in the chosen order, carrying their segment
  edits; the sources stay or go, your choice.
- **Merge projects** brings another project's chapters and voices into the current one, under
  their own names; the source folder stays or goes.

## Backups

«Backup this project» writes the whole project as `<project>_NNN.bak` in
`output/drama3_project/backups`. The **New project** window also carries **Restore**: pick a
backup and the project folder returns to the state the backup caught. A `.bak` copied over from
another machine can be restored through the same window.

## Where everything is stored

```
output/drama3_project/<project>/
  project.json            the settings, the chapter list, the current chapter
  chapters/NN_Name/       one chapter per folder; NN follows the list order
    chapter.json          script, speakers, the editor's edits, the takes
    takes/                every generation (codes, lines, takes)
    audio/                the rendered timeline and its analysis
    regen/                regenerated segment candidates
  exports/                <project>_<chapter>.zip, <project>_project.zip
  voices/                 the project's voice files, under the names you give them
```

Clips uploaded for cloning do not live in the project: they go to ComfyUI's temp folder
(`temp/drama3_uploads/<project>`), because a clip is only needed for the moment of making a
voice. Older projects with `chapter_…` folders beside `project.json` are moved into `chapters/`
and renumbered the first time they are opened.

## The server side

`app.py` registers the page and the API on ComfyUI's server (`/drama3`, `/drama3/static/…`,
`/drama3/core/…`, `/drama3/app/…`). Long operations (loading, generating, decoding,
transcribing, exporting, backups) run as **jobs**: the call answers with a job id and the page
polls it. Jobs queue on the GPU lock; the panel at the bottom right shows the running job and the
ones queued behind it, and its ✕ drops any of them — a queued job is dropped before it starts, the
running one is interrupted. GPU memory itself is comfy.model_management's business. The
loaded models are held by the app; ComfyUI's own unload may evict them from the GPU, which the
next generation puts back.

The app is imported from `__init__.py` (`from . import app`); it registers its routes on import
and touches no node.

## Where next

- [NODES.md](NODES.md) — what the nodes add over the original pack.
- [REFERENCE.md](REFERENCE.md) — every node and setting, the script syntax, the measurements.
