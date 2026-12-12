"""Drama 3 Generate Voice: prompt in, voice out.

One node replaces the usual chain (Generate -> Decode -> Preview Audio, plus Encode/Save/Load Voice when the result
is wanted again): it generates the take, decodes it for a built-in preview player on the node, and outputs the
result as a DRAMA3_VOICE — the same thing Save Drama 3 Voice writes to disk — so it can be saved or fed straight
into another Drama 3 Generate's voice slot."""
import logging

from comfy_api.latest import io, ui

from .drama3.audio import trim_pauses
from .drama3.codec import SAMPLE_RATE
from .nodes import Drama3Model, Drama3Codec, Drama3Voice, Drama3Generate, decode, TAKE_GAP, MAX_PAUSE


class Drama3GenerateVoice(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        voices = io.Autogrow.TemplatePrefix(Drama3Voice.Input("voice"), prefix="voice", min=0, max=16)
        return io.Schema(
            node_id="Drama3GenerateVoice",
            display_name="Drama 3 Generate Voice",
            category="audio/drama3",
            description="A voice in one node: generates the take from the prompt, plays it back here, and hands it on as a "
                        "voice (codes, transcript and a low-rate track, as Save Drama 3 Voice saves) — connect it to Save "
                        "Drama 3 Voice or to another Generate's voice slot to speak more in this voice. The prompt is the "
                        "voice's transcript.",
            inputs=[
                Drama3Model.Input("model"),
                Drama3Codec.Input("codec"),
                io.String.Input("prompt", multiline=True, tooltip="What the voice says, with its style prefix and tags, as "
                                "Voice Designer writes them. Doubles as the voice's transcript, the way an encoded clip's "
                                "transcript is what its clip says."),
                io.Autogrow.Input("voices", template=voices),
                io.Int.Input("seed", default=0, min=0, max=0xffffffffffffffff, control_after_generate=True),
                io.Float.Input("temperature", default=1.0, min=0.0, max=2.0, step=0.05),
                io.Float.Input("top_p", default=0.9, min=0.05, max=1.0, step=0.05),
                io.Int.Input("top_k", default=0, min=0, max=4096),
                io.Int.Input("max_frames", default=0, min=0, max=8192, advanced=True),
            ],
            outputs=[
                io.Audio.Output(),
                Drama3Voice.Output(),
            ],
        )

    @classmethod
    def execute(cls, model, codec, prompt, voices, seed, temperature, top_p, top_k, max_frames) -> io.NodeOutput:
        codes = Drama3Generate.execute(model, prompt, voices or {}, seed, temperature, top_p, top_k, max_frames)[0]
        if not codes["codes"].shape[-1]:
            logging.warning("Drama 3 Generate Voice: the take came out silent; another seed, or a style that asks for "
                            "speech, may be needed.")
        waveform = decode(codec, codes, TAKE_GAP)
        if codes["codes"].shape[-1]:
            waveform = trim_pauses(waveform, SAMPLE_RATE, MAX_PAUSE)
        clip = {"waveform": waveform[None], "sample_rate": SAMPLE_RATE}
        voice = {"transcript": prompt, "codes": codes["codes"].long(),
                 "audio": {"waveform": waveform, "sample_rate": SAMPLE_RATE}}
        return io.NodeOutput(clip, voice, ui=ui.PreviewAudio(clip, cls=cls))
