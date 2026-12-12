// Live preview for the Drama 3 Voice Designer node: shows the assembled prompt right on the node
// while you change the dropdowns. The build logic mirrors voice_designer.py.

const { app } = window.comfyAPI.app;

// the built-in test line of each emotion, per language (the speech text is content, not a label)
const LINES = {
  "English|calm": "It's a quiet evening, and there is a certain peace in it.",
  "English|joy": "It worked! I finally did it!",
  "English|sadness": "Sometimes I just feel sad, and I don't even know why.",
  "English|anger": "I asked you not to do that again!",
  "English|fear": "I think someone is behind the door...",
  "English|surprise": "What? No way! That can't be true!",
  "English|tiredness": "I'm so tired... I don't even have the strength to explain.",
  "English|irritation": "Are you ever going to finish?!",
  "English|irony": "Oh sure, this time it will definitely work out.",
  "English|tenderness": "You know, I really like you.",
  "English|being in love": "Every time I see you, my heart beats a little faster.",
  "English|anxiety": "Something feels wrong... I have a bad feeling about this.",
  "English|pride": "I'm proud of what we built together.",
  "English|despair": "I can't see any point in trying anymore.",
  "English|delight": "Incredible! This is simply incredible!",
  "Russian|calm": "Тихий вечер, и в этом есть какой-то особенный смысл.",
  "Russian|joy": "Получилось! Наконец-то у меня всё получилось!",
  "Russian|sadness": "Иногда мне просто грустно, и я даже не знаю почему.",
  "Russian|anger": "Я же просил больше так не делать!",
  "Russian|fear": "Мне кажется, за дверью кто-то есть...",
  "Russian|surprise": "Что? Да ладно? Не может быть!",
  "Russian|tiredness": "Я так устал... уже даже объяснять нет сил.",
  "Russian|irritation": "Ну когда ты уже закончишь?!",
  "Russian|irony": "Ага, конечно, точно в этот раз всё получится.",
  "Russian|tenderness": "Ты знаешь, ты мне очень нравишься.",
  "Russian|being in love": "Каждый раз, когда тебя вижу, сердце бьётся быстрее.",
  "Russian|anxiety": "Что-то мне не нравится... кажется, всё пойдёт не так.",
  "Russian|pride": "Я горжусь тем, что нам удалось это вместе.",
  "Russian|despair": "Уже не вижу смысла пробовать дальше.",
  "Russian|delight": "Невероятно! Это просто невероятно!",
};

const FALLBACK_LINE = "This is just a simple test";


function buildStyle(v) {
  // A non-empty style field overrides the assembled description entirely.
  if ((v.style || "").trim()) return v.style.trim();
  const parts = [];
  const bits = [v.gender];
  if (v.timbre !== "normal") bits.push(v.timbre);
  parts.push(bits.join(" ") + " voice, " + v.character + " personality");
  parts.push("Emotion: " + v.emotion + ", " + v.intensity);
  if (v.pace !== "normal") parts.push("Pace: " + v.pace);
  return parts.join(". ") + ".";
}

function buildSpeech(v) {
  if ((v.speech || "").trim()) return v.speech.trim();
  return LINES[v.language + "|" + v.emotion] || FALLBACK_LINE;
}

const FIELDS = ["gender", "language", "emotion", "intensity", "character", "timbre", "pace", "style", "speech", "speaker"];

app.registerExtension({
  name: "drama3.voiceDesignerPreview",
  nodeCreated(node) {
    if (node.comfyClass !== "Drama3VoiceDesigner") return;
    try {
      const values = () => {
        const v = {};
        for (const f of FIELDS) v[f] = node.widgets.find((w) => w.name === f)?.value ?? "";
        return v;
      };
      const refresh = () => {
        try {
          const v = values();
          const style = buildStyle(v);
          const speaker = Number.isFinite(+v.speaker) ? +v.speaker : 0;
          promptPreview.value = "<|speaker:" + speaker + "|> [" + style + "] " + buildSpeech(v);
          node.setDirtyCanvas(true, true);
        } catch (e) { console.warn("[drama3] preview refresh failed", e); }
      };
      const mk = (name) => {
        const w = node.addWidget("text", name, "", () => {}, { serialize: false });
        node.widgets.splice(node.widgets.indexOf(w), 1);
        node.widgets.unshift(w);
        return w;
      };
      const promptPreview = mk("prompt preview");
      for (const w of node.widgets) {
        if (!FIELDS.includes(w.name)) continue;
        const orig = w.callback;
        w.callback = function (...args) { if (orig) orig.apply(this, args); refresh(); };
      }
      const origOwc = node.onWidgetChanged;
      node.onWidgetChanged = function (name, value, oldValue, w) {
        if (origOwc) origOwc.call(this, name, value, oldValue, w);
        if (FIELDS.includes(name)) refresh();
      };
      setTimeout(refresh, 0);
    } catch (e) { console.warn("[drama3] voice designer preview failed to attach", e); }
  },
});