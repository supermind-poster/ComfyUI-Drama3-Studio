# Drama 3 Voice Designer: assemble a Drama 3 prompt from dropdown widgets -
# "<|speaker:N|> [style] speech" - so voices can be designed without writing prompt text by hand.

from comfy_api.latest import io

GENDERS = ["male", "female", "elderly male", "elderly female", "boy", "girl"]
TIMBRES = ["normal", "deep", "high", "hoarse", "velvety", "clear", "soft", "metallic"]
CHARACTERS = ["calm", "kind", "stern", "grumpy", "authoritative", "caring", "shy", "cheeky",
              "intellectual", "bombastic", "wise", "overly familiar", "theatrical",
              "skeptical", "enthusiastic", "cold"]
EMOTIONS = ["calm", "joy", "sadness", "anger", "fear", "surprise", "tiredness", "irritation",
            "irony", "tenderness", "being in love", "anxiety", "pride", "despair", "delight"]
INTENSITIES = ["barely noticeable", "moderately", "strongly"]
PACES = ["normal", "slow", "fast"]
LANGUAGES = ["English", "Russian"]

# the built-in test line of each emotion, per language; the speech text is content, not a label
DEFAULT_LINES = {
    ("English", "calm"): "It's a quiet evening, and there is a certain peace in it.",
    ("English", "joy"): "It worked! I finally did it!",
    ("English", "sadness"): "Sometimes I just feel sad, and I don't even know why.",
    ("English", "anger"): "I asked you not to do that again!",
    ("English", "fear"): "I think someone is behind the door...",
    ("English", "surprise"): "What? No way! That can't be true!",
    ("English", "tiredness"): "I'm so tired... I don't even have the strength to explain.",
    ("English", "irritation"): "Are you ever going to finish?!",
    ("English", "irony"): "Oh sure, this time it will definitely work out.",
    ("English", "tenderness"): "You know, I really like you.",
    ("English", "being in love"): "Every time I see you, my heart beats a little faster.",
    ("English", "anxiety"): "Something feels wrong... I have a bad feeling about this.",
    ("English", "pride"): "I'm proud of what we built together.",
    ("English", "despair"): "I can't see any point in trying anymore.",
    ("English", "delight"): "Incredible! This is simply incredible!",
    ("Russian", "calm"): "Тихий вечер, и в этом есть какой-то особенный смысл.",
    ("Russian", "joy"): "Получилось! Наконец-то у меня всё получилось!",
    ("Russian", "sadness"): "Иногда мне просто грустно, и я даже не знаю почему.",
    ("Russian", "anger"): "Я же просил больше так не делать!",
    ("Russian", "fear"): "Мне кажется, за дверью кто-то есть...",
    ("Russian", "surprise"): "Что? Да ладно? Не может быть!",
    ("Russian", "tiredness"): "Я так устал... уже даже объяснять нет сил.",
    ("Russian", "irritation"): "Ну когда ты уже закончишь?!",
    ("Russian", "irony"): "Ага, конечно, точно в этот раз всё получится.",
    ("Russian", "tenderness"): "Ты знаешь, ты мне очень нравишься.",
    ("Russian", "being in love"): "Каждый раз, когда тебя вижу, сердце бьётся быстрее.",
    ("Russian", "anxiety"): "Что-то мне не нравится... кажется, всё пойдёт не так.",
    ("Russian", "pride"): "Я горжусь тем, что нам удалось это вместе.",
    ("Russian", "despair"): "Уже не вижу смысла пробовать дальше.",
    ("Russian", "delight"): "Невероятно! Это просто невероятно!",
}

FALLBACK_LINE = "This is just a simple test"


def build_style(gender, language, emotion, intensity, character, timbre, pace, style):
    """Pure builder, mirrored in web/voice_designer.js and app_web/app.js for the live preview. A non-empty `style`
    overrides the assembled description entirely; an empty one auto-assembles from the widgets."""
    if style.strip():
        return style.strip()
    bits = [gender]
    if timbre != "normal":
        bits.append(timbre)
    base = " ".join(bits) + " voice"
    parts = [f"{base}, {character} personality",
             f"Emotion: {emotion}, {intensity}"]
    if pace != "normal":
        parts.append(f"Pace: {pace}")
    return ". ".join(parts) + "."


def build_speech(language, emotion, speech):
    if speech.strip():
        return speech.strip()
    return DEFAULT_LINES.get((language, emotion), FALLBACK_LINE)


def build_prompt(speaker, gender, language, emotion, intensity, character, timbre, pace, style, speech):
    style = build_style(gender, language, emotion, intensity, character, timbre, pace, style)
    return f"<|speaker:{int(speaker)}|> [{style}] {build_speech(language, emotion, speech)}"


class Drama3VoiceDesigner(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="Drama3VoiceDesigner",
            display_name="Drama 3 Voice Designer",
            category="audio/drama3",
            description="Design a voice from widgets: gender, timbre, character, emotion and pace are "
                        "assembled into a style, and the node outputs a full Drama 3 prompt in the format "
                        "<|speaker:N|> [style] speech. Fill the style field to override the assembled "
                        "description entirely; leave the speech field empty to get a built-in test line.",
            inputs=[
                io.Combo.Input("gender", options=GENDERS, default="male"),
                io.Combo.Input("language", options=LANGUAGES, default="English"),
                io.Combo.Input("emotion", options=EMOTIONS, default="calm"),
                io.Combo.Input("intensity", options=INTENSITIES, default="moderately"),
                io.Combo.Input("character", options=CHARACTERS, default="calm"),
                io.Combo.Input("timbre", options=TIMBRES, default="normal"),
                io.Combo.Input("pace", options=PACES, default="normal"),
                io.String.Input("style", multiline=True, default="",
                                tooltip="Overrides the assembled style entirely when filled; leave empty "
                                        "to build it from the widgets above."),
                io.String.Input("speech", multiline=True, default="",
                                tooltip="The line to speak. Leave empty to use the built-in test line for "
                                        "this emotion and language."),
                io.Int.Input("speaker", default=0, min=0, max=15,
                             tooltip="Which speaker slot speaks; ends up as the <|speaker:N|> tag."),
            ],
            outputs=[
                io.String.Output(id="prompt", tooltip="The full prompt: <|speaker:N|> [style] speech."),
            ],
        )

    @classmethod
    def execute(cls, gender, language, emotion, intensity, character, timbre, pace, style, speech, speaker):
        return io.NodeOutput(build_prompt(speaker, gender, language, emotion, intensity,
                                          character, timbre, pace, style, speech))