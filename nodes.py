"""Fish Audio Drama 3 nodes: load the model and codec, encode, save and load voice references, generate codes, decode
them to audio; and Qwen3-ASR to transcribe a reference.

The codec runs before and after generation only, so it is never resident next to the model while frames are sampled.
"""
import asyncio
import copy
import hashlib
import io as stdio
import json
import logging
import math
import os
import random
import re
import uuid
import wave
import zipfile
import weakref
from xml.sax.saxutils import escape as xml_escape

import torch
from aiohttp import web
from safetensors.torch import save_file

import comfy.audio
import comfy.model_management
import comfy.utils
import folder_paths
from comfy_api.latest import ComfyExtension, io, ui
from comfy_extras.nodes_audio import load as load_audio_file
from server import PromptServer

from .drama3.audio import cut_at_pause, tidy_clip, trim_edges, trim_pauses
from .drama3.chunking import CHUNK_BYTES, CHUNK_MAX_SPEAKERS, by_speaker, chunk_lines, split_text
from .drama3.editor import DEFAULTS, analyze, compare_spoken, parse_edits, plan, render, transcript
from .drama3.codec import DECODE_CONTEXT, DECODE_FRAME_BYTES, DECODE_WINDOW, FRAME_LENGTH, SAMPLE_RATE
from .drama3.generate import generate, generate_lines, session_rows, unbatched
from .drama3.loader import load_codec, load_drama3
from .drama3.prompt import LINE_SEPARATOR, MAX_SPEAKER, SPEAKER_TAG, as_speaker_0, audio_rows, build_prompt, retag, speaker_of, with_speaker_tag
from .qwen3_asr.asr import LANGUAGES, load_qwen3_asr, transcribe

Drama3Model = io.Custom("DRAMA3_MODEL")
Drama3Codec = io.Custom("DRAMA3_CODEC")
Drama3Voice = io.Custom("DRAMA3_VOICE")
Drama3Codes = io.Custom("DRAMA3_CODES")
Drama3Voices = io.Custom("DRAMA3_VOICES")
Qwen3ASRModel = io.Custom("QWEN3_ASR_MODEL")
# the vendor's limit on prompt rows (references, history and text)
MAX_PROMPT_ROWS = 8192
# max_frames 0: a chunk's cap from its text. Speech takes about 1.6 frames per byte (2.1 at most over a 48-line story);
# acted lines full of pauses took up to 3 (871 frames for 293 bytes) and 4.1 on a 37-byte chunk
AUTO_FRAMES = 150
AUTO_FRAMES_PER_BYTE = 4
# seconds of silence Decode puts between separately generated takes, the Editor's shortest gap between lines
TAKE_GAP = 0.3
# Fish Audio's Drama 3 Space shortens longer pauses to this many seconds
MAX_PAUSE = 0.75
SPEAKER_MODES = ["one take per line", "one take per line, hearing the line before", "one take per speaker", "together"]
# the modes in which a take hears another voice, which voice guidance steers it away from
GUIDED_MODES = ("one take per line, hearing the line before", "together")


VOICES_FOLDER = os.path.join(folder_paths.get_output_directory(), "drama3_voices")
CODES_FOLDER = os.path.join(folder_paths.get_output_directory(), "drama3_codes")


def register_folder(name, path):
    """`path` after any paths extra_model_paths.yaml gives, listed with the usual model file extensions."""
    folder_paths.add_model_folder_path(name, path)
    folder_paths.folder_names_and_paths[name] = (folder_paths.folder_names_and_paths[name][0], folder_paths.supported_pt_extensions)


register_folder("asr", os.path.join(folder_paths.models_dir, "asr"))
register_folder("drama3_voices", VOICES_FOLDER)
register_folder("drama3_codes", CODES_FOLDER)


def gpu_choices():
    return ["none"] + [f"cuda:{i}" for i in range(torch.cuda.device_count())]


class Drama3Loader(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Drama3Loader",
            display_name="Load Drama 3",
            category="audio/drama3",
            description="Fish Audio Drama 3, converted with the pack's tools/convert.py (int8 ConvRot: 36 GB).",
            inputs=[
                io.Combo.Input("model_name", options=folder_paths.get_filename_list("diffusion_models")),
                io.Combo.Input("experts", options=["in RAM", "in VRAM"], default="in RAM",
                               tooltip="Where the 256 x 40 routed experts (90% of the model) live. In RAM, each frame copies only the "
                                       "8 experts per layer it uses and keeps recent ones in a VRAM cache: needs the file's size in "
                                       "system RAM. In VRAM needs the whole file in VRAM (or split over two GPUs)."),
                io.Float.Input("expert_cache_gb", default=0.0, min=0.0, max=256.0, step=0.5,
                               tooltip="VRAM for cached experts when they live in RAM; 0 uses what is free when generation starts."),
                io.Combo.Input("second_gpu", options=gpu_choices(), default="none", advanced=True,
                               tooltip="Run the last backbone layers, the head and the tower on this GPU. The int8 file fits two "
                                       "24 GB cards with the experts in VRAM."),
                io.Int.Input("split_layer", default=0, min=0, max=39, advanced=True,
                             tooltip="First layer on the second GPU; 0 balances the two cards' free memory."),
                io.Boolean.Input("pin_experts", default=not comfy.model_management.is_integrated_gpu(), advanced=True,
                                 tooltip="Keep the experts in pinned host memory: the pack's CUDA kernels read them during a decode "
                                         "step, which is what lets the step replay as a CUDA graph, and what `voice_guidance` and "
                                         "`lines_at_once` need. Off, a cache miss copies its expert to the VRAM instead, and those two "
                                         "stay off. Costs the file's size in locked system RAM while the model is loaded; ComfyUI's "
                                         "--disable-pinned-memory does not decide it, this input does."),
            ],
            outputs=[Drama3Model.Output()],
        )

    @classmethod
    def execute(cls, model_name, experts="in RAM", expert_cache_gb=0.0, second_gpu="none", split_layer=0,
                pin_experts=True) -> io.NodeOutput:
        path = folder_paths.get_full_path_or_raise("diffusion_models", model_name)
        second = None if second_gpu == "none" else torch.device(second_gpu)
        if second is not None and second == comfy.model_management.get_torch_device():
            raise ValueError(f"Drama 3: the second GPU must differ from ComfyUI's main device {second}")
        return io.NodeOutput(load_drama3(path, second, split_layer, experts_in_ram=experts == "in RAM",
                                         expert_cache_gb=expert_cache_gb, pin_experts=pin_experts))


class Drama3CodecLoader(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Drama3CodecLoader",
            display_name="Load Drama 3 Codec",
            category="audio/drama3",
            description="The Fish S2-Pro codec Drama 3 speaks in (tools/convert.py codec): 44.1 kHz, 21.5 frames/s.",
            inputs=[io.Combo.Input("codec_name", options=folder_paths.get_filename_list("vae"))],
            outputs=[Drama3Codec.Output()],
        )

    @classmethod
    def execute(cls, codec_name) -> io.NodeOutput:
        return io.NodeOutput(load_codec(folder_paths.get_full_path_or_raise("vae", codec_name)))


# Longest reference clips: Fish Audio recommends 10-30 s of reference audio, and their Drama 3 Space cuts at 20 s.
REFERENCE_LENGTHS = {"5 s": 5.0, "10 s": 10.0, "15 s": 15.0, "20 s": 20.0, "30 s": 30.0}


