# ComfyUI-Drama3-Studio

This build stands on [ComfyUI-Drama3](https://github.com/PedroMarinhoDev/ComfyUI-Drama3) by
Pedro Marinho — thank you. The original pack brought Fish Audio Drama 3 natively to ComfyUI:
voice cloning, dialogue and inline cues on cards from 8 GB, plus a native Qwen3-ASR.

Runs [Fish Audio Drama 3](https://huggingface.co/fishaudio/drama-3), a 35B-parameter text-to-speech
model, natively in ComfyUI: clone a voice from a few seconds of audio, cast up to 16 speakers,
write directions such as `[sighs]` or `[whispers]` where they should land. It works on NVIDIA cards
from 8&nbsp;GB, with nothing to `pip install`.

This build adds **Drama 3 Studio**, a voice-over studio served by ComfyUI, plus nodes that design a
voice from widgets, a grid for the cast, and an editor that regenerates, inserts, checks and
exports.

[The studio](docs/APP.md) · [What the nodes add](docs/NODES.md) ·
[Weights on Hugging Face](https://huggingface.co/PedroMarinhoDev/Drama-3-ComfyUI) ·
[Quick start](#quick-start) · [Reference](docs/REFERENCE.md)

![The studio's editor](assets/app-editor.png)

## The studio

Start ComfyUI and open **http://localhost:8188/drama3**. Everything lives on disk under
`output/drama3_project/`, so a session is a folder you can keep, back up and open again.

- **Projects and chapters** — a list on disk, drag to reorder, backups and restore.
- **Voices** — design one from dropdowns, clone one from a clip, or import a file; every voice is
  playable before you choose it.
- **Generate** — the script with its tags and cues, a voice per speaker, the dialogue mode and the
  seed; «Continue» extends the current take.
- **Timeline and editor** — cut, add silence, split, insert a new fragment, regenerate a line in
  its own voice or in another track's reference voice, and check every line against the script
  with Qwen3-ASR.
- **Export** — the mix, the voice stems, an FCP XML and the transcription as one zip; chapters and
  projects can be merged.

All of it, with the pictures: [docs/APP.md](docs/APP.md).

## The nodes

The pack keeps everything the original one had and adds:

- **Voice Designer** — a voice from dropdowns, as a prompt you can hear.
- **Generate Voice** — one node from prompt to a voice you keep, with a player on the node.
- **Voice Loader + Voice Splitter** — a 4×4 grid of voice files, fanned out to sixteen speakers.
- **An editor that grew up** — regenerate a segment in its own voice, insert, split, a reference
  voice per track, a whole-timeline check, a transcription output and an FCP XML export.
- **Voices that play** — every voice file carries a track, so the grid, the studio and the editor
  can play a voice before you use it.

What changed, and why: [docs/NODES.md](docs/NODES.md). Every node and setting:
[docs/REFERENCE.md](docs/REFERENCE.md).

## Quick start

**1. Install the nodes** and restart ComfyUI: search for **Drama 3** in ComfyUI-Manager, or clone
this repository into `ComfyUI/custom_nodes`.

**2. Download a model file, the codec and Qwen3-ASR**, which writes the transcripts of voice
clips:

```bash
hf download PedroMarinhoDev/Drama-3-ComfyUI drama3_fp8experts_bf16.safetensors --local-dir models/diffusion_models
hf download PedroMarinhoDev/Drama-3-ComfyUI drama3_codec.safetensors --local-dir models/vae
hf download PedroMarinhoDev/Qwen3-ASR-ComfyUI qwen3_asr_1.7b_bf16.safetensors --local-dir models/asr
```

Swap the first file for a smaller one from the [file table](#which-file) if your card or RAM is
smaller.

**3. Open a workflow and queue.** [`drama3_common_workflow.json`](example_workflows/drama3_common_workflow.json)
carries everything, the new nodes included; [`drama3_voice_clone.json`](example_workflows/drama3_voice_clone.json)
and [`drama3_text_to_speech.json`](example_workflows/drama3_text_to_speech.json) are the two plain
starting points. The studio needs no workflow at all: open `/drama3`.

## Which file

All four model files hold the whole model and complete the same share of test takes. They differ
in how the routed experts, 90% of the model, are stored. Speed is seconds of speech per second on
an RTX 4090, so 1.0× is real time.

| File | Pick it for | Size | System RAM | 24 GB | 12 GB | 8 GB |
|---|---|---|---|---|---|---|
| [`drama3_fp8experts_bf16`](https://huggingface.co/PedroMarinhoDev/Drama-3-ComfyUI/blob/main/drama3_fp8experts_bf16.safetensors) | Fish Audio's own expert weights, on a 24 GB card | 38.6 GB | ~48 GB | 2.7× | 1.0× | 0.6× |
| [`drama3_int8experts_bf16`](https://huggingface.co/PedroMarinhoDev/Drama-3-ComfyUI/blob/main/drama3_int8experts_bf16.safetensors) | The same quality on a smaller card | 38.7 GB | ~48 GB | 2.7× | 1.5× | 0.9× |
| [`drama3_w6a8experts_bf16`](https://huggingface.co/PedroMarinhoDev/Drama-3-ComfyUI/blob/main/drama3_w6a8experts_bf16.safetensors) | 6 GB smaller than FP8, almost as close to it as int8 | 32.7 GB | ~40 GB | 3.2× | 1.3× | 0.7× |
| [`drama3_w4a8experts_bf16`](https://huggingface.co/PedroMarinhoDev/Drama-3-ComfyUI/blob/main/drama3_w4a8experts_bf16.safetensors) | The fastest on any card, or 32 GB of RAM | 24.6 GB | ~32 GB | **3.8×** | **2.0×** | **1.0×** |

You also need ComfyUI v0.40 or newer and about 1.6 GB for the codec. Quality and speed
measurements are in the [reference](docs/REFERENCE.md#speed).

## Troubleshooting

The [reference](docs/REFERENCE.md) and its troubleshooting section cover the rest: silent takes
(use a 2026-10-29 weights file and `top_k` 0), speakers blending (give every speaker a voice and
use *one take per line*), memory (lower `expert_cache_gb` or pick a smaller file), and
`voice_guidance` or `lines_at_once` doing nothing (they need pinned experts and one GPU).

## License and credits

The code is under the [GNU GPL v3](LICENSE), except the parts ported from Fish Audio's code and
Fish Audio's tokenizer and config, which remain under the [Fish Audio Community
License](LICENSE-FISH-AUDIO), and the parts adapted from Qwen's `qwen-asr`, under the [Apache
License 2.0](LICENSE-APACHE). [NOTICE](NOTICE) lists them. This build is based on the original
ComfyUI-Drama3 by Pedro Marinho; [docs/NODES.md](docs/NODES.md) links the original and lists what
this build adds.

> [!NOTE]
> Drama 3's weights and outputs fall under the Fish Audio Community License: free for research and
> non-commercial use, and for commercial use below USD 500k annual revenue; a commercial use above
> that needs a license from Fish Audio. Don't clone the voice of an identifiable person without
> their consent.

**Built with Fish Audio.** Drama 3 and its codec are by [Fish Audio](https://fish.audio);
Qwen3-ASR is by the [Qwen team](https://github.com/QwenLM/Qwen3-ASR). This project is not
affiliated with or endorsed by either.
