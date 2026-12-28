"""Drama 3 Studio: a standalone app for voice-over work on ComfyUI, at http://localhost:8188/drama3.

The app is built on the pack's nodes and their implementations, which it imports and calls — it changes none of them.
Everything it makes lives under output/drama3_project/<project>, in three folders:

    <project>/
      chapters/<NN_Name>/   one folder per chapter — its takes, its rendered timeline, its segment candidates
      exports/              one zip per chapter (<project>_<chapter>.zip) and one for the whole project
      voices/               the project's voices, by the name the user gives them

A project outlives a restart and can be exported as a whole. The server side keeps three things: the loaded models
(the settings of the section "Project"), the jobs (the long operations answer with a job id the app polls) and the
project files on disk. The app's page is app_web/index.html, served at /drama3; its editor is web/editor_core.js,
the same one the Drama 3 Editor node uses. GPU memory is ComfyUI's own business: the app only asks for the models
and lets comfy.model_management move them around.
"""
import asyncio
import copy
import gc
import hashlib
import io as stdio
import json
import logging
import math
import mimetypes
import os
import random
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
import wave
import zipfile
from datetime import datetime

import torch
from aiohttp import web
from safetensors.torch import save_file

import comfy.audio
import comfy.model_management
import comfy.utils
import folder_paths
from comfy_extras.nodes_audio import load as load_audio_file
from server import PromptServer

from .drama3.audio import cut_at_pause, trim_edges, trim_pauses
from .drama3.chunking import CHUNK_BYTES, CHUNK_MAX_SPEAKERS, chunk_lines, split_text
from .drama3.codec import SAMPLE_RATE
from .drama3.editor import DEFAULTS, analyze, compare_spoken, parse_edits, plan, render, transcript
from .drama3.generate import generate, session_rows
from .drama3.loader import load_codec, load_drama3
from .drama3.prompt import (LINE_SEPARATOR, MAX_SPEAKER, SPEAKER_TAG, audio_rows, check_text,
                            speaker_of, with_speaker_tag)
from .qwen3_asr.asr import LANGUAGES as ASR_LANGUAGES, load_qwen3_asr, transcribe
from .voice_designer import (CHARACTERS, EMOTIONS, GENDERS, INTENSITIES, PACES, TIMBRES,
                             LANGUAGES as DESIGN_LANGUAGES, build_prompt as build_design_prompt)
from . import nodes
from .nodes import (AUTO_FRAMES, AUTO_FRAMES_PER_BYTE, Drama3EncodeVoice, Drama3Generate, MAX_PAUSE,
                    MAX_PROMPT_ROWS, SPEAKER_MODES, TAKE_GAP, VOICES_FOLDER, cached_take, chunk_prompt,
                    decode, fcp_xml, generate_segment, gpu_choices, load_voice_at, load_voice_file,
                    splice_take, voice_fingerprint)
from .voice_generate import Drama3GenerateVoice

PKG_DIR = os.path.dirname(os.path.abspath(__file__))
APP_WEB = os.path.join(PKG_DIR, "app_web")
# every project lives here: output/drama3_project/<project>/...
PROJECT_ROOT = os.path.join(folder_paths.get_output_directory(), "drama3_project")
# and every project backup here: output/drama3_project/backups/<project>_NNN.bak
BACKUPS_DIR = os.path.join(PROJECT_ROOT, "backups")

# the models the app loaded, with the settings they were loaded with; strong on purpose — the app owns them while
# it runs, and ComfyUI's own unload or a graph run may still evict them from the GPU, which load_models_gpu puts back
MODELS = {"model": None, "codec": None, "asr": None, "aligner": None, "settings": None}
# one heavy operation at a time: generation, decoding, transcription and model loads serialise on this
GPU_LOCK = threading.Lock()
# the app's jobs: id -> stage/done/total/result/error, answered at once and polled by the app
JOBS = {}

DEFAULT_GENERATE = {"temperature": 1.0, "top_p": 0.9, "top_k": 0, "max_frames": 0,
                    "split_long_text": False, "speakers": "one take per line, hearing the line before",
                    "voice_guidance": 0.0}