class Drama3LoadReferenceAudio(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        input_dir = folder_paths.get_input_directory()
        os.makedirs(input_dir, exist_ok=True)
        files = folder_paths.filter_files_content_types(os.listdir(input_dir), ["audio", "video"])
        return io.Schema(
            node_id="Drama3LoadReferenceAudio",
            display_name="Load Reference Audio",
            category="audio/drama3",
            search_aliases=["voice clip", "reference voice", "trim audio"],
            description="Load Audio for a voice to clone: the clip without its silent edges, cut where it pauses so it is no "
                        "longer than `length`, as Fish Audio's Drama 3 Space prepares a reference. The player plays the "
                        "file, then the trimmed clip once the node has run.",
            inputs=[
                io.Combo.Input("audio", upload=io.UploadType.audio, options=sorted(files)),
                io.Boolean.Input("trim", default=True, tooltip="Cut the silence at the clip's edges and keep at most `length`. "
                                 "Off: the file as it is, like Load Audio."),
                io.Combo.Input("length", options=list(REFERENCE_LENGTHS), default="20 s",
                               tooltip="The longest the clip may be. A longer clip is cut in its latest pause before this "
                                       "length, so it stops between words and its transcript stays exact. Fish Audio recommends "
                                       "10-30 s of reference audio and their Drama 3 Space cuts at 20 s; clean, fluent "
                                       "speech matters more than length, and a shorter clip makes a shorter prompt."),
            ],
            outputs=[io.Audio.Output()],
        )

    @classmethod
    def execute(cls, audio, trim, length) -> io.NodeOutput:
        waveform, sample_rate = load_audio_file(folder_paths.get_annotated_filepath(audio))
        if trim:
            waveform = cut_at_pause(trim_edges(waveform), sample_rate, REFERENCE_LENGTHS[length])
        clip = {"waveform": waveform.unsqueeze(0), "sample_rate": sample_rate}
        return io.NodeOutput(clip, ui=ui.PreviewAudio(clip, cls=cls))

    @classmethod
    def fingerprint_inputs(cls, audio, trim, length):
        m = hashlib.sha256()
        with open(folder_paths.get_annotated_filepath(audio), "rb") as f:
            m.update(f.read())
        return m.digest().hex()

    @classmethod
    def validate_inputs(cls, audio):
        if not folder_paths.exists_annotated_filepath(audio):
            return f"Invalid audio file: {audio}"
        return True


class Drama3EncodeVoice(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Drama3EncodeVoice",
            display_name="Drama 3 Encode Voice",
            category="audio/drama3",
            description="A voice to clone: a clip and its exact transcript. A few seconds of clean speech work best; the clip "
                        "loses its silent edges and is peak-normalized, as Fish Audio's Drama 3 Space does. The track saved "
                        "with the voice is a take the Drama 3 model generates speaking the transcript in this voice, when a "
                        "model is connected; without one it is the codec's reconstruction of the codes.",
            inputs=[
                Drama3Codec.Input("codec"),
                io.Audio.Input("audio"),
                io.String.Input("transcript", multiline=True, tooltip="What the clip says, word for word (Qwen3-ASR Transcribe can "
                                "write it). The voice speaks for the speaker of its slot on Drama 3 Generate (voice1 is "
                                "<|speaker:1|>); a leading <|speaker:N|> tag here picks speaker N instead."),
                Drama3Model.Input("model", optional=True,
                                  tooltip="When connected, the voice's track is a take the model generates speaking the "
                                          "transcript in this voice — the voice as the model knows it, not the codec's "
                                          "reconstruction of the clip."),
                io.Int.Input("seed", default=0, min=0, max=0xffffffffffffffff, control_after_generate=True, optional=True,
                             tooltip="Seed of the sample take, for the model above."),
            ],
            outputs=[Drama3Voice.Output()],
        )

    @classmethod
    def execute(cls, codec, audio, transcript, model=None, seed=0) -> io.NodeOutput:
        comfy.model_management.load_models_gpu([codec.patcher])
        device = codec.patcher.load_device
        waveform = audio["waveform"][0].float().mean(0, keepdim=True)
        if audio["sample_rate"] != SAMPLE_RATE:
            waveform = comfy.audio.resample(waveform, audio["sample_rate"], SAMPLE_RATE)
        waveform = tidy_clip(waveform)
        with comfy.model_management.cuda_device_context(device):
            codes = codec.model.encode(waveform.to(device))[0].cpu()
        voice = {"transcript": transcript, "codes": codes}
        track = None
        if model is not None:
            # the voice as the model knows it: a take the model generates speaking the transcript in this voice
            sample = Drama3Generate.execute(model, transcript, {f"voice{speaker_of(transcript)}": voice},
                                            seed, 1.0, 0.9, 0, 0)[0]
            if sample["codes"].shape[-1]:
                track = decode(codec, {"codes": sample["codes"], "takes": [sample["codes"].shape[-1]]})
            else:
                logging.warning("Drama 3 Encode Voice: the sample take came out silent; the track falls back to the "
                                "codec's reconstruction of the codes.")
        if track is None:
            track = decode(codec, {"codes": codes, "takes": [codes.shape[-1]]})
        return io.NodeOutput({"transcript": transcript, "codes": codes,
                              "audio": {"waveform": track, "sample_rate": SAMPLE_RATE}})


class Drama3SaveVoice(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Drama3SaveVoice",
            display_name="Save Drama 3 Voice",
            category="audio/drama3",
            description="Save an encoded voice (its codes and transcript, plus a low-rate mono track so the voice plays "
                        "back without the codec) to output/drama3_voices, for Load Drama 3 Voice.",
            inputs=[
                Drama3Voice.Input("voice"),
                io.String.Input("name", default="voice", tooltip="File name prefix; a counter is added. Subfolders are allowed."),
            ],
            is_output_node=True,
        )

    @classmethod
    def execute(cls, voice, name) -> io.NodeOutput:
        folder, filename, counter, _, _ = folder_paths.get_save_image_path(name, VOICES_FOLDER)
        tensors = {"codes": voice["codes"].to(torch.int16).contiguous()}
        metadata = {"transcript": voice["transcript"]}
        if track := voice.get("audio"):
            waveform = track["waveform"]
            if track["sample_rate"] != VOICE_TRACK_RATE:
                waveform = comfy.audio.resample(waveform, track["sample_rate"], VOICE_TRACK_RATE)
            tensors["audio"] = (waveform.clamp(-1, 1) * 32767).round().to(torch.int16).contiguous()
            metadata["audio_rate"] = str(VOICE_TRACK_RATE)
        save_file(tensors, os.path.join(folder, f"{filename}_{counter:05}_.safetensors"), metadata=metadata)
        return io.NodeOutput()


class Drama3LoadVoice(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Drama3LoadVoice",
            display_name="Load Drama 3 Voice",
            category="audio/drama3",
            description="A voice saved by Save Drama 3 Voice (output/drama3_voices).",
            inputs=[io.Combo.Input("voice", options=folder_paths.get_filename_list("drama3_voices"))],
            outputs=[Drama3Voice.Output()],
        )

    @classmethod
    def execute(cls, voice) -> io.NodeOutput:
        return io.NodeOutput(load_voice_file(voice))


# the speaker slots Fish Audio's Drama 3 takes references for
VOICE_SLOTS = 16
# the rate of the mono track Save Drama 3 Voice embeds in a voice file, cheap enough to carry in the safetensors
VOICE_TRACK_RATE = 16000


def resolve_voice_path(name, folder=""):
    """The voice file's path: in the registered drama3_voices folder when the loader's folder field is empty, else in
    that folder, staying inside it and only ever a safetensors."""
    if not folder or not folder.strip():
        return folder_paths.get_full_path_or_raise("drama3_voices", name)
    root = os.path.realpath(folder.strip())
    if not os.path.isdir(root):
        raise ValueError(f"Drama 3: {folder.strip()} is not a folder")
    path = os.path.realpath(os.path.join(root, name))
    if os.path.dirname(path) != root or not os.path.isfile(path) or not name.endswith(".safetensors"):
        raise ValueError(f"{name} is not a voice file inside {folder.strip()}")
    return path


def voice_files(folder=""):
    """The voice files the loader's grid can pick from: the registered folder, or the one its folder field names."""
    if not folder or not folder.strip():
        return folder_paths.get_filename_list("drama3_voices")
    root = folder.strip()
    if not os.path.isdir(root):
        raise ValueError(f"Drama 3: {root} is not a folder")
    return sorted(f for f in os.listdir(root) if f.endswith(".safetensors"))





def load_voice_file(name, folder=""):
    """A voice saved by Save Drama 3 Voice: its codes, transcript and, when the file carries one, its track."""
    tensors, metadata = comfy.utils.load_torch_file(resolve_voice_path(name, folder), return_metadata=True)
    if not metadata or "transcript" not in metadata or "codes" not in tensors:
        raise ValueError(f"{name} is not a Drama 3 voice file")
    voice = {"transcript": metadata["transcript"], "codes": tensors["codes"].long()}
    if "audio" in tensors:
        voice["audio"] = {"waveform": tensors["audio"].float() / 32768.0,
                          "sample_rate": int(metadata.get("audio_rate", VOICE_TRACK_RATE))}
    return voice


def load_voice_at(path):
    """A voice file at an explicit path — the editor lets its user pick any voice file, not only one in the registered
    folder: its codes and transcript, as Drama3LoadVoice returns them."""
    if not path.endswith(".safetensors") or not os.path.isfile(path):
        raise ValueError(f"{path} is not a voice file")
    tensors, metadata = comfy.utils.load_torch_file(path, return_metadata=True)
    if not metadata or "transcript" not in metadata or "codes" not in tensors:
        raise ValueError(f"{path} is not a Drama 3 voice file")
    return {"transcript": metadata["transcript"], "codes": tensors["codes"].long()}


def reference_voice(ref):
    """A track's reference voice for the editor's regenerations and insertions: an explicit path the editor was given,
    or a name in the drama3_voices folder; None when the track has none and its segments speak in their own voice."""
    if not ref or not str(ref).strip():
        return None
    ref = str(ref).strip()
    if os.path.isabs(ref):
        return load_voice_at(ref)
    # what the editor's voice list and the upload hand back: a name or a path inside the drama3_voices folder,
    # subfolders included — resolve it there first, and only then as a path of its own
    try:
        return load_voice_file(ref)
    except FileNotFoundError:
        return load_voice_at(ref)


def voice_fingerprint(path):
    """sha1 of a voice file's codes and transcript, so picking a file that is already there reuses its copy."""
    tensors, metadata = comfy.utils.load_torch_file(path, return_metadata=True)
    digest = hashlib.sha1()
    digest.update(str(tuple(tensors["codes"].shape)).encode())
    digest.update(tensors["codes"].contiguous().cpu().numpy().tobytes())
    digest.update((metadata or {}).get("transcript", "").encode("utf-8"))
    return digest.hexdigest()


def parse_voice_slots(text):
    """The loader's sixteen slots from its hidden widget: a JSON list of file names and nulls; anything unreadable,
    short or over-long reads as empty slots."""
    slots = [None] * VOICE_SLOTS
    try:
        given = json.loads(text) if text else []
    except ValueError:
        given = []
    if isinstance(given, list):
        for i, name in enumerate(given[:VOICE_SLOTS]):
            slots[i] = name if isinstance(name, str) and name else None
    return slots


class Drama3VoiceLoader(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Drama3VoiceLoader",
            display_name="Drama 3 Voice Loader",
            category="audio/drama3",
            description="Up to sixteen voices picked on a 4x4 grid on the node: clicking a cell opens the file picker "
                        "for its safetensors (or drop files onto the node), they are copied into the pack's "
                        "drama3_voices folder, ▶ plays a voice saved with a built-in track (older files without one "
                        "only show a hint), and the bundle leaves for the Drama 3 Voice Splitter.",
            inputs=[
                io.String.Input("voices", default="", socketless=True, extra_dict={"hidden": True},
                                tooltip="The sixteen slots as JSON, managed by the node's grid."),
            ],
            outputs=[Drama3Voices.Output(id="voices", tooltip="The loaded voices in slot order, empty slots as None.")],
        )

    @classmethod
    def execute(cls, voices="") -> io.NodeOutput:
        return io.NodeOutput([load_voice_file(name) if name else None for name in parse_voice_slots(voices)])


class Drama3VoiceSplitter(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Drama3VoiceSplitter",
            display_name="Drama 3 Voice Splitter",
            category="audio/drama3",
            description="One Voices bundle fanned out to sixteen voice outputs: voiceN carries slot N's voice, and an empty "
                        "slot passes nothing through, so a speaker without a voice stays voiceless.",
            inputs=[Drama3Voices.Input("voices")],
            outputs=[Drama3Voice.Output(id=f"voice_{i}", display_name=f"voice {i}") for i in range(VOICE_SLOTS)],
        )

    @classmethod
    def execute(cls, voices) -> io.NodeOutput:
        slots = voices if isinstance(voices, list) else []
        return io.NodeOutput(*[slots[i] if i < len(slots) else None for i in range(VOICE_SLOTS)])


class Drama3Generate(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        voices = io.Autogrow.TemplatePrefix(Drama3Voice.Input("voice"), prefix="voice", min=0, max=16)
        return io.Schema(
            node_id="Drama3Generate",
            display_name="Drama 3 Generate",
            category="audio/drama3",
            description="Speak the text. Tags such as [sighs] or [laughs] go where the sound should be; "
                        "<|speaker:N|> switches speakers, and the voice in slot voiceN speaks for speaker N.",
            inputs=[
                Drama3Model.Input("model"),
                io.String.Input("text", multiline=True),
                io.Autogrow.Input("voices", template=voices),
                io.Int.Input("seed", default=0, min=0, max=0xffffffffffffffff, control_after_generate=True),
                io.Float.Input("temperature", default=1.0, min=0.0, max=2.0, step=0.05,
                               tooltip="1.0 with top_p 0.9 are the defaults of Fish Audio's Drama 3 server and Space; "
                                       "lower values make takes fall silent more often."),
                io.Float.Input("top_p", default=0.9, min=0.05, max=1.0, step=0.05),
                io.Int.Input("top_k", default=0, min=0, max=4096,
                             tooltip="0 keeps every candidate, as Fish Audio's Drama 3 Space does: at a pause a few silence codes "
                                     "outrank the many ways speech resumes, and top_k 30 left 11 of their 40 takes silent."),
                io.Int.Input("max_frames", default=0, min=0, max=8192,
                             tooltip="At most this many frames per text chunk (21.5 per second of audio); generation ends earlier "
                                     "at end of speech. 0 sizes the cap from each chunk's text: 150 frames plus 4 per byte, over "
                                     "twice what speech usually takes."),
                io.Boolean.Input("split_long_text", default=True,
                                 tooltip="Generate long text in chunks of about 300 bytes, each continuing from the first and the "
                                         "latest chunk, as Fish Audio's own server does."),
                io.Combo.Input("speakers", options=SPEAKER_MODES, default="one take per line",
                               tooltip="one take per line: each line is generated on its own, with only its speaker's voices and "
                                       "earlier takes in the prompt, as Fish Audio's Drama 3 Space voices a scene; voices cannot "
                                       "bleed into each other, but lines do not hear each other. hearing the line before: the same "
                                       "plus the take before it as context, so lines react again but that take's voice can bleed "
                                       "in. one take per speaker: all of a speaker's lines in one take, cut at the line breaks it "
                                       "says and put back in script order. together: the dialogue as one script, every line "
                                       "hearing the others. Decode and the Editor decode each take on its own."),
                io.Float.Input("voice_guidance", default=0.0, min=0.0, max=3.0, step=0.25,
                               tooltip="For dialogue generated together or hearing the line before, with a voice for each speaker: "
                                       "each take is steered away from the same text said in the other speaker's voice, so the "
                                       "voices stay apart. 1.0 is a good value. On a two-voice dialogue (6 seeds) the second "
                                       "voice's lines went from nearly as close to the other speaker's clip as to their own to "
                                       "clearly their own (lead +0.02 to +0.08 hearing the line before, +0.01 to +0.05 together; "
                                       "none of 18 lines nearer the other voice, against 3 and 9); 2.0 gained little more and "
                                       "cost words in two takes. Cost: those takes render about twice as long, and a seed's "
                                       "takes change. Needs one GPU, pinned experts and ComfyUI after v0.41.2."),
            ],
            outputs=[Drama3Codes.Output()],
        )

    @classmethod
    def execute(cls, model, text, voices, seed, temperature, top_p, top_k, max_frames, split_long_text=True,
                speakers="one take per line", voice_guidance=0.0) -> io.NodeOutput:
        # an untagged transcript speaks for its slot: voice1 is <|speaker:1|>
        references = [(with_speaker_tag(voice["transcript"], int(name.removeprefix("voice"))), voice["codes"])
                      for name, voice in voices.items() if voice is not None]
        max_bytes = CHUNK_BYTES if split_long_text else math.inf
        together = speakers == "together"
        max_speakers = 1 if not together else CHUNK_MAX_SPEAKERS if split_long_text else MAX_SPEAKER + 1
        chunks = split_text(text, max_bytes, max_speakers) or [text]
        # one take per speaker: the script position of each take's lines
        positions = None
        if speakers == "one take per speaker":
            chunks, positions = by_speaker(chunks, max_bytes)
        # an earlier take of a dialogue hands the voice it ends in to the next chunk (6 of 16 lines in the wrong voice, 1 of
        # 18 without it): when every speaker has a voice, the references alone keep them apart
        speakers_in_text = {speaker_of(line) for chunk in chunks for line in chunk.split(LINE_SEPARATOR)}
        cast_dialogue = len(speakers_in_text) > 1 and speakers_in_text <= {speaker_of(transcript) for transcript, _ in references}
        caps = [max_frames or AUTO_FRAMES + AUTO_FRAMES_PER_BYTE * len(chunk.encode("utf-8")) for chunk in chunks]
        comfy.model_management.load_models_gpu(model.patchers())
        progress = comfy.utils.ProgressBar(sum(caps))
        config = model.config
        separator = model.tokenizer.token_to_id("<|audio_separator|>")
        # taken: (text, frames) of each take with sound; pieces: (script position, lines, codes) decoded as one each
        taken, pieces = [], []
        # the takes share one expert cache: each starts with what the earlier ones loaded. The longest prompt holds the
        # references, three earlier takes and its chunk's text
        longest = (sum(codes.shape[-1] for _, codes in references) + 4 * max(caps)
                   + max(len(chunk.encode("utf-8")) for chunk in chunks) + 256)
        # lines decoded in one batch cannot hear each other: they hear the takes of the batches before
        batch = model.lines_at_once if speakers == "one take per line" else 1

        def heard_speaker(index):
            """Hearing the line before: the speaker of that line when it is another's, else None."""
            if speakers == "one take per line, hearing the line before" and taken and speaker_of(taken[-1][0]) != speaker_of(chunks[index]):
                return speaker_of(taken[-1][0])
            return None

        def prompt_for(index, heard, voices=None):
            """The prompt of chunk `index` after the first `heard` takes. `voices`: {speaker: the speaker whose references
            stand in for theirs}, for the chunk said in other voices."""
            chunk, speaker = chunks[index], speaker_of(chunks[index])
            voices = voices or {}
            if together:
                said, own = chunk, [] if cast_dialogue else taken
                lent = {owner: speaker for speaker, owner in voices.items()}
                cast = [(retag(transcript, lent), codes) for transcript, codes in references]
            else:
                # a solo take: the speaker's lines and voices as speaker 0
                said = as_speaker_0(chunk, speaker)
                voice = voices.get(speaker, speaker)
                cast = [(as_speaker_0(transcript, voice), codes) for transcript, codes in references if speaker_of(transcript) == voice]
                own = [turn for turn in taken[:heard] if speaker_of(turn[0]) == speaker]
            # the first and the latest take go back into each prompt; separately, those of the take's own speaker
            history = own[:1] + own[1:][-1:]
            if heard_speaker(index) is not None:
                history.append(taken[-1])
            return chunk_prompt(model, said, cast, [(turn if together else as_speaker_0(turn, speaker), frames) for turn, frames in history])

        def keep(index, chunk_frames):
            chunk, speaker = chunks[index], speaker_of(chunks[index])
            # the take's own line separators are text rows
            audio = chunk_frames[(chunk_frames[:, 0] >= config.semantic_start_token_id) & (chunk_frames[:, 0] <= config.semantic_end_token_id), 1:].T
            lines = chunk_lines(chunk, index, chunk_frames, 0, config, separator)
            if positions is None:
                pieces.append((index, lines, audio))
            else:
                if len(lines) < len(positions[index]):
                    logging.warning("Drama 3: speaker %d's take marked %d of its %d line breaks, so its last %d lines are joined or "
                                    "missing, out of script order; another seed or one take per line avoids this.", speaker,
                                    len(lines) - 1, len(positions[index]) - 1, len(positions[index]) - len(lines) + 1)
                pieces.extend((position, [{**line, "start": 0, "end": line["end"] - line["start"]}], audio[:, line["start"]:line["end"]])
                              for line, position in zip(lines, positions[index]))
            if len(chunk_frames):
                # fish-speech leaves an empty take out of the history, and Fish's builders refuse zero-frame codes
                taken.append((chunk, chunk_frames))

        rows = min(longest, MAX_PROMPT_ROWS + max(caps))
        guidance = voice_guidance if speakers in GUIDED_MODES else 0.0
        # a guided take runs beside its version in another voice
        width = 2 if guidance else min(batch, len(chunks))
        with model.session(session_rows(rows, width)):
            voiced = {speaker_of(transcript) for transcript, _ in references}
            reason = unbatched(model) if guidance else None
            if reason is not None:
                logging.warning("Drama 3: voice_guidance needs %s; generating without it.", reason)
                guidance = 0.0

            def waits(index, beside):
                """A speaker without a voice gets theirs from their first take: their next line waits for it."""
                speaker = speaker_of(chunks[index])
                return (speaker not in voiced and not any(speaker_of(turn) == speaker for turn, _ in taken)
                        and any(speaker_of(chunks[other]) == speaker for other in beside))

            def contrast_for(index):
                """The prompt voice guidance steers chunk `index` away from: a line that hears another speaker said in
                that speaker's voice, a dialogue chunk with its speakers' voices passed round. None without guidance or
                without a second voice."""
                if not guidance:
                    return None
                if together:
                    cast = sorted({speaker_of(line) for line in chunks[index].split(LINE_SEPARATOR)} & voiced)
                    voices = dict(zip(cast, cast[1:] + cast[:1])) if len(cast) > 1 else None
                else:
                    voices = {speaker_of(chunks[index]): heard_speaker(index)} if heard_speaker(index) in voiced else None
                return voices and prompt_for(index, len(taken), voices)

            if batch > 1 and unbatched(model) is None:
                # a row whose line has ended takes the next one: a line hears the takes finished before it starts
                ahead, running = list(range(len(chunks))), set()

                def next_line():
                    if not ahead or waits(ahead[0], running):
                        return None
                    index = ahead.pop(0)
                    running.add(index)
                    return index, prompt_for(index, len(taken)), caps[index]

                def keep_line(index, chunk_frames):
                    running.discard(index)
                    keep(index, chunk_frames)
                    progress.update_absolute(sum(caps[other] for other in range(len(chunks)) if other not in running and other not in ahead))

                generate_lines(model, min(batch, len(chunks)), rows, max(caps), next_line, keep_line,
                               temperature, top_k, top_p, seed, lambda step: comfy.model_management.throw_exception_if_processing_interrupted())
            else:
                # one by one; lines of a group of `batch` hear the takes before the group, as they would decoded together
                first = 0
                while first < len(chunks):
                    group = []
                    for index in range(first, min(first + batch, len(chunks))):
                        if waits(index, group):
                            break
                        group.append(index)
                    prompts = [prompt_for(index, len(taken)) for index in group]
                    contrasts = [contrast_for(index) for index in group]
                    for index, prompt, contrast in zip(group, prompts, contrasts):
                        def on_frame(step, done=sum(caps[:index])):
                            comfy.model_management.throw_exception_if_processing_interrupted()
                            progress.update_absolute(done + step + 1)

                        keep(index, generate(model, prompt, caps[index], temperature, top_k, top_p, seed + index, on_frame,
                                             lines=LINE_SEPARATOR in chunks[index], contrast=contrast, guidance=guidance))
                    first += len(group)
        pieces.sort(key=lambda piece: piece[0])
        lines, sound = [], 0
        for _, piece_lines, audio in pieces:
            lines += [{**line, "start": line["start"] + sound, "end": line["end"] + sound} for line in piece_lines]
            sound += audio.shape[-1]
        # takes: the frames decoded as one stream each; chunks of one script continue each other's audio
        takes = [sound] if together else [audio.shape[-1] for _, _, audio in pieces]
        return io.NodeOutput({"codes": torch.cat([audio for _, _, audio in pieces], -1).contiguous(), "lines": lines, "takes": takes})


class Drama3SpeedOptions(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Drama3SpeedOptions",
            display_name="Drama 3 Speed Options",
            category="audio/drama3",
            description="The speed-ups that change what a seed generates, for you to choose. Put it between Load Drama 3 "
                        "and Drama 3 Generate. Everything that leaves the takes as they are is always on.",
            inputs=[
                Drama3Model.Input("model"),
                io.Int.Input("lines_at_once", default=1, min=1, max=8,
                             tooltip="With speakers set to one take per line: decode this many lines side by side; a line that "
                                     "ends hands its place to the next. Gain: a ten-minute story on an RTX 4090 with W4A8 "
                                     "takes 225 s at 1, 111 s at 4, 107 s at 8; with FP8 303 s, 199 s, 229 s. Cost: a "
                                     "line hears its speaker's takes that had finished when it started, not always the line "
                                     "right before it, and a seed's takes change with this number. Needs one GPU, pinned experts and "
                                     "ComfyUI after v0.41.2; otherwise the lines run one by one in groups of this many, "
                                     "hearing the takes before their group."),
                io.Boolean.Input("repeatable_takes", default=False,
                                 tooltip="Off: with int8 experts and an expert cache that holds under half of them (cards under "
                                         "about 20 GB), the CPU computes part of the experts the cache misses: 34 instead of "
                                         "53 ms per frame with a 4 GB cache on an RTX 4090. Cost: its arithmetic differs from "
                                         "the GPU's in the last bits and its share depends on timing, so a seed does not give "
                                         "the same take twice. On: the same seed gives the same take, at the slower speed."),
            ],
            outputs=[Drama3Model.Output()],
        )

    @classmethod
    def execute(cls, model, lines_at_once, repeatable_takes) -> io.NodeOutput:
        model = copy.copy(model)
        model.lines_at_once = lines_at_once
        model.repeatable = repeatable_takes
        return io.NodeOutput(model)


class Drama3SaveCodes(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Drama3SaveCodes",
            display_name="Save Drama 3 Codes",
            category="audio/drama3",
            description="Save a generated take (its codes and line timing, a few hundred KB) to output/drama3_codes, to decode "
                        "or edit it again with Load Drama 3 Codes without generating it again.",
            inputs=[
                Drama3Codes.Input("codes"),
                io.String.Input("name", default="drama3/take", tooltip="File name prefix; a counter is added. Subfolders are allowed."),
            ],
            is_output_node=True,
        )

    @classmethod
    def execute(cls, codes, name) -> io.NodeOutput:
        folder, filename, counter, _, _ = folder_paths.get_save_image_path(name, CODES_FOLDER)
        save_file({"codes": codes["codes"].to(torch.int16).contiguous()}, os.path.join(folder, f"{filename}_{counter:05}_.safetensors"),
                  metadata={"lines": json.dumps(codes["lines"]), "takes": json.dumps(codes["takes"])})
        return io.NodeOutput()


class Drama3LoadCodes(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Drama3LoadCodes",
            display_name="Load Drama 3 Codes",
            category="audio/drama3",
            description="A take saved by Save Drama 3 Codes (output/drama3_codes), for Decode or the Editor.",
            inputs=[io.Combo.Input("codes", options=folder_paths.get_filename_list("drama3_codes"))],
            outputs=[Drama3Codes.Output()],
        )

    @classmethod
    def execute(cls, codes) -> io.NodeOutput:
        tensors, metadata = comfy.utils.load_torch_file(folder_paths.get_full_path_or_raise("drama3_codes", codes), return_metadata=True)
        if not metadata or "lines" not in metadata or "takes" not in metadata or "codes" not in tensors:
            raise ValueError(f"{codes} is not a Drama 3 codes file")
        return io.NodeOutput({"codes": tensors["codes"].long(), "lines": json.loads(metadata["lines"]), "takes": json.loads(metadata["takes"])})


def chunk_prompt(model, text, references, history):
    """The prompt for one chunk with as much history as fits: the latest chunk is dropped first, then the first one."""
    for turns in (history, history[:1], []):
        prompt = build_prompt(model.tokenizer, model.config, text, references, turns)
        if len(prompt) <= MAX_PROMPT_ROWS:
            return prompt
    raise ValueError(f"Drama 3: the voice references alone make a prompt of {len(prompt)} rows; at most {MAX_PROMPT_ROWS} fit")


def generate_segment(model, text, references, history, seed, temperature, top_k, top_p, max_frames=0):
    """The codes [N, frames] of one segment: `text` spoken in the `references` voices — (transcript, codes) pairs —
    hearing `history`, earlier takes as (text, frames [frames, 1 + N]) pairs, the way a generation's lines hear the
    takes before them. An empty `history` generates the segment on its own."""
    config = model.config
    comfy.model_management.load_models_gpu(model.patchers())
    prompt = chunk_prompt(model, text, list(references), list(history))
    cap = max_frames or AUTO_FRAMES + AUTO_FRAMES_PER_BYTE * len(text.encode("utf-8"))
    with model.session(len(prompt) + cap + 1):
        frames = generate(model, prompt, cap, temperature, top_k, top_p, seed,
                          on_frame=lambda step: comfy.model_management.throw_exception_if_processing_interrupted())
    audio = frames[(frames[:, 0] >= config.semantic_start_token_id) & (frames[:, 0] <= config.semantic_end_token_id), 1:].T
    return audio.contiguous()


class Drama3Decode(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Drama3Decode",
            display_name="Drama 3 Decode",
            category="audio/drama3",
            description="Codes to 44.1 kHz audio. Speakers generated separately are decoded take by take and joined in script "
                        "order with 0.3 s of silence between takes.",
            inputs=[
                Drama3Codec.Input("codec"),
                Drama3Codes.Input("codes"),
                io.Boolean.Input("shorten_long_pauses", default=True,
                                 tooltip="Shorten pauses longer than 0.75 s to 0.75 s, cut the silence before the first sound and "
                                         "keep 0.15 s after the last, as Fish Audio's Drama 3 Space does. Off keeps the take as "
                                         "generated."),
            ],
            outputs=[io.Audio.Output()],
        )

    @classmethod
    def execute(cls, codec, codes, shorten_long_pauses=True) -> io.NodeOutput:
        waveform = decode(codec, codes, TAKE_GAP)
        if shorten_long_pauses and codes["codes"].shape[-1]:
            waveform = trim_pauses(waveform, SAMPLE_RATE, MAX_PAUSE)
        return io.NodeOutput({"waveform": waveform[None], "sample_rate": SAMPLE_RATE})


def decode(codec, codes, gap=0.0):
    """Audio [1, samples] of Generate's codes: each take decoded on its own, `gap` seconds of silence between takes, with
    room made in VRAM for one decode window."""
    takes = [take for take in codes["codes"].split(codes["takes"], -1) if take.shape[-1]]
    if not takes:
        return torch.zeros((1, FRAME_LENGTH))
    window = min(max(take.shape[-1] for take in takes), DECODE_CONTEXT + DECODE_WINDOW)
    # the codec is decoded by a direct call, not through ComfyUI's weight streaming, so it has to sit entirely on the
    # GPU: force a full load instead of a lowvram split when the drama model still holds VRAM
    comfy.model_management.load_models_gpu([codec.patcher], memory_required=window * DECODE_FRAME_BYTES, force_full_load=True)
    device = codec.patcher.load_device
    with comfy.model_management.cuda_device_context(device):
        audio = [codec.model.decode(take[None].to(device), torch.float32).float().cpu() for take in takes]
    silence = torch.zeros((1, round(gap * SAMPLE_RATE)))
    return torch.cat([piece for take in audio for piece in (silence, take)][1:], -1)


def cached_take(codec, codes, aligner):
    """The take's decoded waveform and analysis, cached on disk under a key derived from the take itself (its codes,
    its lines and whether an aligner was used). Editing changes none of these, so "Use these edits" re-runs skip the
    expensive codec decode and per-line alignment and go straight to re-planning and re-rendering."""
    digest = hashlib.sha1()
    tensor = codes["codes"]
    digest.update(str(tuple(tensor.shape)).encode())
    digest.update(tensor.contiguous().cpu().flatten().numpy().tobytes())
    digest.update(json.dumps(codes["lines"], sort_keys=True, ensure_ascii=False).encode("utf-8"))
    digest.update(b"|1" if aligner is not None else b"|0")
    key = digest.hexdigest()[:20]
    folder = os.path.join(EDITOR_FOLDER, "cache")
    os.makedirs(folder, exist_ok=True)
    path, analysis_path = os.path.join(folder, f"{key}.pt"), os.path.join(folder, f"{key}.json")
    if os.path.exists(path) and os.path.exists(analysis_path):
        try:
            waveform = torch.load(path, map_location="cpu", weights_only=True)
            with open(analysis_path, encoding="utf-8") as file:
                return waveform, json.load(file)
        except Exception:
            logging.warning("Drama 3 Editor: the cached take is unreadable, decoding it again")
    waveform = decode(codec, codes)[0]
    analysis = analyze(waveform, SAMPLE_RATE, codes["lines"], aligner)
    torch.save(waveform, path)
    with open(analysis_path, "w", encoding="utf-8") as file:
        json.dump(analysis, file)
    return waveform, analysis


# The Editor's output schema registers one shared timeline plus this many per-voice outputs, because a schema cannot
# grow at runtime; the graph (web/drama3_editor.js) adds and removes the voice slots to match the take's real speaker
# count, the way the MultiTrackAudio timeline node does. Slots beyond the take are silent and simply go unused.
EDITOR_VOICES = 16
# the temp folder the editor's previews, analyses, codes and regenerated segments live in
EDITOR_FOLDER = os.path.join(folder_paths.get_temp_directory(), "drama3_editor")
# accepted regenerated segment codes live here: the editor's candidates sit in the temp folder until the user
# applies them, and applying moves a segment here, so the edits that point at it outlive a ComfyUI restart
REGEN_FOLDER = os.path.join(folder_paths.get_output_directory(), "drama3_regen")
# export jobs: an export runs in a thread, updates its entry as it writes and leaves its zip in the temp folder, so
# the editor polls a progress bar and then saves the zip wherever its user picks through the browser's own Save As;
# finished jobs stay a short while so a late poll still finds the result
EXPORT_JOBS = {}
# the model and codec each run left behind for /drama3/editor/regenerate, by preview name: regenerating a segment is a
# server call from the editor, and neither tensor can travel through the browser. The last few runs are kept.
EDITOR_REGEN = {}


def remember_editor_take(name, model, codec, asr=None):
    """Register a run's model, codec and ASR model for the editor's segment calls; a run with neither model nor ASR
    drops its entry, so the editor's Regenerate answers 409 until one is connected and the node has run with it. The
    objects are kept as weak references on purpose: strong ones would pin the weights and ComfyUI's Unload Models and
    Cache could not release them, so after an unload editor_entry simply reports the model as gone."""
    if model is None and asr is None:
        EDITOR_REGEN.pop(name, None)
        return
    EDITOR_REGEN[name] = {"model": weakref.ref(model) if model is not None else None,
                          "codec": weakref.ref(codec) if codec is not None else None,
                          "asr": weakref.ref(asr) if asr is not None else None}
    while len(EDITOR_REGEN) > 6:
        EDITOR_REGEN.pop(next(iter(EDITOR_REGEN)))


def editor_entry(name):
    """The run's model, codec and ASR as live objects, or None wherever the object is gone (after an unload, or a run
    without one); the routes treat a None exactly like a missing entry and answer 409 until the node runs again."""
    entry = EDITOR_REGEN.get(name)
    if entry is None:
        return None
    return {key: (ref() if ref is not None else None) for key, ref in entry.items()}


def splice_take(codes, replacements, splits, insertions):
    """The codes with the editor's segment edits applied: regenerated takes replace their line's frames, splits cut a
    line's entry in two (the audio stays), and inserted takes add a new line in their speaker's voice. All of them
    stay in the edits and go in on every run, the way cuts and inserts do. Positions anchor to the input take:
    replacements and splits to original line indices, inserts to the line and piece they follow. Returns
    (codes, the lines that went in, the lines that could not — their segment file is gone or unreadable, so the
    editor can warn about them)."""
    if not (replacements or splits or insertions):
        return codes, [], []
    tensor = codes["codes"]
    lines = [dict(line) for line in codes["lines"]]
    takes, applied, skipped = list(codes["takes"]), [], []
    frames_per_second = SAMPLE_RATE / 2048

    def segment(name):
        """A segment file's codes, or None when the name is unusable, the file is gone or it will not load."""
        name = os.path.basename(name or "")
        if not name.endswith(".pt"):
            return None
        path = next((p for p in (os.path.join(REGEN_FOLDER, name), os.path.join(EDITOR_FOLDER, name))
                     if os.path.isfile(p)), None)
        if path is None:
            return None
        try:
            return torch.load(path, map_location="cpu", weights_only=True).long()
        except Exception as err:
            logging.warning("Drama 3 Editor: the segment %s is unreadable (%s).", name, err)
            return None

    def place(new, pos):
        """Splice a segment's codes into the tensor at frame `pos`, growing the take that holds the spot."""
        nonlocal tensor
        acc, owner = 0, None
        for number, length in enumerate(takes):
            if pos < acc + length:
                owner = number
                break
            acc += length
        if owner is None:
            takes[-1] += int(new.shape[-1])
        else:
            takes[owner] += int(new.shape[-1])
        tensor = torch.cat((tensor[:, :pos], new, tensor[:, pos:]), -1)

    # 1 · replacements in reverse line order: each replaces its line's frames and resizes the take holding it
    replaced_lines = set()
    for rep in sorted(replacements, key=lambda rep: rep.get("line", -1), reverse=True):
        index = rep.get("line")
        if not isinstance(index, int) or not 0 <= index < len(lines):
            logging.warning("Drama 3 Editor: a regenerated segment has no usable line, skipped.")
            continue
        new = segment(rep.get("file"))
        start, end = lines[index]["start"], lines[index]["end"]
        acc, owner = 0, None
        for number, length in enumerate(takes):
            if start < acc + length and end <= acc + length:
                owner = number
                break
            acc += length
        if new is None or owner is None or end - start <= 0 or not new.shape[-1]:
            logging.warning("Drama 3 Editor: the regenerated segment of line %d could not go in, skipped.", index)
            skipped.append(index)
            continue
        delta = int(new.shape[-1]) - (end - start)
        tensor = torch.cat((tensor[:, :start], new, tensor[:, end:]), -1)
        takes[owner] += delta
        replaced_lines.add(index)
        lines[index] = {**lines[index], "text": (rep.get("text") or lines[index]["text"]).strip(),
                        "start": start, "end": start + int(new.shape[-1]), "orig": index}
        for line in lines[index + 1:]:
            line["start"] += delta
            line["end"] += delta
        applied.append(index)

    # 2 · splits and inserts, line by line in order: a split turns a line into pieces, an insert follows the piece
    # it names and its audio goes into the tensor right after that piece
    entries, extra = [], 0
    inserts_by_line, cuts_by_line = {}, {}
    for ins in insertions:
        after = ins.get("after")
        if not isinstance(after, int) or after < -1 or after >= len(lines):
            logging.warning("Drama 3 Editor: an inserted segment has no usable anchor, skipped.")
            continue
        inserts_by_line.setdefault(after, []).append(ins)
    for cut in splits:
        index = cut.get("line")
        if not isinstance(index, int) or not 0 <= index < len(lines):
            logging.warning("Drama 3 Editor: a split has no usable line, skipped.")
            continue
        if index in replaced_lines:
            logging.warning("Drama 3 Editor: splitting line %d inside a regenerated segment, skipped.", index)
            continue
        cuts_by_line.setdefault(index, []).append(cut)
    pos = 0
    for ins in inserts_by_line.get(-1, []):
        new = segment(ins.get("file"))
        if new is None or not new.shape[-1]:
            logging.warning("Drama 3 Editor: an inserted segment (%s) could not go in, skipped.", ins.get("file"))
            continue
        place(new, pos)
        entries.append({"speaker": int(ins.get("speaker", 0)), "chunk": -1, "start": pos,
                        "end": pos + int(new.shape[-1]), "text": (ins.get("text") or "").strip(), "orig": None})
        extra += int(new.shape[-1])
        pos += int(new.shape[-1])
    for index in range(len(lines)):
        line = lines[index]
        cuts = sorted(cuts_by_line.get(index, []), key=lambda cut: cut.get("at", 0))
        offsets = []
        for cut in cuts:
            # the editor measures `at` on the rendered timeline, so anchor to where this line sits there — its
            # post-replacement start plus the frames inserted before it — not to the input take's pre-replacement start
            offset = round(cut.get("at", 0) * frames_per_second - (line["start"] + extra))
            if not 0 < offset < line["end"] - line["start"]:
                logging.warning("Drama 3 Editor: the split of line %d falls outside the line, skipped.", index)
                continue
            offsets.append(offset)
        rel = [0, *offsets, line["end"] - line["start"]]
        texts = [cuts[0].get("a"), *[cut.get("b") for cut in cuts]] if cuts else [line["text"]]
        pending = {}
        for ins in inserts_by_line.get(index, []):
            piece = max(0, min(int(ins.get("piece", 0)), len(rel) - 2))
            pending.setdefault(piece, []).append(ins)
        cursor, shift = line["start"] + extra, 0
        for piece in range(len(rel) - 1):
            start, end = cursor + rel[piece] + shift, cursor + rel[piece + 1] + shift
            entries.append({**line, "start": start, "end": end, "text": (texts[piece] or line["text"]).strip(),
                            "orig": index})
            for ins in pending.get(piece, []):
                new = segment(ins.get("file"))
                if new is None or not new.shape[-1]:
                    logging.warning("Drama 3 Editor: an inserted segment (%s) could not go in, skipped.",
                                    ins.get("file"))
                    continue
                place(new, end)
                entries.append({"speaker": int(ins.get("speaker", 0)), "chunk": -1, "start": end,
                                "end": end + int(new.shape[-1]), "text": (ins.get("text") or "").strip(),
                                "orig": None})
                extra += int(new.shape[-1])
                shift += int(new.shape[-1])
    entries.sort(key=lambda entry: entry["start"])
    return {"codes": tensor.contiguous(), "lines": entries, "takes": takes}, sorted(applied), sorted(skipped)


class Drama3Editor(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Drama3Editor",
            display_name="Drama 3 Editor",
            category="audio/drama3",
            is_output_node=True,
            search_aliases=["drama 3 timeline", "edit take", "remove silence", "shorten pauses"],
            description="Decode a take and edit it: captions follow the voice word by word, one track per voice. Edit opens "
                        "the editor over ComfyUI: choose how the silences sound, check the lines it flags, cut, add silence, "
                        "regenerate a line in its own voice with a model connected, name voices and set their volume. Use "
                        "these edits runs the node again with them; they stay in the workflow.",
            inputs=[
                Drama3Codec.Input("codec"),
                Drama3Codes.Input("codes"),
                Qwen3ASRModel.Input("aligner", optional=True,
                                    tooltip="Qwen3-ForcedAligner from Load Qwen3-ASR: words light up as they are spoken. Without "
                                            "it, whole lines do."),
                Drama3Model.Input("model", optional=True,
                                  tooltip="Load Drama 3, for regenerating segments in the editor: the model hears a segment's "
                                          "own codes as the voice reference and speaks it again, so the voice stays. Run the "
                                          "node once with it connected."),
                Qwen3ASRModel.Input("asr", optional=True,
                                    tooltip="Qwen3-ASR from Load Qwen3-ASR, for checking the words: it transcribes each line "
                                            "and compares it with the script's bare text, so missed words, repeats and junk "
                                            "speech stand out. Run the node once with it connected."),
                io.String.Input("edits", default="", optional=True, socketless=True, extra_dict={"hidden": True},
                                tooltip="Settings and edits made in the editor (managed by the editor)."),
            ],
            outputs=[
                # first on purpose: the transcription is a fixed output and the voice slots behind it grow and
                # shrink at the node's end, so neither the transcription nor the timeline is ever touched
                io.String.Output(id="transcription", display_name="transcription",
                                 tooltip="The take's transcription, one line per segment: [#number start-end] "
                                         "<speaker_N> the segment's prompt, the times in seconds of the take."),
                io.Audio.Output(id="timeline", display_name="Timeline",
                                tooltip="The edited take: every voice together."),
            ] + [
                io.Audio.Output(id=f"voice_{i}", display_name=f"Voice {i}",
                                tooltip="One voice's pieces with every other voice muted; named after the voice after a run. "
                                        "Unused slots are removed from the node once a take has been run.")
                for i in range(EDITOR_VOICES)
            ],
        )

    @classmethod
    def execute(cls, codec, codes, aligner=None, edits="", model=None, asr=None) -> io.NodeOutput:
        settings = parse_edits(edits)
        # the editor's segment edits go back into the codes before the take is decoded; they stay in the edits and
        # go in on every run, the way cuts and inserts do — the splice is applied to the input codes, so running it
        # again gives the same take instead of piling up
        codes, applied, skipped = splice_take(codes, settings.get("replacements") or [],
                                              settings.get("splits") or [], settings.get("insertions") or [])
        if applied:
            logging.info("Drama 3 Editor: spliced %d regenerated segment(s) into the take (lines %s).", len(applied), applied)
        waveform, analysis = cached_take(codec, codes, aligner)
        pieces = plan(analysis, settings)["pieces"]
        speakers = analysis["speakers"][:EDITOR_VOICES]
        timeline = render(waveform, analysis, pieces, settings)
        voices = [render(waveform, analysis, pieces, settings, only=speaker) for speaker in speakers]
        silences = [torch.zeros_like(timeline)] * (EDITOR_VOICES - len(voices))
        audios = [{"waveform": audio[None, None], "sample_rate": SAMPLE_RATE}
                  for audio in [timeline, *voices, *silences]]
        named = [{"speaker": s, "name": settings["speakers"].get(str(s), {}).get("name") or ""} for s in speakers]
        entry = save_preview(waveform, analysis, codes)
        remember_editor_take(entry["audio"][:-len(".wav")], model, codec, asr)
        # the transcription rides out first, in the schema's order: one line per segment,
        # [#number start-end] <speaker_N> the segment's prompt
        return io.NodeOutput(transcript(analysis), *audios, ui={"drama3_editor": [entry], "drama3_voices": named,
                                          "drama3_regen": [model is not None], "drama3_regen_skipped": skipped})


def save_preview(waveform, analysis, codes):
    """The unedited take (16-bit WAV), its analysis (JSON) and its codes in the temp folder, for the editor to play and
    draw and for the regenerate route to slice a segment from; the workflow keeps only their names."""
    pcm = (waveform.clamp(-1, 1) * 32767).round().to(torch.int16).numpy().tobytes()
    name = f"{hashlib.sha1(pcm).hexdigest()[:16]}{'_aligned' if analysis['aligned'] else ''}"
    folder = EDITOR_FOLDER
    os.makedirs(folder, exist_ok=True)
    with wave.open(os.path.join(folder, f"{name}.wav"), "wb") as file:
        file.setnchannels(1)
        file.setsampwidth(2)
        file.setframerate(SAMPLE_RATE)
        file.writeframes(pcm)
    with open(os.path.join(folder, f"{name}.json"), "w", encoding="utf-8") as file:
        json.dump(analysis, file)
    torch.save(codes, os.path.join(folder, f"{name}_codes.pt"))
    return {"audio": f"{name}.wav", "analysis": f"{name}.json", "subfolder": "drama3_editor", "type": "temp"}


_XML_ILLEGAL = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]")


def xml_text(value):
    """Text for an XML element: the characters XML 1.0 forbids (control codes pasted into a script) dropped, the rest
    escaped — one stray \\x0b in a line's text would otherwise make the whole timeline.xml unreadable."""
    return xml_escape(_XML_ILLEGAL.sub("", str(value)))


def fcp_xml(take, clips, duration_sec, media, fps=25):
    """An FCP XML in the dialect DaVinci Resolve itself writes: one audio track per speaker, one clipitem per line, and
    every clip a <start>/<end> range of the single mix.wav — the file block is written once and every later clip points
    at its id, so the XML carries the whole edit structure (who speaks where, cuts and splices included) on one media
    file. `clips` are [start, end, speaker] in seconds, in timeline order; `media` names the media file inside the
    export, which sits beside the XML in the same zip; `fps` is the XMEML timebase. Resolve reads <timebase> as the
    sequence's frame rate — never as the audio rate — so every position below is the clip's seconds as frames at this
    rate, the audio's own sample rate lives in the file block's audio format, and the whole file is timed like
    Resolve's own export: timebase, frames, start timecode and all."""
    frames = max(1, int(round(duration_sec * fps)))
    rate_block = f"<rate><timebase>{fps}</timebase><ntsc>FALSE</ntsc></rate>"
    # the audio's own characteristics: 16 bit at the take's rate — where an importer looks for them, not in <timebase>
    audio_format = (f"<samplecharacteristics><depth>16</depth><samplerate>{SAMPLE_RATE}</samplerate>"
                    f"</samplecharacteristics>")
    media_name = os.path.basename(str(media))
    file_id = "file-1"
    # Resolve writes the same two neutral filters on every clip; they are kept so the file reads like its own export.
    # Their start/end span the clip they sit on, in the clip's own frames
    def filters(clip_frames):
        return (f"<filter><enabled>TRUE</enabled><start>0</start><end>{clip_frames}</end>"
                "<effect><name>Audio Levels</name><effectid>audiolevels</effectid><effecttype>audiolevels</effecttype>"
                "<mediatype>audio</mediatype><effectcategory>audiolevels</effectcategory><parameter>"
                "<name>Level</name><parameterid>level</parameterid><value>1</value>"
                "<valuemin>1e-05</valuemin><valuemax>31.6228</valuemax></parameter></effect></filter>"
                f"<filter><enabled>TRUE</enabled><start>0</start><end>{clip_frames}</end>"
                "<effect><name>Audio Pan</name><effectid>audiopan</effectid><effecttype>audiopan</effecttype>"
                "<mediatype>audio</mediatype><effectcategory>audiopan</effectcategory><parameter>"
                "<name>Pan</name><parameterid>pan</parameterid><value>0</value>"
                "<valuemin>-1</valuemin><valuemax>1</valuemax></parameter></effect></filter>")
    # the file block is written once, in full, by the first clip; every later clip points at its id. The id differs
    # from every clipitem id, so an importer's id map never resolves a reference to the wrong element
    file_full = (f'<file id="{file_id}"><name>{xml_text(media_name)}</name>'
                 f'<pathurl>file://localhost/{xml_escape(media_name)}</pathurl>'
                 f'<duration>{frames}</duration>{rate_block}'
                 f'<timecode>{rate_block}<string>00:00:00:00</string><frame>0</frame>'
                 f'<displayformat>NDF</displayformat></timecode>'
                 f'<media><audio>{audio_format}<channelcount>1</channelcount></audio></media></file>')
    # the clips by speaker, in the order the speakers first appear. Each clip snaps to whole frames; it never starts
    # before the previous one on its track ends and never lasts less than a frame, so no two clips on a track overlap
    speakers, per_track, last_end = [], {}, {}
    for index, (start, end, speaker) in enumerate(clips):
        if speaker not in speakers:
            speakers.append(speaker)
            per_track[speaker] = []
            last_end[speaker] = 0
        first = max(int(round(start * fps)), last_end[speaker])
        last = max(int(round(end * fps)), first + 1)
        last_end[speaker] = last
        per_track[speaker].append((index, first, last))
    written_file = False
    tracks = []
    for speaker in speakers:
        items = []
        for index, first, last in per_track[speaker]:
            file_block = f'<file id="{file_id}"/>' if written_file else file_full
            written_file = True
            # a clip's name is the media file's name, the way Resolve names every clip of one file: a spoken line in
            # it would only be read as another file's name. The duration is the file's whole length, as Resolve's own
            # export writes it; the clip's footprint on the timeline is start/end
            items.append(
                f'<clipitem id="clipitem-{index + 1}"><name>{xml_text(media_name)}</name>'
                f'<duration>{frames}</duration>{rate_block}'
                f'<start>{first}</start><end>{last}</end>'
                f'<enabled>TRUE</enabled><in>{first}</in><out>{last}</out>'
                f'{file_block}'
                f'<sourcetrack><mediatype>audio</mediatype><trackindex>1</trackindex></sourcetrack>'
                f'{filters(last - first)}<comments/></clipitem>')
        tracks.append(f'<track currentExplodedTrackIndex="0" totalExplodedTrackCount="1" premiereTrackType="Mono">'
                      f'{"".join(items)}<enabled>TRUE</enabled><locked>FALSE</locked></track>')
    if not tracks:
        tracks = ['<track currentExplodedTrackIndex="0" totalExplodedTrackCount="1" premiereTrackType="Mono">'
                  '<enabled>TRUE</enabled><locked>FALSE</locked></track>']
    return ("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE xmeml>\n<xmeml version=\"5\">\n"
            "  <sequence>\n"
            f"    <name>{xml_text(take)}</name>\n"
            f"    <duration>{frames}</duration>\n    {rate_block}\n"
            "    <in>-1</in>\n    <out>-1</out>\n"
            f"    <timecode><string>01:00:00:00</string><frame>{3600 * fps}</frame>"
            f"<displayformat>NDF</displayformat>{rate_block}</timecode>\n"
            "    <media>\n      <video>\n"
            "        <track><enabled>TRUE</enabled><locked>FALSE</locked></track>\n"
            "        <format><samplecharacteristics><width>1920</width><height>1080</height>"
            f"<pixelaspectratio>square</pixelaspectratio>{rate_block}"
            "<codec><appspecificdata><appname>Final Cut Pro</appname><appmanufacturer>Apple Inc.</appmanufacturer>"
            "<data><qtcodec/></data></appspecificdata></codec></samplecharacteristics></format>\n      </video>\n"
            "      <audio>\n" + "".join(f"        {track}\n" for track in tracks) + "      </audio>\n    </media>\n"
            "  </sequence>\n</xmeml>\n")


if getattr(PromptServer, "instance", None) is not None:
    @PromptServer.instance.routes.post("/drama3/editor/plan")
    async def editor_plan(request):
        """The edit list the editor previews: the node's analysis and the editor's current settings and edits."""
        body = await request.json()
        return web.json_response(plan(body["analysis"], {**DEFAULTS, **body.get("edits", {})}))

    @PromptServer.instance.routes.post("/drama3/editor/regenerate")
    async def editor_regenerate(request):
        """Regenerate one line of a take: the segment's own codes go back into the prompt as the voice reference, so the
        new take speaks in the same voice with the old or a new prompt. The editor offers the result for listening and
        applies it only when its user says so; generation runs off the event loop, as any heavy call does."""
        body = await request.json()
        take = os.path.basename(body.get("take") or "")
        line, text, seed = body.get("line"), (body.get("text") or "").strip(), body.get("seed")
        entry = editor_entry(take)
        # the decode at the end needs the codec as much as the generation needs the model; a dead weakref (an unload
        # in between) must answer 409, not crash the decode with a 500
        if entry is None or entry.get("model") is None or entry.get("codec") is None:
            return web.json_response({"error": "regeneration needs the node to have run with a model and the codec: "
                                               "connect Load Drama 3 and the codec loader to the editor and run it once"},
                                     status=409)
        codes_path = os.path.join(EDITOR_FOLDER, f"{take}_codes.pt")
        if not os.path.isfile(codes_path):
            return web.json_response({"error": "the take's codes are gone; run the node again"}, status=410)
        saved = torch.load(codes_path, map_location="cpu", weights_only=True)
        lines = saved["lines"]
        if not isinstance(line, int) or not 0 <= line < len(lines):
            return web.json_response({"error": f"this take has no line {line}"}, status=400)
        start, end = lines[line]["start"], lines[line]["end"]
        if end <= start:
            return web.json_response({"error": "this line has no audio of its own"}, status=400)
        # the voice reference says what the segment's codes say; the prompt is the line's text or the editor's new one,
        # without speaker tags: a regenerated segment speaks alone, as speaker 0
        prompt = SPEAKER_TAG.sub("", text or lines[line]["text"]).strip()
        if not prompt:
            return web.json_response({"error": "the prompt is empty"}, status=400)
        seed = seed if isinstance(seed, int) and 0 <= seed <= 0xFFFFFFFFFFFFFFFF else random.randrange(1, 1 << 31)
        hear_before = bool(body.get("hear_before"))
        try:
            voice = reference_voice(body.get("ref_voice"))
        except Exception as err:
            return web.json_response({"error": f"the reference voice could not be read: {err}"}, status=400)

        def run():
            # ComfyUI runs every node under inference_mode; this thread has grad on, and the model's layers
            # cannot take grad-enabled tensors into their out= buffers, so the whole take runs under it
            with torch.inference_mode():
                model = entry["model"]
                # the voice reference: the track's reference voice when one is set, else the segment's own codes
                references = [(voice["transcript"], voice["codes"])] if voice is not None \
                    else [(lines[line]["text"], saved["codes"][:, start:end].long())]
                # hearing the line before: the segment right before this one goes back as a finished take, so the
                # new segment continues its voice and pace the way a generation's lines hear the takes before them
                history = []
                if hear_before and line > 0 and lines[line - 1]["end"] > lines[line - 1]["start"]:
                    prev = lines[line - 1]
                    history = [(with_speaker_tag(prev["text"], prev["speaker"]),
                                audio_rows(saved["codes"][:, prev["start"]:prev["end"]].long(), model.config))]
                new_codes = generate_segment(model, prompt, references, history, seed, 1.0, 0, 0.9, 0)
                if not new_codes.shape[-1]:
                    raise RuntimeError("the take came out silent; another seed or a different prompt may help")
                waveform = decode(entry["codec"], {"codes": new_codes, "takes": [new_codes.shape[-1]]}, 0.0)[0]
                pcm = (waveform.clamp(-1, 1) * 32767).round().to(torch.int16).numpy().tobytes()
                return new_codes.contiguous().cpu(), pcm, round(waveform.shape[-1] / SAMPLE_RATE, 3)

        try:
            new_codes, pcm, duration = await asyncio.to_thread(run)
        except Exception as err:
            logging.warning("Drama 3 Editor: regenerating a segment failed", exc_info=True)
            return web.json_response({"error": f"regeneration failed: {err}"}, status=500)
        stem = f"{take}_regen_{os.urandom(3).hex()}"
        os.makedirs(EDITOR_FOLDER, exist_ok=True)
        with wave.open(os.path.join(EDITOR_FOLDER, f"{stem}.wav"), "wb") as file:
            file.setnchannels(1)
            file.setsampwidth(2)
            file.setframerate(SAMPLE_RATE)
            file.writeframes(pcm)
        # a candidate lives in the temp folder until the editor applies it; applying moves it to output/drama3_regen
        torch.save(new_codes, os.path.join(EDITOR_FOLDER, f"{stem}.pt"))
        return web.json_response({"line": line, "text": prompt, "seed": seed, "codes": f"{stem}.pt",
                                  "start": start, "end": end, "frames": int(new_codes.shape[-1]),
                                  "audio": {"filename": f"{stem}.wav", "subfolder": "drama3_editor", "type": "temp"},
                                  "duration": duration})

    @PromptServer.instance.routes.post("/drama3/editor/accept_regenerate")
    async def editor_accept_regenerate(request):
        """Apply a regenerated segment for good: candidates live in the temp folder until the user accepts them, and
        accepting moves the segment's codes into output/drama3_regen, so the edits pointing at them outlive a
        ComfyUI restart."""
        body = await request.json()
        name = os.path.basename(body.get("file") or "")
        if not name.endswith(".pt"):
            return web.json_response({"error": "only segment files can be accepted"}, status=400)
        src = os.path.join(EDITOR_FOLDER, name)
        if not os.path.isfile(src):
            return web.json_response({"error": f"the segment {name} is gone; generate it again"}, status=404)
        os.makedirs(REGEN_FOLDER, exist_ok=True)
        os.replace(src, os.path.join(REGEN_FOLDER, name))
        return web.json_response({"ok": True})

    @PromptServer.instance.routes.post("/drama3/editor/insert")
    async def editor_insert(request):
        """Generate a new fragment for a voice: the closest segment of that voice in the take goes back as the voice
        reference, so the fragment speaks in that voice. The editor places it where its user put the plus; generation
        runs off the event loop, as any heavy call does."""
        body = await request.json()
        take = os.path.basename(body.get("take") or "")
        speaker, text, seed, at = body.get("speaker"), (body.get("text") or "").strip(), body.get("seed"), body.get("at")
        if not isinstance(at, (int, float)):
            at = 0.0
        entry = editor_entry(take)
        # as in regenerate: the decode needs the codec, and a dead weakref must answer 409, not crash with a 500
        if entry is None or entry.get("model") is None or entry.get("codec") is None:
            return web.json_response({"error": "generation needs the node to have run with a model and the codec: "
                                               "connect Load Drama 3 and the codec loader to the editor and run it once"},
                                     status=409)
        codes_path = os.path.join(EDITOR_FOLDER, f"{take}_codes.pt")
        if not os.path.isfile(codes_path):
            return web.json_response({"error": "the take's codes are gone; run the node again"}, status=410)
        saved = torch.load(codes_path, map_location="cpu", weights_only=True)
        lines = saved["lines"]
        if not isinstance(speaker, int):
            return web.json_response({"error": "pick a voice for the new fragment"}, status=400)
        frame_sec = 2048 / SAMPLE_RATE
        candidates = [(max(0.0, line["start"] * frame_sec - at, at - line["end"] * frame_sec), index)
                      for index, line in enumerate(lines) if line["speaker"] == speaker]
        if not candidates:
            return web.json_response({"error": f"voice {speaker} has no segment in this take to hear"}, status=400)
        _, ref = min(candidates)
        prompt = SPEAKER_TAG.sub("", text).strip()
        if not prompt:
            return web.json_response({"error": "the prompt is empty"}, status=400)
        seed = seed if isinstance(seed, int) and 0 <= seed <= 0xFFFFFFFFFFFFFFFF else random.randrange(1, 1 << 31)
        hear_before = bool(body.get("hear_before"))
        try:
            voice = reference_voice(body.get("ref_voice"))
        except Exception as err:
            return web.json_response({"error": f"the reference voice could not be read: {err}"}, status=400)

        def run():
            # ComfyUI runs every node under inference_mode; this thread has grad on, so the take runs under it too
            with torch.inference_mode():
                model = entry["model"]
                # the voice reference: the track's reference voice when one is set, else the closest segment's codes
                references = [(voice["transcript"], voice["codes"])] if voice is not None \
                    else [(lines[ref]["text"], saved["codes"][:, lines[ref]["start"]:lines[ref]["end"]].long())]
                # hearing the line before: the segment right before the insertion point, as a finished take
                history = []
                if hear_before:
                    before = [l for l in lines if l["start"] < l["end"] and l["end"] * frame_sec <= at + 1e-6]
                    if before:
                        prev = max(before, key=lambda l: l["end"])
                        history = [(with_speaker_tag(prev["text"], prev["speaker"]),
                                    audio_rows(saved["codes"][:, prev["start"]:prev["end"]].long(), model.config))]
                new_codes = generate_segment(model, prompt, references, history, seed, 1.0, 0, 0.9, 0)
                if not new_codes.shape[-1]:
                    raise RuntimeError("the take came out silent; another seed or a different prompt may help")
                waveform = decode(entry["codec"], {"codes": new_codes, "takes": [new_codes.shape[-1]]}, 0.0)[0]
                pcm = (waveform.clamp(-1, 1) * 32767).round().to(torch.int16).numpy().tobytes()
                return new_codes.contiguous().cpu(), pcm, round(waveform.shape[-1] / SAMPLE_RATE, 3)

        try:
            new_codes, pcm, duration = await asyncio.to_thread(run)
        except Exception as err:
            logging.warning("Drama 3 Editor: inserting a segment failed", exc_info=True)
            return web.json_response({"error": f"generation failed: {err}"}, status=500)
        stem = f"{take}_insert_{os.urandom(3).hex()}"
        os.makedirs(EDITOR_FOLDER, exist_ok=True)
        with wave.open(os.path.join(EDITOR_FOLDER, f"{stem}.wav"), "wb") as file:
            file.setnchannels(1)
            file.setsampwidth(2)
            file.setframerate(SAMPLE_RATE)
            file.writeframes(pcm)
        # a candidate lives in the temp folder until the editor applies it; applying moves it to output/drama3_regen
        torch.save(new_codes, os.path.join(EDITOR_FOLDER, f"{stem}.pt"))
        return web.json_response({"speaker": speaker, "text": prompt, "seed": seed, "codes": f"{stem}.pt",
                                  "frames": int(new_codes.shape[-1]), "duration": duration, "ref": ref,
                                  "audio": {"filename": f"{stem}.wav", "subfolder": "drama3_editor", "type": "temp"}})

    @PromptServer.instance.routes.post("/drama3/editor/analyse")
    async def editor_analyse(request):
        """Check a line against its script: Qwen3-ASR transcribes what the voice actually said, the spoken words are
        compared with the script's bare text (tags removed), and the differences — missed words, added or repeated
        ones — come back as findings. Transcription runs off the event loop, as any heavy call does."""
        body = await request.json()
        take = os.path.basename(body.get("take") or "")
        line = body.get("line")
        entry = editor_entry(take)
        if entry is None or entry.get("asr") is None:
            return web.json_response({"error": "checking the words needs Qwen3-ASR: connect it to the editor's asr "
                                               "input and run the node once"}, status=409)
        analysis_path = os.path.join(EDITOR_FOLDER, f"{take}.json")
        audio_path = os.path.join(EDITOR_FOLDER, f"{take}.wav")
        if not os.path.isfile(analysis_path) or not os.path.isfile(audio_path):
            return web.json_response({"error": "the take's preview is gone; run the node again"}, status=410)
        analysis = json.loads(open(analysis_path, encoding="utf-8").read())
        lines = analysis["lines"]
        if not isinstance(line, int) or not 0 <= line < len(lines):
            return web.json_response({"error": f"this take has no line {line}"}, status=400)
        entry_line = lines[line]
        with wave.open(audio_path, "rb") as file:
            rate = file.getframerate()
            pcm = file.readframes(file.getnframes())
        waveform = torch.frombuffer(bytearray(pcm), dtype=torch.int16).float().div(32767.0)
        segment = waveform[max(0, int(entry_line["start"] * rate)):min(waveform.shape[-1], int(entry_line["end"] * rate))]

        def run():
            # ComfyUI runs every node under inference_mode; this thread has grad on, so the take runs under it too
            with torch.inference_mode():
                return transcribe(entry["asr"], segment[None], rate)

        spoken, language, failure = None, None, None
        for attempt in range(3):
            try:
                spoken, language = await asyncio.to_thread(run)
                failure = None
                break
            except ValueError as err:
                return web.json_response({"error": str(err)}, status=400)
            except Exception as err:
                # a weight read or CUDA can hiccup for a moment; a retry after a beat usually gets through
                failure = err
                if attempt < 2:
                    logging.warning("Drama 3 Editor: checking line %d failed, retrying it", line, exc_info=True)
                    await asyncio.sleep(1.0)
        if failure is not None:
            logging.warning("Drama 3 Editor: checking a line failed", exc_info=True)
            return web.json_response({"error": f"transcription failed: {failure}"}, status=500)
        return web.json_response({"line": line, "expected": entry_line["text"], "spoken": spoken,
                                  "language": language, **compare_spoken(entry_line["text"], spoken)})

    @PromptServer.instance.routes.post("/drama3/editor/export")
    async def editor_export(request):
        """Export the edited timeline for a nonlinear editor as one zip: the mix and, when wanted, one stem per voice —
        uncompressed WAVs — an FCP XML in the dialect Resolve writes (one track per speaker, one clip per line, every
        clip a range of the single mix.wav beside it), and the transcription as a text file. The editor ticks its
        parts; where the zip lands is the browser's own Save As's business. The export runs as a job — this answers
        with the job's id at once and the editor polls export_status, so the render shows a progress bar instead of
        one long silent request."""
        body = await request.json()
        take = os.path.basename(body.get("take") or "")
        entry = editor_entry(take)
        if entry is None or entry.get("codec") is None:
            return web.json_response({"error": "export needs the node to have run once with the codec connected"},
                                     status=409)
        codes_path = os.path.join(EDITOR_FOLDER, f"{take}_codes.pt")
        if not os.path.isfile(codes_path):
            return web.json_response({"error": "the take's codes are gone; run the node again"}, status=410)
        # the editor's ticks decide what goes out: the mix, the voice stems, the FCP XML and the transcription; all on
        # by default
        parts = body.get("parts") or {}
        want_mix, want_voices, want_xml, want_txt = (bool(parts.get(key, True)) for key in ("mix", "voices", "xml", "txt"))
        if not (want_mix or want_voices or want_xml or want_txt):
            return web.json_response({"error": "tick at least one export part: mix, voices, the FCP XML or the transcription"},
                                     status=400)
        # the XML's timebase: Resolve reads <timebase> as the sequence's frame rate, so the edit is timed in frames at
        # this rate — the editor's export panel offers the usual ones, 25 by default
        try:
            fps = int(body.get("fps") or 25)
        except (TypeError, ValueError):
            fps = 25
        if not 1 <= fps <= 1000:
            fps = 25
        settings = {**DEFAULTS, **(body.get("edits") or {})}
        codes = torch.load(codes_path, map_location="cpu", weights_only=True)
        job_id = uuid.uuid4().hex[:12]
        job = {"stage": "Starting", "done": 0, "total": None, "result": None, "error": None, "zip": None}
        EXPORT_JOBS[job_id] = job
        while len(EXPORT_JOBS) > 32:  # jobs are short-lived; drop the oldest when the list grows, zip and all
            old_id, old = next(iter(EXPORT_JOBS.items()))
            del EXPORT_JOBS[old_id]
            try:
                os.remove(old["zip"]["path"])
            except (KeyError, TypeError, OSError):
                pass
        zip_path = os.path.join(folder_paths.get_temp_directory(), f"drama3_export_{job_id}.zip")

        def run():
            # the codec's weights are inference tensors, left over from the node's inference-mode run, so the decode
            # and the renders must happen under inference_mode too — and off the event loop, it is a full decode
            with torch.inference_mode():
                job["stage"] = "Decoding the take"
                waveform, analysis = cached_take(entry["codec"], codes, None)
                pieces = plan(analysis, settings)["pieces"]
                lines = analysis["lines"]
                speakers = analysis["speakers"][:EDITOR_VOICES]
                # the XML's clips are ranges of the mix, so the XML needs the mix rendered even when it is the only
                # ticked part; the stems stay a separate, optional part
                need_mix = want_mix or want_xml
                job["total"] = ((1 if need_mix else 0) + (len(speakers) if want_voices else 0)
                                + (1 if want_xml else 0) + (1 if want_txt else 0))

                def wav_bytes(audio):
                    pcm = (audio.clamp(-1, 1) * 32767).round().to(torch.int16).numpy().tobytes()
                    buffer = stdio.BytesIO()
                    with wave.open(buffer, "wb") as file:
                        file.setnchannels(1)
                        file.setsampwidth(2)
                        file.setframerate(SAMPLE_RATE)
                        file.writeframes(pcm)
                    return buffer.getvalue()

                files, clips, duration, stem_samples = [], [], 0.0, 0
                with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as archive:
                    if need_mix:
                        job["stage"] = "Rendering the mix"
                        timeline = render(waveform, analysis, pieces, settings)
                        duration = timeline.shape[-1] / SAMPLE_RATE
                        archive.writestr("mix.wav", wav_bytes(timeline))
                        files.append("mix.wav")
                        # every source piece is one clip: its edited position on the timeline and its speaker's track —
                        # the mix carries the audio, the XML the edit structure; Resolve names the clips after the
                        # media file, so a line's spoken text has no place in them
                        position = 0.0
                        for piece in pieces:
                            length = (piece["src"][1] - piece["src"][0]) if "src" in piece else piece["gap"]
                            if "src" in piece:
                                index = piece["line"]
                                line = lines[index] if isinstance(index, int) and 0 <= index < len(lines) else None
                                speaker = line["speaker"] if line else 0
                                clips.append((position, position + length, speaker))
                            position += length
                        job["done"] = 1
                    # the FCP XML: one track per speaker, one clipitem per line, all pointing at the single mix.wav —
                    # Resolve's own dialect, so it reads the whole structure back; the mix sits beside it in the zip
                    if want_xml:
                        job["stage"] = "Writing the FCP XML"
                        archive.writestr("timeline.xml", fcp_xml(take, clips, duration, "mix.wav", fps))
                        files.append("timeline.xml")
                        job["done"] += 1
                    # the transcription: one line per segment, [#number start-end] <speaker_N> the prompt, in seconds
                    if want_txt:
                        job["stage"] = "Writing the transcription"
                        archive.writestr("transcription.txt", transcript(analysis))
                        files.append("transcription.txt")
                        job["done"] += 1
                    # the optional stems: each holds its voice at the edited positions and silence elsewhere, ready to mix
                    if want_voices:
                        for speaker in speakers:
                            job["stage"] = f"Rendering stem of voice {speaker}"
                            stem = render(waveform, analysis, pieces, settings, only=speaker)
                            archive.writestr(f"voice_{speaker}.wav", wav_bytes(stem))
                            files.append(f"voice_{speaker}.wav")
                            stem_samples = max(stem_samples, int(stem.shape[-1]))
                            job["done"] += 1
                # the stems span the whole edited timeline, so they give the duration when the mix is not exported
                if duration <= 0.0:
                    duration = stem_samples / SAMPLE_RATE
                job["zip"] = {"path": zip_path, "name": f"{take}.zip"}
                return {"ok": True, "zip": job["zip"]["name"], "size": os.path.getsize(zip_path),
                        "duration": round(duration, 3), "files": files}

        def worker():
            try:
                job["result"] = run()
            except Exception as err:
                logging.warning("Drama 3 Editor: the export failed", exc_info=True)
                job["error"] = f"{type(err).__name__}: {err}"

        asyncio.create_task(asyncio.to_thread(worker))
        return web.json_response({"job": job_id})

    @PromptServer.instance.routes.get("/drama3/editor/export_status")
    async def editor_export_status(request):
        """One poll of an export job: the stage's words, how many files are written of how many, and the result or the
        error once the job is done; a job that never existed or was dropped answers 404."""
        job = EXPORT_JOBS.get(request.query.get("id") or "")
        if job is None:
            return web.json_response({"error": "no such export job"}, status=404)
        return web.json_response({"stage": job["stage"], "done": job["done"], "total": job["total"],
                                  "result": job["result"], "error": job["error"]})

    @PromptServer.instance.routes.get("/drama3/editor/export_zip")
    async def editor_export_zip(request):
        """The finished export as one zip, for the editor to hand to the browser's Save As: the bytes the user's
        editor just rendered, named after the take. A job that never existed or whose zip is gone answers 404."""
        job = EXPORT_JOBS.get(request.query.get("id") or "")
        zip_info = job.get("zip") if job else None
        if not zip_info or not os.path.isfile(zip_info["path"]):
            return web.json_response({"error": "no such export, or its zip is gone — export again"}, status=404)
        return web.FileResponse(zip_info["path"],
                                headers={"Content-Disposition": f'attachment; filename="{zip_info["name"]}"'})

    @PromptServer.instance.routes.get("/drama3/voices")
    async def drama3_voice_list(request):
        """The voice files the loader's grid can pick from, in the folder its folder field names."""
        try:
            return web.json_response(voice_files(request.query.get("folder", "")))
        except ValueError as err:
            return web.json_response({"error": str(err)}, status=400)

    @PromptServer.instance.routes.post("/drama3/voice_preview")
    async def drama3_voice_preview(request):
        """One voice as wav bytes for the loader's ▶ to play, from the track saved inside the file. The loader never
        loads a model and playing writes nothing to disk; a voice saved before the track existed has none and answers
        409, so the node shows a hint instead of playing."""
        body = await request.json()
        name = body.get("name") or ""
        folder = body.get("folder") or ""
        if not name:
            return web.json_response({"error": "no voice name"}, status=400)
        try:
            voice = load_voice_file(name, folder)
        except Exception:
            return web.json_response({"error": f"unknown voice: {name}"}, status=404)
        track = voice.get("audio")
        if not track:
            return web.json_response({"error": f"{name} carries no built-in audio track, so it cannot be played here",
                                      "no_track": True}, status=409)
        waveform, rate = track["waveform"], track["sample_rate"]
        buffer = stdio.BytesIO()
        with wave.open(buffer, "wb") as file:
            file.setnchannels(1)
            file.setsampwidth(2)
            file.setframerate(rate)
            file.writeframes((waveform.clamp(-1, 1) * 32767).round().to(torch.int16).numpy().tobytes())
        return web.Response(body=buffer.getvalue(), content_type="audio/wav")

    @PromptServer.instance.routes.post("/drama3/voice_upload")
    async def drama3_voice_upload(request):
        """Store a dropped or picked voice file in the pack's drama3_voices folder, once it proves to be a voice;
        a file whose codes and transcript are already there is reused instead of copied a second time."""
        name = os.path.basename(request.query.get("name") or "")
        if not name.endswith(".safetensors"):
            return web.json_response({"error": "only .safetensors voice files"}, status=400)
        tmp = os.path.join(folder_paths.get_temp_directory(), f"drama3_upload_{os.urandom(4).hex()}.safetensors")
        with open(tmp, "wb") as file:
            file.write(await request.read())
        try:
            fingerprint = voice_fingerprint(tmp)
        except Exception as err:
            os.remove(tmp)
            return web.json_response({"error": f"{name} is not a Drama 3 voice: {err}"}, status=400)
        for root, _, names in os.walk(VOICES_FOLDER):
            for entry in names:
                if not entry.endswith(".safetensors"):
                    continue
                path = os.path.join(root, entry)
                try:
                    same = voice_fingerprint(path) == fingerprint
                except Exception:
                    same = False
                if same:
                    os.remove(tmp)
                    return web.json_response({"name": os.path.relpath(path, VOICES_FOLDER), "reused": True})
        folder, filename, counter, _, _ = folder_paths.get_save_image_path(name[:-len(".safetensors")], VOICES_FOLDER)
        saved = os.path.join(folder, f"{filename}_{counter:05}_.safetensors")
        os.replace(tmp, saved)
        return web.json_response({"name": os.path.relpath(saved, VOICES_FOLDER)})


class Qwen3ASRLoader(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Qwen3ASRLoader",
            display_name="Load Qwen3-ASR",
            category="audio/qwen3_asr",
            description="Qwen3-ASR speech recognition (1.7B or 0.6B), converted with the pack's tools/convert.py asr (models/asr).",
            inputs=[io.Combo.Input("model_name", options=folder_paths.get_filename_list("asr"))],
            outputs=[Qwen3ASRModel.Output()],
        )

    @classmethod
    def execute(cls, model_name) -> io.NodeOutput:
        return io.NodeOutput(load_qwen3_asr(folder_paths.get_full_path_or_raise("asr", model_name)))


class Qwen3ASRTranscribe(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Qwen3ASRTranscribe",
            display_name="Qwen3-ASR Transcribe",
            category="audio/qwen3_asr",
            description="Speech to text in 30 languages and 22 Chinese dialects, singing included. Its text can feed Drama 3 "
                        "Encode Voice's transcript.",
            inputs=[
                Qwen3ASRModel.Input("model"),
                io.Audio.Input("audio"),
                io.Combo.Input("language", options=["auto", *LANGUAGES], default="auto",
                               tooltip="auto detects the language; naming it writes the text without detecting."),
                io.String.Input("context", multiline=True, default="",
                                tooltip="Optional text that helps recognition: names, terms, the topic."),
                io.Int.Input("max_new_tokens", default=4096, min=1, max=32768, advanced=True,
                             tooltip="At most this many tokens per 20 minutes of audio."),
            ],
            outputs=[io.String.Output("text", display_name="text"), io.String.Output("language", display_name="language")],
        )

    @classmethod
    def execute(cls, model, audio, language="auto", context="", max_new_tokens=4096) -> io.NodeOutput:
        results = [transcribe(model, waveform, audio["sample_rate"], None if language == "auto" else language, context, max_new_tokens)
                   for waveform in audio["waveform"]]
        return io.NodeOutput("\n".join(text for text, _ in results), ",".join(dict.fromkeys(found for _, found in results if found)))


class Drama3Extension(ComfyExtension):
    async def get_node_list(self) -> list[type[io.ComfyNode]]:
        return [Drama3Loader, Drama3CodecLoader, Drama3LoadReferenceAudio, Drama3EncodeVoice, Drama3SaveVoice, Drama3LoadVoice, Drama3Generate, Drama3SpeedOptions, Drama3SaveCodes,
                Drama3LoadCodes, Drama3Decode, Drama3Editor,
                Qwen3ASRLoader, Qwen3ASRTranscribe]


async def comfy_entrypoint() -> Drama3Extension:
    return Drama3Extension()
