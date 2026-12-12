"""Fish Audio Drama 3 (fishaudio/drama-3, multi-speaker text to speech) as native ComfyUI nodes,
plus the voice-designer nodes added on top of the pack."""
from comfy_api.latest import ComfyExtension

from .nodes import (
    Drama3Loader, Drama3CodecLoader, Drama3LoadReferenceAudio, Drama3EncodeVoice,
    Drama3SaveVoice, Drama3LoadVoice, Drama3Generate, Drama3SpeedOptions,
    Drama3SaveCodes, Drama3LoadCodes, Drama3Decode, Drama3Editor,
    Drama3VoiceLoader, Drama3VoiceSplitter,
    Qwen3ASRLoader, Qwen3ASRTranscribe,
)
from .voice_designer import Drama3VoiceDesigner
from .voice_generate import Drama3GenerateVoice
# the standalone app at /drama3: it registers its own routes on import and changes none of the nodes above
from . import app  # noqa: F401

WEB_DIRECTORY = "./web"


class Drama3AllExtension(ComfyExtension):
    async def get_node_list(self) -> list[type]:
        return [
            Drama3Loader, Drama3CodecLoader, Drama3LoadReferenceAudio, Drama3EncodeVoice,
            Drama3SaveVoice, Drama3LoadVoice, Drama3Generate, Drama3SpeedOptions,
            Drama3SaveCodes, Drama3LoadCodes, Drama3Decode, Drama3Editor,
            Drama3VoiceLoader, Drama3VoiceSplitter,
            Qwen3ASRLoader, Qwen3ASRTranscribe,
            Drama3VoiceDesigner, Drama3GenerateVoice,
        ]


async def comfy_entrypoint() -> ComfyExtension:
    return Drama3AllExtension()


__all__ = ["comfy_entrypoint", "WEB_DIRECTORY"]