# the output audio quality the Export tab offers: the format an export's audio - the mix, the voice stems,
# the timeline download - is encoded to, with its rough weight per hour of mono 44.1 kHz audio. Everything
# but WAV is encoded by ffmpeg (the one bundled with the ComfyUI portable first, then the system's). WAV is
# the default: uncompressed, heavy, and always available.
AUDIO_FORMATS = {
    "opus64": {"label": "Opus — economical streaming (64 kbit/s)", "ext": "opus",
               "args": ["-c:a", "libopus", "-b:a", "64k"], "hour_bytes": 64_000 * 3600 // 8},
    "aac128": {"label": "AAC — basic streaming (128 kbit/s)", "ext": "m4a",
               "args": ["-c:a", "aac", "-b:a", "128k"], "hour_bytes": 128_000 * 3600 // 8},
    "mp3192": {"label": "MP3 — good quality (192 kbit/s)", "ext": "mp3",
               "args": ["-c:a", "libmp3lame", "-b:a", "192k"], "hour_bytes": 192_000 * 3600 // 8},
    "aac256": {"label": "AAC — high streaming, Apple/Spotify (256 kbit/s)", "ext": "m4a",
               "args": ["-c:a", "aac", "-b:a", "256k"], "hour_bytes": 256_000 * 3600 // 8},
    "mp3320": {"label": "MP3 — maximum bitrate (320 kbit/s)", "ext": "mp3",
               "args": ["-c:a", "libmp3lame", "-b:a", "320k"], "hour_bytes": 320_000 * 3600 // 8},
    "flac": {"label": "FLAC — CD quality, lossless (16-bit / 44.1 kHz)", "ext": "flac",
             "args": ["-c:a", "flac"], "hour_bytes": round(SAMPLE_RATE * 2 * 3600 * 0.55)},
    "wav": {"label": "WAV — uncompressed CD (16-bit / 44.1 kHz)", "ext": "wav",
            "args": None, "hour_bytes": SAMPLE_RATE * 2 * 3600},
}
# the audio format the editor's own working copies keep: the timeline and the regenerated segments
# exist for playback and the waveform, so they go out in the economical opus; the export and the
# timeline download decode from the codes to the format the project chose
EDITOR_AUDIO_FORMAT = "opus64"
# /view serves the app's audio files by extension; the browsers need the right type for them
mimetypes.add_type("audio/opus", ".opus")
mimetypes.add_type("audio/mp4", ".m4a")

_FFMPEG_PATH = None


def ffmpeg_path():
    """The ffmpeg the app encodes with: the one bundled with the ComfyUI portable (imageio_ffmpeg) first,
    then the system's on PATH. None when neither is there - only WAV is available then."""
    global _FFMPEG_PATH
    if _FFMPEG_PATH is None:
        try:
            import imageio_ffmpeg
            _FFMPEG_PATH = imageio_ffmpeg.get_ffmpeg_exe()
        except Exception:
            _FFMPEG_PATH = shutil.which("ffmpeg") or False
    return _FFMPEG_PATH or None


def encode_audio_bytes(blob, fmt, src_ext="wav"):
    """Audio bytes as the format's bytes, through ffmpeg in a temp folder (each format needs its own muxer);
    the input is a WAV by default, or whatever src_ext says.
    WAV comes back as it is; a format ffmpeg is missing for is refused with a clear error rather than
    silently downgraded."""
    spec = AUDIO_FORMATS.get(fmt) or AUDIO_FORMATS["wav"]
    if spec["args"] is None:
        return blob, "wav"
    exe = ffmpeg_path()
    if not exe:
        raise RuntimeError(f"{spec['label']} needs ffmpeg, and none was found - pick WAV, or install ffmpeg")
    with tempfile.TemporaryDirectory(prefix="drama3_enc_") as folder:
        src = os.path.join(folder, f"in.{src_ext.lstrip('.')}")
        dst = os.path.join(folder, f"out.{spec['ext']}")
        with open(src, "wb") as file:
            file.write(blob)
        proc = subprocess.run([exe, "-y", "-hide_banner", "-loglevel", "error", "-i", src, *spec["args"], dst],
                              capture_output=True, timeout=1800)
        if proc.returncode != 0 or not os.path.isfile(dst):
            raise RuntimeError("ffmpeg could not encode the audio: "
                               + proc.stderr.decode("utf-8", "replace")[:300])
        with open(dst, "rb") as file:
            return file.read(), spec["ext"]


# ----------------------------------------------------------------------------------------------------------------------------------
# jobs


def new_job():
    job_id = uuid.uuid4().hex[:12]
    job = {"stage": "Starting", "done": 0, "total": None, "result": None, "error": None, "zip": None,
           "finished": False}
    JOBS[job_id] = job
    while len(JOBS) > 64:  # jobs are short-lived; drop the oldest when the list grows
        JOBS.pop(next(iter(JOBS)))
    return job_id, job


# the job holding the GPU right now, so a cancel can tell a running job from one waiting in the queue
CURRENT_JOB = {"job": None}


def run_job(job, work):
    """Run `work(job)` off the event loop under inference_mode and the GPU lock, recording its result or error.
    Jobs queue on the GPU lock; one cancelled while it waits never starts."""
    def worker():
        try:
            # cancelled while it waited in the queue: drop it here, before it touches the GPU
            if job.get("cancel_requested"):
                job["cancelled"] = True
                job["error"] = "cancelled"
                return
            with torch.inference_mode():
                with GPU_LOCK:
                    # a cancel that landed while the job waited: it is dropped the moment it gets the GPU
                    if job.get("cancel_requested"):
                        job["cancelled"] = True
                        job["error"] = "cancelled"
                        return
                    # a fresh job starts with the interrupt flag clear, so a cancel that landed on an earlier job
                    # which never checks it cannot interrupt this one by surprise
                    comfy.model_management.interrupt_current_processing(False)
                    CURRENT_JOB["job"] = job
                    # The app's jobs are not prompt executions: the app watches its own jobs, not ComfyUI's
                    # progress bar, and the hook below feeds this job's done/total to the app as it goes.
                    # A hook of the app's own takes ComfyUI's place for the job: every ProgressBar update (a
                    # generation's frames, for one) lands on this job's done/total — what the app's status line next
                    # to Cancel and its progress scale read. ComfyUI's own hook would reach for the last prompt's id,
                    # which only exists during a graph run, and raise AttributeError.
                    def progress_hook(done, total, preview=None, node_id=None):
                        current = CURRENT_JOB["job"]
                        if current is not None:
                            current["done"] = done
                            current["total"] = total or None
                    previous = comfy.utils.PROGRESS_BAR_HOOK
                    comfy.utils.PROGRESS_BAR_HOOK = progress_hook
                    try:
                        job["result"] = work(job)
                    finally:
                        comfy.utils.PROGRESS_BAR_HOOK = previous
                        if CURRENT_JOB["job"] is job:
                            CURRENT_JOB["job"] = None
        except comfy.model_management.InterruptProcessingException:
            # the user pressed cancel: the generation checks the interrupt flag and raised here
            job["cancelled"] = True
            job["error"] = "cancelled"
        except Exception as err:
            logging.warning("Drama 3 App: a job failed", exc_info=True)
            job["error"] = f"{type(err).__name__}: {err}"
        finally:
            job["finished"] = True
    asyncio.create_task(asyncio.to_thread(worker))


def job_error(message, status=400):
    return web.json_response({"error": message}, status=status)


# ----------------------------------------------------------------------------------------------------------------------------------
# projects and chapters on disk


def safe_name(value, what):
    """A project or chapter name usable as one folder: no separators, no traversal, nothing the shell chokes on."""
    name = str(value or "").strip().strip(".")
    if not name or len(name) > 80 or "/" in name or "\\" in name or ":" in name \
            or any(c in name for c in '*?"<>|'):
        raise ValueError(f"Drama 3 App: {what} {value!r} is not a usable name")
    return name


def is_usable_folder(value):
    """safe_name's test as a boolean: a name a JSON file could carry and still be used as one folder."""
    name = str(value or "").strip().strip(".")
    return bool(name) and len(name) <= 80 and not any(sep in name for sep in '/\\:*?"<>|')


def project_dir(name):
    name = safe_name(name, "project name")
    path = os.path.join(PROJECT_ROOT, name)
    if not os.path.realpath(path).startswith(os.path.realpath(PROJECT_ROOT) + os.sep):
        raise ValueError("Drama 3 App: the project path left the project folder")
    return path


def upload_dir(project):
    """Uploaded clips live in ComfyUI's temp folder, never inside the project: a clip is only needed for
    the moment of making a voice, and the user's original files stay untouched where they were."""
    path = os.path.join(folder_paths.get_temp_directory(), "drama3_uploads", project)
    os.makedirs(path, exist_ok=True)
    return path


def read_json(path, default=None):
    try:
        with open(path, encoding="utf-8") as file:
            return json.load(file)
    except FileNotFoundError:
        return default
    except ValueError as err:
        raise ValueError(f"{os.path.basename(path)} is unreadable: {err}") from err


# project and chapter JSON files are written from two directions at once - a GPU job and the app's own
# autosave - and Windows refuses an os.replace over a file another handle still holds: every write takes a
# lock, uses its own unique temp name, and retries the replace while a transient lock (an antivirus, an
# indexer) is in the way
JSON_WRITE_LOCK = threading.Lock()


def write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with JSON_WRITE_LOCK:
        tmp = f"{path}.{uuid.uuid4().hex[:8]}.tmp"
        for attempt in range(6):
            try:
                with open(tmp, "w", encoding="utf-8") as file:
                    json.dump(data, file, ensure_ascii=False, indent=1)
                os.replace(tmp, path)
                return
            except PermissionError:
                try:
                    os.remove(tmp)
                except OSError:
                    pass
                time.sleep(0.15 * (attempt + 1))
        # the locks would not clear: the last attempt, without the retries
        with open(tmp, "w", encoding="utf-8") as file:
            json.dump(data, file, ensure_ascii=False, indent=1)
        os.replace(tmp, path)


def load_project(name):
    data = read_json(os.path.join(project_dir(name), "project.json"))
    if data is None:
        raise FileNotFoundError(f"the project {name} does not exist")
    # the chapter list comes out of a JSON file — a backup or a merged project can carry names that would leave the
    # project folder; anything that is not a usable single folder name is dropped here, once, for every reader
    data["chapters"] = [chapter for chapter in (data.get("chapters") or [])
                        if isinstance(chapter, str) and is_usable_folder(chapter)]
    data.setdefault("settings", {})
    return data


def chapter_dir(project, chapter):
    root = os.path.join(project_dir(project), "chapters")
    name = safe_name(chapter, "chapter name")
    path = os.path.join(root, name)
    if not os.path.isdir(path) or not os.path.realpath(path).startswith(os.path.realpath(root) + os.sep):
        raise FileNotFoundError(f"the chapter {chapter} does not exist")
    return path


def chapter_number(folder):
    """The order number in front of a chapter folder: 01_Intro -> 1, and 0 when there is none."""
    match = re.match(r"(\d+)_(.+)", str(folder or ""))
    return int(match.group(1)) if match else 0


def chapter_title(folder):
    """The name behind the order number: 01_Intro -> Intro."""
    match = re.match(r"\d+_(.+)", str(folder or ""))
    return match.group(1) if match else str(folder or "")


def migrate_project(name):
    """One-time move of the old layout — chapter_001_name folders beside project.json — into chapters/NN_Name,
    so every project reads the same way. Idempotent: once the folders are moved, this does nothing."""
    root = project_dir(name)
    data = read_json(os.path.join(root, "project.json"))
    if data is None:
        return
    old = [entry for entry in os.listdir(root)
           if os.path.isdir(os.path.join(root, entry)) and re.match(r"chapter_\d+_", entry)]
    if not old:
        return
    chapters_root = os.path.join(root, "chapters")
    os.makedirs(chapters_root, exist_ok=True)
    order = [folder for folder in data.get("chapters", []) if folder in old]
    order += sorted(entry for entry in old if entry not in order)
    moved = []
    for index, folder in enumerate(order):
        title = re.match(r"chapter_\d+_(.*)", folder).group(1) or folder
        target = f"{index + 1:02d}_{title}"
        os.rename(os.path.join(root, folder), os.path.join(chapters_root, target))
        moved.append(target)
    data["chapters"] = moved
    if data.get("current") in order:
        data["current"] = moved[order.index(data["current"])]
    write_json(os.path.join(root, "project.json"), data)


def renumber_chapters(project, order=None):
    """The order number in front of every chapter folder matches its place in the list: chapters are renamed
    NN_Title in the order given (or the project's current order), so 01_, 02_, ... never skip a number."""
    data = load_project(project)
    chapters_root = os.path.join(project_dir(project), "chapters")
    order = [str(entry) for entry in (order if order is not None else data["chapters"])]
    if sorted(order) != sorted(str(entry) for entry in data["chapters"]):
        raise ValueError("the chapter order does not match the project's chapters")
    current = data.get("current")
    # two passes: every folder first to a temporary name, so no two ever collide while renumbering
    staging = []
    for index, folder in enumerate(order):
        temp = f"~renumber_{index:03d}"
        os.rename(os.path.join(chapters_root, folder), os.path.join(chapters_root, temp))
        staging.append((temp, index + 1, chapter_title(folder)))
    renamed = []
    for temp, number, title in staging:
        folder = f"{number:02d}_{title}"
        os.rename(os.path.join(chapters_root, temp), os.path.join(chapters_root, folder))
        renamed.append(folder)
    data["chapters"] = renamed
    if current in order:
        data["current"] = renamed[order.index(current)]
    write_json(os.path.join(project_dir(project), "project.json"), data)
    return renamed


def load_chapter(project, chapter):
    data = read_json(os.path.join(chapter_dir(project, chapter), "chapter.json"), default=None)
    if data is None:
        raise FileNotFoundError(f"the chapter {chapter} has no chapter.json")
    data.setdefault("edits", {})
    data.setdefault("takes", [])
    data.setdefault("speakers", {})
    return data


def save_chapter_patch(project, chapter, patch):
    data = load_chapter(project, chapter)
    data.update(patch)
    write_json(os.path.join(chapter_dir(project, chapter), "chapter.json"), data)
    return data


def create_chapter(project, title):
    """A new chapter: chapters/NN_Title behind the project's chapter list, with the folders of its generation."""
    project_path = project_dir(project)
    project_data = load_project(project)
    slug = re.sub(r"[^\w-]+", "", str(title or ""), flags=re.UNICODE).strip("-") or "chapter"
    number = len(project_data["chapters"]) + 1
    folder = f"{number:02d}_{slug}"
    while os.path.exists(os.path.join(project_path, "chapters", folder)):
        number += 1
        folder = f"{number:02d}_{slug}"
    for sub in ("takes", "audio", "regen"):
        os.makedirs(os.path.join(project_path, "chapters", folder, sub), exist_ok=True)
    write_json(os.path.join(project_path, "chapters", folder, "chapter.json"),
               {"name": slug, "script": "", "base_take": None,
                "takes": [], "speakers": {}, "edits": {}})
    project_data["chapters"].append(folder)
    if not project_data.get("current"):
        project_data["current"] = folder
    write_json(os.path.join(project_path, "project.json"), project_data)
    return folder


def subfolder_of(*parts):
    """The path inside the output folder the /view route serves, with forward slashes."""
    return "/".join(part.replace(os.sep, "/") for part in parts)


def view_part(path, subfolder=None):
    """A /view location for a file under the output folder."""
    root = os.path.realpath(folder_paths.get_output_directory())
    rel = os.path.relpath(os.path.realpath(path), root).replace(os.sep, "/")
    return {"filename": os.path.basename(rel), "subfolder": os.path.dirname(rel), "type": "output"}


def next_counter(folder, prefix):
    os.makedirs(folder, exist_ok=True)
    highest = 0
    for name in os.listdir(folder):
        match = re.match(rf"{re.escape(prefix)}(\d+)", name)
        if match:
            highest = max(highest, int(match.group(1)))
    return highest + 1


# ----------------------------------------------------------------------------------------------------------------------------------
# voices


def voices_dir(project):
    path = os.path.join(project_dir(project), "voices")
    os.makedirs(path, exist_ok=True)
    return path


def project_voice_list(project):
    """The project's voices, by name; draft takes (being previewed before they are saved) are not voices yet."""
    return sorted(name for name in os.listdir(voices_dir(project))
                  if name.endswith(".safetensors") and not name.startswith("_draft"))


def sweep_drafts(project, older_than_hours=24.0):
    """Drop draft voice files nobody claimed for a day: a preview the user never saved or discarded."""
    folder = voices_dir(project)
    cutoff = time.time() - older_than_hours * 3600
    for name in os.listdir(folder):
        if name.startswith("_draft") and name.endswith(".safetensors") \
                and os.path.getmtime(os.path.join(folder, name)) < cutoff:
            os.remove(os.path.join(folder, name))


def voice_name_or_error(name):
    """A voice name usable as one file in the project's voices folder."""
    name = str(name or "").strip()
    if not name or len(name) > 80 or "/" in name or "\\" in name or ":" in name \
            or any(c in name for c in '*?"<>|'):
        raise ValueError(f"the voice name {name!r} is not usable")
    return name


def write_voice_file(folder, voice, filename):
    """A voice file in the format Save Drama 3 Voice writes: its codes and transcript, plus a 16 kHz mono
    track so the voice plays back without the codec."""
    path = os.path.join(folder, filename)
    tensors = {"codes": voice["codes"].to(torch.int16).contiguous()}
    metadata = {"transcript": voice.get("transcript", "")}
    if track := voice.get("audio"):
        waveform = track["waveform"]
        if track["sample_rate"] != nodes.VOICE_TRACK_RATE:
            waveform = comfy.audio.resample(waveform, track["sample_rate"], nodes.VOICE_TRACK_RATE)
        tensors["audio"] = (waveform.clamp(-1, 1) * 32767).round().to(torch.int16).contiguous()
        metadata["audio_rate"] = str(nodes.VOICE_TRACK_RATE)
    save_file(tensors, path, metadata=metadata)
    return os.path.basename(path)


def save_named_voice(project, voice, name):
    """The project's voice under the name the user gives it; an occupied name is refused."""
    folder = voices_dir(project)
    name = voice_name_or_error(name)
    if os.path.exists(os.path.join(folder, f"{name}.safetensors")):
        raise ValueError(f"a voice named {name} is already in the project")
    return write_voice_file(folder, voice, f"{name}.safetensors")


def new_draft_name(project):
    """The draft voice file a fresh preview goes to, deleting the drafts of earlier previews: one draft at a time."""
    folder = voices_dir(project)
    for name in os.listdir(folder):
        if name.startswith("_draft") and name.endswith(".safetensors"):
            os.remove(os.path.join(folder, name))
    return f"_draft_{os.urandom(4).hex()}.safetensors"


def resolve_app_voice(project, ref):
    """A voice the app can use by reference: a name in the project's voices first, then the pack's drama3_voices
    folder, then an explicit path — the way the editor's reference voices resolve, extended to the project."""
    ref = str(ref or "").strip()
    if not ref:
        return None
    local = os.path.join(voices_dir(project), ref)
    if os.path.isfile(local):
        return load_voice_file(ref, voices_dir(project))
    try:
        return load_voice_file(ref)
    except (FileNotFoundError, ValueError):
        if os.path.isabs(ref) and os.path.isfile(ref) and ref.endswith(".safetensors"):
            return load_voice_at(ref)
        raise ValueError(f"unknown voice: {ref}")


def wav_bytes(waveform, rate=SAMPLE_RATE):
    pcm = (waveform.clamp(-1, 1) * 32767).round().to(torch.int16).numpy().tobytes()
    buffer = stdio.BytesIO()
    with wave.open(buffer, "wb") as file:
        file.setnchannels(1)
        file.setsampwidth(2)
        file.setframerate(rate)
        file.writeframes(pcm)
    return buffer.getvalue()


def save_wav(path, waveform, rate=SAMPLE_RATE):
    # wav_bytes() returns a whole WAV file (header + PCM), so it goes to disk as-is: passing it to
    # wave.writeframes() instead would write a WAV inside a WAV, leaving the inner header as junk samples
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as file:
        file.write(wav_bytes(waveform, rate))


def load_wav(path):
    with wave.open(path, "rb") as file:
        rate = file.getframerate()
        pcm = file.readframes(file.getnframes())
    waveform = torch.frombuffer(bytearray(pcm), dtype=torch.int16).float().div(32767.0)
    return waveform, rate


def read_audio_file(path):
    """A working audio file as (waveform, rate): WAVs through the wave module, the light opus working
    copies through ffmpeg, decoded to WAV on the fly."""
    if path.lower().endswith(".wav"):
        return load_wav(path)
    exe = ffmpeg_path()
    if not exe:
        raise RuntimeError("decoding the working audio needs ffmpeg, and none was found")
    with tempfile.TemporaryDirectory(prefix="drama3_dec_") as folder:
        dst = os.path.join(folder, "out.wav")
        proc = subprocess.run([exe, "-y", "-hide_banner", "-loglevel", "error", "-i", path,
                               "-c:a", "pcm_s16le", dst], capture_output=True, timeout=1800)
        if proc.returncode != 0:
            raise RuntimeError("the audio could not be decoded: "
                               + proc.stderr.decode("utf-8", "replace")[:300])
        return load_wav(dst)


def timeline_audio_path(folder):
    """The chapter's rendered timeline audio: the light working copy, or the WAV an older render
    left behind."""
    for spec in AUDIO_FORMATS.values():
        path = os.path.join(folder, f"timeline.{spec['ext']}")
        if os.path.isfile(path):
            return path
    return None


def sweep_stale_candidate_audio(project, chapter, data, older_than_hours=24.0):
    """The regenerated segments' working copies pile up in the chapter's audio folder; the ones no
    current edit refers to and that are older than a day go - the codes behind them live on in the
    takes and the regen folders."""
    folder = os.path.join(chapter_dir(project, chapter), "audio")
    if not os.path.isdir(folder):
        return
    edits = data.get("edits") or {}
    used = {os.path.splitext(str(edit.get("file") or ""))[0]
            for key in ("replacements", "insertions") for edit in (edits.get(key) or [])}
    cutoff = time.time() - older_than_hours * 3600
    for name in os.listdir(folder):
        stem, ext = os.path.splitext(name)
        if stem == "timeline" or ext not in (".wav", ".opus") or stem in used:
            continue
        path = os.path.join(folder, name)
        try:
            if os.path.getmtime(path) < cutoff:
                os.remove(path)
        except OSError:
            pass


# ----------------------------------------------------------------------------------------------------------------------------------
# takes: the codes of one generation, saved, merged and rendered


def take_path(project, chapter, name):
    return os.path.join(chapter_dir(project, chapter), "takes", os.path.basename(name))


def load_take_codes(project, chapter, name):
    path = take_path(project, chapter, name)
    if not os.path.isfile(path):
        raise FileNotFoundError(f"the take {name} is gone")
    saved = torch.load(path, map_location="cpu", weights_only=True)
    # the codes travel as int16 to stay small; everything downstream splices and prompts in long
    return {"codes": saved["codes"].long(), "lines": saved["lines"], "takes": saved["takes"]}


def save_take_codes(project, chapter, codes, name=None):
    """The codes as a take file. `name` rewrites an existing take in place — what a continuation does; without one
    a fresh take_0000N_.pt is born."""
    folder = os.path.join(chapter_dir(project, chapter), "takes")
    os.makedirs(folder, exist_ok=True)
    if not name:
        name = f"take_{next_counter(folder, 'take_'):05}_.pt"
    torch.save({"codes": codes["codes"].to(torch.int16).contiguous(),
                "lines": codes["lines"], "takes": codes["takes"]}, os.path.join(folder, name))
    return name


def merge_codes(base, extra):
    """The continuation's codes behind the take they continue: the lines shifted past the base's frames, the new
    frames their own take, so Decode keeps the 0.3 s pause between the two blocks."""
    base_frames = int(base["codes"].shape[-1])
    extra_frames = int(extra["codes"].shape[-1])
    lines = [dict(line) for line in base["lines"]]
    lines += [{**line, "start": line["start"] + base_frames, "end": line["end"] + base_frames}
              for line in extra["lines"]]
    if not extra_frames:
        return {"codes": base["codes"], "lines": lines, "takes": list(base["takes"])}
    return {"codes": torch.cat([base["codes"], extra["codes"]], -1).contiguous(), "lines": lines,
            "takes": list(base["takes"]) + [extra_frames]}


def generate_continuation(model, text, references, tail, seed, temperature, top_p, top_k, max_frames,
                          split_long_text):
    """A block generated as the continuation of a finished take: `tail` is (tagged text, audio rows) of its last
    line, and every chunk hears it plus the chunks before it, the way a generation's lines hear the takes before
    them. The codes come back as one take with the script's lines in order."""
    config = model.config
    separator = model.tokenizer.token_to_id("<|audio_separator|>")
    max_bytes = CHUNK_BYTES if split_long_text else math.inf
    max_speakers = CHUNK_MAX_SPEAKERS if split_long_text else MAX_SPEAKER + 1
    chunks = split_text(text, max_bytes, max_speakers) or [text]
    caps = [max_frames or nodes.AUTO_FRAMES + nodes.AUTO_FRAMES_PER_BYTE * len(chunk.encode("utf-8"))
            for chunk in chunks]
    comfy.model_management.load_models_gpu(model.patchers())
    longest = (sum(codes.shape[-1] for _, codes in references) + 3 * max(caps)
               + max(len(chunk.encode("utf-8")) for chunk in chunks) + 512)
    rows = min(longest, MAX_PROMPT_ROWS + max(caps))
    taken, pieces = [], []
    with model.session(session_rows(rows, 1)):
        for index, chunk in enumerate(chunks):
            # the first and the latest chunk keep a long script's voice together; the tail ties it to the take before
            history = []
            if taken:
                history.append(taken[0])
                # with a single chunk taken so far the first and the latest are the same turn; add it once
                if len(taken) > 1:
                    history.append(taken[-1])
            history.append(tail)
            prompt = chunk_prompt(model, chunk, list(references), history)

            def on_frame(step):
                comfy.model_management.throw_exception_if_processing_interrupted()

            frames = generate(model, prompt, caps[index], temperature, top_k, top_p, seed + index, on_frame,
                              lines=LINE_SEPARATOR in chunk)
            audio = frames[(frames[:, 0] >= config.semantic_start_token_id)
                           & (frames[:, 0] <= config.semantic_end_token_id), 1:].T
            pieces.append((chunk_lines(chunk, index, frames, 0, config, separator), audio))
            if len(frames):
                taken.append((chunk, frames))
    lines, sound = [], 0
    for piece_lines, audio in pieces:
        lines += [{**line, "start": line["start"] + sound, "end": line["end"] + sound} for line in piece_lines]
        sound += int(audio.shape[-1])
    return {"codes": torch.cat([audio for _, audio in pieces], -1).contiguous() if pieces
            else torch.zeros((config.tower.num_codebooks, 0), dtype=torch.long),
            "lines": lines, "takes": [sound] if sound else []}


def tail_of(codes, model):
    """(tagged text, audio rows) of the take's last line with sound — what a continuation hears first."""
    lines = [line for line in codes["lines"] if line["end"] > line["start"]]
    if not lines:
        return None
    last = lines[-1]
    return (with_speaker_tag(last["text"], last["speaker"]),
            audio_rows(codes["codes"][:, last["start"]:last["end"]].long(), model.config))


def render_chapter(project, chapter, edits=None, job=None):
    """The chapter's current timeline: the base take with the segment edits spliced in, decoded and analysed, as
    the light timeline working copy (opus, or WAV when ffmpeg is missing) and timeline.json in the chapter's audio
    folder — what the editor loads and the export builds on."""
    data = load_chapter(project, chapter)
    if edits is not None:
        data["edits"] = edits
        write_json(os.path.join(chapter_dir(project, chapter), "chapter.json"), data)
    if not data.get("base_take"):
        return None
    codec = MODELS["codec"]
    if codec is None:
        raise RuntimeError("the codec is not loaded — load the models in Project")
    codes = load_take_codes(project, chapter, data["base_take"])
    settings = {**DEFAULTS, **(data.get("edits") or {})}
    codes, applied, skipped = splice_take(codes, settings.get("replacements") or [],
                                          settings.get("splits") or [], settings.get("insertions") or [])
    if job is not None:
        job["stage"] = "Decoding and analysing the take"
    waveform, analysis = cached_take(codec, codes, MODELS["aligner"])
    audio_folder = os.path.join(chapter_dir(project, chapter), "audio")
    os.makedirs(audio_folder, exist_ok=True)
    # the editor's working copy stays light: the economical opus the editor needs for playback and the
    # waveform; the export and the timeline download decode from the codes to the format the project
    # chose. No ffmpeg: the working copy stays WAV rather than failing the render
    try:
        blob, ext = encode_audio_bytes(wav_bytes(waveform), EDITOR_AUDIO_FORMAT)
    except RuntimeError:
        blob, ext = wav_bytes(waveform), "wav"
    with open(os.path.join(audio_folder, f"timeline.{ext}"), "wb") as file:
        file.write(blob)
    # the heavy WAV an older render left behind goes once the light copy takes its place
    legacy = os.path.join(audio_folder, "timeline.wav")
    if ext != "wav" and os.path.isfile(legacy):
        try:
            os.remove(legacy)
        except OSError:
            pass
    # the fingerprint the export checks against: this timeline belongs to this take and these edits, nothing older
    with open(os.path.join(audio_folder, "timeline.json"), "w", encoding="utf-8") as file:
        json.dump({**analysis, "fingerprint": timeline_fingerprint(data)}, file, ensure_ascii=False)
    sweep_stale_candidate_audio(project, chapter, data)
    return {"applied": applied, "skipped": skipped, "duration": analysis["duration"],
            "lines": len(analysis["lines"]), "speakers": analysis["speakers"]}


def bake_chapter(job, project, chapter):
    """Bake the chapter's segment edits — regenerated lines, splits, insertions, cuts — into one take: the spliced
    codes are saved as a new take and become the base take, exactly as if the model had generated the edited
    timeline in a single run. The edits are spent (they live on inside the baked codes), and the timeline is then
    rendered from the baked take as from any other."""
    if MODELS["codec"] is None:
        raise RuntimeError("the codec is not loaded — load it in Project to bake and render the timeline")
    data = load_chapter(project, chapter)
    if not data.get("base_take"):
        raise ValueError("the chapter has no take to bake")
    codes = load_take_codes(project, chapter, data["base_take"])
    edits = data.get("edits") or {}
    settings = {**DEFAULTS, **edits}
    replacements = settings.get("replacements") or []
    splits = settings.get("splits") or []
    insertions = settings.get("insertions") or []
    if not (replacements or splits or insertions):
        raise ValueError("there is nothing to bake — the timeline has no segment edits yet")
    job["stage"] = "Baking the edits into one take"
    baked, applied, skipped = splice_take(codes, replacements, splits, insertions)
    job["stage"] = "Saving the baked take"
    take_name = save_take_codes(project, chapter, baked)
    data["takes"] = sorted(set(data.get("takes", []) + [take_name]))
    data["base_take"] = take_name
    for key in ("replacements", "splits", "insertions"):
        edits[key] = []
    data["edits"] = edits
    write_json(os.path.join(chapter_dir(project, chapter), "chapter.json"), data)
    job["stage"] = "Rendering the baked timeline"
    render_chapter(project, chapter, job=job)
    return {"take": take_name, "baked": len(applied), "skipped": skipped}


def timeline_parts(project, chapter):
    """The /view parts of the chapter's current timeline, or None when it has none yet."""
    folder = os.path.join(chapter_dir(project, chapter), "audio")
    audio = timeline_audio_path(folder)
    json_path = os.path.join(folder, "timeline.json")
    if not (audio and os.path.isfile(json_path)):
        return None
    analysis = read_json(json_path, default={}) or {}
    return {"name": "timeline", "audio": view_part(audio), "analysis": view_part(json_path),
            "duration": analysis.get("duration", 0.0), "lines": len(analysis.get("lines", [])),
            "speakers": analysis.get("speakers", [])}


def chapter_state(project, chapter):
    data = load_chapter(project, chapter)
    return {"id": chapter, "number": chapter_number(chapter), "name": chapter_title(chapter),
            "script": data.get("script", ""),
            "base_take": data.get("base_take"), "takes": sorted(data.get("takes", [])),
            "speakers": data.get("speakers", {}), "edits": data.get("edits", {}),
            "take": timeline_parts(project, chapter),
            "has_takes": bool(data.get("takes")) or bool(data.get("base_take"))}


# ----------------------------------------------------------------------------------------------------------------------------------
# model loading


def model_options():
    return {"diffusion_models": folder_paths.get_filename_list("diffusion_models"),
            "vae": folder_paths.get_filename_list("vae"),
            "asr": folder_paths.get_filename_list("asr"),
            "speaker_modes": SPEAKER_MODES,
            # the Load Drama 3 node's own inputs, so the app loads the model the way the node does
            "experts": ["in RAM", "in VRAM"],
            "second_gpu": gpu_choices(),
            "pin_experts_default": not comfy.model_management.is_integrated_gpu(),
            "designer": {"genders": GENDERS, "timbres": TIMBRES, "characters": CHARACTERS,
                         "emotions": EMOTIONS, "intensities": INTENSITIES, "paces": PACES,
                         "languages": DESIGN_LANGUAGES},
            "asr_languages": ASR_LANGUAGES,
            "project_root": subfolder_of(os.path.basename(PROJECT_ROOT)),
            "audio_formats": [{"id": key, "label": spec["label"], "ext": spec["ext"],
                               "hour_bytes": spec["hour_bytes"], "ten_hour_bytes": spec["hour_bytes"] * 10,
                               "default": spec["args"] is None}
                              for key, spec in AUDIO_FORMATS.items()],
            "ffmpeg": ffmpeg_path() is not None,
            "defaults": {"generate": DEFAULT_GENERATE}}


def default_settings():
    settings = {"model": None, "codec": None, "asr": None, "aligner": None, "audio_format": "wav",
                # the Load Drama 3 node's defaults: experts in RAM, no second GPU, no manual split
                "experts": "in RAM", "expert_cache_gb": 0.0, "second_gpu": "none", "split_layer": 0,
                "pin_experts": not comfy.model_management.is_integrated_gpu()}
    models = folder_paths.get_filename_list("diffusion_models")
    vaes = folder_paths.get_filename_list("vae")
    asrs = folder_paths.get_filename_list("asr")
    # prefer the files that are actually Drama 3 / Qwen3, so a project never starts on another pack's model
    settings["model"] = next((m for m in models if "drama3" in m.lower()), models[0] if models else None)
    settings["codec"] = next((v for v in vaes if "drama3" in v.lower()), vaes[0] if vaes else None)
    if asrs:
        settings["aligner"] = next((name for name in asrs if "aligner" in name.lower()), None)
        settings["asr"] = next((name for name in asrs
                                if "aligner" not in name.lower() and "qwen3" in name.lower()),
                               next((name for name in asrs if "aligner" not in name.lower()), None))
    return settings


def models_status():
    settings = MODELS["settings"] or {}
    return {"model": MODELS["model"] is not None, "codec": MODELS["codec"] is not None,
            "asr": MODELS["asr"] is not None, "aligner": MODELS["aligner"] is not None,
            "files": {key: settings.get(key) for key in ("model", "codec", "asr", "aligner")},
            "busy": GPU_LOCK.locked()}


def load_models_for(settings, job):
    # the app asks for the files and lets comfy.model_management move them around the GPU itself
    if settings.get("model"):
        job["stage"] = f"Loading {settings['model']} — this takes a while"
        # the Load Drama 3 node's own inputs, so the model loads the way the node loads it
        second = None if (settings.get("second_gpu") or "none") == "none" else torch.device(settings["second_gpu"])
        if second is not None and second == comfy.model_management.get_torch_device():
            raise ValueError(f"Drama 3: the second GPU must differ from ComfyUI's main device {second}")
        MODELS["model"] = load_drama3(
            folder_paths.get_full_path_or_raise("diffusion_models", settings["model"]),
            second, int(settings.get("split_layer") or 0),
            experts_in_ram=(settings.get("experts") or "in RAM") == "in RAM",
            expert_cache_gb=float(settings.get("expert_cache_gb") or 0.0),
            pin_experts=bool(settings.get("pin_experts", True)))
    if settings.get("codec"):
        job["stage"] = f"Loading {settings['codec']}"
        MODELS["codec"] = load_codec(folder_paths.get_full_path_or_raise("vae", settings["codec"]))
    if settings.get("asr"):
        job["stage"] = f"Loading {settings['asr']}"
        MODELS["asr"] = load_qwen3_asr(folder_paths.get_full_path_or_raise("asr", settings["asr"]))
    if settings.get("aligner"):
        job["stage"] = f"Loading {settings['aligner']}"
        MODELS["aligner"] = load_qwen3_asr(folder_paths.get_full_path_or_raise("asr", settings["aligner"]))
    MODELS["settings"] = dict(settings)


def unload_models_for(job):
    """Give the VRAM and the cache back, the way ComfyUI's own unload does it: the app's references go first so gc
    can reclaim the weights, then every device is emptied, then the cache is released. The settings stay — they are
    the user's configuration, not the loaded models — so the next load knows which files to ask for."""
    job["stage"] = "Unloading models and cache"
    for key in ("model", "codec", "asr", "aligner"):
        MODELS[key] = None
    comfy.model_management.unload_all_models()
    gc.collect()
    comfy.model_management.soft_empty_cache()
    return {"unloaded": True}


# ----------------------------------------------------------------------------------------------------------------------------------
# generation


def speakers_from_text(text):
    """The speaker numbers the script tags, in the order they first appear."""
    return list(dict.fromkeys(int(tag) for tag in SPEAKER_TAG.findall(text or "")))


def build_references(project, speakers_map, project_voices=None):
    """(speaker, voice) of every speaker that has a voice, as Drama 3 wants them: the voice's transcript
    tagged with its speaker, and its codes. The project's speaker_voices are the baseline, so a speaker keeps
    the same voice across every chapter of the project; a chapter's own assignment overrides it for that chapter.
    A voice that no longer exists is skipped rather than breaking the generation."""
    merged = {}
    for key, name in (project_voices or {}).items():
        try:
            merged[int(key)] = name
        except (TypeError, ValueError):
            continue
    for key, info in (speakers_map or {}).items():
        name = (info or {}).get("voice")
        if name:
            try:
                merged[int(key)] = name
            except (TypeError, ValueError):
                continue
    references, voices_dict, used = [], {}, {}
    for speaker, name in merged.items():
        try:
            voice = resolve_app_voice(project, name)
        except (ValueError, FileNotFoundError):
            continue   # the voice was deleted; skip it so generation still runs
        references.append((with_speaker_tag(voice["transcript"], speaker), voice["codes"]))
        voices_dict[f"voice{speaker}"] = voice
        used[speaker] = name
    return references, voices_dict, used


def first_spoken_line(text, speaker):
    """The phrase this speaker utters first, without its <|speaker:N|> tag — the text up to the next speaker's tag
    or the end of the script, so a script written as one line still gives every speaker its own phrase. The phrase
    an auto-generated voice is built from."""
    parts = SPEAKER_TAG.split(text or "")
    # split() with a captured group: [before, "N", segment, "N", segment, ..., after the last tag]
    for at in range(1, len(parts), 2):
        if int(parts[at]) == speaker:
            segment = parts[at + 1].strip()
            if segment:
                return segment
    return None


def ensure_speaker_voices(job, project, chapter, text, save):
    """Speakers the script uses but that have no voice: when saving is on, a voice is generated from their first
    line — the model improvises it, a different seed per speaker so every speaker gets a different voice — that
    take is encoded, saved to the project and wired to the speaker, so the speaker keeps one voice across every
    chapter. Runs before the generation itself: when a voice cannot be made, the job fails with the reason instead
    of quietly generating the timeline with a single improvised voice."""
    if not save:
        return
    model, codec = MODELS["model"], MODELS["codec"]
    if model is None or codec is None:
        raise RuntimeError("the Drama 3 model and the codec must be loaded to create the speakers' voices")
    proj = load_project(project)
    speaker_voices = dict((proj.get("settings") or {}).get("speaker_voices") or {})
    have = set()
    for key, name in speaker_voices.items():
        # an empty entry is no voice: the frontend offers to generate one for that speaker, so the count must agree
        if not (name or "").strip():
            continue
        try:
            have.add(int(key))
        except (TypeError, ValueError):
            pass
    try:
        for key, info in (load_chapter(project, chapter).get("speakers") or {}).items():
            if (info or {}).get("voice"):
                try:
                    have.add(int(key))
                except (TypeError, ValueError):
                    pass
    except FileNotFoundError:
        pass
    # the speakers that need a voice, with the line it is built from, collected first: the job then works through
    # them one at a time and can report which one of how many it is on
    todo = []
    for speaker in speakers_from_text(text):
        if speaker in have:
            continue
        line = first_spoken_line(text, speaker)
        if line:
            todo.append((speaker, line))
    failed, changed = [], False
    for index, (speaker, line) in enumerate(todo):
        job["total"], job["done"] = len(todo), index
        job["stage"] = f"Creating a voice for speaker {speaker} — {index + 1} of {len(todo)}"
        # a voice already created for this speaker (an earlier attempt) is reused as it is
        if os.path.isfile(os.path.join(voices_dir(project), f"speaker_{speaker}.safetensors")):
            speaker_voices[str(speaker)] = f"speaker_{speaker}.safetensors"
            changed = True
            job["done"] = index + 1
            continue
        try:
            # a different seed per speaker: the model improvises a different voice for each one
            codes = generate_segment(model, line, [], [], 1000003 * (speaker + 1), 1.0, 0, 0.9, 0)
            if not codes.shape[-1]:
                raise RuntimeError("the generated line came out silent")
            audio = decode(codec, {"codes": codes, "takes": [codes.shape[-1]]})
            # model=None: the voice keeps the generated codes, its preview track is the codec's reconstruction —
            # no second generation per speaker, which was the part eating the memory
            voice = Drama3EncodeVoice.execute(
                codec, {"waveform": audio[None] if audio.dim() == 2 else audio, "sample_rate": SAMPLE_RATE},
                line, None, 0)[0]
            speaker_voices[str(speaker)] = save_named_voice(project, voice, f"speaker_{speaker}")
            changed = True
            # the voice is on disk: let this speaker's codes, audio and voice go before the next one, so a script
            # with many speakers does not pile generation upon generation in memory
            del codes, audio, voice
            gc.collect()
            comfy.model_management.soft_empty_cache()
        except Exception as err:
            logging.warning(f"Drama 3 App: could not create an auto voice for speaker {speaker}: {err}")
            failed.append(f"speaker {speaker} ({err})")
        job["done"] = index + 1
    if changed:
        proj.setdefault("settings", {})["speaker_voices"] = speaker_voices
        write_json(os.path.join(project_dir(project), "project.json"), proj)
    if failed:
        raise RuntimeError("the voices could not be created for " + ", ".join(failed) +
                           " — the generation was not started; try again, or attach a voice to the speaker in Project")


def run_generation(job, project, chapter, text, continue_from, settings):
    model, codec = MODELS["model"], MODELS["codec"]
    if model is None:
        raise RuntimeError("the Drama 3 model is not loaded — load it in Project")
    if codec is None:
        raise RuntimeError("the codec is not loaded — load it in Project")
    data = load_chapter(project, chapter)
    # the project's speaker_voices are the baseline (one voice per speaker across the whole project);
    # the chapter's own assignments override them for this chapter
    project_voices = (load_project(project).get("settings") or {}).get("speaker_voices") or {}
    references, voices_dict, used = build_references(project, data.get("speakers"), project_voices)
    seed = settings.get("seed")
    seed = seed if isinstance(seed, int) and 0 <= seed <= 0xFFFFFFFFFFFFFFFF else \
        random.randrange(1, 1 << 31)
    def number(key, default):
        """The settings travel through the browser and a JSON file; a missing, null or empty value falls back."""
        value = settings.get(key)
        try:
            return default if value is None or value == "" else float(value)
        except (TypeError, ValueError):
            return default
    temperature = number("temperature", 1.0)
    top_p = number("top_p", 0.9)
    top_k = int(number("top_k", 0))
    max_frames = int(number("max_frames", 0))
    split_long_text = bool(settings.get("split_long_text", False))
    mode = settings.get("speakers") or "one take per line"
    guidance = number("voice_guidance", 0.0)

    job["stage"] = "Generating"
    if continue_from:
        base = load_take_codes(project, chapter, continue_from)
        tail = tail_of(base, model)
        if tail is None:
            raise RuntimeError("the take to continue has no line with sound of its own")
        codes = generate_continuation(model, text, references, tail, seed, temperature, top_p, top_k,
                                      max_frames, split_long_text)
        codes = merge_codes(base, codes)
    else:
        codes = Drama3Generate.execute(model, text, voices_dict, seed, temperature, top_p, top_k, max_frames,
                                       split_long_text, mode, guidance)[0]
    if not codes["codes"].shape[-1]:
        raise RuntimeError("the take came out silent; another seed, or a voice with a livelier clip, may help")
    job["stage"] = "Saving the take"
    if continue_from:
        # Continue extends the take it continues: the new codes rewrite that take in place, no new take is born
        take_name = continue_from
        save_take_codes(project, chapter, codes, name=continue_from)
    else:
        take_name = save_take_codes(project, chapter, codes)
        data["takes"] = sorted(set(data.get("takes", []) + [take_name]))
    data["base_take"] = take_name
    data["script"] = text
    edits = data.get("edits") or {}
    if not continue_from:
        # a fresh take replaces the timeline: the segment edits anchored to the previous one (regenerated
        # lines, splits, inserted fragments) no longer point at its lines, so they go with it; the general
        # silence settings and the voice names stay
        for key in ("replacements", "splits", "insertions"):
            edits[key] = []
    # the voices the generation used are attached to their speakers, and name the tracks that have no name yet
    speakers_edits = edits.get("speakers") or {}
    for speaker, name in used.items():
        entry = dict(data["speakers"].get(str(speaker), {}))
        entry["voice"] = name
        data["speakers"][str(speaker)] = entry
        track = dict(speakers_edits.get(str(speaker), {}))
        if not track.get("name"):
            track["name"] = os.path.splitext(os.path.basename(name))[0]
        speakers_edits[str(speaker)] = track
    edits["speakers"] = speakers_edits
    data["edits"] = edits
    write_json(os.path.join(chapter_dir(project, chapter), "chapter.json"), data)
    job["stage"] = "Rendering the timeline"
    rendered = render_chapter(project, chapter, job=job)
    return {"take": take_name, "seed": seed, "rendered": rendered, "state": chapter_state(project, chapter)}


# ----------------------------------------------------------------------------------------------------------------------------------
# the segment calls: regeneration and insertion, the editor's, on the app's takes


def segment_candidate(job, project, chapter, new_codes):
    """A generated segment as the editor expects one: a wav the app can play and codes it can splice in — the codes
    live in output/drama3_regen so splice_take finds them by name, a copy stays in the chapter."""
    stem = f"{chapter}_{os.urandom(3).hex()}"
    codec = MODELS["codec"]
    if codec is None:
        raise RuntimeError("the codec is not loaded — load the models in Project")
    waveform = decode(codec, {"codes": new_codes, "takes": [new_codes.shape[-1]]}, 0.0)[0]
    audio_folder = os.path.join(chapter_dir(project, chapter), "audio")
    os.makedirs(audio_folder, exist_ok=True)
    # the segment's working copy stays light like the timeline's; no ffmpeg: it stays WAV
    try:
        blob, ext = encode_audio_bytes(wav_bytes(waveform), EDITOR_AUDIO_FORMAT)
    except RuntimeError:
        blob, ext = wav_bytes(waveform), "wav"
    audio_path = os.path.join(audio_folder, f"{stem}.{ext}")
    with open(audio_path, "wb") as file:
        file.write(blob)
    os.makedirs(nodes.REGEN_FOLDER, exist_ok=True)
    torch.save(new_codes.contiguous().cpu(), os.path.join(nodes.REGEN_FOLDER, f"{stem}.pt"))
    chapter_regen = os.path.join(chapter_dir(project, chapter), "regen")
    os.makedirs(chapter_regen, exist_ok=True)
    shutil.copyfile(os.path.join(nodes.REGEN_FOLDER, f"{stem}.pt"), os.path.join(chapter_regen, f"{stem}.pt"))
    return {"codes": f"{stem}.pt", "frames": int(new_codes.shape[-1]),
            "duration": round(waveform.shape[-1] / SAMPLE_RATE, 3),
            "audio": view_part(audio_path)}


def base_line_for(project, chapter, line):
    """The index of a timeline line in the base take's lines: the analysis remembers where every line came from
    (splits and inserted fragments point back at it), so a regeneration anchors to the right segment."""
    data = load_chapter(project, chapter)
    if not data.get("base_take"):
        raise ValueError("the chapter has no take")
    analysis_path = os.path.join(chapter_dir(project, chapter), "audio", "timeline.json")
    analysis = read_json(analysis_path, default=None)
    if analysis and isinstance(line, int) and 0 <= line < len(analysis.get("lines", [])):
        orig = analysis["lines"][line].get("orig")
        if isinstance(orig, int):
            return orig, data
        if orig is None:
            # an inserted fragment has no base take line to anchor to; regenerating it against the base take's lines
            # by its timeline index would silently replace the wrong segment, so refuse it the way the node's UI does
            raise ValueError("this line is a fragment you inserted; regenerate the lines around it instead")
    return line, data


def run_regeneration(job, project, chapter, line, text, seed, hear_before, ref_voice):
    model = MODELS["model"]
    if model is None:
        raise RuntimeError("the Drama 3 model is not loaded — load the models in Project")
    index, data = base_line_for(project, chapter, line)
    codes = load_take_codes(project, chapter, data["base_take"])
    lines = codes["lines"]
    if not isinstance(index, int) or not 0 <= index < len(lines):
        raise ValueError(f"this take has no line {line}")
    start, end = lines[index]["start"], lines[index]["end"]
    if end <= start:
        raise ValueError("this line has no audio of its own")
    # the prompt is the line's text or the editor's new one, tagged with the line's speaker: a segment
    # speaks alone, but the tag tells the model whose voice it is - an untagged prompt gets it completed
    speaker = lines[index].get("speaker", 0)
    prompt = with_speaker_tag(SPEAKER_TAG.sub("", text or lines[index]["text"]).strip(), speaker)
    if not SPEAKER_TAG.sub("", prompt).strip():
        raise ValueError("the prompt is empty")
    seed = seed if isinstance(seed, int) and 0 <= seed <= 0xFFFFFFFFFFFFFFFF else \
        random.randrange(1, 1 << 31)
    voice = resolve_app_voice(project, ref_voice)
    # the voice reference: the track's reference voice when one is set, else the segment's own codes
    references = [(with_speaker_tag(voice["transcript"], speaker), voice["codes"])] if voice is not None \
        else [(with_speaker_tag(lines[index]["text"], speaker), codes["codes"][:, start:end].long())]
    history = []
    if hear_before and index > 0 and lines[index - 1]["end"] > lines[index - 1]["start"]:
        prev = lines[index - 1]
        history = [(with_speaker_tag(prev["text"], prev["speaker"]),
                    audio_rows(codes["codes"][:, prev["start"]:prev["end"]].long(), model.config))]
    job["stage"] = "Generating the segment"
    new_codes = generate_segment(model, prompt, references, history, seed, 1.0, 0, 0.9, 0)
    if not new_codes.shape[-1]:
        raise RuntimeError("the take came out silent; another seed or a different prompt may help")
    job["stage"] = "Decoding the segment"
    candidate = segment_candidate(job, project, chapter, new_codes)
    # start/end: the base line's frame range, the way the node's regeneration answers — the editor's local splice
    # measures the segment it replaces by them, and without them the lines after it would shift by NaN
    return {"line": line, "text": prompt, "seed": seed, "start": start, "end": end, **candidate}


def run_speaker_regeneration(job, project, chapter, speaker, ref_voice, seed, hear_before):
    """One voice's whole track over again: every line the speaker speaks is regenerated and goes in as a
    replacement, so the timeline keeps its structure and the other voices stay exactly as they are.

    The timeline the user sees is baked into a conform take first, when it carries edits: the regeneration then
    anchors to the lines exactly as they are on screen - a split piece or an inserted fragment is its own line -
    and the edit list starts clean, so the app's undo holds the regeneration alone.

    The lines are generated one by one in a single run, chained: every line is generated on its own (one segment,
    exactly one replacement - a merged or misplaced piece cannot happen), hearing the first generated line and the
    latest one, on the project's generation settings and one seed for the whole track, so the voice stays the same
    across it. Without a reference voice the first generated line stands in for one."""
    model = MODELS["model"]
    if model is None:
        raise RuntimeError("the Drama 3 model is not loaded - load it in Project")
    if not isinstance(speaker, int):
        raise ValueError("pick the speaker whose track to regenerate")
    data = load_chapter(project, chapter)
    if not data.get("base_take"):
        raise ValueError("the chapter has no take to regenerate")
    # the conform take: everything the timeline does now, baked into one new take, so the regeneration anchors to
    # the lines on screen and the edit list starts clean
    edits = data.get("edits") or {}
    if edits.get("replacements") or edits.get("splits") or edits.get("insertions"):
        job["stage"] = "Baking the timeline into a conform take"
        baked_codes = load_take_codes(project, chapter, data["base_take"])
        settings = {**DEFAULTS, **edits}
        baked, applied, skipped = splice_take(baked_codes, settings.get("replacements") or [],
                                              settings.get("splits") or [], settings.get("insertions") or [])
        take_name = save_take_codes(project, chapter, baked)
        data["takes"] = sorted(set(data.get("takes", []) + [take_name]))
        data["base_take"] = take_name
        data["edits"] = {**edits, "replacements": [], "splits": [], "insertions": []}
        write_json(os.path.join(chapter_dir(project, chapter), "chapter.json"), data)
        codes = baked
    else:
        codes = load_take_codes(project, chapter, data["base_take"])
    lines = codes["lines"]
    targets = [index for index, line in enumerate(lines)
               if line.get("speaker") == speaker and line["end"] > line["start"]
               and SPEAKER_TAG.sub("", str(line.get("text") or "")).strip()]
    if not targets:
        raise ValueError(f"the voice {speaker} has no segment in this take to regenerate")
    # the project's default generation settings, the way the Generate tab runs them
    generate_settings = {**DEFAULT_GENERATE, **((load_project(project).get("settings") or {}).get("generate") or {})}
    def number(key, default):
        value = generate_settings.get(key)
        try:
            return default if value is None or value == "" else float(value)
        except (TypeError, ValueError):
            return default
    temperature = number("temperature", 1.0)
    top_p = number("top_p", 0.9)
    top_k = int(number("top_k", 0))
    seed = seed if isinstance(seed, int) and 0 <= seed <= 0xFFFFFFFFFFFFFFFF else \
        random.randrange(1, 1 << 31)
    ref = resolve_app_voice(project, ref_voice)
    job["total"], job["done"] = len(targets), 0
    replacements = []
    generated = []  # (text, codes [N, frames]) of the lines generated so far - the track's voice chain
    config = model.config
    for position, target in enumerate(targets):
        job["stage"] = f"Regenerating the voice: line {position + 1} of {len(targets)}"
        text = SPEAKER_TAG.sub("", str(lines[target]["text"])).strip()
        # the voice reference: the track's voice when one is set; otherwise the first generated line stands in for
        # it, so the whole track keeps the one voice it started with
        if ref is not None:
            references = [(with_speaker_tag(ref["transcript"], speaker), ref["codes"])]
        elif generated:
            references = [(with_speaker_tag(generated[0][0], speaker), generated[0][1])]
        else:
            references = []
        # history: hear_before feeds the line before the track's first one from the timeline; the generated lines
        # before this one chain the voice - the first and the latest of them
        history = []
        if hear_before and position == 0 and target > 0:
            prev = lines[target - 1]
            if prev["end"] > prev["start"]:
                history.append((with_speaker_tag(str(prev["text"]), prev.get("speaker", 0)),
                                audio_rows(codes["codes"][:, prev["start"]:prev["end"]].long(), config)))
        if generated:
            history.append((with_speaker_tag(generated[0][0], speaker), audio_rows(generated[0][1], config)))
            if len(generated) > 1:
                history.append((with_speaker_tag(generated[-1][0], speaker), audio_rows(generated[-1][1], config)))
        new_codes = generate_segment(model, with_speaker_tag(text, speaker), references, history,
                                      seed + position, temperature, top_k, top_p, 0)
        job["done"] = position + 1
        if not new_codes.shape[-1]:
            continue  # a silent line: it stays as it is rather than breaking the track
        generated.append((text, new_codes))
        candidate = segment_candidate(job, project, chapter, new_codes)
        replacements.append({"line": target, "file": candidate["codes"], "text": text})
    if not replacements:
        raise RuntimeError("nothing could be regenerated for this voice; the take is unchanged")
    # a replacement of one of this voice's lines supersedes the earlier one for that line; the conform take's edit
    # list holds nothing else, so nothing else on the timeline moves
    done = {rep["line"] for rep in replacements}
    data_edits = data.get("edits") or {}
    data_edits["replacements"] = [rep for rep in (data_edits.get("replacements") or [])
                                  if rep.get("line") not in done] + replacements
    data["edits"] = data_edits
    # the voice that spoke this regeneration becomes the track's assignment: the project's speaker-voice reference
    # and the chapter's own override both point at it, so the next generation and the UI follow this one
    if ref is not None and str(ref_voice or "").strip():
        used_voice = str(ref_voice).strip()
        entry = dict((data.get("speakers") or {}).get(str(speaker), {}))
        entry["voice"] = used_voice
        data["speakers"] = {**(data.get("speakers") or {}), str(speaker): entry}
        proj = load_project(project)
        proj_settings = proj.setdefault("settings", {})
        proj_settings["speaker_voices"] = {**(proj_settings.get("speaker_voices") or {}),
                                           str(speaker): used_voice}
        write_json(os.path.join(project_dir(project), "project.json"), proj)
    write_json(os.path.join(chapter_dir(project, chapter), "chapter.json"), data)
    job["stage"] = "Rendering the timeline"
    render_chapter(project, chapter, job=job)
    return {"speaker": speaker, "lines": len(replacements), "take": data["base_take"]}




def run_insertion(job, project, chapter, speaker, text, seed, at, hear_before, ref_voice):
    model = MODELS["model"]
    if model is None:
        raise RuntimeError("the Drama 3 model is not loaded — load the models in Project")
    if not isinstance(speaker, int):
        raise ValueError("pick a voice for the new fragment")
    # the position a fragment goes at, in the take's seconds; a missing one is the start, as the node's insert does
    if not isinstance(at, (int, float)):
        at = 0.0
    data = load_chapter(project, chapter)
    codes = load_take_codes(project, chapter, data["base_take"])
    lines = codes["lines"]
    frame_sec = 2048 / SAMPLE_RATE
    candidates = [(max(0.0, line["start"] * frame_sec - at, at - line["end"] * frame_sec), index)
                  for index, line in enumerate(lines) if line["speaker"] == speaker and line["end"] > line["start"]]
    if not candidates:
        raise ValueError(f"voice {speaker} has no segment in this take to hear")
    _, ref = min(candidates)
    prompt = with_speaker_tag(SPEAKER_TAG.sub("", text).strip(), speaker)
    if not SPEAKER_TAG.sub("", prompt).strip():
        raise ValueError("the prompt is empty")
    seed = seed if isinstance(seed, int) and 0 <= seed <= 0xFFFFFFFFFFFFFFFF else \
        random.randrange(1, 1 << 31)
    voice = resolve_app_voice(project, ref_voice)
    references = [(with_speaker_tag(voice["transcript"], speaker), voice["codes"])] if voice is not None \
        else [(with_speaker_tag(lines[ref]["text"], speaker), codes["codes"][:, lines[ref]["start"]:lines[ref]["end"]].long())]
    history = []
    if hear_before:
        before = [l for l in lines if l["start"] < l["end"] and l["end"] * frame_sec <= at + 1e-6]
        if before:
            prev = max(before, key=lambda l: l["end"])
            history = [(with_speaker_tag(prev["text"], prev["speaker"]),
                        audio_rows(codes["codes"][:, prev["start"]:prev["end"]].long(), model.config))]
    job["stage"] = "Generating the fragment"
    new_codes = generate_segment(model, prompt, references, history, seed, 1.0, 0, 0.9, 0)
    if not new_codes.shape[-1]:
        raise RuntimeError("the take came out silent; another seed or a different prompt may help")
    job["stage"] = "Decoding the fragment"
    candidate = segment_candidate(job, project, chapter, new_codes)
    return {"speaker": speaker, "text": prompt, "seed": seed, "ref": ref, **candidate}


# ----------------------------------------------------------------------------------------------------------------------------------
# checking


def check_script(text):
    """What is wrong with the script before anything is generated: empty text, structural tokens written by hand,
    broken speaker tags, unclosed scoped cues, lines without a speaker tag in a dialogue."""
    issues = []
    text = text or ""
    if not text.strip():
        return {"issues": [{"level": "error", "message": "The script is empty."}], "speakers": [], "lines": 0}
    try:
        check_text(text, "script")
    except ValueError as err:
        issues.append({"level": "error", "message": str(err)})
    # scoped cues: every <cue> wants its </cue>, and the same name
    opens = {}
    for match in re.finditer(r"<([A-Za-z][\w-]*)\b[^>]*>", text):
        name = match.group(1)
        if name.lower() in ("speaker",):
            continue
        opens[name] = opens.get(name, 0) + 1
    closes = {}
    for match in re.finditer(r"</([A-Za-z][\w-]*)\s*>", text):
        closes[match.group(1)] = closes.get(match.group(1), 0) + 1
    for name, count in opens.items():
        if name.lower() in ("br", "p"):
            continue
        if closes.get(name, 0) < count:
            issues.append({"level": "warn", "message": f"<{name}> opens {count} time(s) but closes "
                                                       f"{closes.get(name, 0)} — the cue may not end."})
    speakers = speakers_from_text(text)
    lines = [line for line in text.splitlines() if line.strip()]
    if len(speakers) > 1:
        untagged = [line for line in lines if SPEAKER_TAG.search(line) is None
                    and not re.match(r"\s*(Direction:|\[|<\|)", line)]
        if untagged:
            issues.append({"level": "warn", "message": f"{len(untagged)} line(s) carry no <|speaker:N|> tag in a "
                                                       f"dialogue — they will speak as speaker 0."})
    too_high = sorted({speaker for speaker in speakers if speaker > MAX_SPEAKER})
    if too_high:
        issues.append({"level": "error", "message": f"speaker numbers above {MAX_SPEAKER} are used: "
                     f"{', '.join(str(s) for s in too_high)}."})
    return {"issues": issues, "speakers": speakers, "lines": len(lines)}


def run_check_line(job, project, chapter, line):
    asr = MODELS["asr"]
    if asr is None:
        raise RuntimeError("checking the words needs Qwen3-ASR — load it in Project")
    folder = os.path.join(chapter_dir(project, chapter), "audio")
    analysis = read_json(os.path.join(folder, "timeline.json"), default=None)
    audio_path = timeline_audio_path(folder)
    if not analysis or not audio_path:
        raise RuntimeError("the timeline is not rendered yet")
    lines = analysis["lines"]
    if not isinstance(line, int) or not 0 <= line < len(lines):
        raise ValueError(f"this timeline has no line {line}")
    entry = lines[line]
    waveform, rate = read_audio_file(audio_path)
    segment = waveform[max(0, int(entry["start"] * rate)):min(waveform.shape[-1], int(entry["end"] * rate))]

    def run():
        return transcribe(asr, segment[None], rate)

    # a weight read or CUDA can hiccup for a moment; a retry after a beat usually gets through, as the editor's check does
    spoken, language, failure = None, None, None
    for attempt in range(3):
        try:
            spoken, language = run()
            failure = None
            break
        except ValueError as err:
            raise
        except Exception as err:
            failure = err
            if attempt < 2:
                logging.warning("Drama 3 App: checking line %d failed, retrying it", line, exc_info=True)
                time.sleep(1.0)
    if failure is not None:
        raise RuntimeError(f"transcription failed: {failure}")
    return {"line": line, "orig": entry.get("orig"), "expected": entry["text"], "spoken": spoken,
            "language": language, **compare_spoken(entry["text"], spoken)}


# ----------------------------------------------------------------------------------------------------------------------------------
# export


def timeline_fingerprint(data):
    """The base take and the edits a rendered timeline was made with: the export checks it against the fingerprint
    stored in timeline.json, so a timeline rendered before the last edits is decoded again instead of exported stale."""
    payload = json.dumps(data.get("edits") or {}, sort_keys=True, ensure_ascii=False)
    return hashlib.sha1(f"{data.get('base_take') or ''}\n{payload}".encode("utf-8")).hexdigest()[:16]


def chapter_export_entries(job, project, chapter, parts, fps=25, audio_format="wav"):
    """The chapter's export content as (file name, bytes) pairs: the mix, the FCP XML, one stem per voice and the
    transcription, per the parts ticks — what the chapter's zip carries and what the whole-project export puts in the
    chapter's folder. An export carries audio, the XML and the transcription only: takes and project data are backed
    up, not exported. `fps` is the XML's timebase — Resolve reads <timebase> as the sequence's frame rate, so the edit
    is timed in frames at this rate."""
    codec = MODELS["codec"]
    if codec is None:
        raise RuntimeError("the codec is not loaded — load the models in Project")
    data = load_chapter(project, chapter)
    if not data.get("base_take"):
        raise ValueError(f"the chapter {chapter} has no take to export")
    settings = {**DEFAULTS, **(data.get("edits") or {})}
    codes = load_take_codes(project, chapter, data["base_take"])
    codes, _, _ = splice_take(codes, settings.get("replacements") or [],
                              settings.get("splits") or [], settings.get("insertions") or [])
    folder = os.path.join(chapter_dir(project, chapter), "audio")
    json_path = os.path.join(folder, "timeline.json")
    stored = read_json(json_path) if os.path.isfile(json_path) else None
    if stored is not None and stored.get("fingerprint") == timeline_fingerprint(data):
        # the timeline on disk was rendered from exactly this take and these edits; the waveform comes
        # from the decode cache - the working copy on disk is the light opus, not the export's audio
        analysis = stored
        waveform, _ = cached_take(codec, codes, MODELS["aligner"])
    else:
        # no timeline yet, or it was rendered before the last edits: decode the spliced codes again
        job["stage"] = f"Decoding the timeline of {chapter}"
        waveform, analysis = cached_take(codec, codes, MODELS["aligner"])
    pieces = plan(analysis, settings)["pieces"]
    lines = analysis["lines"]
    speakers = analysis["speakers"][:nodes.EDITOR_VOICES]
    want_mix, want_voices, want_xml, want_txt = (bool(parts.get(key, True)) for key in ("mix", "voices", "xml", "txt"))
    if not (want_mix or want_voices or want_xml or want_txt):
        raise ValueError("tick at least one export part: mix, voices, the FCP XML or the transcription")
    need_mix = want_mix or want_xml
    job["stage"] = f"Exporting {chapter}"
    clips, duration, stem_samples, entries = [], 0.0, 0, []
    mix_name = None
    if need_mix:
        timeline = render(waveform, analysis, pieces, settings)
        duration = timeline.shape[-1] / SAMPLE_RATE
        blob, ext = encode_audio_bytes(wav_bytes(timeline), audio_format)
        mix_name = f"{chapter}_mix.{ext}"
        entries.append((mix_name, blob))
        position = 0.0
        for piece in pieces:
            length = (piece["src"][1] - piece["src"][0]) if "src" in piece else piece["gap"]
            if "src" in piece:
                index = piece["line"]
                line = lines[index] if isinstance(index, int) and 0 <= index < len(lines) else None
                speaker = line["speaker"] if line else 0
                clips.append((position, position + length, speaker))
            position += length
    if want_xml:
        entries.append((f"{chapter}_timeline.xml",
                        fcp_xml(data.get("name") or chapter, clips, duration,
                                mix_name or f"{chapter}_mix.wav", fps).encode("utf-8")))
    if want_txt:
        # the transcription: one line per segment, [#number start-end] <speaker_N> the prompt, in seconds
        entries.append((f"{chapter}_transcription.txt", transcript(analysis).encode("utf-8")))
    if want_voices:
        for speaker in speakers:
            stem = render(waveform, analysis, pieces, settings, only=speaker)
            blob, ext = encode_audio_bytes(wav_bytes(stem), audio_format)
            entries.append((f"{chapter}_speaker{speaker}.{ext}", blob))
            stem_samples = max(stem_samples, int(stem.shape[-1]))
    if duration <= 0.0:
        duration = stem_samples / SAMPLE_RATE
    return entries, duration


def free_export_name(project):
    """The name a new export zip gets: <project>_YYMMDD_HHMM.zip, year month day _ hour minute. Archives of
    earlier exports are never touched; a name already taken within the same minute gets a _2, _3... suffix."""
    folder = os.path.join(project_dir(project), "exports")
    stamp = datetime.now().strftime("%y%m%d_%H%M")
    name = f"{project}_{stamp}.zip"
    counter = 1
    while os.path.exists(os.path.join(folder, name)):
        name = f"{project}_{stamp}_{counter}.zip"
        counter += 1
    return name


def export_zip(job, project, chapters, parts, fps=25, audio_format="wav"):
    """One export operation as one zip: <project>_YYMMDD_HHMM.zip in the project's exports folder, written as a
    .part beside its name and moved over only once it is whole. Every chapter carries its mix, its FCP XML, its
    voice stems and its transcription, named <chapter>_mix / <chapter>_timeline / <chapter>_speakerN /
    <chapter>_transcription.txt and the audio encoded to the project's audio quality; a single chapter sits at the
    zip's root, several chapters each in their own <chapter> folder, with no chapters/ wrapper. A chapter without a
    take has nothing to export and is left out."""
    packed, skipped = [], []
    for chapter in chapters:
        if not load_chapter(project, chapter).get("base_take"):
            skipped.append(chapter)
            continue
        entries, duration = chapter_export_entries(job, project, chapter, parts, fps, audio_format)
        packed.append((chapter, entries, duration))
    if not packed:
        raise RuntimeError("none of the chapters has a timeline to export yet")
    zip_name = free_export_name(project)
    zip_path = os.path.join(project_dir(project), "exports", zip_name)
    os.makedirs(os.path.dirname(zip_path), exist_ok=True)
    job["stage"] = "Zipping the export"
    part = f"{zip_path}.part"
    try:
        with zipfile.ZipFile(part, "w", zipfile.ZIP_DEFLATED) as archive:
            single = len(packed) == 1
            for chapter, entries, _ in packed:
                folder = "" if single else f"{chapter}/"
                for name, blob in entries:
                    archive.writestr(folder + name, blob)
        os.replace(part, zip_path)
    finally:
        if os.path.exists(part):
            try:
                os.remove(part)
            except OSError:
                pass
    return {"name": zip_name, "path": zip_path, "size": os.path.getsize(zip_path),
            "duration": round(packed[0][2], 3) if len(packed) == 1 else None,
            "files": [name for _, entries, _ in packed for name, _ in entries],
            "chapters": [chapter for chapter, _, _ in packed], "skipped": skipped}




def backups_dir():
    """output/drama3_project/backups — every project backup, <project>_NNN.bak, lives here."""
    os.makedirs(BACKUPS_DIR, exist_ok=True)
    return BACKUPS_DIR


def create_backup(project):
    """The whole project as one compact zip: project.json, the chapters and the voices — exports can be rebuilt
    from the chapters, so they stay out and the backup stays small. Named <project>_NNN.bak with the next free
    number, so a project can keep as many backups as it needs."""
    root = project_dir(project)
    if not os.path.isfile(os.path.join(root, "project.json")):
        raise FileNotFoundError(f"Drama 3 App: the project {project} does not exist")
    folder = backups_dir()
    highest = 0
    for name in os.listdir(folder):
        if name.startswith(f"{project}_") and name.endswith(".bak"):
            tail = name[len(project) + 1:-4]
            if tail.isdigit():
                highest = max(highest, int(tail))
    backup = f"{project}_{highest + 1:03d}.bak"
    path = os.path.join(folder, backup)
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("backup.json", json.dumps({"project": project,
                                                    "created": datetime.now().isoformat(timespec="seconds")},
                                                   ensure_ascii=False))
        for dirpath, dirs, files in os.walk(root):
            if os.path.abspath(dirpath) == os.path.abspath(root) and "exports" in dirs:
                dirs.remove("exports")   # regenerable from the chapters; leaving them out keeps the backup compact
            for name in sorted(files):
                full = os.path.join(dirpath, name)
                archive.write(full, os.path.relpath(full, root).replace(os.sep, "/"))
    return {"name": backup, "size": os.path.getsize(path)}


def list_backups():
    """Every backup that exists, newest first: its name, the project it belongs to, its size and its date."""
    if not os.path.isdir(BACKUPS_DIR):
        return []
    entries = []
    for name in os.listdir(BACKUPS_DIR):
        path = os.path.join(BACKUPS_DIR, name)
        if not name.endswith(".bak") or not os.path.isfile(path):
            continue
        project = ""
        try:
            with zipfile.ZipFile(path) as archive:
                project = (json.loads(archive.read("backup.json")) or {}).get("project") or ""
        except (zipfile.BadZipFile, KeyError, ValueError, OSError):
            project = ""
        if not project:
            stem = name[:-4]
            project = stem.rsplit("_", 1)[0] if "_" in stem else stem
        stat = os.stat(path)
        entries.append({"name": name, "project": project, "size": stat.st_size,
                        "created": datetime.fromtimestamp(stat.st_mtime).isoformat(timespec="seconds")})
    entries.sort(key=lambda entry: entry["created"], reverse=True)
    return entries


def restore_backup(backup):
    """A backup back where it came from: the zip is checked whole and unpacked beside the project first, and only
    then replaces the project folder, so a truncated or broken backup can never leave the project emptied. The
    backup file itself stays untouched."""
    name = str(backup or "").strip()
    if not name.endswith(".bak") or len(name) > 100 or "/" in name or "\\" in name or ":" in name or ".." in name:
        raise ValueError("Drama 3 App: that backup name is not usable")
    path = os.path.join(BACKUPS_DIR, name)
    if not os.path.isfile(path):
        raise FileNotFoundError(f"Drama 3 App: the backup {name} does not exist")
    with zipfile.ZipFile(path) as archive:
        names = archive.namelist()
        project = ""
        if "backup.json" in names:
            try:
                project = (json.loads(archive.read("backup.json")) or {}).get("project") or ""
            except ValueError:
                project = ""
        if not project:
            stem = name[:-4]
            project = stem.rsplit("_", 1)[0] if "_" in stem else stem
        project = safe_name(project, "project name")
        root = project_dir(project)
        real_root = os.path.realpath(root)
        for entry in names:
            target = os.path.realpath(os.path.join(root, entry))
            if target != real_root and not target.startswith(real_root + os.sep):
                raise ValueError("Drama 3 App: the backup holds a path outside the project folder")
        # nothing of the project is touched before the whole zip unpacks beside it: a damaged archive stops here,
        # with the project exactly as it was
        if archive.testzip() is not None:
            raise ValueError("Drama 3 App: the backup file is damaged — the project is untouched")
        staging = f"{root}.restoring-{os.urandom(4).hex()}"
        os.makedirs(staging)
        try:
            archive.extractall(staging)
            if os.path.isdir(root):
                old = f"{root}.replaced-{os.urandom(4).hex()}"
                os.rename(root, old)
                try:
                    os.rename(staging, root)
                except OSError:
                    os.rename(old, root)  # the swap failed: the project goes back exactly as it was
                    raise
                shutil.rmtree(old, ignore_errors=True)
            else:
                os.rename(staging, root)
        finally:
            if os.path.isdir(staging):
                shutil.rmtree(staging, ignore_errors=True)
    for sub in ("chapters", "voices", "exports"):
        os.makedirs(os.path.join(root, sub), exist_ok=True)
    return {"project": project, "name": name}


# ----------------------------------------------------------------------------------------------------------------------------------
# the routes


def register_routes():
    if getattr(PromptServer, "instance", None) is None:
        return

    # ---- the page and its files

    async def drama3_page(request):
        index = os.path.join(APP_WEB, "index.html")
        if not os.path.isfile(index):
            return job_error("the app's page is missing", 500)
        # FileResponse infers text/html from the .html extension; the page declares its own UTF-8 charset
        return web.FileResponse(index)

    async def drama3_static(request):
        tail = request.match_info["tail"] or "index.html"
        root = os.path.realpath(APP_WEB)
        path = os.path.realpath(os.path.join(root, tail))
        if not path.startswith(root + os.sep) or not os.path.isfile(path):
            return job_error("not found", 404)
        return web.FileResponse(path)

    async def drama3_core(request):
        """The pack's web folder: the app's editor is the node's editor (web/editor_core.js)."""
        tail = request.match_info["tail"]
        root = os.path.realpath(os.path.join(PKG_DIR, "web"))
        path = os.path.realpath(os.path.join(root, tail))
        if not path.startswith(root + os.sep) or not os.path.isfile(path):
            return job_error("not found", 404)
        return web.FileResponse(path)

    routes = PromptServer.instance.routes
    # RouteTableDef.get/route return a decorator; the handler is not a positional argument
    routes.route("GET", "/drama3")(drama3_page)
    routes.route("GET", "/drama3/")(drama3_page)
    routes.route("GET", "/drama3/static/{tail:.*}")(drama3_static)
    routes.route("GET", "/drama3/core/{tail:.*}")(drama3_core)

    # ---- options, projects, chapters

    @routes.get("/drama3/app/options")
    async def app_options(request):
        return web.json_response(model_options())

    @routes.get("/drama3/app/projects")
    async def app_projects(request):
        names = []
        if os.path.isdir(PROJECT_ROOT):
            names = sorted(entry for entry in os.listdir(PROJECT_ROOT)
                           if os.path.isfile(os.path.join(PROJECT_ROOT, entry, "project.json")))
        return web.json_response(names)

    @routes.post("/drama3/app/project/create")
    async def app_project_create(request):
        body = await request.json()
        try:
            name = safe_name(body.get("name"), "project name")
            root = project_dir(name)
            if os.path.exists(os.path.join(root, "project.json")):
                return job_error(f"the project {name} already exists", 409)
            os.makedirs(root, exist_ok=True)
            for sub in ("chapters", "voices", "exports"):
                os.makedirs(os.path.join(root, sub), exist_ok=True)
            settings = {**default_settings(), **(body.get("settings") or {})}
            write_json(os.path.join(root, "project.json"),
                       {"name": name, "created": datetime.now().isoformat(timespec="seconds"),
                        "settings": settings, "chapters": [], "current": None})
            folder = create_chapter(name, "chapter1")
            return web.json_response({"project": name, "chapter": folder, "state": project_full(name)})
        except ValueError as err:
            return job_error(str(err))

    def project_full(name):
        migrate_project(name)
        data = load_project(name)
        chapters = []
        for chapter in data["chapters"]:
            try:
                chapters.append(chapter_state(name, chapter))
            except FileNotFoundError:
                continue
        return {"project": name, "data": data, "chapters": chapters,
                "current": data.get("current") or (chapters[0]["id"] if chapters else None)}

    @routes.post("/drama3/app/project/open")
    async def app_project_open(request):
        body = await request.json()
        try:
            name = safe_name(body.get("name"), "project name")
            return web.json_response(project_full(name))
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)

    @routes.post("/drama3/app/project/save")
    async def app_project_save(request):
        body = await request.json()
        try:
            name = safe_name(body.get("project"), "project name")
            data = load_project(name)
            if isinstance(body.get("settings"), dict):
                data["settings"] = {**data["settings"], **body["settings"]}
            if body.get("current"):
                data["current"] = body["current"]
            write_json(os.path.join(project_dir(name), "project.json"), data)
            return web.json_response({"ok": True})
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)

    @routes.post("/drama3/app/chapter/create")
    async def app_chapter_create(request):
        body = await request.json()
        try:
            project = safe_name(body.get("project"), "project name")
            load_project(project)
            folder = create_chapter(project, body.get("name") or "chapter")
            return web.json_response({"chapter": folder, "state": chapter_state(project, folder)})
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)

    @routes.post("/drama3/app/chapter/open")
    async def app_chapter_open(request):
        body = await request.json()
        try:
            project = safe_name(body.get("project"), "project name")
            chapter = safe_name(body.get("chapter"), "chapter name")
            state = chapter_state(project, chapter)
            return web.json_response({"project": project, "state": state, "models": models_status()})
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)

    @routes.post("/drama3/app/chapter/save")
    async def app_chapter_save(request):
        body = await request.json()
        try:
            project = safe_name(body.get("project"), "project name")
            chapter = safe_name(body.get("chapter"), "chapter name")
            patch = {key: value for key, value in body.items() if key not in ("project", "chapter")}
            data = save_chapter_patch(project, chapter, patch)
            return web.json_response({"ok": True, "edits": data.get("edits", {})})
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)

    @routes.post("/drama3/app/chapter/rename")
    async def app_chapter_rename(request):
        """The chapter's name behind its order number: the folder becomes NN_NewName, the number stays."""
        body = await request.json()
        try:
            project = safe_name(body.get("project"), "project name")
            chapter = safe_name(body.get("chapter"), "chapter name")
            title = safe_name(body.get("name"), "chapter name")
            data = load_project(project)
            if chapter not in data["chapters"]:
                return job_error(f"the chapter {chapter} is not in the project", 404)
            number = chapter_number(chapter) or data["chapters"].index(chapter) + 1
            folder = f"{number:02d}_{title}"
            if folder == chapter:
                return web.json_response({"chapter": folder})
            root = os.path.join(project_dir(project), "chapters")
            if os.path.exists(os.path.join(root, folder)):
                return job_error(f"the chapter {folder} already exists", 409)
            os.rename(os.path.join(root, chapter), os.path.join(root, folder))
            chapter_data = load_chapter(project, folder)
            chapter_data["name"] = title
            write_json(os.path.join(root, folder, "chapter.json"), chapter_data)
            data["chapters"] = [folder if entry == chapter else entry for entry in data["chapters"]]
            if data.get("current") == chapter:
                data["current"] = folder
            write_json(os.path.join(project_dir(project), "project.json"), data)
            return web.json_response({"chapter": folder})
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)

    @routes.post("/drama3/app/chapter/reorder")
    async def app_chapter_reorder(request):
        """The chapter list in its new order: every folder's order number is redone to match (NN_Title),
        so the numbers on disk always follow the list."""
        body = await request.json()
        try:
            project = safe_name(body.get("project"), "project name")
            order = [safe_name(name, "chapter name") for name in (body.get("order") or [])]
            return web.json_response({"chapters": renumber_chapters(project, order)})
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)

    @routes.post("/drama3/app/chapter/delete")
    async def app_chapter_delete(request):
        body = await request.json()
        try:
            project = safe_name(body.get("project"), "project name")
            chapter = safe_name(body.get("chapter"), "chapter name")
            data = load_project(project)
            if chapter not in data["chapters"]:
                return job_error(f"the chapter {chapter} is not in the project", 404)
            shutil.rmtree(chapter_dir(project, chapter))
            data["chapters"].remove(chapter)
            if data.get("current") == chapter:
                data["current"] = None
            write_json(os.path.join(project_dir(project), "project.json"), data)
            # the gap the delete leaves: the chapters behind it move up, their numbers with them
            renamed = renumber_chapters(project)
            remaining = load_project(project)
            return web.json_response({"ok": True, "chapters": renamed,
                                      "current": remaining.get("current") or (renamed[0] if renamed else None)})
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)

    @routes.post("/drama3/app/chapter/set_take")
    async def app_chapter_set_take(request):
        """Put an earlier take back as the chapter's timeline; the segment edits anchored to another take go with it."""
        body = await request.json()
        try:
            project = safe_name(body.get("project"), "project name")
            chapter = safe_name(body.get("chapter"), "chapter name")
            take = os.path.basename(body.get("take") or "")
            data = load_chapter(project, chapter)
            if not os.path.isfile(take_path(project, chapter, take)):
                return job_error(f"the take {take} is gone", 404)
            data["base_take"] = take
            edits = data.get("edits") or {}
            for key in ("replacements", "splits", "insertions"):
                edits[key] = []
            data["edits"] = edits
            write_json(os.path.join(chapter_dir(project, chapter), "chapter.json"), data)
            job_id, job = new_job()

            def work(_job):
                return render_chapter(project, chapter)
            run_job(job, work)
            return web.json_response({"job": job_id})
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)

    @routes.post("/drama3/app/chapter/delete_take")
    async def app_chapter_delete_take(request):
        """Remove a take for good. The current one may go too: the newest take left becomes the chapter's and its
        segment edits reset as they do on every take switch; with no takes left the chapter has no timeline."""
        body = await request.json()
        try:
            project = safe_name(body.get("project"), "project name")
            chapter = safe_name(body.get("chapter"), "chapter name")
            take = os.path.basename(body.get("take") or "")
            data = load_chapter(project, chapter)
            if take not in (data.get("takes") or []) or not os.path.isfile(take_path(project, chapter, take)):
                return job_error(f"the take {take} is gone", 404)
            os.remove(take_path(project, chapter, take))
            data["takes"] = [t for t in (data.get("takes") or []) if t != take]
            if data.get("base_take") == take:
                data["base_take"] = data["takes"][-1] if data["takes"] else None
                edits = data.get("edits") or {}
                for key in ("replacements", "splits", "insertions"):
                    edits[key] = []
                data["edits"] = edits
            write_json(os.path.join(chapter_dir(project, chapter), "chapter.json"), data)
            job_id, job = new_job()

            def work(_job):
                # the timeline follows the take that is current now; a chapter without takes has none to render
                return render_chapter(project, chapter) if data.get("base_take") else None
            run_job(job, work)
            return web.json_response({"job": job_id})
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)

    @routes.post("/drama3/app/chapter/merge_takes")
    async def app_chapter_merge_takes(request):
        """Several takes of one chapter into a single new take: their codes join in the order picked, the pause
        between blocks stays, and the merged take becomes the chapter's current one — the chapter's own edits go
        in with the take they were made on. delete_sources removes the takes that went into the merge."""
        body = await request.json()
        try:
            project = safe_name(body.get("project"), "project name")
            chapter = safe_name(body.get("chapter"), "chapter name")
            takes = [os.path.basename(t) for t in (body.get("takes") or [])]
            delete_sources = bool(body.get("delete_sources"))
        except ValueError as err:
            return job_error(str(err))
        try:
            data = load_chapter(project, chapter)
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)
        if len(takes) < 2:
            return job_error("pick at least two takes to merge")
        if len(set(takes)) != len(takes) or any(t not in (data.get("takes") or []) for t in takes):
            return job_error("the takes must be different takes of this chapter", 400)
        if MODELS["codec"] is None:
            return job_error("merging renders the new timeline — load the codec in Project first", 409)
        job_id, job = new_job()

        def work(_job):
            merged = None
            for take in takes:
                codes = load_take_codes(project, chapter, take)
                if take == data.get("base_take"):
                    # the chapter's segment edits belong to its current take: they go in as they are on the timeline
                    settings = {**DEFAULTS, **(data.get("edits") or {})}
                    codes, _, _ = splice_take(codes, settings.get("replacements") or [],
                                              settings.get("splits") or [], settings.get("insertions") or [])
                merged = codes if merged is None else merge_codes(merged, codes)
            _job["stage"] = "Joining the takes"
            name = save_take_codes(project, chapter, merged)
            fresh = load_chapter(project, chapter)   # fresh — save_take_codes rewrote nothing, but stay safe
            fresh["takes"] = sorted(set(fresh.get("takes", []) + [name]))
            fresh["base_take"] = name
            edits = fresh.get("edits") or {}
            for key in ("replacements", "splits", "insertions"):
                edits[key] = []
            fresh["edits"] = edits
            write_json(os.path.join(chapter_dir(project, chapter), "chapter.json"), fresh)
            _job["stage"] = "Rendering the merged timeline"
            render_chapter(project, chapter, job=_job)
            if delete_sources:
                _job["stage"] = "Removing the merged takes"
                for take in takes:
                    path = take_path(project, chapter, take)
                    if os.path.isfile(path):
                        os.remove(path)
                fresh = load_chapter(project, chapter)
                fresh["takes"] = [t for t in (fresh.get("takes") or []) if t not in takes]
                write_json(os.path.join(chapter_dir(project, chapter), "chapter.json"), fresh)
            return {"take": name, "state": chapter_state(project, chapter)}
        run_job(job, work)
        return web.json_response({"job": job_id})

    # ---- merging chapters and projects

    @routes.post("/drama3/app/merge_chapters")
    async def app_merge_chapters(request):
        """Several chapters into one: their base takes join, in the chosen order, into a new chapter's timeline —
        the pause between blocks stays, so each chapter still hears as itself. With delete_sources the merged chapter
        takes their place and the source chapters are removed; otherwise they stay untouched."""
        body = await request.json()
        try:
            project = safe_name(body.get("project"), "project name")
            name = safe_name(body.get("name"), "chapter name")
            chapters = [safe_name(c, "chapter name") for c in (body.get("chapters") or [])]
            delete_sources = bool(body.get("delete_sources"))
        except ValueError as err:
            return job_error(str(err))
        try:
            data = load_project(project)
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)
        if len(chapters) < 2:
            return job_error("pick at least two chapters to merge")
        if len(set(chapters)) != len(chapters) or any(c not in data["chapters"] for c in chapters):
            return job_error("the chapters must be different chapters of this project", 400)
        for chapter in chapters:
            if not load_chapter(project, chapter).get("base_take"):
                return job_error(f"the chapter {chapter_title(chapter)} has no generated take to merge", 409)
        if MODELS["codec"] is None:
            return job_error("merging renders the new timeline — load the codec in Project first", 409)
        job_id, job = new_job()

        def work(_job):
            scripts = []
            merged = None
            for chapter in chapters:
                chapter_data = load_chapter(project, chapter)
                scripts.append(chapter_data.get("script", ""))
                codes = load_take_codes(project, chapter, chapter_data["base_take"])
                # splice in this chapter's segment edits before joining, so the merge carries the user's work —
                # regenerated lines, splits and insertions — over the way rendering the chapter would
                edits = {**DEFAULTS, **(chapter_data.get("edits") or {})}
                codes, _, _ = splice_take(codes, edits.get("replacements") or [],
                                          edits.get("splits") or [], edits.get("insertions") or [])
                merged = codes if merged is None else merge_codes(merged, codes)
            _job["stage"] = "Joining the takes"
            folder = create_chapter(project, name)
            take = save_take_codes(project, folder, merged)
            chapter_data = load_chapter(project, folder)
            chapter_data["base_take"] = take
            chapter_data["script"] = "\n".join(s for s in scripts if s)
            write_json(os.path.join(chapter_dir(project, folder), "chapter.json"), chapter_data)
            _job["stage"] = "Rendering the merged timeline"
            render_chapter(project, folder)
            if delete_sources:
                # the merged chapter replaces its sources: the source chapters go, the merged one takes their place
                _job["stage"] = "Removing the merged chapters"
                proj = load_project(project)   # fresh — create_chapter rewrote project.json along the way
                for chapter in chapters:
                    path = chapter_dir(project, chapter)
                    if os.path.isdir(path):
                        shutil.rmtree(path)
                    if chapter in proj["chapters"]:
                        proj["chapters"].remove(chapter)
                if not proj.get("current") or proj.get("current") in chapters:
                    proj["current"] = folder
                write_json(os.path.join(project_dir(project), "project.json"), proj)
            return {"chapter": folder, "state": chapter_state(project, folder)}
        run_job(job, work)
        return web.json_response({"job": job_id})

    @routes.post("/drama3/app/chapter_to_project")
    async def app_chapter_to_project(request):
        """One chapter becomes a project of its own: the chapter and the project voices its speakers use are copied
        into a new project. The source project keeps its chapter — nothing is removed."""
        body = await request.json()
        try:
            project = safe_name(body.get("project"), "project name")
            chapter = safe_name(body.get("chapter"), "chapter name")
            new_project = safe_name(body.get("new_project"), "project name")
        except ValueError as err:
            return job_error(str(err))
        try:
            load_project(project)
            chapter_state(project, chapter)
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)
        new_root = project_dir(new_project)
        if os.path.exists(os.path.join(new_root, "project.json")):
            return job_error(f"the project {new_project} already exists", 409)
        os.makedirs(new_root, exist_ok=True)
        for sub in ("chapters", "voices", "exports"):
            os.makedirs(os.path.join(new_root, sub), exist_ok=True)
        write_json(os.path.join(new_root, "project.json"),
                   {"name": new_project, "created": datetime.now().isoformat(timespec="seconds"),
                    "settings": default_settings(), "chapters": [], "current": None})
        title = chapter_title(chapter)
        folder = f"01_{title}"
        shutil.copytree(chapter_dir(project, chapter), os.path.join(new_root, "chapters", folder))
        chapter_data = load_chapter(new_project, folder)
        chapter_data["name"] = title
        write_json(os.path.join(new_root, "chapters", folder, "chapter.json"), chapter_data)
        # the voices the chapter's speakers use come along, under the name they already have
        src_voices, dst_voices = voices_dir(project), os.path.join(new_root, "voices")
        for info in (load_chapter(project, chapter).get("speakers") or {}).values():
            voice = os.path.basename((info or {}).get("voice") or "")
            src = os.path.join(src_voices, voice)
            if voice and os.path.isfile(src):
                shutil.copyfile(src, os.path.join(dst_voices, voice))
        proj_data = load_project(new_project)
        proj_data["chapters"] = [folder]
        proj_data["current"] = folder
        write_json(os.path.join(new_root, "project.json"), proj_data)
        return web.json_response({"project": new_project, "state": project_full(new_project)})

    @routes.post("/drama3/app/merge_projects")
    async def app_merge_projects(request):
        """Other projects merged into this one: their chapters come across as they are, each titled with the project
        it came from so two projects never collide, and their voices come along under their own names. With
        delete_sources the other projects' folders are removed once their chapters came across."""
        body = await request.json()
        try:
            target = safe_name(body.get("project"), "project name")
            sources = [safe_name(s, "project name") for s in (body.get("sources") or [])]
            delete_sources = bool(body.get("delete_sources"))
        except ValueError as err:
            return job_error(str(err))
        try:
            target_data = load_project(target)
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)
        sources = [s for s in sources if s != target]
        if not sources:
            return job_error("pick at least one project to merge in")
        added = []
        for source in sources:
            try:
                src_data = load_project(source)
            except (ValueError, FileNotFoundError):
                return job_error(f"the project {source} does not exist", 404)
            for chapter in src_data["chapters"]:
                # the source's chapter folder through the checked path: a name that would leave the source's
                # chapters folder is skipped, never followed
                try:
                    src_chapter = chapter_dir(source, chapter)
                except (ValueError, FileNotFoundError):
                    continue
                title = f"{chapter_title(chapter)}_{source}"
                number = len(target_data["chapters"]) + 1
                folder = f"{number:02d}_{title}"
                while os.path.exists(os.path.join(project_dir(target), "chapters", folder)):
                    number += 1
                    folder = f"{number:02d}_{title}"
                shutil.copytree(src_chapter,
                                os.path.join(project_dir(target), "chapters", folder))
                chapter_data = load_chapter(target, folder)
                chapter_data["name"] = title
                write_json(os.path.join(project_dir(target), "chapters", folder, "chapter.json"), chapter_data)
                target_data["chapters"].append(folder)
                added.append(folder)
            src_voices, dst_voices = voices_dir(source), voices_dir(target)
            for entry in os.listdir(src_voices):
                if entry.endswith(".safetensors") and not os.path.exists(os.path.join(dst_voices, entry)):
                    shutil.copyfile(os.path.join(src_voices, entry), os.path.join(dst_voices, entry))
        write_json(os.path.join(project_dir(target), "project.json"), target_data)
        removed = []
        if delete_sources:
            # the chapters and the voices came across: the other projects' folders go, as the user asked
            for source in sources:
                path = project_dir(source)
                if os.path.isdir(path):
                    shutil.rmtree(path)
                removed.append(source)
        return web.json_response({"project": target, "chapters": added, "removed": removed,
                                  "state": project_full(target)})

    # ---- models

    @routes.get("/drama3/app/status")
    async def app_status(request):
        return web.json_response(models_status())

    @routes.post("/drama3/app/load_models")
    async def app_load_models(request):
        body = await request.json()
        try:
            project = safe_name(body.get("project"), "project name")
            data = load_project(project)
            settings = {**default_settings(), **data["settings"], **(body.get("settings") or {})}
            for key, folder in (("model", "diffusion_models"), ("codec", "vae"), ("asr", "asr"), ("aligner", "asr")):
                name = settings.get(key)
                if name and not folder_paths.get_filename_list(folder):
                    return job_error(f"no files in the {folder} folder", 409)
            data["settings"] = settings
            write_json(os.path.join(project_dir(project), "project.json"), data)
            MODELS["settings"] = settings
            job_id, job = new_job()
            run_job(job, lambda _job: load_models_for(settings, _job))
            return web.json_response({"job": job_id})
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)

    @routes.post("/drama3/app/unload_models")
    async def app_unload_models(request):
        """Unload every model the app holds and free the GPU and the cache, so the VRAM goes back to whatever else
        runs on it — the other half of the header's load/unload button. It waits for a running job (the GPU lock),
        so it never pulls the models out from under a generation."""
        job_id, job = new_job()
        run_job(job, lambda _job: unload_models_for(_job))
        return web.json_response({"job": job_id})

    # ---- voices

    @routes.get("/drama3/app/voices")
    async def app_voices(request):
        try:
            project = safe_name(request.query.get("project") or "", "project name")
            sweep_drafts(project)
            return web.json_response({"project": project_voice_list(project),
                                      "global": nodes.voice_files("")})
        except ValueError as err:
            return job_error(str(err))

    @routes.post("/drama3/app/voice_commit")
    async def app_voice_commit(request):
        """Save the draft take under the name the user gives it: the voice the preview showed becomes the
        project's voice."""
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            draft = os.path.basename(body.get("draft") or "")
            name = voice_name_or_error(body.get("name"))
        except ValueError as err:
            return job_error(str(err))
        folder = voices_dir(project)
        if not draft.startswith("_draft") or not os.path.isfile(os.path.join(folder, draft)):
            return job_error("the draft voice is gone — generate the preview again", 404)
        if os.path.exists(os.path.join(folder, f"{name}.safetensors")):
            return job_error(f"a voice named {name} is already in the project", 409)
        os.replace(os.path.join(folder, draft), os.path.join(folder, f"{name}.safetensors"))
        return web.json_response({"voice": f"{name}.safetensors"})

    @routes.post("/drama3/app/voice_discard")
    async def app_voice_discard(request):
        """Drop the draft take the user listened to and did not keep."""
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            draft = os.path.basename(body.get("draft") or "")
        except ValueError as err:
            return job_error(str(err))
        path = os.path.join(voices_dir(project), draft)
        if draft.startswith("_draft") and os.path.isfile(path):
            os.remove(path)
        return web.json_response({"ok": True})

    @routes.post("/drama3/app/voice_import")
    async def app_voice_import(request):
        """A voice file the user already has somewhere on disk: checked that it is a Drama 3 voice, then copied
        into the project's voices under the name the user gives it."""
        try:
            project = safe_name(request.query.get("project") or "", "project name")
            name = voice_name_or_error(request.query.get("name") or "")
        except ValueError as err:
            return job_error(str(err))
        tmp = os.path.join(folder_paths.get_temp_directory(), f"drama3_app_import_{os.urandom(4).hex()}.safetensors")
        with open(tmp, "wb") as file:
            file.write(await request.read())
        try:
            voice_fingerprint(tmp)
        except Exception as err:
            os.remove(tmp)
            return job_error(f"the file is not a Drama 3 voice: {err}", 400)
        folder = voices_dir(project)
        if os.path.exists(os.path.join(folder, f"{name}.safetensors")):
            os.remove(tmp)
            return job_error(f"a voice named {name} is already in the project", 409)
        os.replace(tmp, os.path.join(folder, f"{name}.safetensors"))
        return web.json_response({"voice": f"{name}.safetensors"})

    @routes.post("/drama3/app/voice_info")
    async def app_voice_info(request):
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            name = os.path.basename(body.get("name") or "")
            voice = resolve_app_voice(project, name)
            return web.json_response({"transcript": voice.get("transcript", ""),
                                      "has_track": bool(voice.get("audio"))})
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)

    @routes.post("/drama3/app/voice_preview")
    async def app_voice_preview(request):
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            name = body.get("name") or ""
            voice = resolve_app_voice(project, name)
        except (ValueError, FileNotFoundError):
            return job_error("unknown voice", 404)
        track = voice.get("audio")
        if not track:
            return job_error("this voice carries no built-in audio track", 409)
        return web.Response(body=wav_bytes(track["waveform"], track["sample_rate"]), content_type="audio/wav")

    @routes.post("/drama3/app/voice_upload")
    async def app_voice_upload(request):
        """A voice file the user drops or picks: stored in the project's voices once it proves to be one; an
        identical voice already there is reused."""
        try:
            project = safe_name(request.query.get("project") or "", "project name")
        except ValueError as err:
            return job_error(str(err))
        name = os.path.basename(request.query.get("name") or "")
        if not name.endswith(".safetensors"):
            return job_error("only .safetensors voice files", 400)
        tmp = os.path.join(folder_paths.get_temp_directory(), f"drama3_app_upload_{os.urandom(4).hex()}.safetensors")
        with open(tmp, "wb") as file:
            file.write(await request.read())
        try:
            fingerprint = voice_fingerprint(tmp)
        except Exception as err:
            os.remove(tmp)
            return job_error(f"{name} is not a Drama 3 voice: {err}", 400)
        folder = voices_dir(project)
        for entry in os.listdir(folder):
            if not entry.endswith(".safetensors"):
                continue
            try:
                same = voice_fingerprint(os.path.join(folder, entry)) == fingerprint
            except Exception:
                same = False
            if same:
                os.remove(tmp)
                return web.json_response({"name": entry, "reused": True})
        counter = next_counter(folder, "voice_")
        saved = os.path.join(folder, f"voice_{counter:05}_.safetensors")
        os.replace(tmp, saved)
        return web.json_response({"name": os.path.basename(saved)})

    @routes.post("/drama3/app/voice_delete")
    async def app_voice_delete(request):
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            name = os.path.basename(body.get("name") or "")
            path = os.path.join(voices_dir(project), name)
            if not os.path.isfile(path):
                return job_error("no such voice in the project", 404)
            os.remove(path)
            return web.json_response({"ok": True})
        except ValueError as err:
            return job_error(str(err))

    @routes.post("/drama3/app/voice_rename")
    async def app_voice_rename(request):
        """The voice under a new name: the file is renamed and every chapter that speaks in it follows, so the
        speaker keeps its voice across the rename."""
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            name = os.path.basename(body.get("name") or "")
            new_name = voice_name_or_error(body.get("new_name"))
            folder = voices_dir(project)
            old_path = os.path.join(folder, name)
            if not os.path.isfile(old_path):
                return job_error("no such voice in the project", 404)
            new_path = os.path.join(folder, f"{new_name}.safetensors")
            if os.path.exists(new_path):
                return job_error(f"a voice named {new_name} is already in the project", 409)
            os.replace(old_path, new_path)
            # the chapters that speak in it follow the new name
            data = load_project(project)
            for chapter in data["chapters"]:
                try:
                    chapter_data = load_chapter(project, chapter)
                except FileNotFoundError:
                    continue
                speakers = chapter_data.get("speakers") or {}
                changed = False
                for info in speakers.values():
                    if isinstance(info, dict) and info.get("voice") == name:
                        info["voice"] = os.path.basename(new_path)
                        changed = True
                if changed:
                    write_json(os.path.join(chapter_dir(project, chapter), "chapter.json"), chapter_data)
            return web.json_response({"voice": os.path.basename(new_path)})
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)

    @routes.post("/drama3/app/upload_audio")
    async def app_upload_audio(request):
        """A clip to clone: stored in the temp folder, not in the project — the clip is only needed for the
        moment of making a voice, and the user's original file stays untouched. The folder is a workbench:
        once the new clip is in, the ones before it have served their turn and go."""
        try:
            project = safe_name(request.query.get("project") or "", "project name")
        except ValueError as err:
            return job_error(str(err))
        name = os.path.basename(request.query.get("name") or "clip")
        name = re.sub(r"[^\w.\- ]", "_", name)
        folder = upload_dir(project)
        path = os.path.join(folder, name)
        counter = 1
        stem, ext = os.path.splitext(path)
        while os.path.exists(path):
            path = f"{stem}_{counter}{ext}"
            counter += 1
        with open(path, "wb") as file:
            file.write(await request.read())
        try:
            waveform, rate = load_audio_file(path)
        except Exception as err:
            os.remove(path)
            return job_error(f"the file is not audio: {err}", 400)
        keep = os.path.basename(path)
        for entry in os.listdir(folder):
            if entry != keep:
                os.remove(os.path.join(folder, entry))
        return web.json_response({"name": keep, "duration": round(waveform.shape[-1] / rate, 2)})

    @routes.get("/drama3/app/upload_audio_file")
    async def app_upload_audio_file(request):
        """Stream an uploaded clip that is waiting in the temp folder, so the user can hear it before
        cloning it."""
        try:
            project = safe_name(request.query.get("project") or "", "project name")
            name = os.path.basename(request.query.get("name") or "")
        except ValueError as err:
            return job_error(str(err))
        path = os.path.join(upload_dir(project), name)
        if not os.path.isfile(path):
            return job_error("the uploaded clip is gone", 404)
        return web.FileResponse(path)

    @routes.post("/drama3/app/transcribe")
    async def app_transcribe(request):
        """Qwen3-ASR over an uploaded clip, for the transcript a cloned voice needs."""
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            name = os.path.basename(body.get("file") or "")
            path = os.path.join(upload_dir(project), name)
            if not os.path.isfile(path):
                return job_error("the uploaded clip is gone", 404)
        except ValueError as err:
            return job_error(str(err))
        asr = MODELS["asr"]
        if asr is None:
            return job_error("transcribing needs Qwen3-ASR — load it in Project", 409)
        language = body.get("language") or "auto"
        context = body.get("context") or ""
        job_id, job = new_job()

        def work(_job):
            waveform, rate = load_audio_file(path)
            _job["stage"] = "Transcribing the clip"
            text, found = transcribe(asr, waveform[None] if waveform.ndim == 1 else waveform, rate,
                                     None if language == "auto" else language, context)
            return {"text": text, "language": found}
        run_job(job, work)
        return web.json_response({"job": job_id})

    @routes.post("/drama3/app/clone_voice")
    async def app_clone_voice(request):
        """A voice from a clip and its exact transcript: the clip trimmed and normalised as Encode Voice does,
        encoded, and — when a model is loaded and asked for — a sample take the model generates in it."""
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            name = os.path.basename(body.get("file") or "")
            transcript = (body.get("transcript") or "").strip()
            voice_name = voice_name_or_error(body.get("name"))
            def trim_of(value):
                if value is None or value == "":
                    return None
                try:
                    return max(0.0, float(value))
                except (TypeError, ValueError):
                    raise ValueError("the trim time is not a number")
            trim_start = trim_of(body.get("trim_start"))
            trim_end = trim_of(body.get("trim_end"))
            path = os.path.join(upload_dir(project), name)
            if not os.path.isfile(path):
                return job_error("the uploaded clip is gone", 404)
        except ValueError as err:
            return job_error(str(err))
        if not transcript:
            return job_error("the transcript is empty: a cloned voice needs the exact words of its clip", 400)
        codec = MODELS["codec"]
        if codec is None:
            return job_error("encoding a voice needs the codec — load the models in Project", 409)
        # the voice's track is a take the model generates speaking the transcript, baked into the
        # safetensors so the user hears how the voice was generated — not the input clip; with no model
        # loaded it falls back to the codec's reconstruction of the clip
        model = MODELS["model"]
        job_id, job = new_job()

        def work(_job):
            try:
                waveform, rate = load_audio_file(path)
                if trim_start is not None or trim_end is not None:
                    # the user marked a segment: clone that slice of the clip as it is
                    start = 0 if trim_start is None else min(waveform.shape[-1], int(trim_start * rate))
                    end = waveform.shape[-1] if trim_end is None else min(waveform.shape[-1], int(trim_end * rate))
                    if end <= start:
                        raise ValueError("the trim segment is empty — its end must come after its start")
                    trimmed = waveform[:, start:end]
                else:
                    trimmed = cut_at_pause(trim_edges(waveform), rate, 20.0)
                clip = {"waveform": trimmed.unsqueeze(0), "sample_rate": rate}
                _job["stage"] = "Encoding the voice"
                voice = Drama3EncodeVoice.execute(codec, clip, transcript, model, 0)[0]
                _job["stage"] = "Saving the voice"
                saved_name = save_named_voice(project, voice, voice_name)
                preview = None
                if track := voice.get("audio"):
                    preview_folder = os.path.join(project_dir(project), "audio")
                    os.makedirs(preview_folder, exist_ok=True)
                    preview_name = f"voice_{os.urandom(3).hex()}.wav"
                    save_wav(os.path.join(preview_folder, preview_name), track["waveform"], track["sample_rate"])
                    preview = view_part(os.path.join(preview_folder, preview_name))
                return {"voice": saved_name, "transcript": transcript, "preview": preview}
            finally:
                # the voice is saved; the clip has no further use and its temp copy goes
                try:
                    os.remove(path)
                except OSError:
                    pass
        run_job(job, work)
        return web.json_response({"job": job_id})

    @routes.post("/drama3/app/design_voice")
    async def app_design_voice(request):
        """A voice from a designed prompt: the take Generate Voice makes, kept as the project's draft until the
        user has listened to it and saved it under a name (voice_commit) or let it go (voice_discard)."""
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
        except ValueError as err:
            return job_error(str(err))
        model, codec = MODELS["model"], MODELS["codec"]
        if model is None or codec is None:
            return job_error("designing a voice needs the model and the codec — load the models in Project", 409)
        params = {key: body.get(key) for key in ("gender", "language", "emotion", "intensity", "character",
                                                 "timbre", "pace", "style", "speech")}
        job_id, job = new_job()

        def work(_job):
            prompt = build_design_prompt(0, params.get("gender") or "male",
                                         params.get("language") or "English", params.get("emotion") or "calm",
                                         params.get("intensity") or "moderately", params.get("character") or "calm",
                                         params.get("timbre") or "normal", params.get("pace") or "normal",
                                         params.get("style") or "", params.get("speech") or "")
            _job["stage"] = "Generating the voice's take"
            seed = body.get("seed")
            seed = seed if isinstance(seed, int) and 0 <= seed <= 0xFFFFFFFFFFFFFFFF else random.randrange(1, 1 << 31)
            result = Drama3GenerateVoice.execute(model, codec, prompt, {}, seed, 1.0, 0.9, 0, 0)
            voice = result[1]
            if not voice["codes"].shape[-1]:
                raise RuntimeError("the take came out silent; another seed, or a style that asks for speech, may help")
            # the transcript carries no speaker tag, so the voice can speak for any speaker it is assigned to
            voice["transcript"] = SPEAKER_TAG.sub("", voice.get("transcript", ""), count=1).strip()
            _job["stage"] = "Saving the draft voice"
            draft = new_draft_name(project)
            write_voice_file(voices_dir(project), voice, draft)
            preview = None
            if track := voice.get("audio"):
                preview_folder = os.path.join(project_dir(project), "audio")
                os.makedirs(preview_folder, exist_ok=True)
                preview_name = f"voice_{os.urandom(3).hex()}.wav"
                save_wav(os.path.join(preview_folder, preview_name), track["waveform"], track["sample_rate"])
                preview = view_part(os.path.join(preview_folder, preview_name))
            return {"draft": draft, "prompt": prompt, "seed": seed, "preview": preview}
        run_job(job, work)
        return web.json_response({"job": job_id})

    @routes.post("/drama3/app/design_preview")
    async def app_design_preview(request):
        """The prompt the designer's widgets assemble, without generating anything."""
        body = await request.json()
        try:
            prompt = build_design_prompt(0, body.get("gender") or "male",
                                         body.get("language") or "English", body.get("emotion") or "calm",
                                         body.get("intensity") or "moderately", body.get("character") or "calm",
                                         body.get("timbre") or "normal", body.get("pace") or "normal",
                                         body.get("style") or "", body.get("speech") or "")
            return web.json_response({"prompt": prompt})
        except (ValueError, KeyError) as err:
            return job_error(str(err))

    # ---- generation and the timeline

    @routes.post("/drama3/app/generate")
    async def app_generate(request):
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            chapter = safe_name(body.get("chapter") or "", "chapter name")
            text = (body.get("text") or "").strip()
            if not text:
                return job_error("the script is empty")
            load_chapter(project, chapter)
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)
        settings = {**DEFAULT_GENERATE, **(body.get("settings") or {})}
        continue_from = body.get("continue_from") or None
        save_voices = bool(body.get("save_generated_voices"))
        job_id, job = new_job()

        def work(_job):
            # speakers without a voice get one created from their first line, when the user asked to save them
            ensure_speaker_voices(_job, project, chapter, text, save_voices)
            return run_generation(_job, project, chapter, text, continue_from, settings)
        run_job(job, work)
        return web.json_response({"job": job_id})

    @routes.post("/drama3/app/render")
    async def app_render(request):
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            chapter = safe_name(body.get("chapter") or "", "chapter name")
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)
        edits = body.get("edits")
        job_id, job = new_job()

        def work(_job):
            return render_chapter(project, chapter, edits, _job)
        run_job(job, work)
        return web.json_response({"job": job_id})

    @routes.post("/drama3/app/bake")
    async def app_bake(request):
        """Bake the chapter's segment edits into one take — the edited timeline saved as if the model had generated
        it in a single run; the edits are cleared, having gone into the baked codes."""
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            chapter = safe_name(body.get("chapter") or "", "chapter name")
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)
        job_id, job = new_job()

        def work(_job):
            return bake_chapter(_job, project, chapter)
        run_job(job, work)
        return web.json_response({"job": job_id})

    @routes.post("/drama3/app/plan")
    async def app_plan(request):
        """The edit list the editor previews: the analysis and the current settings and edits."""
        body = await request.json()
        try:
            return web.json_response(plan(body["analysis"], {**DEFAULTS, **(body.get("edits") or {})}))
        except Exception as err:
            return job_error(str(err))

    @routes.post("/drama3/app/regenerate")
    async def app_regenerate(request):
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            chapter = safe_name(body.get("chapter") or "", "chapter name")
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)
        job_id, job = new_job()

        def work(_job):
            return run_regeneration(_job, project, chapter, body.get("line"), (body.get("text") or "").strip(),
                                    body.get("seed"), bool(body.get("hear_before")), body.get("ref_voice"))
        try:
            run_job(job, work)
        except Exception as err:
            return job_error(str(err))
        return web.json_response({"job": job_id})

    @routes.post("/drama3/app/regenerate_speaker")
    async def app_regenerate_speaker(request):
        """One speaker's whole track over again: every line that speaker speaks is regenerated in the voice's
        reference and goes in as replacements — a batch of the per-line regenerations. The timeline's structure and
        the other voices stay as they are."""
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            chapter = safe_name(body.get("chapter") or "", "chapter name")
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)
        try:
            speaker = int(body.get("speaker"))
        except (TypeError, ValueError):
            return job_error("pick the speaker whose track to regenerate")
        job_id, job = new_job()

        def work(_job):
            return run_speaker_regeneration(_job, project, chapter, speaker,
                                            body.get("ref_voice"), body.get("seed"), bool(body.get("hear_before")))
        run_job(job, work)
        return web.json_response({"job": job_id})

    @routes.post("/drama3/app/insert")
    async def app_insert(request):
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            chapter = safe_name(body.get("chapter") or "", "chapter name")
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)
        job_id, job = new_job()

        def work(_job):
            return run_insertion(_job, project, chapter, body.get("speaker"), (body.get("text") or "").strip(),
                                 body.get("seed"), body.get("at"), bool(body.get("hear_before")),
                                 body.get("ref_voice"))
        run_job(job, work)
        return web.json_response({"job": job_id})

    @routes.post("/drama3/app/accept_regenerate")
    async def app_accept_regenerate(request):
        """The app's candidates are saved in output/drama3_regen as they are made, so accepting one is a no-op that
        answers ok — the editor's flow stays the same."""
        return web.json_response({"ok": True})

    @routes.get("/drama3/app/line_audio")
    async def app_line_audio(request):
        """One line of the timeline as wav bytes, for the Check section to play an error."""
        try:
            project = safe_name(request.query.get("project") or "", "project name")
            chapter = safe_name(request.query.get("chapter") or "", "chapter name")
            line = int(request.query.get("line") or -1)
        except ValueError as err:
            return job_error(str(err))
        folder = os.path.join(chapter_dir(project, chapter), "audio")
        analysis = read_json(os.path.join(folder, "timeline.json"), default=None)
        if not analysis:
            return job_error("the timeline is not rendered yet", 409)
        lines = analysis["lines"]
        if not 0 <= line < len(lines):
            return job_error(f"this timeline has no line {line}", 404)
        entry = lines[line]
        audio_path = timeline_audio_path(folder)
        if not audio_path:
            return job_error("the timeline is not rendered yet", 409)
        waveform, rate = read_audio_file(audio_path)
        lead = int(0.05 * rate)
        start = max(0, int(entry["start"] * rate) - lead)
        end = min(waveform.shape[-1], int(entry["end"] * rate) + lead)
        return web.Response(body=wav_bytes(waveform[start:end], rate), content_type="audio/wav")

    @routes.get("/drama3/app/timeline_audio")
    async def app_timeline_audio(request):
        """The chapter's rendered timeline as one audio file in the format the query asks for (af): decoded
        from the take's codes, so it carries the full quality the light working copy does not - the
        download button's file, in the format the project's audio quality block chose."""
        try:
            project = safe_name(request.query.get("project") or "", "project name")
            chapter = safe_name(request.query.get("chapter") or "", "chapter name")
        except ValueError as err:
            return job_error(str(err), 404)
        fmt = request.query.get("af") or "wav"
        if fmt not in AUDIO_FORMATS:
            fmt = "wav"

        def work():
            with GPU_LOCK:
                codec = MODELS["codec"]
                if codec is None:
                    raise RuntimeError("the codec is not loaded - load the models in Project")
                data = load_chapter(project, chapter)
                if not data.get("base_take"):
                    raise ValueError("the chapter has no take to download")
                codes = load_take_codes(project, chapter, data["base_take"])
                settings = {**DEFAULTS, **(data.get("edits") or {})}
                codes, _, _ = splice_take(codes, settings.get("replacements") or [],
                                          settings.get("splits") or [], settings.get("insertions") or [])
                waveform, _ = cached_take(codec, codes, MODELS["aligner"])
                blob, ext = encode_audio_bytes(wav_bytes(waveform), fmt)
            return blob, ext

        try:
            blob, ext = await asyncio.to_thread(work)
        except (ValueError, FileNotFoundError, RuntimeError) as err:
            return job_error(str(err), 404)
        return web.Response(body=blob, headers={"Content-Disposition": f'attachment; filename="timeline.{ext}"',
                                                "Cache-Control": "no-store"})

    # ---- checking

    @routes.post("/drama3/app/check_script")
    async def app_check_script(request):
        body = await request.json()
        return web.json_response(check_script(body.get("text") or ""))

    @routes.get("/drama3/app/timeline_script")
    async def app_timeline_script(request):
        """The script as the current timeline holds it: every line the timeline speaks, tagged with its speaker,
        built from the analysis — so fragments the editor inserted and a continuation's lines are there too. The
        chapter's own script answers when the chapter has no rendered timeline yet."""
        try:
            project = safe_name(request.query.get("project") or "", "project name")
            chapter = safe_name(request.query.get("chapter") or "", "chapter name")
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)
        data = load_chapter(project, chapter)
        analysis = read_json(os.path.join(chapter_dir(project, chapter), "audio", "timeline.json"), default=None)
        lines = (analysis or {}).get("lines") or []
        if lines:
            script = "\n".join(f"<|speaker:{line.get('speaker', 0)}|>{line.get('text', '')}".rstrip()
                               for line in lines)
            return web.json_response({"script": script, "source": "timeline", "lines": len(lines)})
        return web.json_response({"script": data.get("script", ""), "source": "script", "lines": 0})

    @routes.post("/drama3/app/check")
    async def app_check(request):
        """One line against its script: Qwen3-ASR transcribes it and the spoken words are compared with the
        script's bare text — the editor's check, on the app's takes."""
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            chapter = safe_name(body.get("chapter") or "", "chapter name")
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)
        job_id, job = new_job()

        def work(_job):
            return run_check_line(_job, project, chapter, body.get("line"))
        run_job(job, work)
        return web.json_response({"job": job_id})

    # ---- export

    @routes.post("/drama3/app/export")
    async def app_export(request):
        """Export what the app ticks: one chapter's zip or the whole project's — the mix, one stem per voice, the FCP
        XML and the transcription, kept in the project's exports folder as <project>_<chapter>.zip, offered for
        download."""
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
            parts = body.get("parts") or {}
            whole = bool(body.get("whole"))
            chapters = [safe_name(name, "chapter name") for name in (body.get("chapters") or [])]
            if not chapters:
                return job_error("pick at least one chapter to export", 400)
            load_project(project)
            for chapter in chapters:
                load_chapter(project, chapter)
            edits = body.get("edits")
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)
        # the XML's timebase: Resolve reads <timebase> as the sequence's frame rate, so the edit is timed in frames at
        # this rate — the Export tab offers the usual ones, 25 by default
        try:
            fps = int(body.get("fps") or 25)
        except (TypeError, ValueError):
            fps = 25
        if not 1 <= fps <= 1000:
            fps = 25
        job_id, job = new_job()

        def work(_job):
            # the project's audio quality block picks the output format; a missing or unknown one stays WAV
            fmt = str((load_project(project).get("settings") or {}).get("audio_format") or "wav")
            if fmt not in AUDIO_FORMATS:
                fmt = "wav"
            if edits is not None:
                # the editor's unsaved edits go in first, the way the export used to render them in
                for chapter in chapters:
                    render_chapter(project, chapter, edits)
            result = export_zip(_job, project, chapters, parts, fps, fmt)
            job["zip"] = result["path"]
            single = len(result["chapters"]) == 1
            return {"zips": [result], "project": None, "skipped": result["skipped"],
                    "size": result["size"] if single else None,
                    "duration": result["duration"],
                    "files": result["files"],
                    "zip": result["name"] if single else None}
        run_job(job, work)
        return web.json_response({"job": job_id})

    @routes.post("/drama3/app/backup")
    async def app_backup(request):
        """The whole project as one <project>_NNN.bak in output/drama3_project/backups."""
        body = await request.json()
        try:
            project = safe_name(body.get("project") or "", "project name")
        except ValueError as err:
            return job_error(str(err), 400)
        job_id, job = new_job()

        def work(_job):
            _job["stage"] = "Creating the backup"
            return create_backup(project)
        run_job(job, work)
        return web.json_response({"job": job_id})

    @routes.get("/drama3/app/backups")
    async def app_backups(request):
        """Every project backup that exists, newest first — the names the Restore button offers."""
        return web.json_response(list_backups())

    @routes.post("/drama3/app/restore")
    async def app_restore(request):
        """A backup back into its project folder — the project returns to the state the backup caught."""
        body = await request.json()
        name = str(body.get("backup") or "").strip()
        job_id, job = new_job()

        def work(_job):
            _job["stage"] = "Restoring the backup"
            return restore_backup(name)
        run_job(job, work)
        return web.json_response({"job": job_id})

    @routes.post("/drama3/app/restore_upload")
    async def app_restore_upload(request):
        """A backup file that is not in the folder — on a USB stick, copied over from another machine. The browser
        hands it over, it is checked to be a Drama 3 backup, kept in the backups folder under its own name and
        restored, so a project comes back from a backup this installation never made."""
        name = os.path.basename(request.query.get("name") or "")
        if not name.endswith(".bak") or len(name) > 100 or "/" in name or "\\" in name or ":" in name or ".." in name:
            return job_error("that backup file name is not usable", 400)
        payload = await request.read()
        if not payload:
            return job_error("the file is empty", 400)
        tmp = os.path.join(folder_paths.get_temp_directory(), f"drama3_backup_upload_{os.urandom(4).hex()}.bak")
        with open(tmp, "wb") as file:
            file.write(payload)
        try:
            with zipfile.ZipFile(tmp) as archive:
                names = archive.namelist()
                if "project.json" not in names:
                    raise ValueError("there is no project.json inside — this is not a Drama 3 backup")
                project = ""
                if "backup.json" in names:
                    try:
                        project = (json.loads(archive.read("backup.json")) or {}).get("project") or ""
                    except ValueError:
                        project = ""
            if not project:
                stem = name[:-4]
                project = stem.rsplit("_", 1)[0] if "_" in stem else stem
            project = safe_name(project, "project name")
            target = os.path.join(backups_dir(), name)
            counter = 1
            while os.path.exists(target):
                target = os.path.join(backups_dir(), f"{name[:-4]}_{counter:03d}.bak")
                counter += 1
            shutil.move(tmp, target)
        except (zipfile.BadZipFile, ValueError, OSError) as err:
            try:
                os.remove(tmp)
            except OSError:
                pass
            return job_error(f"the backup file could not be used: {err}", 400)
        job_id, job = new_job()

        def work(_job):
            _job["stage"] = "Restoring the backup"
            return restore_backup(os.path.basename(target))
        run_job(job, work)
        return web.json_response({"job": job_id, "backup": os.path.basename(target), "project": project})

    @routes.get("/drama3/app/job_status")
    async def app_job_status(request):
        job = JOBS.get(request.query.get("id") or "")
        if job is None:
            return job_error("no such job", 404)
        return web.json_response({"stage": job["stage"], "done": job["done"], "total": job["total"],
                                  "result": job["result"], "error": job["error"], "finished": job["finished"],
                                  "cancelled": job.get("cancelled", False), "running": CURRENT_JOB["job"] is job})

    @routes.post("/drama3/app/cancel_job")
    async def app_cancel_job(request):
        """Drop one job from the queue: a job waiting for the GPU is dropped before it starts, the running one is
        interrupted the way the Cancel button does. Other jobs keep running."""
        body = await request.json()
        job = JOBS.get(str(body.get("id") or ""))
        if job is None:
            return job_error("no such job", 404)
        if job["finished"]:
            return job_error("the job is already done", 409)
        job["cancel_requested"] = True
        if CURRENT_JOB["job"] is job:
            comfy.model_management.interrupt_current_processing(True)
        return web.json_response({"ok": True})

    @routes.post("/drama3/app/cancel")
    async def app_cancel(request):
        """Stop the job that is running right now. The generation checks ComfyUI's interrupt flag on every frame,
        so it halts at the next one — the same interrupt the main window's cancel button sets. It only fires while
        a job actually holds the GPU, so an idle app is not left with a stale flag for the next generation."""
        if not GPU_LOCK.locked():
            return job_error("nothing is running", 409)
        for job in JOBS.values():
            if not job["finished"]:
                job["cancel_requested"] = True
        comfy.model_management.interrupt_current_processing(True)
        return web.json_response({"ok": True})

    @routes.get("/drama3/app/export_zip")
    async def app_export_zip(request):
        """A finished export as one zip, for the editor's Save As and for the app's download links."""
        job = JOBS.get(request.query.get("id") or "")
        zip_path = job.get("zip") if job else None
        if not zip_path or not os.path.isfile(zip_path):
            return job_error("no such export, or its zip is gone — export again", 404)
        # no-store: an export is re-created under the same name, and a cached copy would serve the old one
        return web.FileResponse(zip_path, headers={"Content-Disposition":
                                                       f'attachment; filename="{os.path.basename(zip_path)}"',
                                                   "Cache-Control": "no-store"})

    @routes.get("/drama3/app/download")
    async def app_download(request):
        """Any file the app saved inside a project: the numbered exports (possibly in an `exports/` subfolder),
        the takes' audio. The path must stay inside the project (or the chapter) it names."""
        try:
            project = safe_name(request.query.get("project") or "", "project name")
            chapter = request.query.get("chapter") or ""
            rel = request.query.get("file") or ""
            if not rel or rel.startswith(("/", "\\")) or ":" in rel:
                return job_error("no file named", 400)
            root = project_dir(project)
            folder = chapter_dir(project, chapter) if chapter else root
            folder = os.path.realpath(folder)
            path = os.path.realpath(os.path.join(folder, rel))
            if not path.startswith(folder + os.sep) or not os.path.isfile(path):
                return job_error("no such file", 404)
            # af: the output audio quality - a working audio file handed out through it is transcoded to
            # that format on the fly, so what comes down is in the format the project chose
            af = request.query.get("af") or ""
            target = AUDIO_FORMATS.get(af) if af in AUDIO_FORMATS else None
            source_ext = os.path.splitext(path)[1].lstrip(".").lower()
            if target and source_ext in ("wav", "opus", "m4a", "mp3", "flac") \
                    and source_ext != target["ext"]:
                with open(path, "rb") as file:
                    blob, ext = encode_audio_bytes(file.read(), af, src_ext=source_ext)
                stem = os.path.splitext(os.path.basename(path))[0]
                return web.Response(body=blob, headers={
                    "Content-Disposition": f'attachment; filename="{stem}.{ext}"',
                    "Cache-Control": "no-store"})
            # no-store: timeline.wav keeps its name but not its content across renders — a cached copy would hand
            # the user the timeline as it was before their last edit or bake
            return web.FileResponse(path, headers={"Content-Disposition":
                                                   f'attachment; filename="{os.path.basename(path)}"',
                                                   "Cache-Control": "no-store"})
        except (ValueError, FileNotFoundError) as err:
            return job_error(str(err), 404)


register_routes()
