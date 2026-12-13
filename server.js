require("dotenv").config();
const express = require("express");
const cors = require("cors");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const app = express();
const mime = require("mime-types");
const sharp = require("sharp");
const archiver = require("archiver");
const unzipper = require("unzipper");
const { spawn } = require('child_process');
const STAGING_PATH  = path.join(__dirname, 'scraper_output', 'saatchi_staging.json');
const PROGRESS_PATH = path.join(__dirname, 'scraper_output', 'saatchi_progress.json');

// Used by /analyze-art endpoint to validate AI-returned study factors
const VALID_FACTOR_NAMES = [
  "Line", "Shape", "Form", "Space", "Color/Hue", "Texture", "Tone/Value", 
  "Saturation", "Cohesiveness", "Pattern", "Balance", "Contrast", "Emphasis", 
  "Movement", "Rhythm", "Variety", "Proportion", "Harmony", "Perspective", 
  "Composition", "Brushwork", "Chiaroscuro", "Impasto", "Sfumato", "Glazing", 
  "Scumbling", "Pointillism", "Wet-on-Wet", "Uniqueness", "Creativity", 
  "Mood", "Viewer Engagement", "Emotional Resonance"
];

const FACTOR_DEFINITIONS = {
  "Line": "using line to create rhythm and guide the eye",
  "Shape": "relationships between forms and negative space",
  "Form": "creating three-dimensional volume and mass",
  "Space": "depth and spatial relationships between elements",
  "Color/Hue": "palette selection and emotional color impact",
  "Texture": "surface quality and tactile visual experience",
  "Tone/Value": "light and dark relationships for depth",
  "Saturation": "color intensity to create focus and atmosphere",
  "Cohesiveness": "unity of style, technique, and concept",
  "Pattern": "rhythmic repetition of visual elements",
  "Balance": "distribution of visual weight in composition",
  "Contrast": "abrupt tonal shift for emphasis and drama",
  "Emphasis": "creating clear focal points for the viewer",
  "Movement": "visual flow and directional energy",
  "Rhythm": "tempo and progression through repetition",
  "Variety": "diversity of elements to maintain interest",
  "Proportion": "size relationships between elements",
  "Harmony": "elements working together in unity",
  "Perspective": "creating convincing illusion of depth",
  "Composition": "structural arrangement of all elements",
  "Brushwork": "stroke quality and paint application",
  "Chiaroscuro": "light and shadow modeling technique",
  "Impasto": "thick paint application for texture",
  "Sfumato": "soft, blended edge transitions",
  "Glazing": "transparent layering for luminosity",
  "Scumbling": "semi-opaque layering for atmospheric effects",
  "Pointillism": "optical color mixing using dots",
  "Wet-on-Wet": "blending paint while still wet",
  "Uniqueness": "personal voice and innovative approach",
  "Creativity": "imaginative concept and vision",
  "Mood": "emotional atmosphere and tone",
  "Viewer Engagement": "drawing and holding viewer attention",
  "Emotional Resonance": "connecting to universal human emotions"
};

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

const allowedOrigins = [
  "https://robert-clark-4dee.mykajabi.com",
  "https://valora-analytics-api.onrender.com",
  "https://advisory.valoraanalytics.com",
  "https://stunning-arithmetic-16de6b.netlify.app",
  "https://profound-mandazi-3e8fd7.netlify.app"
];

// Global CORS middleware for all routes
app.use(
  cors({
origin: [
  "https://robert-clark-4dee.mykajabi.com",
  "https://valora-analytics-api.onrender.com",
  "https://advisory.valoraanalytics.com",
  "https://stunning-arithmetic-16de6b.netlify.app",
  "https://profound-mandazi-3e8fd7.netlify.app",
  /\.netlify\.app$/
],
    credentials: true,
    methods: ["GET", "POST", "OPTIONS", "PUT", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization", "Cache-Control", "Pragma"]
  })
);

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

// Global default temperature (you can change this number)
const DEFAULT_TEMPERATURE = 0.0;

// ====================
// MODEL CONFIGURATION
// ====================

const VALID_AI_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"];
const MODEL_CONFIG_PATH = '/mnt/data/model_config.json';

function readModelConfig() {
  try {
    if (!fs.existsSync(MODEL_CONFIG_PATH)) {
      return null;  // No model configured yet
    }
    const data = fs.readFileSync(MODEL_CONFIG_PATH, "utf8");
    return JSON.parse(data);
  } catch (error) {
    console.error("Error reading model config:", error);
    return null;
  }
}

function writeModelConfig(model) {
  try {
    const config = {
      activeModel: model,
      lastUpdated: new Date().toISOString()
    };
    fs.writeFileSync(MODEL_CONFIG_PATH, JSON.stringify(config, null, 2));
    console.log(`✅ Model config updated: ${model}`);
    return true;
  } catch (error) {
    console.error('Error writing model config:', error.message);
    return false;
  }
}

// ====================
// UTILITY FUNCTIONS
// ====================

// Used by legacy batch endpoint to round SMI to nearest 0.25 increment
function roundSMIUp(value) {
  const increments = Math.ceil(value * 4) / 4;
  return Math.round(increments * 100) / 100;
}

// ====================
// SMI ANCHOR STORAGE
// ====================

// Filled at startup by initializeAnchors(). Never modified after that.
// anchorImages[rc][level] = { base64, sha256 }   rc = 1..3, level = 1..5
const anchorImages = { 1: {}, 2: {}, 3: {} };
// Short fingerprint of all 15 anchor files, set by initializeAnchors().
let anchorSetHash = null;

// ====================
// SMI SCORING: classify into a Representational Class (RC), then compare
// pairwise with that class's five anchors.
// ====================

// Change these whenever the prompt or rubric wording changes, so stored
// scores can be traced to the exact method that produced them.
const SMI_PROMPT_VERSION = "SMI-RC-ONE-ANCHOR-8";
const SMI_RUBRIC_VERSION = "RC-RUBRIC-3";
const SMI_RUNS = 2;                 // independent scoring runs per painting; their average is kept

// ====================
// SMI ERROR CODES
// ====================
// Every SMI failure carries a code. Customers see only the short message and the
// code; the server log keeps the full detail. Codes 330–339 are raised by the
// customer page (Calc_SMI.html) itself.
const SMI_ERROR_CODES = {
  301: "The scoring system is still starting up.",
  302: "No image was received.",
  303: "The image type is not supported.",
  304: "The artwork title is missing.",
  305: "The image could not be processed.",
  310: "The AI service is not configured.",
  311: "The AI service could not be reached.",
  312: "The AI gave an unusable answer while classifying the artwork.",
  313: "The AI gave an unusable answer while scoring the artwork.",
  399: "An unexpected server error occurred."
};

// Creates an Error carrying an SMI code. message = "SMI-<code>: <detail>" so
// batch logs show the code too.
function smiError(code, detail) {
  if (SMI_ERROR_CODES[code] === undefined) {
    throw new Error(`smiError: unknown SMI error code ${code} (detail: ${detail})`);
  }
  const err = new Error(`SMI-${code}: ${detail}`);
  err.smiCode = code;
  return err;
}

// Returns the site's active AI model, or throws SMI-310.
function getActiveSMIModel() {
  const modelConfig = readModelConfig();
  if (!modelConfig || !modelConfig.activeModel) {
    throw smiError(310, "getActiveSMIModel: no active AI model is configured");
  }
  return modelConfig.activeModel;
}

// Wraps one AI call to an explicitly named model, so SMI can run on any engine
// (for the anchor test) without switching the site's active model.
// malformedCode = code to use when the AI answered but the answer was unusable.
async function callAIForSMI(stage, model, messages, maxTokens, malformedCode) {
  if (!VALID_AI_MODELS.includes(model)) {
    throw smiError(310, `${stage}: model "${model}" is not in VALID_AI_MODELS`);
  }
  console.log(`SMI ${stage}: using AI model ${model}`);
  try {
    return model.startsWith("claude-")
      ? await callClaude(messages, maxTokens, "", true, DEFAULT_TEMPERATURE, model)
      : await callOpenAI(messages, maxTokens, "", true, DEFAULT_TEMPERATURE, model);
  } catch (err) {
    const msg = typeof err.message === "string" ? err.message : String(err);
    if (msg.includes("returned invalid JSON") || msg.includes("returned no text content") || msg.includes("returned no message content")) {
      throw smiError(malformedCode, `${stage} (${model}): ${msg}`);
    }
    const status = err.response !== undefined ? ` (HTTP ${err.response.status})` : "";
    throw smiError(311, `${stage} (${model}): AI call failed${status} — ${msg}`);
  }
}

// Judgment labels the AI may use, and the distance each one means on the SMI
// scale from that anchor. Positive = the painting is STRONGER than the anchor.
// Each anchor's "vote" = anchor level + this value (e.g. "more" than anchor 2 = 2.5).
const SMI_JUDGMENT_STRENGTH = {
  much_less: -1,
  less: -0.5,
  slightly_less: -0.25,
  about_same: 0,
  slightly_more: 0.25,
  more: 0.5,
  much_more: 1
};

const SMI_NO_ARTIST_RULES = `- Judge only what you can see in the images. The artist plays no part in this.
- If you recognize any painting (the one being judged or any anchor) or its artist, ignore that completely. Fame, reputation, price history and critical opinion add nothing; an unknown artist loses nothing.`;

const SMI_CLASSIFY_PROMPT = `REPRESENTATIONAL CLASS

Look at the painting above. Its title is given only because it can help you interpret what is shown.

Answer two yes/no questions:

Q1 "photorealism": Is EVERY element of the painting meant to look as it would in a photograph, in real-world colors (for example green or autumn leaves, sky-colored skies)?
Answer NO if ANY part shows intentional stylization, even when other parts are highly detailed and realistic. Examples of intentional stylization: color substitution (a purple sky, red grass); deliberate lines, edges, panels or "windows" that cut through objects; layered or glazed planes that make a figure pass from one zone into another; deliberate blurring, fragmentation or abstraction of part of the scene; exaggerated or distorted forms.
Answer YES when the whole painting is clearly attempting photographic realism, even if the attempt is weak. Unintentional shortcomings (slightly wrong proportions, soft or clumsy rendering, flat lighting) are poor execution, not stylization, so they do NOT change the answer. Trompe l'oeil is always YES.

Q2 "recognizable": Can you definitely recognize objects from the real world in it (figures, animals, landscape, buildings, objects) WITHOUT needing the title? Answer NO if it is purely non-objective, or if it only hints at something real that different viewers might read differently.

Rules:
${SMI_NO_ARTIST_RULES}

Return ONLY valid JSON in exactly this shape:
{ "photorealism": true, "recognizable": true, "reason": "one sentence" }`;

const SMI_SHARED_RUBRIC = `WHAT SMI MEASURES
How strong the painting is for its own audience. Judge as a buyer who already likes this kind of work. A dark, unusual or niche subject is never marked down for being niche, and suitability for a typical living room does not count. The judgment comes only from what is visible, using the criteria below.

SHARED CRITERIA (all classes)
1. Grabs attention from across the room: in a gallery, this is the painting you notice first and do a double take on, because of its contrast, color palette or subject.
2. Holds attention up close: lines lead the eye through the painting to different focal points; detail increases near the focus; the focus is strengthened by perspective, form and contrast; design elements such as pattern, rhythm and motion keep you looking.
3. Emotional response: the painting makes you feel something (for example zigzag lines with reds suggest frustration or anger; smooth lines, soft edges and muted blues or sage greens feel calm). With figures, the emotion can come from what they are going through, such as isolation or calm.
4. Uniqueness and creativity: the painting shows its own voice, not a familiar formula.
5. Value before color: value (light and dark) is what communicates depth and form, so judge the value structure before the palette. Color choice matters less than value. In non-photorealistic work, color substitution (a pink sky, purple grass) is fine and can be a strength when the values are right and the color combination is pleasing. A consistent palette is not a strength by itself.
A top-level painting does not need every quality, but it must be dominant in most of them.`;

const SMI_CLASS_RUBRICS = {
  1: `CLASS RC1: ABSTRACT (purely non-objective, or only hints of something real)
In addition to the shared criteria, the strongest RC1 paintings have:
- Suggestion without clear depiction: shapes or marks may hint at something real, but nothing is clearly recognizable and each viewer may read it differently; the title can help the viewer find a meaning, and that sense of discovery adds strength.
- Layering that rewards a closer look: hidden marks, writing or structures appear under or through other layers of color and line.
- A bold disruptor: for example a strong slash of color that breaks a dominant shape and pulls the eye.
- A feeling that something is there: a sense of hidden meaning or story.
Weak RC1 paintings have few elements or principles of design, no advanced technique (brushwork, palette knife, impasto), no leading lines, no sense of subject or meaning, evoke little emotion, and look easy to reproduce. For example, a painting that is only two soft-edged rectangles of blended color is weak, whatever its reputation.`,

  2: `CLASS RC2: STYLIZED REPRESENTATION (real-world objects clearly recognizable, but not realism)
In addition to the shared criteria, the strongest RC2 paintings have:
- Confident changes from reality: colors may be substituted (a red sky, purple grass, grass that is not green) and it still works because the values carry the shapes and the color combination is pleasing; forms may be exaggerated (smaller heads, longer necks).
- Edges that create depth: soft and hard lines tell the viewer what is near and what is far.
- Painterly, creative handling throughout, and never realistic at any distance.
- Layering and double imagery: for example the ghost of a girl on a hay wagon that you only notice on a closer look.
- Some abstraction mixed in: lines that don't connect to anything real but add interest.
- Strong value structure: depth and form read clearly through light and dark, whatever the colors.
Strong RC2 paintings also show much of the command of design and technique expected in realism. A very dark subject can still be top-level when it is masterfully executed and emotionally powerful.`,

  3: `CLASS RC3: PHOTOREALISM (every element meant to look as in a photograph, in real-world colors; no intentional stylization)
In addition to the shared criteria, the strongest RC3 paintings have:
- The photograph illusion: at a distance you think it is a photograph, then realize it is a painting.
- Painterly up close, sharp from afar: brushstrokes and glazing visible up close that sharpen into realism as you step back.
- Drama through light: for example single-source lighting that models shapes and controls the focus, or a dark wood under a rainy sky with a distant opening where sunlight lights a tree's golden leaves, so the place feels secret or sacred. Atmosphere, light, color and depth of field work together.
- Full command of the elements and principles of design, plus advanced techniques.
- Emotion carried by human or animal figures.
Excellent realistic rendering alone is NOT enough to be the strongest: a technically perfect trompe l'oeil that neither grabs attention nor stirs emotion is strong but not top-level. Rendering flaws (a head slightly too large, an arm slightly too long) and any failure to achieve convincing photorealism count against a painting.`
};

function buildSMIPairwisePrompt(rc) {
  const classRubric = SMI_CLASS_RUBRICS[rc];
  if (classRubric === undefined) {
    throw smiError(399, `buildSMIPairwisePrompt: no rubric for representational class ${rc}`);
  }
  return `SMI COMPARISON

Above are two paintings: a REFERENCE painting, then the PAINTING TO JUDGE with its title. Both belong to the same representational class. The title is given only because it can help interpret what is shown.

Question: "Using the rubric below, is the PAINTING TO JUDGE a stronger or weaker painting than the REFERENCE?"

${SMI_SHARED_RUBRIC}

${classRubric}

Rules:
${SMI_NO_ARTIST_RULES}
- FIRST write a one- or two-sentence reason comparing the two paintings using the rubric, THEN choose the judgment that matches your reason. The judgment must agree with the reason: if your reason says the two are equal or nearly identical, the judgment must be "about_same"; if it says the PAINTING TO JUDGE is weaker, it must be one of the "less" options; if stronger, one of the "more" options.
- Use exactly one of these judgments:
  "much_less"     = the painting is far weaker than the reference
  "less"          = the painting is clearly weaker
  "slightly_less" = the painting is a little weaker
  "about_same"    = equal; use this only when you truly cannot tell which is stronger
  "slightly_more" = the painting is a little stronger
  "more"          = the painting is clearly stronger
  "much_more"     = the painting is far stronger
- Then write a summary of the PAINTING TO JUDGE on its own (not the reference).
- Do NOT give any numeric score, rating, or level anywhere in your answer.

Return ONLY valid JSON in exactly this shape:
{
  "reason": "...",
  "judgment": "slightly_more",
  "summary": "Two or three sentences describing the painting's strengths and weaknesses in plain language, with no numbers."
}`;
}

// Builds the version stamp stored with every SMI score.
function buildSMIVersionStamp(model) {
  if (typeof model !== "string" || model.length === 0) {
    throw smiError(310, "buildSMIVersionStamp: model is missing");
  }
  if (anchorSetHash === null) {
    throw smiError(301, "buildSMIVersionStamp: anchorSetHash is missing — anchors were not initialized");
  }
  return {
    model,
    promptVersion: SMI_PROMPT_VERSION,
    rubricVersion: SMI_RUBRIC_VERSION,
    anchorSet: anchorSetHash,
    runs: SMI_RUNS,
    classification: "2 class calls; if they disagree, a 3rd call and the median class",
    comparison: "one AI call per anchor (painting + one unlabelled reference), all in parallel",
    aggregation: "per run, inversions allowed and only marked: if <= anchor 1 and >= anchor 5 = mean of all 5 votes; else end rule at anchors 1 and 5; two+ about_same = median of those votes; one about_same at anchor k = mean of votes k-1,k,k+1; no about_same = mean of votes of highest anchor beaten and the next one up; then mean of runs"
  };
}

// Throws if any of the 15 anchor images is not loaded.
function assertAnchorsReady(callerName) {
  for (let rc = 1; rc <= 3; rc++) {
    for (let level = 1; level <= 5; level++) {
      if (anchorImages[rc][level] === undefined) {
        throw smiError(301, `${callerName}: SMI anchor rc${rc}_${level} image is missing — server not fully initialized`);
      }
    }
  }
}

// One AI call: decides the Representational Class. The AI answers two yes/no
// questions; this code turns the answers into the class.
async function classifyRepresentationalClass(subjectBase64, title, model) {
  if (typeof subjectBase64 !== "string" || subjectBase64.length === 0) {
    throw smiError(302, "classifyRepresentationalClass: subjectBase64 is missing");
  }
  if (typeof title !== "string" || title.trim().length === 0) {
    throw smiError(304, "classifyRepresentationalClass: title is missing");
  }

  const content = [
    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${subjectBase64}` } },
    { type: "text", text: `TITLE: ${title.trim()}\n\n${SMI_CLASSIFY_PROMPT}` }
  ];
  const aiResponse = await callAIForSMI("class step", model, [{ role: "user", content }], 1000, 312);

  if (aiResponse === null || typeof aiResponse !== "object") {
    throw smiError(312, "classifyRepresentationalClass: AI did not return a JSON object");
  }
  if (typeof aiResponse.photorealism !== "boolean") {
    throw smiError(312, `classifyRepresentationalClass: photorealism must be true or false, got ${aiResponse.photorealism}`);
  }
  if (typeof aiResponse.recognizable !== "boolean") {
    throw smiError(312, `classifyRepresentationalClass: recognizable must be true or false, got ${aiResponse.recognizable}`);
  }
  if (typeof aiResponse.reason !== "string" || aiResponse.reason.trim().length === 0) {
    throw smiError(312, "classifyRepresentationalClass: AI response is missing the reason");
  }

  let rc;
  if (aiResponse.photorealism === true) rc = 3;
  else if (aiResponse.recognizable === true) rc = 2;
  else rc = 1;

  return { rc, reason: aiResponse.reason.trim() };
}

// Class decision with a check: ask twice; if the two answers disagree, ask a
// third time and take the median class (if all three differ, that is RC2).
async function decideRepresentationalClass(subjectBase64, title, label, model) {
  const firstTwo = await Promise.all([
    classifyRepresentationalClass(subjectBase64, title, model),
    classifyRepresentationalClass(subjectBase64, title, model)
  ]);
  const answers = [...firstTwo];
  answers.forEach((a, idx) => console.log(`SMI ${label}: class call ${idx + 1} → RC${a.rc} — ${a.reason}`));

  if (answers[0].rc === answers[1].rc) {
    return { rc: answers[0].rc, reason: answers[0].reason, classVotes: answers.map(a => a.rc), classDisagreement: false };
  }

  console.warn(`SMI ${label}: CLASS DISAGREEMENT — RC${answers[0].rc} vs RC${answers[1].rc}; asking a third time`);
  const third = await classifyRepresentationalClass(subjectBase64, title, model);
  answers.push(third);
  console.log(`SMI ${label}: class call 3 → RC${third.rc} — ${third.reason}`);

  const sortedRcs = answers.map(a => a.rc).sort((x, y) => x - y);
  const medianRc = sortedRcs[1];
  const chosen = answers.find(a => a.rc === medianRc);
  console.warn(`SMI ${label}: class votes ${answers.map(a => "RC" + a.rc).join(", ")} → median RC${medianRc}`);
  return { rc: medianRc, reason: chosen.reason, classVotes: answers.map(a => a.rc), classDisagreement: true };
}

// One comparison call: the painting against ONE reference image. The AI is not
// told which anchor or level it is; this code knows the level.
async function compareWithOneAnchor(subjectBase64, title, rc, level, model) {
  const content = [
    { type: "text", text: "REFERENCE painting:" },
    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${anchorImages[rc][level].base64}` } },
    { type: "text", text: `PAINTING TO JUDGE (title: ${title.trim()}):` },
    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${subjectBase64}` } },
    { type: "text", text: buildSMIPairwisePrompt(rc) }
  ];

  const aiResponse = await callAIForSMI("scoring comparison", model, [{ role: "user", content }], 1500, 313);

  if (aiResponse === null || typeof aiResponse !== "object") {
    throw smiError(313, `compareWithOneAnchor (anchor ${level}): AI did not return a JSON object`);
  }
  if (typeof aiResponse.reason !== "string" || aiResponse.reason.trim().length === 0) {
    throw smiError(313, `compareWithOneAnchor (anchor ${level}): AI response is missing the reason`);
  }
  if (!Object.prototype.hasOwnProperty.call(SMI_JUDGMENT_STRENGTH, aiResponse.judgment)) {
    throw smiError(313, `compareWithOneAnchor (anchor ${level}): invalid judgment "${aiResponse.judgment}"`);
  }
  if (typeof aiResponse.summary !== "string" || aiResponse.summary.trim().length === 0) {
    throw smiError(313, `compareWithOneAnchor (anchor ${level}): AI response is missing the summary`);
  }

  return {
    anchor: level,
    judgment: aiResponse.judgment,
    strength: SMI_JUDGMENT_STRENGTH[aiResponse.judgment],
    reason: aiResponse.reason.trim(),
    summary: aiResponse.summary.trim()
  };
}

// One scoring run = five separate comparison calls (one per anchor), in parallel.
// Returns the comparisons + a summary. Never returns a number.
async function runSMIPairwiseComparison(subjectBase64, title, rc, model) {
  if (typeof subjectBase64 !== "string" || subjectBase64.length === 0) {
    throw smiError(302, "runSMIPairwiseComparison: subjectBase64 is missing");
  }
  if (typeof title !== "string" || title.trim().length === 0) {
    throw smiError(304, "runSMIPairwiseComparison: title is missing");
  }
  if (anchorImages[rc] === undefined) {
    throw smiError(399, `runSMIPairwiseComparison: invalid representational class ${rc}`);
  }
  assertAnchorsReady("runSMIPairwiseComparison");

  const calls = [];
  for (let level = 1; level <= 5; level++) {
    calls.push(compareWithOneAnchor(subjectBase64, title, rc, level, model));
  }
  const results = await Promise.all(calls);

  const comparisons = results.map(r => ({
    anchor: r.anchor,
    judgment: r.judgment,
    strength: r.strength,
    reason: r.reason
  }));
  // Summary from the comparison with the middle anchor.
  return { comparisons, summary: results[2].summary };
}

// Pure code, no AI: turns five judgments into a position on the 1–5 scale.
// Returns { raw, contradiction, votes, method }. contradiction is a text list of
// inversions (or null); it is only reported, it never changes the score.
// Inversions are allowed. The normal rules always apply, defined so they work
// with inversions:
//   1. Conflict: painting judged <= anchor 1 AND >= anchor 5 -> mean of all 5 votes.
//   2. End rule: >= anchor 5 -> 5; <= anchor 1 -> 1.
//   3. Two or more about_same (anywhere) -> median of those anchors' votes.
//   4. One about_same at anchor k -> mean of votes k-1, k, k+1.
//   5. No about_same -> mean of votes of the highest anchor the painting beats
//      and the next anchor up.
function placeSMIFromComparisons(comparisons) {
  if (!Array.isArray(comparisons) || comparisons.length !== 5) {
    throw smiError(399, "placeSMIFromComparisons: exactly 5 comparisons are required");
  }
  const s = comparisons.map(c => {
    if (typeof c.strength !== "number") {
      throw smiError(399, `placeSMIFromComparisons: comparison for anchor ${c.anchor} is missing strength`);
    }
    return c.strength;
  });

  // Each anchor votes for a score: its level plus the judgment's distance.
  const votes = s.map((v, idx) => (idx + 1) + v);

  // Inversions (the painting's advantage grows as the anchor gets stronger) are
  // listed for the log and the record only. They do not change the score.
  const inversions = [];
  for (let k = 0; k < 4; k++) {
    if (s[k + 1] > s[k]) {
      inversions.push(`vs anchor ${k + 1} "${comparisons[k].judgment}" but vs anchor ${k + 2} "${comparisons[k + 1].judgment}"`);
    }
  }
  const contradiction = inversions.length > 0 ? inversions.join("; ") : null;

  // 1. Conflict: both end rules apply at once, so the ends cancel.
  if (s[0] <= 0 && s[4] >= 0) {
    const raw = votes.reduce((a, b) => a + b, 0) / 5;
    return { raw, contradiction, votes, method: "end conflict: mean of all 5 votes" };
  }

  // 2. End rule: on or beyond anchor 1 or anchor 5, use that anchor's own value,
  // so real 1s and 5s stay possible.
  if (s[4] >= 0) return { raw: 5, contradiction, votes, method: "end rule (>= anchor 5)" };
  if (s[0] <= 0) return { raw: 1, contradiction, votes, method: "end rule (<= anchor 1)" };

  // From here s[0] > 0 and s[4] < 0, so any about_same is at anchor 2, 3 or 4.
  const sameLevels = [];
  s.forEach((v, idx) => { if (v === 0) sameLevels.push(idx + 1); });

  // 3. Two or more "about the same": median of those anchors' votes
  // (with two, the median is their average).
  if (sameLevels.length >= 2) {
    const sameVotes = sameLevels.map(level => votes[level - 1]).sort((x, y) => x - y);
    const mid = Math.floor(sameVotes.length / 2);
    const median = sameVotes.length % 2 === 1 ? sameVotes[mid] : (sameVotes[mid - 1] + sameVotes[mid]) / 2;
    return { raw: median, contradiction, votes, method: "median of about_same anchors" };
  }

  // 4. Exactly one "about the same" at anchor k: mean of votes k-1, k, k+1.
  if (sameLevels.length === 1) {
    const k = sameLevels[0];
    if (k < 2 || k > 4) {
      throw smiError(399, `placeSMIFromComparisons: single about_same at anchor ${k} should have been handled by the end rule`);
    }
    const raw = (votes[k - 2] + votes[k - 1] + votes[k]) / 3;
    return { raw, contradiction, votes, method: `mean of anchors ${k - 1},${k},${k + 1}` };
  }

  // 5. No "about the same": the highest anchor the painting beats and the next
  // one up. s[0] > 0 guarantees one is beaten; s[4] < 0 guarantees it is below 5.
  let lower = null;
  for (let k = 0; k < 5; k++) {
    if (s[k] > 0) lower = k + 1;
  }
  if (lower === null || lower === 5) {
    throw smiError(399, "placeSMIFromComparisons: could not find the two anchors around the painting");
  }
  const raw = (votes[lower - 1] + votes[lower]) / 2;
  return { raw, contradiction, votes, method: `mean of anchors ${lower},${lower + 1}` };
}

function roundSMIToQuarter(value) {
  if (typeof value !== "number" || isNaN(value)) {
    throw smiError(399, `roundSMIToQuarter: value must be a number, got ${value}`);
  }
  const rounded = Math.round(value * 4) / 4;
  return Math.min(5, Math.max(1, rounded));
}

// Full SMI: classify once, then SMI_RUNS independent scoring runs against that
// class's anchors; unrounded scores averaged, then rounded to 0.25.
// Differences between runs are logged, not flagged. A run with inversions is scored
// by the normal rules; the inversions are logged and marked in the result.
async function computeSMI(subjectBase64, title, label, model) {
  if (typeof label !== "string" || label.length === 0) {
    throw smiError(399, "computeSMI: label is missing");
  }
  if (typeof title !== "string" || title.trim().length === 0) {
    throw smiError(304, `computeSMI (${label}): title is missing`);
  }
  assertAnchorsReady("computeSMI");
  const version = buildSMIVersionStamp(model);

  const classification = await decideRepresentationalClass(subjectBase64, title, label, model);
  const rc = classification.rc;
  console.log(`SMI ${label}: class decided RC${rc}`);

  const runPromises = [];
  for (let r = 0; r < SMI_RUNS; r++) {
    runPromises.push(runSMIPairwiseComparison(subjectBase64, title, rc, model));
  }
  const runs = await Promise.all(runPromises);

  const placed = runs.map((run, idx) => {
    const p = placeSMIFromComparisons(run.comparisons);
    const judgments = run.comparisons.map(c => c.judgment).join(", ");
    const note = p.contradiction === null
      ? ` (${p.method})`
      : ` (${p.method}; CONTRADICTION marked, normal scoring kept: ${p.contradiction})`;
    console.log(`SMI ${label} run ${idx + 1}: [${judgments}] → ${p.raw.toFixed(3)}${note}`);
    return { ...run, raw: p.raw, contradiction: p.contradiction };
  });

  // Runs with inversions are scored normally; the inversions are only marked.
  const contradictionDetails = [];
  placed.forEach((p, idx) => {
    if (p.contradiction !== null) contradictionDetails.push(`run ${idx + 1}: ${p.contradiction}`);
  });
  const contradiction = contradictionDetails.length > 0;
  if (contradiction) {
    console.warn(`SMI ${label}: CONTRADICTION in ${contradictionDetails.length} of ${placed.length} runs — ${contradictionDetails.join(" | ")}`);
  }

  const raws = placed.map(p => p.raw);
  const average = raws.reduce((a, b) => a + b, 0) / raws.length;
  const smi = roundSMIToQuarter(average);
  const spread = Math.max(...raws) - Math.min(...raws);

  console.log(`SMI ${label}: RC${rc}, final ${smi} (average raw ${average.toFixed(3)}, run spread ${spread.toFixed(2)})`);

  return {
    smi,
    rc,
    rcReason: classification.reason,
    rcVotes: classification.classVotes,
    rcDisagreement: classification.classDisagreement,
    justification: placed[0].summary,
    comparisons: placed.map(p => p.comparisons),
    runRawScores: raws,
    contradiction,
    contradictionDetail: contradiction ? contradictionDetails.join(" | ") : null,
    version
  };
}

// ====================
// AI CALLER FUNCTION
// ====================
async function callAI(
  messages,
  maxTokens = 3000,
  systemContent = "",
  useJSON = false,
  temperature = DEFAULT_TEMPERATURE
) {
  const modelConfig = readModelConfig();
  
  if (!modelConfig || !modelConfig.activeModel) {
    throw new Error("NO_MODEL_CONFIGURED: Admin must select an AI model in Admin Menu before any apps can function");
  }
  
  const activeModel = modelConfig.activeModel;
  console.log(`Using AI model: ${activeModel}`);
  
  // Detect if this is Claude or OpenAI
  const isClaude = activeModel.startsWith('claude-');
  
  const result = isClaude
    ? await callClaude(messages, maxTokens, systemContent, useJSON, temperature, activeModel)
    : await callOpenAI(messages, maxTokens, systemContent, useJSON, temperature, activeModel);

  console.log(`===== ${activeModel} RESPONSE START =====`);
  console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  console.log(`===== ${activeModel} RESPONSE END =====`);

  return result;
}

// ====================
// OPENAI API CALLER
// ====================
async function callOpenAI(messages, maxTokens, systemContent, useJSON, temperature, activeModel) {
  if (!OPENAI_API_KEY) {
    throw new Error("OpenAI API key not found");
  }
  
  const finalMessages = systemContent
    ? [{ role: "system", content: systemContent }, ...messages]
    : messages;
    
  const requestBody = {
    model: activeModel,
    messages: finalMessages,
    max_tokens: maxTokens,
    temperature
  };
  
  if (useJSON) {
    requestBody.response_format = { type: "json_object" };
  }
  
  let response;
  try {
    response = await axios.post(
      "https://api.openai.com/v1/chat/completions",
      requestBody,
      {
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OPENAI_API_KEY}`
        }
      }
    );
  } catch (error) {
    console.error("OpenAI API Error Details:", {
      status: error.response?.status,
      statusText: error.response?.statusText,
      errorData: error.response?.data,
      requestedModel: activeModel,
      messageCount: finalMessages.length,
      hasImages: JSON.stringify(requestBody).includes('image_url')
    });
    throw error;
  }
  
  const responseText = response.data.choices[0]?.message?.content;
  if (responseText === undefined || responseText === null || responseText === "") {
    throw new Error(`callOpenAI: ${activeModel} returned no message content`);
  }
  
  if (useJSON) {
    try {
      return JSON.parse(responseText);
    } catch (parseError) {
      throw new Error(`OpenAI returned invalid JSON: ${responseText}`);
    }
  }
  
  return responseText;
}

// ====================
// ANTHROPIC API CALLER
// ====================
async function callClaude(messages, maxTokens, systemContent, useJSON, temperature, activeModel) {
  if (!ANTHROPIC_API_KEY) {
    throw new Error("Anthropic API key not found");
  }
  
  // Convert OpenAI message format to Anthropic format
  const claudeMessages = messages
    .filter(msg => msg.role !== 'system')
    .map(msg => {
      if (Array.isArray(msg.content)) {
        const convertedContent = msg.content.map(item => {
          if (item.type === 'image_url') {
            const imageUrl = item.image_url.url;
            const match = imageUrl.match(/^data:image\/(jpeg|png|gif|webp);base64,(.+)$/);
            if (match) {
              return {
                type: "image",
                source: {
                  type: "base64",
                  media_type: `image/${match[1]}`,
                  data: match[2]
                }
              };
            }
          }
          return item;
        });
        return {
          role: msg.role,
          content: convertedContent
        };
      }
      return msg;
    });
  
  const requestBody = {
    model: activeModel,
    messages: claudeMessages,
    max_tokens: maxTokens + 16000
  };
  
  if (systemContent) {
    requestBody.system = systemContent;
  }
  
  let response;
  try {
    response = await axios.post(
      "https://api.anthropic.com/v1/messages",
      requestBody,
      {
        headers: {
          "Content-Type": "application/json",
          "x-api-key": ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01"
        }
      }
    );
  } catch (error) {
    console.error("Anthropic API Error Details:", {
      status: error.response?.status,
      statusText: error.response?.statusText,
      errorData: error.response?.data,
      requestedModel: activeModel,
      messageCount: claudeMessages.length,
      hasImages: JSON.stringify(requestBody).includes('image')
    });
    throw error;
  }
  
  const textBlock = response.data.content.find(block => block.type === "text");
  if (textBlock === undefined || textBlock.text === "") {
    throw new Error(`callClaude: ${activeModel} returned no text content (stop_reason: ${response.data.stop_reason}, blocks: ${response.data.content.map(b => b.type).join(",")})`);
  }
  const responseText = textBlock.text;

  if (useJSON) {
    try {
      let cleanedJSON = responseText.trim();
      if (cleanedJSON.startsWith('```json')) {
        cleanedJSON = cleanedJSON.replace(/^```json\s*/, '').replace(/\s*```\s*$/, '');
      } else if (cleanedJSON.startsWith('```')) {
        cleanedJSON = cleanedJSON.replace(/^```\s*/, '').replace(/\s*```\s*$/, '');
      }
      return JSON.parse(cleanedJSON.trim());
    } catch (parseError) {
      throw new Error(`Claude returned invalid JSON: ${responseText}`);
    }
  }

  return responseText;
}

// ====================
// TEMPORARY IMAGE STORAGE ENDPOINTS
// ====================

const multer = require('multer');

// Configure multer for file uploads (in memory) — used for temp image storage
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024, // 50MB limit
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed'));
    }
  }
});

// Configure multer for backup ZIP uploads — streams to disk, no size limit enforced here
// (Render's reverse proxy handles connection limits; we want to accept large files)
const uploadBackup = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const tempDir = '/mnt/data/temp_restore';
      if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
      cb(null, tempDir);
    },
    filename: (req, file, cb) => {
      cb(null, `backup_upload_${Date.now()}.zip`);
    }
  }),
  fileFilter: (req, file, cb) => {
    if (file.originalname.toLowerCase().endsWith('.zip') ||
        file.mimetype === 'application/zip' ||
        file.mimetype === 'application/x-zip-compressed' ||
        file.mimetype === 'application/octet-stream') {
      cb(null, true);
    } else {
      cb(new Error('Only ZIP files are allowed'));
    }
  }
});

// In-memory storage for temporary images
const tempImageStore = new Map();

// Cleanup expired images every 30 minutes
setInterval(() => {
  const now = Date.now();
  for (const [imageId, data] of tempImageStore.entries()) {
    if (now > data.expiry) {
      tempImageStore.delete(imageId);
      console.log(`🗑️ Cleaned up expired temp image: ${imageId}`);
    }
  }
}, 30 * 60 * 1000);

// Store temporary image endpoint
app.post('/store-temp-image', upload.single('image'), async (req, res) => {
  try {
    console.log('📤 Received temp image storage request');
    
    const { userId, filename, expiry } = req.body;
    const imageFile = req.file;
    
    if (!imageFile) {
      return res.status(400).json({ error: 'No image file provided' });
    }
    
    if (!userId || !filename) {
      return res.status(400).json({ error: 'Missing userId or filename' });
    }
    
    const imageId = `${userId}_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const expiryTime = Date.now() + (parseInt(expiry) || 7200) * 1000;
    
    tempImageStore.set(imageId, {
      buffer: imageFile.buffer,
      mimeType: imageFile.mimetype,
      originalName: filename,
      userId: userId,
      uploadTime: Date.now(),
      expiry: expiryTime,
      size: imageFile.size
    });
    
    console.log(`✅ Stored temp image: ${imageId} (${(imageFile.size / 1024 / 1024).toFixed(2)}MB)`);
    
    res.json({
      success: true,
      imageId: imageId,
      tempUrl: `/get-temp-image/${imageId}`,
      expiresIn: parseInt(expiry) || 7200,
      fileSize: imageFile.size
    });
    
  } catch (error) {
    console.error('❌ Error storing temp image:', error);
    res.status(500).json({ error: error.message });
  }
});

// Retrieve temporary image endpoint
app.get('/get-temp-image/:imageId', async (req, res) => {
  try {
    const { imageId } = req.params;
    const { userId } = req.query;
    
    console.log(`📥 Retrieving temp image: ${imageId} for user: ${userId}`);
    
    const imageData = tempImageStore.get(imageId);
    
    if (!imageData) {
      console.log(`❌ Image not found: ${imageId}`);
      return res.status(404).json({ error: 'Image not found or expired' });
    }
    
    if (imageData.userId !== userId) {
      console.log(`❌ Access denied for image: ${imageId}`);
      return res.status(403).json({ error: 'Access denied' });
    }
    
    if (Date.now() > imageData.expiry) {
      tempImageStore.delete(imageId);
      console.log(`❌ Image expired: ${imageId}`);
      return res.status(410).json({ error: 'Image expired' });
    }
    
    console.log(`✅ Serving temp image: ${imageId} (${(imageData.size / 1024 / 1024).toFixed(2)}MB)`);
    
    res.set({
      'Content-Type': imageData.mimeType,
      'Content-Length': imageData.buffer.length,
      'Cache-Control': 'private, max-age=3600',
      'Content-Disposition': `inline; filename="${imageData.originalName}"`
    });
    
    res.send(imageData.buffer);
    
  } catch (error) {
    console.error('❌ Error retrieving temp image:', error);
    res.status(500).json({ error: error.message });
  }
});



// ============================================================
// /api/valuation_v2  —  v2 comparable selection pipeline
//
// Phase 1: valid pool → artist multiples → RI bracket → WED (cut to 40)
// Phase 2: adjustments → CoV → similarity scalar (cut to 10)
//
// All shared functions (readDatabase, callAI, formatAIAnalysisForReport,
// readModelConfig, etc.) are unchanged from v1 and called directly.
// Only the comp-selection logic and metadata fields are new.
// ============================================================

app.post("/api/valuation_v2", async (req, res) => {
  try {
    console.log("Starting valuation_v2 process");

    const {
      smi, ri_integer, ri_decimal, cli,
      subjectImageBase64, skipNarrative,
      media, title, artist, subjectDescription, height, width
    } = req.body;

    const narrativeTemperature = 0.5;

    if (smi        === undefined || smi        === null) throw new Error("Missing required input: smi");
    if (ri_integer === undefined || ri_integer === null) throw new Error("Missing required input: ri_integer");
    if (ri_decimal === undefined || ri_decimal === null) throw new Error("Missing required input: ri_decimal");
    if (cli        === undefined || cli        === null) throw new Error("Missing required input: cli");
    if (!height)  throw new Error("Missing required input: height");
    if (!width)   throw new Error("Missing required input: width");
    if (!media)   throw new Error("Missing required input: media");
    if (!skipNarrative && !subjectImageBase64) throw new Error("Missing required input: subjectImageBase64");

    const db           = readDatabase();
    const allRecords   = db.records || [];
    const coefficients = db.metadata.coefficients;
    const mediumTable  = db.metadata.medium;

    // ── Validate all required metadata fields ────────────────────────────────
    const requiredCoefs = [
      'coef_size_constant', 'coef_size_exponent',
      'coef_frame_constant', 'coef_frame_exponent',
      'target_quantity', 'target_multiple',
      'coef_A', 'coef_B', 'coef_C',
      'coef_p5', 'coef_p25', 'coef_p50', 'coef_p75', 'coef_p95',
      // v1 similarity scalar weights (preserved, not used in v2 pipeline)
      'w_smi', 'w_adj',
      // v2 WED weights
      'w_wed_smi', 'w_wed_cli', 'w_wed_ridecimal', 'w_wed_size',
      // v2 similarity scalar weights
      'w_sim_medium', 'w_sim_subject', 'w_sim_netadj'
    ];
    for (const field of requiredCoefs) {
      if (coefficients[field] === undefined || coefficients[field] === null) {
        throw new Error(`Server configuration error: metadata field "${field}" is missing.`);
      }
    }

    const targetQuantity  = parseInt(coefficients['target_quantity']);
    const targetMultiple  = parseFloat(coefficients['target_multiple']);
    const targetRangeHigh = targetQuantity * targetMultiple;   // 40

    // v2 WED weights
    const wWedSMI      = parseFloat(coefficients['w_wed_smi']);
    const wWedCLI      = parseFloat(coefficients['w_wed_cli']);
    const wWedRIDec    = parseFloat(coefficients['w_wed_ridecimal']);
    const wWedSize     = parseFloat(coefficients['w_wed_size']);
    if (Math.abs(wWedSMI + wWedCLI + wWedRIDec + wWedSize - 1.0) > 0.0001) {
      throw new Error(
        `Metadata error: w_wed_smi (${wWedSMI}) + w_wed_cli (${wWedCLI}) + ` +
        `w_wed_ridecimal (${wWedRIDec}) + w_wed_size (${wWedSize}) must equal 1.0.`
      );
    }

    // v2 similarity scalar weights
    const wSimMedium  = parseFloat(coefficients['w_sim_medium']);
    const wSimSubject = parseFloat(coefficients['w_sim_subject']);
    const wSimNetAdj  = parseFloat(coefficients['w_sim_netadj']);
    if (Math.abs(wSimMedium + wSimSubject + wSimNetAdj - 1.0) > 0.0001) {
      throw new Error(
        `Metadata error: w_sim_medium (${wSimMedium}) + w_sim_subject (${wSimSubject}) + ` +
        `w_sim_netadj (${wSimNetAdj}) must equal 1.0.`
      );
    }

    const subjectSSI = parseFloat(height) * parseFloat(width);
    const subjectRIDecimal = parseInt(ri_decimal);

    const filterCounts = [{ label: 'Total Works in Database', count: allRecords.length }];

    // ── Valid pool ────────────────────────────────────────────────────────────
    let pool = allRecords.filter(r =>
      typeof r.appsi      === "number" && r.appsi  > 0 &&
      typeof r.aop        === "number" && r.aop    > 0 &&
      typeof r.ssi        === "number" && r.ssi    > 0 &&
      typeof r.smi        === "number" &&
      typeof r.cli        === "number" &&
      r.ri_integer !== undefined && r.ri_integer !== null &&
      r.ri_decimal !== undefined && r.ri_decimal !== null &&
      r.thumbnailBase64 && r.artistName && r.title &&
      r.height && r.width && r.medium && r.price && r.framed !== undefined
    );

    console.log(`Valid pool: ${pool.length} records with all required fields`);
    if (pool.length < targetQuantity) {
      throw new Error(`Insufficient valid records in database: ${pool.length} found, ${targetQuantity} required.`);
    }

    // ── Phase 1 Step 1 — Artist multiples ────────────────────────────────────
    // Keep highest appsi record per artist across the full valid pool.
    {
      const best = new Map();
      pool.forEach(r => {
        const key = r.artistName.trim().toLowerCase();
        if (!best.has(key) || r.appsi > best.get(key).appsi) {
          best.set(key, r);
        }
      });
      const dedupedPool = Array.from(best.values());
      console.log(`Phase 1 Step 1 — Artist multiples: ${pool.length} → ${dedupedPool.length} records`);
      pool = dedupedPool;
    }
    filterCounts.push({ label: 'Unique Artists Identified', count: pool.length });
    if (pool.length < targetQuantity) {
      throw new Error(`Insufficient comps after artist multiples: ${pool.length} records remain.`);
    }

    // ── Phase 1 Step 2 — RI bracket ──────────────────────────────────────────
    const riMin = Math.max(1, ri_integer - 1);
    const riMax = Math.min(5, ri_integer + 1);
    pool = pool.filter(r => r.ri_integer >= riMin && r.ri_integer <= riMax);
    filterCounts.push({ label: 'Matched by Representational Style', count: pool.length });
    console.log(`Phase 1 Step 2 — RI bracket [${riMin}–${riMax}]: ${pool.length} records`);
    if (pool.length < targetQuantity) {
      throw new Error(`Insufficient comps after RI bracket filter: ${pool.length} records remain.`);
    }

    // ── Phase 1 Step 3 — Medium filter ───────────────────────────────────────
    if (media === 'Oil') {
      pool = pool.filter(r => r.medium === 'Oil');
    } else if (media === 'Acrylic') {
      pool = pool.filter(r => r.medium === 'Acrylic');
    } else {
      pool = pool.filter(r => r.medium !== 'Oil');
    }
    filterCounts.push({ label: 'Filtered by Medium', count: pool.length });
    console.log(`Phase 1 Step 3 — Medium filter (subject: ${media}): ${pool.length} records`);
    if (pool.length < targetQuantity) {
      throw new Error(`Insufficient comps after medium filter: ${pool.length} records remain.`);
    }

    // ── Phase 1 Step 5 — Weighted Euclidean Distance (WED) → targetRangeHigh ─
    // Z-score SMI, CLI, RI decimal, and SSI across the post-RI-bracket pool.
    // Subject z-scores use the same pool stats (pool only, subject not included).
    // WED = √[ wA*(z_smi_s − z_smi_i)² + wB*(z_cli_s − z_cli_i)²
    //          + wC*(z_rid_s − z_rid_i)² + wD*(z_ssi_s − z_ssi_i)² ]
    // Cut to nearest targetRangeHigh records by ascending WED.
    {
      const smiValues = pool.map(r => r.smi);
      const cliValues = pool.map(r => r.cli);
      const ridValues = pool.map(r => parseFloat(r.ri_decimal));
      const ssiValues = pool.map(r => r.ssi);

      const mean = arr => arr.reduce((s, v) => s + v, 0) / arr.length;
      const std  = (arr, m) => {
        const variance = arr.reduce((s, v) => s + Math.pow(v - m, 2), 0) / arr.length;
        return Math.sqrt(variance);
      };

      const smiMean = mean(smiValues); const smiStd = std(smiValues, smiMean);
      const cliMean = mean(cliValues); const cliStd = std(cliValues, cliMean);
      const ridMean = mean(ridValues); const ridStd = std(ridValues, ridMean);
      const ssiMean = mean(ssiValues); const ssiStd = std(ssiValues, ssiMean);

      // Subject z-scores against pool stats
      const zSmiS = smiStd > 0 ? (smi        - smiMean) / smiStd : 0;
      const zCliS = cliStd > 0 ? (cli        - cliMean) / cliStd : 0;
      const zRidS = ridStd > 0 ? (subjectRIDecimal - ridMean) / ridStd : 0;
      const zSsiS = ssiStd > 0 ? (subjectSSI  - ssiMean) / ssiStd : 0;

      const scored = pool.map(r => {
        const zSmiI = smiStd > 0 ? (r.smi              - smiMean) / smiStd : 0;
        const zCliI = cliStd > 0 ? (r.cli              - cliMean) / cliStd : 0;
        const zRidI = ridStd > 0 ? (parseFloat(r.ri_decimal) - ridMean) / ridStd : 0;
        const zSsiI = ssiStd > 0 ? (r.ssi              - ssiMean) / ssiStd : 0;

        const wed = Math.sqrt(
          wWedSMI   * Math.pow(zSmiS - zSmiI, 2) +
          wWedCLI   * Math.pow(zCliS - zCliI, 2) +
          wWedRIDec * Math.pow(zRidS - zRidI, 2) +
          wWedSize  * Math.pow(zSsiS - zSsiI, 2)
        );
        return { ...r, _wed: wed };
      });

      scored.sort((a, b) => a._wed - b._wed);

      console.log(`Phase 1 Step 4 — WED top ${targetRangeHigh} of ${scored.length}:`);
      scored.slice(0, Math.min(5, scored.length)).forEach((r, i) => {
        console.log(`  ${i + 1}. ID=${r.id} WED=${r._wed.toFixed(4)} smi=${r.smi} cli=${r.cli} rid=${r.ri_decimal} ssi=${r.ssi}`);
      });

      pool = scored.slice(0, targetRangeHigh).map(({ _wed, ...r }) => r);
      console.log(`Phase 1 Step 4 — WED cut: kept ${pool.length} records`);
    }
    filterCounts.push({ label: 'Filtered by SMI, CLI, Subject & Size', count: pool.length });
    if (pool.length < targetQuantity) {
      throw new Error(`Insufficient comps after WED filter: ${pool.length} records remain.`);
    }

    // ── Narrative (AI analysis) ───────────────────────────────────────────────
    // Identical to v1 — no changes to narrative generation.
    let aiAnalysis = "";
    if (!skipNarrative) {
      try {
        const promptPath = path.join(__dirname, "public", "prompts", "VALUATION_DESCRIPTION.txt");
        const prompt = fs.readFileSync(promptPath, "utf8").trim();
        if (prompt.length < 50) throw new Error("VALUATION_DESCRIPTION.txt not found or too short");

        const textContent = subjectDescription
          ? `Title: "${title}"\nArtist: "${artist}"\nMedium: ${media}\nArtist's subject description: "${subjectDescription}"`
          : `Title: "${title}"\nArtist: "${artist}"\nMedium: ${media}`;

        let processedImageBase64 = subjectImageBase64;
        let processedImageType   = "image/jpeg";

        try {
          const sharp       = require('sharp');
          const inputBuffer = Buffer.from(subjectImageBase64, 'base64');
          console.log(`v2 original image buffer size: ${(inputBuffer.length / 1024 / 1024).toFixed(2)} MB`);
          const resized = await sharp(inputBuffer)
            .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 90 })
            .toBuffer();
          console.log(`v2 processed image buffer size: ${(resized.length / 1024 / 1024).toFixed(2)} MB`);
          if (resized.length > 4.5 * 1024 * 1024) {
            const recompressed = await sharp(resized).jpeg({ quality: 75 }).toBuffer();
            processedImageBase64 = recompressed.toString('base64');
            console.log(`v2 recompressed image buffer size: ${(recompressed.length / 1024 / 1024).toFixed(2)} MB`);
          } else {
            processedImageBase64 = resized.toString('base64');
          }
          processedImageType = 'image/jpeg';
        } catch (sharpError) {
          console.error("v2 sharp preprocessing failed:", sharpError.message);
          return res.status(500).json({
            error: "We were unable to process your image. Please try a different image or contact support@theartisansascent.com."
          });
        }

        const messages = [{
          role: "user",
          content: [
            { type: "text", text: textContent },
            { type: "image_url", image_url: { url: `data:${processedImageType};base64,${processedImageBase64}` } }
          ]
        }];

        aiAnalysis = await callAI(messages, 300, prompt, false, narrativeTemperature);
        console.log("v2 AI analysis completed successfully");
      } catch (error) {
        console.error("v2 analysis failed:", error.message);
        return res.status(500).json({
          error: "Analysis failed",
          details: error.response?.data?.error?.message || error.message
        });
      }
    }

    // ── Phase 2 Step 1 — Price adjustments on all 40 ─────────────────────────
    const sizeConstant = parseFloat(coefficients['coef_size_constant']);
    const sizeExponent = parseFloat(coefficients['coef_size_exponent']);
    const coef_A       = parseFloat(coefficients['coef_A']);
    const coef_B       = parseFloat(coefficients['coef_B']);
    const coef_C       = parseFloat(coefficients['coef_C']);
    const coef_p5      = parseFloat(coefficients['coef_p5']);
    const coef_p25     = parseFloat(coefficients['coef_p25']);
    const coef_p50     = parseFloat(coefficients['coef_p50']);
    const coef_p75     = parseFloat(coefficients['coef_p75']);
    const coef_p95     = parseFloat(coefficients['coef_p95']);

    if (mediumTable[media] === undefined) {
      throw new Error(`Phase 2: no medium index found for subject medium: ${media}`);
    }
    const subjectMediumIdx          = parseFloat(mediumTable[media]);
    const predictedPPSI_at_subject  = sizeConstant * Math.pow(Math.log(subjectSSI), sizeExponent);

    const adjComps = pool.map(r => {
      if (mediumTable[r.medium] === undefined) {
        throw new Error(`Phase 2: no medium index found for comp medium: ${r.medium} (comp ID: ${r.id})`);
      }
      const compMediumIdx         = parseFloat(mediumTable[r.medium]);
      const mediumAdjPPSI         = r.aoppsi * (subjectMediumIdx / compMediumIdx);
      const predictedPPSI_at_comp = sizeConstant * Math.pow(Math.log(r.ssi), sizeExponent);
      const residualFactor        = mediumAdjPPSI / predictedPPSI_at_comp;
      const adjPPSI               = predictedPPSI_at_subject * residualFactor;
      const adjPrice              = adjPPSI * subjectSSI;
      const compSSI               = r.height * r.width;
      const signs = {
        frame:  r.framed === 'Y' ? '−' : '=',
        size:   compSSI > subjectSSI ? '−' : compSSI < subjectSSI ? '+' : '=',
        medium: compMediumIdx > subjectMediumIdx ? '−' : compMediumIdx < subjectMediumIdx ? '+' : '='
      };
      const netAdjPct = Math.round(((adjPrice / r.price) - 1) * 100);
      console.log(`v2 Comp ${r.id}: aoppsi=${r.aoppsi.toFixed(4)}, mediumAdj=${mediumAdjPPSI.toFixed(4)}, residual=${residualFactor.toFixed(4)}, adjPPSI=${adjPPSI.toFixed(4)}, adjPrice=${adjPrice.toFixed(2)}`);
      return {
        id: r.id, aop: r.aop, aoppsi: r.aoppsi, appsi: r.appsi, ssi: r.ssi,
        framed: r.framed, smi: r.smi, cli: r.cli, ri_integer: r.ri_integer, ri_decimal: r.ri_decimal,
        medium: r.medium, artistName: r.artistName, title: r.title,
        height: r.height, width: r.width, price: r.price, thumbnailBase64: r.thumbnailBase64,
        adjPrice, adjPPSI, residualFactor, netAdjPct, signs
      };
    });

    // ── Phase 2 Step 2 — Similarity scalar → targetQuantity ──────────────────
    // Medium penalty:
    //   0   — exact medium match
    //   0.5 — subject Oil & comp Acrylic, or subject Acrylic & comp Oil
    //   1   — all other mismatches
    //
    // Subject penalty (RI decimal group):
    //   Group A: 0, 8  (Abstract / Geometric)
    //   Group B: 1, 2  (Portrait / Figurative)
    //   Group C: 3, 4, 5 (Landscape / Seascape / Cityscape)
    //   Group D: 6, 7  (Floral / Still Life)
    //   Group E: 9     (Animals — isolated)
    //   0 if same group, 1 if different group
    //
    // netAdjPct: z-scored across adjComps, use absolute value
    //
    // score = wSimMedium * mediumPenalty
    //       + wSimSubject * subjectPenalty
    //       + wSimNetAdj * |z_netAdj|
    // Lower score = better match. Ties broken by higher appsi.

    const riDecimalGroup = dec => {
      const d = parseInt(dec);
      if (d === 0 || d === 8) return 'A';
      if (d === 1 || d === 2) return 'B';
      if (d === 3 || d === 4 || d === 5) return 'C';
      if (d === 6 || d === 7) return 'D';
      if (d === 9) return 'E';
      throw new Error(`v2 similarity scalar: unrecognized ri_decimal value: ${dec}`);
    };

    const mediumPenalty = (subjectMedium, compMedium) => {
      if (subjectMedium === compMedium) return 0;
      if (
        (subjectMedium === 'Oil'     && compMedium === 'Acrylic') ||
        (subjectMedium === 'Acrylic' && compMedium === 'Oil')
      ) return 0.5;
      return 1;
    };

    const subjectGroup = riDecimalGroup(subjectRIDecimal);

    const adjValues   = adjComps.map(c => Math.abs(c.netAdjPct));
    const adjMeanV    = adjValues.reduce((s, v) => s + v, 0) / adjValues.length;
    const adjStdV     = Math.sqrt(adjValues.reduce((s, v) => s + Math.pow(v - adjMeanV, 2), 0) / adjValues.length);

    const scored = adjComps.map(c => {
      const mPenalty = mediumPenalty(media, c.medium);
      const sPenalty = riDecimalGroup(c.ri_decimal) === subjectGroup ? 0 : 1;
      const zAdj     = adjStdV > 0 ? Math.abs(c.netAdjPct) / adjStdV : 0;
      const score    = wSimMedium * mPenalty + wSimSubject * sPenalty + wSimNetAdj * zAdj;
      return { ...c, _score: score };
    });

    scored.sort((a, b) => a._score !== b._score ? a._score - b._score : b.appsi - a.appsi);

    console.log(`v2 Phase 2 Step 2 — Similarity scalar (w_sim_medium=${wSimMedium}, w_sim_subject=${wSimSubject}, w_sim_netadj=${wSimNetAdj}):`);
    scored.forEach((c, i) => {
      console.log(`  ${i + 1}. ID=${c.id} score=${c._score.toFixed(4)} medium=${c.medium} rid=${c.ri_decimal} netAdj=${c.netAdjPct}%`);
    });

    const similarityFiltered = scored.slice(0, targetQuantity).map(({ _score, ...c }) => c);
    filterCounts.push({ label: 'Filtered by Amount of Adjustment', count: similarityFiltered.length });
    console.log(`v2 Phase 2 Step 2 — Similarity filter: kept ${similarityFiltered.length} from ${adjComps.length}`);

    const topComps = similarityFiltered.sort((a, b) => a.id - b.id);

    // ── Phase 2 Step 5 — CoV10: from final 10 comps ──────────────────────────
    // Used to compute strategic price points — anchored to the actual presented comps.
    const prices10     = topComps.map(c => c.adjPrice);
    const mean10       = prices10.reduce((s, v) => s + v, 0) / prices10.length;
    const std10        = Math.sqrt(prices10.reduce((s, v) => s + Math.pow(v - mean10, 2), 0) / (prices10.length - 1));
    const pooledCoV    = std10 / mean10;
    const poolMean     = mean10;
    console.log(`v2 CoV10 (${topComps.length} final comps): mean=${mean10.toFixed(2)}, std=${std10.toFixed(2)}, CoV=${pooledCoV.toFixed(4)}`);

    // ── Reconciliation outputs ────────────────────────────────────────────────
    const adjPrices    = topComps.map(c => c.adjPrice);
    const sortedAdj    = [...adjPrices].sort((a, b) => a - b);
    const mid          = Math.floor(sortedAdj.length / 2);
    const centralValue = sortedAdj.length % 2 !== 0
      ? sortedAdj[mid]
      : (sortedAdj[mid - 1] + sortedAdj[mid]) / 2;

    console.log(`v2 Reconciliation: centralValue=${centralValue.toFixed(2)} (median of ${topComps.length}), CoV10=${pooledCoV.toFixed(4)}, mean10=${poolMean.toFixed(2)}`);

    const premiumValue     = centralValue * (1 + (coef_A * pooledCoV));
    const marketValue      = centralValue * (1 + (coef_B * pooledCoV));
    const competitiveValue = centralValue * (1 + (coef_C * pooledCoV));

    const qPrice = coef => centralValue * (1 + coef * pooledCoV);
    const qLow   = qPrice(coef_p5);
    const qQ1    = qPrice(coef_p25);
    const qQ2    = qPrice(coef_p50);
    const qQ3    = qPrice(coef_p75);
    const qHigh  = qPrice(coef_p95);

    const poolMinSMI = Math.min(...topComps.map(c => c.smi));
    const poolMaxSMI = Math.max(...topComps.map(c => c.smi));
    const poolMinCLI = Math.min(...topComps.map(c => c.cli));
    const poolMaxCLI = Math.max(...topComps.map(c => c.cli));
    const smiBelow   = smi < poolMinSMI;
    const smiAbove   = smi > poolMaxSMI;
    const cliBelow   = cli < poolMinCLI;
    const cliAbove   = cli > poolMaxCLI;
    const isOutlier  = smiBelow || smiAbove || cliBelow || cliAbove;

    console.log(`v2 Strategic prices: competitive=${competitiveValue.toFixed(2)}, market=${marketValue.toFixed(2)}, premium=${premiumValue.toFixed(2)}`);

    res.json({
      topComps, filterCounts, centralValue, pooledCoV,
      competitiveValue, marketValue, premiumValue,
      qLow, qQ1, qQ2, qQ3, qHigh,
      smiBelow, smiAbove, cliBelow, cliAbove, isOutlier,
      metadata: { coefficients: db.metadata.coefficients, medium: db.metadata.medium },
      ...(skipNarrative ? {} : { aiAnalysis: formatAIAnalysisForReport(aiAnalysis) })
    });

  } catch (error) {
    console.error("v2 Valuation request failed:", error.message);
    console.error("v2 Error stack:", error.stack);
    res.status(500).json({
      error: "Valuation processing failed",
      details: error.response?.data?.error?.message || error.message
    });
  }
});





// ====================
// MAINTENANCE MODE ENDPOINTS
// ====================

const MAINTENANCE_CONFIG_PATH = '/mnt/data/maintenance_config.json';

function readMaintenanceConfig() {
  try {
    if (!fs.existsSync(MAINTENANCE_CONFIG_PATH)) {
      const defaultConfig = {
        offline: false,
        lastUpdated: new Date().toISOString()
      };
      fs.writeFileSync(MAINTENANCE_CONFIG_PATH, JSON.stringify(defaultConfig, null, 2));
      console.log('✅ Created new maintenance config file');
      return defaultConfig;
    }
    
    const data = fs.readFileSync(MAINTENANCE_CONFIG_PATH, 'utf8');
    return JSON.parse(data);
  } catch (error) {
    console.error('Error reading maintenance config:', error.message);
    return { offline: false, lastUpdated: new Date().toISOString() };
  }
}

function writeMaintenanceConfig(offline) {
  try {
    const config = {
      offline: offline,
      lastUpdated: new Date().toISOString()
    };
    fs.writeFileSync(MAINTENANCE_CONFIG_PATH, JSON.stringify(config, null, 2));
    console.log(`✅ Maintenance config updated: ${offline ? 'OFFLINE' : 'ONLINE'}`);
    return true;
  } catch (error) {
    console.error('Error writing maintenance config:', error.message);
    return false;
  }
}

// GET endpoint - Check if site is in maintenance mode
app.get('/api/maintenance-status', (req, res) => {
  try {
    const config = readMaintenanceConfig();
    console.log(`📊 Maintenance status check: ${config.offline ? 'OFFLINE' : 'ONLINE'}`);
    res.json({ 
      offline: config.offline,
      timestamp: new Date().toISOString(),
      lastUpdated: config.lastUpdated
    });
  } catch (error) {
    console.error('Error checking maintenance status:', error);
    res.status(500).json({ error: error.message });
  }
});

// POST endpoint - Toggle maintenance mode (admin only)
app.post('/api/maintenance-toggle', (req, res) => {
  try {
    const { password, offline } = req.body;
    console.log(`🔧 Maintenance toggle request received: ${offline ? 'OFFLINE' : 'ONLINE'}`);
    const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'your-secret-password';
    if (password !== ADMIN_PASSWORD) {
      console.log('❌ Unauthorized maintenance toggle attempt');
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const success = writeMaintenanceConfig(offline);
    if (!success) {
      return res.status(500).json({ error: 'Failed to update maintenance status' });
    }
    console.log(`✅ Maintenance mode ${offline ? 'ENABLED' : 'DISABLED'}`);
    res.json({ 
      success: true,
      offline: offline,
      message: `Site is now ${offline ? 'OFFLINE' : 'ONLINE'}`,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error toggling maintenance mode:', error);
    res.status(500).json({ error: error.message });
  }
});

// GET endpoint - Retrieve current active model and valid model list
app.get("/api/model-status", (req, res) => {
  try {
    const modelConfig = readModelConfig();
    if (!modelConfig) {
      return res.json({
        success: true,
        activeModel: null,
        message: "No model configured. Please select a model to activate TAA apps."
      });
    }
    res.json({
      success: true,
      activeModel: modelConfig.activeModel,
      lastUpdated: modelConfig.lastUpdated
    });
  } catch (error) {
    console.error("Error getting model status:", error);
    res.status(500).json({ success: false, error: "Failed to read model status" });
  }
});

// POST endpoint - Switch active model (admin only)
app.post('/api/model-switch', (req, res) => {
  try {
    const { password, model } = req.body;
    console.log(`🤖 Model switch request received: ${model}`);
    const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'your-secret-password';
    if (password !== ADMIN_PASSWORD) {
      console.log('❌ Unauthorized model switch attempt');
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (!VALID_AI_MODELS.includes(model)) {
      console.log(`❌ Invalid model requested: ${model}`);
      return res.status(400).json({ error: `Invalid model. Must be one of: ${VALID_AI_MODELS.join(', ')}` });
    }
    const success = writeModelConfig(model);
    if (!success) {
      return res.status(500).json({ error: 'Failed to update model config' });
    }
    console.log(`✅ Active model switched to: ${model}`);
    res.json({
      success: true,
      activeModel: model,
      message: `Active model switched to ${model}`,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error switching model:', error);
    res.status(500).json({ error: error.message });
  }
});

// ====================
// API ROUTES
// ====================

// Serve full-size images from disk
app.get("/api/records/:id/full-image", (req, res) => {
  try {
    const recordId = parseInt(req.params.id);
    if (isNaN(recordId)) {
      return res.status(400).json({ error: "Invalid record ID" });
    }
    const imagePath = path.join("/mnt/data/images", `record_${recordId}.jpg`);
    if (!fs.existsSync(imagePath)) {
      return res.status(404).json({ error: "Full image not found" });
    }
    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("Access-Control-Allow-Origin", req.headers.origin || "*");
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.sendFile(imagePath);
  } catch (error) {
    console.error("Error serving full image:", error);
    res.status(500).json({ error: "Failed to serve image" });
  }
});

app.get("/api/records/:id/full-image-base64", (req, res) => {
  try {
    const recordId = parseInt(req.params.id);
    if (isNaN(recordId)) {
      return res.status(400).json({ error: "Invalid record ID" });
    }
    const imagePath = path.join("/mnt/data/images", `record_${recordId}.jpg`);
    if (!fs.existsSync(imagePath)) {
      return res.status(404).json({ error: "Full image not found" });
    }
    const imageBuffer = fs.readFileSync(imagePath);
    const base64 = imageBuffer.toString('base64');
    res.json({ base64, imageType: "image/jpeg" });
  } catch (error) {
    console.error("Error serving full image as base64:", error);
    res.status(500).json({ error: "Failed to serve image" });
  }
});

// Generic endpoint for serving prompts
app.get("/prompts/:calculatorType", (req, res) => {
  const { calculatorType } = req.params;
  let promptPath = path.join(__dirname, "public", "prompts", `${calculatorType}_prompt.txt`);
  if (!fs.existsSync(promptPath)) {
    promptPath = path.join(__dirname, "public", "prompts", `${calculatorType}.txt`);
  }
  if (fs.existsSync(promptPath)) {
    res.sendFile(promptPath);
  } else {
    res.status(404).json({
      error: { message: `Prompt for ${calculatorType} not found` }
    });
  }
});

// Legacy endpoints for backward compatibility
app.get("/PromptCalcRI.txt", (req, res) => {
  const promptPath = path.join(__dirname, "public", "prompts", "RI_prompt.txt");
  if (fs.existsSync(promptPath)) {
    res.sendFile(promptPath);
  } else {
    res.redirect("/prompts/RI");
  }
});

app.get("/PromptCalcCLI.txt", (req, res) => {
  const promptPath = path.join(__dirname, "public", "prompts", "CLI_prompt.txt");
  if (fs.existsSync(promptPath)) {
    res.sendFile(promptPath);
  } else {
    res.redirect("/prompts/CLI");
  }
});

app.get("/PromptCalcSMI.txt", (req, res) => {
  const promptPath = path.join(__dirname, "public", "prompts", "SMI_prompt.txt");
  if (fs.existsSync(promptPath)) {
    res.sendFile(promptPath);
  } else {
    res.redirect("/prompts/SMI");
  }
});

app.get("/PromptAnalyzeArt.txt", (req, res) => {
  const promptPath = path.join(__dirname, "public", "prompts", "PromptAnalyzeArt.txt");
  if (fs.existsSync(promptPath)) {
    res.sendFile(promptPath);
  } else {
    res.status(404).json({
      error: { message: "Analyze Art prompt not found" }
    });
  }
});

// ====================
// REVISED ENDPOINT: Convert Bio to Questionnaire Only
// ====================
app.post("/analyze-cli", async (req, res) => {
  try {
    console.log("Received CLI bio-to-questionnaire request");
    const { prompt, artistName, artistResume, temperature: requestedTemp } = req.body;
    const temperature = typeof requestedTemp === "number" ? requestedTemp : DEFAULT_TEMPERATURE;

    if (!artistName) {
      return res.status(400).json({ error: { message: "Artist name is required" } });
    }
    if (!prompt) {
      return res.status(400).json({ error: { message: "Prompt is required" } });
    }

    if (!artistResume || artistResume.trim().length < 10) {
      console.log("Empty or minimal bio provided, returning default questionnaire");
      return res.json({
        questionnaire: {
          education: "none",
          exhibitions: "none",
          awards: "none",
          commissions: "none",
          collections: "none",
          publications: "none",
          institutional: "none"
        },
        source: "default_answers"
      });
    }

    console.log(`Processing bio-to-questionnaire for artist: "${artistName}"`);
    console.log("Sending bio to AI for questionnaire conversion");

    const messages = [
      {
        role: "user",
        content: `Artist: "${artistName}"\n\nArtist Career Information:\n${artistResume}\n\n${prompt}`
      }
    ];

    const systemContent = "You are an expert art career analyst. Analyze the artist's bio and respond with only the requested JSON format.";
    const aiResponse = await callAI(messages, 3000, systemContent, true, temperature);

    const requiredFields = ["education", "exhibitions", "awards", "commissions", "collections", "publications", "institutional"];
    const missingFields = requiredFields.filter(field => !aiResponse[field]);

    if (missingFields.length > 0) {
      console.log(`AI response missing fields: ${missingFields.join(", ")}`);
      return res.status(500).json({
        error: { message: `AI analysis incomplete: missing ${missingFields.join(", ")}` }
      });
    }

    console.log("Sending questionnaire response to frontend");
    res.json({ questionnaire: aiResponse, source: "ai_converted" });
  } catch (error) {
    console.error("Error in bio-to-questionnaire conversion:", error.message);
    res.status(500).json({ error: { message: error.message || "Bio analysis failed" } });
  }
});

app.post("/generate-career-summary", async (req, res) => {
  try {
    console.log("Received career summary request");
    const questionnaire = req.body;
    const { artistName, temperature: requestedTemp } = req.body;
    const temperature = typeof requestedTemp === "number" ? requestedTemp : DEFAULT_TEMPERATURE;

    const requiredFields = ["education", "exhibitions", "awards", "commissions", "collections", "publications", "institutional"];
    const missingFields = requiredFields.filter(field => !questionnaire[field]);

    if (missingFields.length > 0) {
      return res.status(400).json({
        error: { message: `Missing questionnaire fields: ${missingFields.join(", ")}` }
      });
    }

    const summaryPrompt = `
Based on the following artist career questionnaire responses, write a neutral and academic 1-2 sentence summary about ${artistName}'s career accomplishments.

IMPORTANT: Use a conversational tone with neutral emotional valence, suitable for an academic audience. Be truthful and straightforward. Write in the 3rd person, referring to the artist by name. Focus on their accomplishments and frame any gaps as opportunities for development.

Guidelines:
- Use conversational tone with neutral emotional valence
- Write for an academic audience  
- Write in 3rd person using the artist's name
- Be straightforward about current accomplishments
- Frame gaps as "opportunities" or "potential for development"
- Avoid flowery or overly enthusiastic language
- Keep tone professional but accessible

Artist: ${artistName}

Questionnaire Responses:
- Art Education: ${questionnaire.education}
- Exhibitions: ${questionnaire.exhibitions}  
- Awards & Competitions: ${questionnaire.awards}
- Commissions: ${questionnaire.commissions}
- Collections: ${questionnaire.collections}
- Publications: ${questionnaire.publications}
- Institutional Interest: ${questionnaire.institutional}

Write exactly 1-2 sentences about ${artistName}'s current career level using neutral, academic language that acknowledges accomplishments and notes development opportunities.`;

    console.log("Generating diplomatic career summary in 3rd person");

    const messages = [{ role: "user", content: summaryPrompt }];
    const systemContent = `You are an art career analyst writing about ${artistName}. Use a neutral, academic tone that is conversational but not flowery. Be straightforward and professional.`;
    const summaryText = await callAI(messages, 200, systemContent, false, temperature);

    console.log("Diplomatic career summary generated successfully");
    res.json({ summary: summaryText.trim() });
  } catch (error) {
    console.error("Error generating career summary:", error.message);
    res.status(500).json({ error: { message: "Failed to generate career summary: " + error.message } });
  }
});

// ====================================================================================
// ENDPOINT: SKILL MASTERY INDEX (SMI) - REPRESENTATIONAL CLASS + PAIRWISE ANCHORS
// ====================================================================================

// Sends a coded SMI error to the customer and logs the full detail.
function sendSMIError(res, httpStatus, code, detail) {
  const shortText = SMI_ERROR_CODES[code];
  if (shortText === undefined) {
    throw new Error(`sendSMIError: unknown SMI error code ${code} (detail: ${detail})`);
  }
  console.error(`/analyze-smi SMI-${code}: ${detail}`);
  return res.status(httpStatus).json({
    error: {
      code,
      message: `${shortText} Please email support@theartisansascent.com and refer to Error Code ${code}.`
    }
  });
}

app.post("/analyze-smi", async (req, res) => {
  try {
    console.log("Received SMI analysis request");

    // Verify anchors are loaded
    try {
      assertAnchorsReady("/analyze-smi");
    } catch (err) {
      return sendSMIError(res, 503, 301, err.message);
    }

    const { image, imageType, artTitle, artistName } = req.body;

    if (!image) {
      return sendSMIError(res, 400, 302, "request has no image");
    }

    const validImageTypes = ["image/jpeg", "image/jpg", "image/png"];
    if (!imageType) {
      return sendSMIError(res, 400, 303, "request has no imageType");
    }
    if (!validImageTypes.includes(imageType.toLowerCase())) {
      return sendSMIError(res, 400, 303, `unsupported imageType: ${imageType}`);
    }

    if (typeof artTitle !== "string" || artTitle.trim().length === 0) {
      return sendSMIError(res, 400, 304, "request has no artTitle");
    }

    console.log(`Processing SMI for: "${artTitle}" by ${artistName}`);

    // Preprocess image
    let processedImageBase64;
    try {
      const inputBuffer = Buffer.from(image, "base64");
      console.log(`Original image buffer size: ${(inputBuffer.length / 1024 / 1024).toFixed(2)} MB`);
      const resized = await sharp(inputBuffer)
        .resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 90 })
        .toBuffer();
      console.log(`Processed image buffer size: ${(resized.length / 1024 / 1024).toFixed(2)} MB`);
      if (resized.length > 4.5 * 1024 * 1024) {
        const recompressed = await sharp(resized).jpeg({ quality: 75 }).toBuffer();
        processedImageBase64 = recompressed.toString("base64");
        console.log(`Recompressed image buffer size: ${(recompressed.length / 1024 / 1024).toFixed(2)} MB`);
      } else {
        processedImageBase64 = resized.toString("base64");
      }
    } catch (sharpError) {
      return sendSMIError(res, 500, 305, `sharp preprocessing failed: ${sharpError.message}`);
    }

    let result;
    try {
      result = await computeSMI(processedImageBase64, artTitle, `"${artTitle}" by ${artistName}`, getActiveSMIModel());
    } catch (err) {
      if (err.smiCode !== undefined) {
        const httpStatus = err.smiCode === 301 ? 503 : 500;
        return sendSMIError(res, httpStatus, err.smiCode, err.message);
      }
      return sendSMIError(res, 500, 399, `uncoded error in computeSMI: ${err.stack}`);
    }

    console.log(`SMI result: ${result.smi}`, JSON.stringify(result.version));
    res.json({
      smi: result.smi,
      justification: result.justification,
      rc: result.rc,
      smi_rc_votes: result.rcVotes,
      smi_rc_disagreement: result.rcDisagreement,
      smi_contradiction: result.contradiction,
      smi_contradiction_detail: result.contradictionDetail,
      smi_version: result.version,
      comparisons: result.comparisons
    });

  } catch (error) {
    return sendSMIError(res, 500, 399, `unexpected error in /analyze-smi: ${error.stack}`);
  }
});

// ====================================================================================
// SMI ANCHOR TEST (Maintenance): score each anchor as if it were a customer painting,
// on a named AI model, without changing the site's active model.
// ====================================================================================

// The engines the anchor test runs on: every model the Admin model picker allows.
app.get("/api/smi/anchor-test/models", (req, res) => {
  res.json({ models: VALID_AI_MODELS });
});

// Scores one anchor (e.g. "rc2_4") on one model through the full normal SMI pipeline.
app.post("/api/smi/anchor-test/run", async (req, res) => {
  const { model, anchor } = req.body;
  if (typeof model !== "string" || !VALID_AI_MODELS.includes(model)) {
    return sendSMIError(res, 400, 310, `anchor test: invalid model "${model}"`);
  }
  if (typeof anchor !== "string") {
    return sendSMIError(res, 400, 399, "anchor test: anchor name is missing");
  }
  const match = anchor.match(/^rc([1-3])_([1-5])$/);
  if (match === null) {
    return sendSMIError(res, 400, 399, `anchor test: invalid anchor name "${anchor}"`);
  }
  const expectedClass = parseInt(match[1], 10);
  const expectedLevel = parseInt(match[2], 10);

  try {
    assertAnchorsReady("anchor test");
  } catch (err) {
    return sendSMIError(res, 503, 301, err.message);
  }

  try {
    // Same image the scorer sees as the anchor; title "Untitled" so the file name
    // (which reveals class and level) is never shown to the AI.
    const subjectBase64 = anchorImages[expectedClass][expectedLevel].base64;
    const result = await computeSMI(subjectBase64, "Untitled", `anchor test ${anchor} on ${model}`, model);
    res.json({
      anchor,
      model,
      expectedClass,
      expectedLevel,
      smi: result.smi,
      rc: result.rc,
      rcVotes: result.rcVotes,
      rcDisagreement: result.rcDisagreement,
      contradiction: result.contradiction,
      contradictionDetail: result.contradictionDetail,
      runRawScores: result.runRawScores,
      version: result.version
    });
  } catch (err) {
    if (err.smiCode !== undefined) {
      return sendSMIError(res, err.smiCode === 301 ? 503 : 500, err.smiCode, `anchor test ${anchor} on ${model}: ${err.message}`);
    }
    return sendSMIError(res, 500, 399, `anchor test ${anchor} on ${model}: uncoded error: ${err.stack}`);
  }
});

// SMI repeat test: scores one database record on a named engine, exactly like
// the batch SMI, but saves nothing. Used to compare engines' repeatability.
app.post("/api/smi/repeat-test/run", async (req, res) => {
  const { model, recordId } = req.body;
  if (typeof model !== "string" || !VALID_AI_MODELS.includes(model)) {
    return sendSMIError(res, 400, 310, `repeat test: invalid model "${model}"`);
  }
  const id = parseInt(recordId, 10);
  if (isNaN(id)) {
    return sendSMIError(res, 400, 399, `repeat test: invalid recordId "${recordId}"`);
  }
  try {
    assertAnchorsReady("repeat test");
  } catch (err) {
    return sendSMIError(res, 503, 301, err.message);
  }
  try {
    const record = readDatabase().records.find(r => parseInt(r.id) === id);
    if (record === undefined) {
      return sendSMIError(res, 404, 399, `repeat test: record ${id} not found`);
    }
    if (typeof record.title !== "string" || record.title.trim().length === 0) {
      return sendSMIError(res, 400, 304, `repeat test: record ${id} has no title`);
    }
    const subjectBase64 = await anchorFinderRecordImage(id);
    const result = await computeSMI(subjectBase64, record.title, `repeat test record ${id} on ${model}`, model);
    res.json({
      recordId: id,
      model,
      smi: result.smi,
      rc: result.rc,
      rcVotes: result.rcVotes,
      rcDisagreement: result.rcDisagreement,
      contradiction: result.contradiction,
      runRawScores: result.runRawScores
    });
  } catch (err) {
    if (err.smiCode !== undefined) {
      return sendSMIError(res, err.smiCode === 301 ? 503 : 500, err.smiCode, `repeat test record ${id} on ${model}: ${err.message}`);
    }
    return sendSMIError(res, 500, 399, `repeat test record ${id} on ${model}: uncoded error: ${err.stack}`);
  }
});

// Error handler function
function handleApiError(error, res) {
  console.error("Error in API endpoint:", error);
  if (error.response) {
    console.error("Response status:", error.response.status);
    console.error("Response headers:", error.response.headers);
    console.error("Response data:", JSON.stringify(error.response.data));
  } else if (error.request) {
    console.error("No response received:", error.request);
  } else {
    console.error("Error setting up request:", error.message);
  }
  const errorMessage = error.response?.data?.error?.message || error.message || "An unknown error occurred";
  res.status(500).json({ error: { message: errorMessage, details: error.toString() } });
}

// Endpoint for Representational Index (RI) analysis
app.post("/analyze-ri", async (req, res) => {
  try {
    console.log("Received RI analyze request");
    const { prompt, image, imageType, artTitle, artistName, userDecimal, temperature: requestedTemp } = req.body;
    const temperature = typeof requestedTemp === "number" ? requestedTemp : DEFAULT_TEMPERATURE;

    const validImageTypes = ["image/jpeg", "image/jpg", "image/png"];
    if (!imageType) {
      console.log("Missing imageType in /analyze-ri request");
      return res.status(400).json({
        error: { message: "Image type is required. Please contact support@theartisansascent.com if this problem persists." }
      });
    }
    if (!validImageTypes.includes(imageType.toLowerCase())) {
      console.log(`Invalid imageType in /analyze-ri request: ${imageType}`);
      return res.status(400).json({
        error: { message: `Unsupported image type: ${imageType}. Please upload a JPEG or PNG file.` }
      });
    }
    const validImageType = imageType;

    if (!prompt) {
      console.log("Missing prompt in request");
      return res.status(400).json({ error: { message: "Prompt is required" } });
    }
    if (!image) {
      console.log("Missing image in request");
      return res.status(400).json({ error: { message: "Image is required" } });
    }

    if (userDecimal === undefined || userDecimal === null) {
      console.log("Missing userDecimal in request");
      return res.status(400).json({ error: { message: "Subject category selection is required" } });
    }
    const userDecimalInt = parseInt(userDecimal);
    if (isNaN(userDecimalInt) || userDecimalInt < 0 || userDecimalInt > 9) {
      console.log(`Invalid userDecimal: ${userDecimal}`);
      return res.status(400).json({ error: { message: "Invalid subject category selection" } });
    }

    console.log(`Processing RI request for artwork: "${artTitle}" by ${artistName}`);
    console.log(`Prompt length: ${prompt.length} characters, userDecimal: ${userDecimalInt}`);

    let processedImageBase64 = image;
    let processedImageType = validImageType;

    try {
      const sharp = require('sharp');
      const inputBuffer = Buffer.from(image, 'base64');
      console.log(`RI original image buffer size: ${(inputBuffer.length / 1024 / 1024).toFixed(2)} MB`);
      const resized = await sharp(inputBuffer)
        .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 90 })
        .toBuffer();
      console.log(`RI processed image buffer size: ${(resized.length / 1024 / 1024).toFixed(2)} MB`);
      if (resized.length > 4.5 * 1024 * 1024) {
        const recompressed = await sharp(resized).jpeg({ quality: 75 }).toBuffer();
        processedImageBase64 = recompressed.toString('base64');
        console.log(`RI recompressed image buffer size: ${(recompressed.length / 1024 / 1024).toFixed(2)} MB`);
      } else {
        processedImageBase64 = resized.toString('base64');
      }
      processedImageType = 'image/jpeg';
    } catch (sharpError) {
      console.error("analyze-ri sharp preprocessing failed:", sharpError.message);
      return res.status(500).json({
        error: { message: "We were unable to process your image. Please try a different image or contact support@theartisansascent.com." }
      });
    }

    console.log("Sending request to AI for RI analysis");

    const messages = [
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:${processedImageType};base64,${processedImageBase64}` } },
          { type: "text", text: prompt }
        ]
      }
    ];

    const systemContent = "You are an expert fine art analyst specializing in evaluating representational accuracy. Respond with ONLY valid JSON.";

    let aiResponse;
    try {
      aiResponse = await callAI(messages, 2000, systemContent, true, temperature);
      console.log("RI Analysis completed successfully");
    } catch (error) {
      console.log("AI request failed:", error.message);
      return res.status(500).json({ error: { message: "AI analysis failed: " + error.message } });
    }

    const requiredRiFields = ['ri_integer', 'category', 'summary', 'ri_explanation'];
    for (const field of requiredRiFields) {
      if (aiResponse[field] === undefined || aiResponse[field] === null) {
        console.error(`RI response missing required field: ${field}`);
        return res.status(500).json({ error: { message: `AI returned incomplete response — missing field: ${field}` } });
      }
    }

    const riInteger = parseInt(aiResponse.ri_integer);
    if (isNaN(riInteger) || riInteger < 1 || riInteger > 5) {
      console.error(`Invalid ri_integer: ${aiResponse.ri_integer}`);
      return res.status(500).json({ error: { message: `AI returned invalid ri_integer: ${aiResponse.ri_integer}. Must be 1–5.` } });
    }

    const riDecimal = riInteger <= 2 ? 0 : userDecimalInt;
    const riScore = parseFloat(`${riInteger}.${riDecimal}`);

    const subjectCategoryMap = {
      0: 'None (abstract)', 1: 'Portrait', 2: 'Figurative', 3: 'Landscape',
      4: 'Seascape', 5: 'Cityscape', 6: 'Floral', 7: 'Still Life',
      8: 'Geometric / Patterns', 9: 'Animals'
    };
    const subjectCategoryName = subjectCategoryMap[riDecimal];

    const subjectLine = riInteger >= 3
      ? `<p class="ri-meta"><strong>Subject:</strong> ${subjectCategoryName}</p>`
      : '';

    const markdownReport = `
<p class="ri-meta"><strong>RI Category:</strong> ${aiResponse.category}</p>
${subjectLine}

### Analysis
${aiResponse.ri_explanation}

<div class="final-smi"><h2>Representational Index (RI): ${riScore.toFixed(1)}</h2></div>
`;

    console.log(`Sending RI analysis response: integer=${riInteger}, decimal=${riDecimal}, score=${riScore}`);
    res.json({
      analysis:         markdownReport.trim(),
      ri_score:         riScore,
      ri_integer:       riInteger,
      ri_decimal:       riDecimal,
      category:         aiResponse.category,
      subject_category: subjectCategoryName
    });
  } catch (error) {
    console.error("Unexpected error in RI analysis:", error);
    res.status(500).json({ error: { message: "Internal server error during analysis" } });
  }
});

// =======================================
// ART VALUATION SYSTEM API ENDPOINTS
// =======================================

const DB_PATH = '/mnt/data/art_database.json';

function encodeImageWithMime(buffer, originalName) {
  const mimeType = mime.lookup(originalName) || "image/jpeg";
  const base64 = buffer.toString("base64");
  return { imageBase64: `data:${mimeType};base64,${base64}`, mimeType };
}

function readDatabase() {
  try {
    if (!fs.existsSync(DB_PATH)) {
      throw new Error("Database file not found. The system cannot operate without its database. Please contact support@theartisansascent.com.");
    }
    const data = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    if (Array.isArray(data.records)) {
      data.records.forEach(record => {
        if (record.imageBase64 && !record.imageMimeType) {
          record.imageMimeType = 'image/jpeg';
        }
      });
    }
    return data;
  } catch (error) {
    console.error('Error reading database:', error);
    throw new Error('Database error: ' + error.message);
  }
}

function writeDatabase(data) {
  try {
    console.log(`Writing to database: ${DB_PATH}, records: ${data.records.length}`);
    const dbDir = path.dirname(DB_PATH);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
      console.log(`Created directory: ${dbDir}`);
    }
    if (fs.existsSync(DB_PATH)) {
      fs.chmodSync(DB_PATH, 0o666);
      console.log(`Set permissions to 666 for ${DB_PATH}`);
    }
    fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2), { flag: 'w' });
    console.log(`Database write successful`);
  } catch (error) {
    console.error(`Error writing database: ${error.message}, stack: ${error.stack}`);
    throw new Error(`Failed to write database: ${error.message}`);
  }
}

function recalculateAllDerivedFields(data) {
  data.records.forEach(record => {
    calculateDerivedFields(record, data.metadata);
  });
  return data;
}

function calculateRSquared(points, constant, exponent) {
  let sumResidualSquared = 0;
  let sumTotalSquared = 0;
  const meanY = points.reduce((sum, p) => sum + p.y, 0) / points.length;
  for (const point of points) {
    const predicted = constant * Math.pow(point.x, exponent);
    sumResidualSquared += Math.pow(point.y - predicted, 2);
    sumTotalSquared += Math.pow(point.y - meanY, 2);
  }
  return 1 - (sumResidualSquared / sumTotalSquared);
}

// ====================================================
// DATA ACCESS ENDPOINTS
// ====================================================

// POST /api/admin/flag-pending-records
// One-time fix: sets pendingScores=true for a hardcoded list of record IDs.
app.post('/api/admin/flag-pending-records', (req, res) => {
  try {
    const targetIds = [748,1354,1837,1991,2138,2155,2210,2445,2557,2830,2862,2904,2943,3130];
    const data = readDatabase();
    const flagged = [];
    const notFound = [];
    for (const id of targetIds) {
      const record = data.records.find(r => parseInt(r.id) === id);
      if (record) {
        record.pendingScores = true;
        flagged.push(id);
      } else {
        notFound.push(id);
      }
    }
    writeDatabase(data);
    res.json({ flagged, notFound, message: `Flagged ${flagged.length} records as pending. Not found: ${notFound.length}` });
  } catch (err) {
    console.error('flag-pending-records error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/create-backup', async (req, res) => {
  try {
    const dbPath = '/mnt/data/art_database.json';
    const imagesDir = '/mnt/data/images';
    const backupDir = '/mnt/data';
    const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
    const backupFileName = `backup_art_database_${timestamp}.zip`;
    const backupPath = path.join(backupDir, backupFileName);

    const data = JSON.parse(fs.readFileSync(dbPath, 'utf-8'));
    console.log(`Creating backup with ${data.records.length} records`);

    const output = fs.createWriteStream(backupPath);
    const archive = archiver('zip', { zlib: { level: 9 } });
    let missingImageCount = 0;

    return new Promise((resolve, reject) => {
      output.on('close', () => {
        const publicUrl = `/download/${backupFileName}`;
        console.log(`✅ Backup created: ${backupFileName} (${archive.pointer()} bytes)`);
        if (missingImageCount > 0) {
          console.log(`⚠️ Warning: ${missingImageCount} records had missing full images`);
        }
        resolve(res.json({ 
          message: `Backup created: ${backupFileName}`, 
          downloadUrl: publicUrl,
          warnings: missingImageCount > 0 ? `${missingImageCount} records had missing full images` : null
        }));
      });
      output.on('error', (err) => {
        console.error('❌ Backup output stream error:', err);
        reject(res.status(500).json({ error: 'Failed to create backup file.' }));
      });
      archive.on('error', (err) => {
        console.error('❌ Archive creation error:', err);
        reject(res.status(500).json({ error: 'Failed to create backup archive.' }));
      });
      archive.pipe(output);
      archive.file(dbPath, { name: 'art_database.json' });
      data.records.forEach(record => {
        const imagePath = path.join(imagesDir, `record_${record.id}.jpg`);
        if (fs.existsSync(imagePath)) {
          archive.file(imagePath, { name: `images/record_${record.id}.jpg` });
        } else {
          console.log(`⚠️ Warning: Missing full image for record ${record.id}`);
          missingImageCount++;
        }
      });
      archive.finalize();
    });

  } catch (err) {
    console.error("❌ Failed to create backup:", err);
    res.status(500).json({ error: "Failed to create backup: " + err.message });
  }
});

// GET all records
app.get("/api/records", (req, res) => {
  try {
    const data = readDatabase();
    const includeInactive = req.query.inactive === 'true';
    let records = data.records;
    if (!includeInactive) {
      records = records.filter(record => record.isActive !== false);
    }
    res.json(records);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET statistical information
app.get("/api/stats", (req, res) => {
  try {
    const data = readDatabase();
    const totalRecords = data.records.length;
    const incompleteRecords = [];
    data.records.forEach(record => {
      const requiredFields = ['ri_integer', 'ri_decimal', 'cli', 'ssi', 'aop', 'aoppsi', 'appsi'];
      const missingFields = [];
      requiredFields.forEach(field => {
        const value = record[field];
        if (field === 'ri_decimal') {
          if (value === null || value === undefined) missingFields.push(field);
        } else {
          if (value === null || value === undefined || value === 0) missingFields.push(field);
        }
      });
      if (missingFields.length > 0) {
        incompleteRecords.push(record.id);
      }
    });
    res.json({
      totalRecords: totalRecords,
      missingRequiredFields: incompleteRecords.length,
      missingRequiredFieldsIds: incompleteRecords,
      lastUpdated: data.metadata.lastUpdated
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.patch("/api/records/:id/image", async (req, res) => {
  console.log(`PATCH /api/records/${req.params.id}/image called`);
  try {
    const recordId = parseInt(req.params.id);
    if (isNaN(recordId)) {
      return res.status(400).json({ error: "Invalid record ID" });
    }
    const { imageBase64 } = req.body;
    if (!imageBase64 || typeof imageBase64 !== "string" || !imageBase64.startsWith("data:image")) {
      return res.status(400).json({ error: "Invalid or missing Base64 image data" });
    }
    const data = readDatabase();
    const record = data.records.find(r => r.id === recordId);
    if (!record) {
      return res.status(404).json({ error: "Record not found" });
    }
    const mimeMatch = imageBase64.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
    const mimeType = mimeMatch ? mimeMatch[1] : "image/jpeg";
    try {
      const base64Data = imageBase64.replace(/^data:image\/\w+;base64,/, '');
      const imageBuffer = Buffer.from(base64Data, 'base64');
      const imagePath = path.join("/mnt/data/images", `record_${recordId}.jpg`);
      await sharp(imageBuffer).jpeg({ quality: 90 }).toFile(imagePath);
      console.log(`Full image saved: ${imagePath}`);
      const thumbnailBuffer = await sharp(imageBuffer)
        .resize(120, 120, { fit: 'inside' })
        .jpeg({ quality: 70 })
        .toBuffer();
      record.thumbnailBase64 = `data:image/jpeg;base64,${thumbnailBuffer.toString('base64')}`;
      record.imageMimeType = mimeType;
      console.log(`Thumbnail generated for record ${recordId}`);
      delete record.imageBase64;
      writeDatabase(data);
      res.json({ success: true, recordId: record.id, mimeType });
    } catch (imgError) {
      console.error('Image processing failed:', imgError.message);
      res.status(500).json({ error: 'Image processing failed: ' + imgError.message });
    }
  } catch (error) {
    console.error("Error patching imageBase64:", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/records/:id/image", (req, res) => {
  try {
    const recordId = parseInt(req.params.id);
    const data = readDatabase();
    const record = data.records.find(r => r.id === recordId);
    if (!record || !record.imageBase64) {
      return res.status(404).json({ error: "Image not found" });
    }
    const match = record.imageBase64.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.*)$/);
    if (!match) {
      return res.status(500).json({ error: "Malformed imageBase64 format" });
    }
    const mimeType = match[1];
    const imageData = Buffer.from(match[2], "base64");
    res.setHeader("Content-Type", mimeType);
    res.send(imageData);
  } catch (error) {
    console.error("Image fetch error:", error);
    res.status(500).json({ error: error.message });
  }
});

// GET single record by ID
app.get("/api/records/:id", (req, res) => {
  try {
    const recordId = parseInt(req.params.id);
    if (isNaN(recordId)) {
      return res.status(400).json({ error: 'Invalid record ID' });
    }
    const data = readDatabase();
    const record = data.records.find(r => r.id === recordId);
    if (!record) {
      return res.status(404).json({ error: 'Record not found' });
    }
    res.json(record);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// GET all metadata (coefficients + medium multipliers)
app.get("/api/coefficients", (req, res) => {
  try {
    const data = readDatabase();
    const metadata = {
      coefficients: data.metadata.coefficients !== undefined && data.metadata.coefficients !== null
        ? data.metadata.coefficients
        : (() => { throw new Error('Database metadata.coefficients is missing.'); })(),
      medium: data.metadata.medium || {},
      mobileApp: data.metadata.mobileApp || {},
      lastUpdated: data.metadata.lastUpdated,
      lastCalculated: data.metadata.lastCalculated
    };
    res.json(metadata);
  } catch (error) {
    console.error('Error loading metadata:', error);
    res.status(500).json({ error: error.message });
  }
});

// ====================================================================================
// POST /api/admin/replace-database — Restore database and images from a ZIP backup.
// Accepts a multipart/form-data upload with field name "backup".
// Streams the file directly to disk via multer — no base64, no memory bloat.
// Supports files of 150MB+ without hitting the express.json 50MB body limit.
// ====================================================================================
app.post('/api/admin/replace-database', uploadBackup.single('backup'), async (req, res) => {
  const tempDir = '/mnt/data/temp_restore';
  const dbPath = '/mnt/data/art_database.json';
  const imagesDir = '/mnt/data/images';
  const backupDbPath = `${dbPath}.backup_${Date.now()}`;
  const backupImagesDir = `${imagesDir}_backup_${Date.now()}`;
  let uploadedFilePath = null;

  try {
    console.log('Starting full database and images restore from ZIP');

    if (!req.file) {
      return res.status(400).json({ error: "No backup file received. Please upload a ZIP file." });
    }

    uploadedFilePath = req.file.path;
    console.log(`ZIP uploaded to: ${uploadedFilePath} (${(req.file.size / 1024 / 1024).toFixed(2)} MB)`);

    // Step 1: Extract ZIP from uploaded temp file
    console.log('Extracting ZIP file...');
    await new Promise((resolve, reject) => {
      fs.createReadStream(uploadedFilePath)
        .pipe(unzipper.Extract({ path: tempDir }))
        .on('close', resolve)
        .on('error', reject);
    });

    // Step 2: Validate extracted contents
    const extractedDbPath = path.join(tempDir, 'art_database.json');
    const extractedImagesDir = path.join(tempDir, 'images');

    if (!fs.existsSync(extractedDbPath)) {
      throw new Error('Invalid backup: art_database.json not found in ZIP');
    }

    console.log('Validating database structure...');
    const restoredData = JSON.parse(fs.readFileSync(extractedDbPath, 'utf-8'));

    if (!restoredData.records || !Array.isArray(restoredData.records)) {
      throw new Error('Invalid backup: missing or invalid records array');
    }

    console.log(`Validated database with ${restoredData.records.length} records`);

    // Step 3: Create safety backups of current data
    console.log('Creating safety backups of current data...');
    if (fs.existsSync(dbPath)) {
      fs.copyFileSync(dbPath, backupDbPath);
    }
    if (fs.existsSync(imagesDir)) {
      fs.cpSync(imagesDir, backupImagesDir, { recursive: true });
    }

    // Step 4: Restore database
    console.log('Restoring database...');
    fs.writeFileSync(dbPath, JSON.stringify(restoredData, null, 2));

    // Step 5: Restore images
    console.log('Restoring images...');
    if (fs.existsSync(imagesDir)) {
      fs.rmSync(imagesDir, { recursive: true });
    }
    fs.mkdirSync(imagesDir, { recursive: true });

    let restoredImageCount = 0;
    let missingImageCount = 0;

    if (fs.existsSync(extractedImagesDir)) {
      const imageFiles = fs.readdirSync(extractedImagesDir);
      for (const filename of imageFiles) {
        const sourcePath = path.join(extractedImagesDir, filename);
        const destPath = path.join(imagesDir, filename);
        try {
          fs.copyFileSync(sourcePath, destPath);
          restoredImageCount++;
        } catch (err) {
          console.error(`Failed to restore image ${filename}:`, err);
          throw new Error(`Failed to restore image ${filename}: ${err.message}`);
        }
      }
    }

    // Verify all records have corresponding images
    restoredData.records.forEach(record => {
      const imagePath = path.join(imagesDir, `record_${record.id}.jpg`);
      if (!fs.existsSync(imagePath)) {
        console.log(`⚠️ Warning: Record ${record.id} has no corresponding full image`);
        missingImageCount++;
      }
    });

    // Step 6: Cleanup
    console.log('Cleaning up temporary files...');
    if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true });
    if (fs.existsSync(backupDbPath)) fs.unlinkSync(backupDbPath);
    if (fs.existsSync(backupImagesDir)) fs.rmSync(backupImagesDir, { recursive: true });

    console.log('✅ Restore completed successfully');
    res.json({ 
      message: "Database and images restored successfully.",
      recordCount: restoredData.records.length,
      restoredImages: restoredImageCount,
      missingImages: missingImageCount,
      warnings: missingImageCount > 0 ? `${missingImageCount} records have no corresponding full image` : null
    });

  } catch (error) {
    // ROLLBACK: Restore from safety backups
    console.error('❌ Restore failed, rolling back changes:', error.message);
    try {
      if (fs.existsSync(backupDbPath)) {
        fs.copyFileSync(backupDbPath, dbPath);
        fs.unlinkSync(backupDbPath);
        console.log('✅ Database rollback completed');
      }
      if (fs.existsSync(backupImagesDir)) {
        if (fs.existsSync(imagesDir)) fs.rmSync(imagesDir, { recursive: true });
        fs.cpSync(backupImagesDir, imagesDir, { recursive: true });
        fs.rmSync(backupImagesDir, { recursive: true });
        console.log('✅ Images rollback completed');
      }
    } catch (rollbackError) {
      console.error('❌ Rollback failed:', rollbackError.message);
    }
    // Cleanup temp dir and uploaded file
    if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true });
    if (uploadedFilePath && fs.existsSync(uploadedFilePath)) fs.unlinkSync(uploadedFilePath);

    res.status(500).json({ error: "Failed to restore database and images: " + error.message });
  }
});

app.post('/api/records/batch-delete', (req, res) => {
  try {
    const { recordIds } = req.body;
    const data = readDatabase();
    const initialCount = data.records.length;
    const updatedRecords = data.records.filter(record => !recordIds.includes(record.id));
    const deletedCount = initialCount - updatedRecords.length;
    data.records = updatedRecords;
    data.metadata.lastUpdated = new Date().toISOString();
    writeDatabase(data);
    recordIds.forEach(id => {
      const imagePath = path.join('/mnt/data/images', `record_${id}.jpg`);
      if (fs.existsSync(imagePath)) {
        fs.unlinkSync(imagePath);
        console.log(`Deleted image file: ${imagePath}`);
      }
    });
    console.log(`✅ Batch deleted ${deletedCount} records: ${recordIds.join(', ')}`);
    res.json({ success: true, deletedCount: deletedCount, remainingRecords: updatedRecords.length });
  } catch (error) {
    console.error('❌ Batch delete failed:', error);
    res.status(500).json({ error: 'Batch delete failed' });
  }
});

// MUST be registered before DELETE /api/records/:id
app.delete("/api/records/remove-cli1", (req, res) => {
  try {
    const data = readDatabase();
    const toDelete = data.records.filter(r =>
      r.cli !== null && r.cli !== undefined && parseFloat(r.cli) === 1.0
    );
    if (toDelete.length === 0) {
      console.log("remove-cli1: no records with CLI = 1.0 found.");
      return res.json({ deletedCount: 0 });
    }
    const idsToDelete = toDelete.map(r => r.id);
    data.records = data.records.filter(r => !idsToDelete.includes(r.id));
    data.metadata.lastUpdated = new Date().toISOString();
    writeDatabase(data);
    idsToDelete.forEach(id => {
      const imagePath = path.join('/mnt/data/images', `record_${id}.jpg`);
      if (fs.existsSync(imagePath)) {
        fs.unlinkSync(imagePath);
        console.log(`remove-cli1: deleted image file ${imagePath}`);
      }
    });
    console.log(`remove-cli1: deleted ${toDelete.length} record(s) with CLI = 1.0 (IDs: ${idsToDelete.join(', ')})`);
    res.json({ deletedCount: toDelete.length });
  } catch (error) {
    console.error("Error in remove-cli1:", error.message);
    res.status(500).json({ error: "Failed to remove CLI 1.0 records", details: error.message });
  }
});

app.delete("/api/records/:id", (req, res) => {
  try {
    const recordId = parseInt(req.params.id);
    if (isNaN(recordId)) {
      return res.status(400).json({ error: "Invalid record ID" });
    }
    const data = readDatabase();
    const index = data.records.findIndex(record => record.id === recordId);
    if (index === -1) {
      return res.status(404).json({ error: "Record not found" });
    }
    data.records.splice(index, 1);
    writeDatabase(data);
    const imagePath = path.join('/mnt/data/images', `record_${recordId}.jpg`);
    if (fs.existsSync(imagePath)) {
      fs.unlinkSync(imagePath);
      console.log(`Deleted image file: ${imagePath}`);
    }
    res.json({ message: "Record permanently deleted" });
  } catch (error) {
    console.error("Error deleting record:", error.message);
    res.status(500).json({ error: "Failed to delete record." });
  }
});

app.get("/api/coefficients/calculate", (req, res) => {
  try {
    const data = readDatabase();
    const activeRecords = data.records.filter(record =>
      record.isActive !== false && (record.ssi || record.size) && (record.aop || record.artOnlyPrice));
    if (activeRecords.length < 10) {
      return res.status(400).json({ error: 'Not enough active records for reliable coefficient calculation' });
    }
    const points = activeRecords.map(record => {
      const ssi = record.ssi || record.size;
      const aop = record.aop || record.artOnlyPrice;
      return { x: Math.log(ssi), y: aop / ssi };
    });
    let bestExponent = 0;
    let bestConstant = 0;
    let bestR2 = -Infinity;
    for (let e = -5; e <= 5; e += 0.1) {
      let sumXeY = 0; let sumXe2 = 0;
      for (const point of points) {
        const xPowE = Math.pow(point.x, e);
        sumXeY += xPowE * point.y;
        sumXe2 += xPowE * xPowE;
      }
      const constant = sumXeY / sumXe2;
      let sumResidualSquared = 0; let sumTotalSquared = 0;
      const meanY = points.reduce((sum, p) => sum + p.y, 0) / points.length;
      for (const point of points) {
        const predicted = constant * Math.pow(point.x, e);
        sumResidualSquared += Math.pow(point.y - predicted, 2);
        sumTotalSquared    += Math.pow(point.y - meanY, 2);
      }
      const r2 = 1 - (sumResidualSquared / sumTotalSquared);
      if (r2 > bestR2) { bestR2 = r2; bestExponent = e; bestConstant = constant; }
    }
    res.json({
      current: data.metadata.coefficients,
      proposed: { coef_size_exponent: bestExponent, coef_size_constant: bestConstant, r2: bestR2 }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

function formatAIAnalysisForReport(aiAnalysis) {
  if (!aiAnalysis) return '';
  try {
    let cleanJson = aiAnalysis;
    if (aiAnalysis.includes('```json')) {
      cleanJson = aiAnalysis.replace(/```json\s*/, '').replace(/\s*```$/, '');
    }
    const startIndex = cleanJson.indexOf('{');
    if (startIndex === -1) throw new Error('No JSON object found');
    let braceCount = 0;
    let endIndex = startIndex;
    for (let i = startIndex; i < cleanJson.length; i++) {
      if (cleanJson[i] === '{') braceCount++;
      if (cleanJson[i] === '}') braceCount--;
      if (braceCount === 0) { endIndex = i; break; }
    }
    const jsonOnly = cleanJson.substring(startIndex, endIndex + 1);
    const analysis = JSON.parse(jsonOnly);
    let formattedText = '';
    if (analysis.overview) formattedText += analysis.overview;
    if (analysis.strengths && analysis.strengths.length > 0) {
      formattedText += '\n\nStrengths: ';
      formattedText += analysis.strengths.map(s => `${s.title} - ${s.description}`).join(' ');
    }
    if (analysis.opportunities && analysis.opportunities.length > 0) {
      formattedText += '\n\nAreas for Development: ';
      formattedText += analysis.opportunities.map(opp => {
        let text = opp.category || '';
        if (opp.steps) text += ' ' + opp.steps.map(step => step.description).filter(d => d).join(' ');
        return text;
      }).join(' ');
    }
    return convertToSentenceCase(formattedText.trim());
  } catch (e) {
    console.error('Error formatting AI analysis:', e);
    return convertToSentenceCase(String(aiAnalysis).replace(/[\{\}"]/g, '').trim());
  }
}

function convertToSentenceCase(text) {
  if (!text) return '';
  const uppercaseCount = (text.match(/[A-Z]/g) || []).length;
  const letterCount = (text.match(/[A-Za-z]/g) || []).length;
  if (uppercaseCount / letterCount > 0.7) {
    return text.toLowerCase().replace(/(^\w|\.\s+\w)/g, letter => letter.toUpperCase());
  }
  return text;
}

// =============================================================
// CORE CALCULATION HELPERS
// =============================================================

function calculateAOP(price, framed, coefficients) {
  if (!price || price <= 0) return 0;
  let framePercent = 0;
  if (framed === 'Y' && coefficients &&
      coefficients['coef_frame_constant'] !== undefined &&
      coefficients['coef_frame_exponent'] !== undefined) {
    framePercent = coefficients['coef_frame_constant'] *
                   Math.pow(price, coefficients['coef_frame_exponent']);
    framePercent = Math.max(0, Math.min(1, framePercent));
  }
  return Math.max(0, price - (price * framePercent));
}

function calculateAPPSI(ssi, aop, coefficients) {
  if (!ssi || !aop || !coefficients ||
      !coefficients['coef_size_constant'] || !coefficients['coef_size_exponent'] ||
      ssi <= 0 || aop <= 0) return 0;
  try {
    const aoppsi = aop / ssi;
    const lssi = Math.log(ssi);
    const predictedPPSI = coefficients['coef_size_constant'] * Math.pow(lssi, coefficients['coef_size_exponent']);
    const residualPercentage = (aoppsi - predictedPPSI) / predictedPPSI;
    const standardLSSI = Math.log(200);
    const predictedPPSIStandard = coefficients['coef_size_constant'] * Math.pow(standardLSSI, coefficients['coef_size_exponent']);
    const appsi = predictedPPSIStandard * (1 + residualPercentage);
    return isFinite(appsi) && appsi > 0 ? appsi : 0;
  } catch (error) {
    console.error("APPSI calculation error: " + error.message);
    return 0;
  }
}

function getMediumIndex(medium, mediumCoefficients) {
  if (!medium || !mediumCoefficients) return 1.0;
  if (mediumCoefficients[medium] !== undefined) return parseFloat(mediumCoefficients[medium]) || 1.0;
  const key = Object.keys(mediumCoefficients).find(k => k.toLowerCase() === medium.toLowerCase());
  return key ? (parseFloat(mediumCoefficients[key]) || 1.0) : 1.0;
}




function calculateDerivedFields(record, metadata) {
  if (!metadata.coefficients) throw new Error('calculateDerivedFields: metadata.coefficients is missing.');
  const coefficients = metadata.coefficients;
  const height = parseFloat(record.height) || 0;
  const width  = parseFloat(record.width)  || 0;
  record.ssi = height * width;
  const price = parseFloat(record.price) || 0;
  record.aop = calculateAOP(price, record.framed || 'N', coefficients);
  record.aoppsi = (record.ssi > 0 && record.aop > 0) ? record.aop / record.ssi : 0;
  record.appsi = calculateAPPSI(record.ssi, record.aop, coefficients);

  return record;
}

function calculateArtOnlyPrice(price, framed, coefficients) {
  return calculateAOP(price, framed, coefficients);
}

// POST /api/records — Add new record
app.post("/api/records", async (req, res) => {
  try {
    const data = readDatabase();
    const requiredFields = ['artistName', 'title', 'height', 'width', 'price'];
    for (const field of requiredFields) {
      if (!req.body[field]) {
        return res.status(400).json({ error: `Missing required field: ${field}` });
      }
    }
    // SMI, CLI, RI are optional — missing any one triggers pendingScores
    const smiRaw    = req.body.smi        !== undefined && req.body.smi        !== null && req.body.smi        !== '' ? parseFloat(req.body.smi)        : null;
    const cliRaw    = req.body.cli        !== undefined && req.body.cli        !== null && req.body.cli        !== '' ? parseFloat(req.body.cli)        : null;
    const riInteger = req.body.ri_integer !== undefined && req.body.ri_integer !== null && req.body.ri_integer !== '' ? parseInt(req.body.ri_integer)   : null;
    const riDecimal = req.body.ri_decimal !== undefined && req.body.ri_decimal !== null && req.body.ri_decimal !== '' ? parseInt(req.body.ri_decimal)   : null;

    if (smiRaw !== null) {
      const validIncrements = [1.0,1.25,1.5,1.75,2.0,2.25,2.5,2.75,3.0,3.25,3.5,3.75,4.0,4.25,4.5,4.75,5.0];
      if (isNaN(smiRaw) || !validIncrements.includes(smiRaw)) {
        return res.status(400).json({ error: `smi must be a valid 0.25-increment value between 1.0 and 5.0. Got: "${req.body.smi}"` });
      }
    }
    if (cliRaw !== null && (isNaN(cliRaw) || cliRaw < 1.0 || cliRaw > 5.0)) {
      return res.status(400).json({ error: `cli must be 1.00 to 5.00. Got: "${req.body.cli}"` });
    }
    if (riInteger !== null || riDecimal !== null) {
      if (riInteger === null || riDecimal === null) {
        return res.status(400).json({ error: 'ri_integer and ri_decimal must both be provided together.' });
      }
      if (isNaN(riInteger) || riInteger < 1 || riInteger > 5) {
        return res.status(400).json({ error: `ri_integer must be 1 to 5. Got: "${req.body.ri_integer}"` });
      }
      if (isNaN(riDecimal) || riDecimal < 0 || riDecimal > 9) {
        return res.status(400).json({ error: `ri_decimal must be 0 to 9. Got: "${req.body.ri_decimal}"` });
      }
      if (riInteger <= 2 && riDecimal !== 0) {
        return res.status(400).json({ error: `RI validation failed: ri_integer ${riInteger} requires ri_decimal 0, got ${riDecimal}.` });
      }
      if (riInteger >= 3 && riDecimal === 0) {
        return res.status(400).json({ error: `RI validation failed: ri_integer ${riInteger} requires ri_decimal 1–9, got 0.` });
      }
    }

    const pendingScores = (smiRaw === null || cliRaw === null || riInteger === null || riDecimal === null);

    const maxId = data.records.length > 0
      ? data.records.reduce((max, record) => {
          const id = Number(record.id);
          return isNaN(id) ? max : Math.max(max, id);
        }, 0)
      : 0;
    const newId = maxId + 1;
    const { id, ...bodyWithoutId } = req.body;
    const newRecord = {
      id: newId,
      isActive: true,
      dateAdded: new Date().toISOString(),
      ...bodyWithoutId,
      smi:         smiRaw,
      cli:         cliRaw,
      ri_integer:  riInteger,
      ri_decimal:  riDecimal,
      pendingScores: pendingScores
    };

    calculateDerivedFields(newRecord, data.metadata);
    delete newRecord.imagePath;
    delete newRecord.size;
    delete newRecord.artOnlyPrice;
    delete newRecord.ppsi;

    if (newRecord.imageBase64) {
      try {
        const base64Data = newRecord.imageBase64.replace(/^data:image\/\w+;base64,/, '');
        const imageBuffer = Buffer.from(base64Data, 'base64');
        const imagePath = path.join("/mnt/data/images", `record_${newId}.jpg`);
        await sharp(imageBuffer).jpeg({ quality: 90 }).toFile(imagePath);
        console.log(`Full image saved: ${imagePath}`);
        const thumbnailBuffer = await sharp(imageBuffer)
          .resize(120, 120, { fit: 'inside' })
          .jpeg({ quality: 70 })
          .toBuffer();
        newRecord.thumbnailBase64 = `data:image/jpeg;base64,${thumbnailBuffer.toString('base64')}`;
        delete newRecord.imageBase64;
      } catch (imgError) {
        console.error('Image processing failed:', imgError.message);
      }
    }

    data.records.push(newRecord);
    console.log(`New record: ID=${newId}, Artist=${newRecord.artistName}, Title=${newRecord.title}, aop=${newRecord.aop}, appsi=${newRecord.appsi}, smi=${newRecord.smi}`);
    writeDatabase(data);
    res.status(201).json({ ...newRecord, id: newId });
  } catch (error) {
    console.error('Error saving record:', error.message, error.stack);
    res.status(500).json({ error: error.message });
  }
});

// PUT /api/records/:id — Update existing record
app.put("/api/records/:id", async (req, res) => {
  try {
    const recordId = parseInt(req.params.id);
    if (isNaN(recordId)) {
      return res.status(400).json({ error: 'Invalid record ID' });
    }
    const data = readDatabase();
    const index = data.records.findIndex(r => r.id === recordId);
    if (index === -1) {
      return res.status(404).json({ error: 'Record not found' });
    }
    const updatedRecord = {
      ...data.records[index],
      ...req.body,
      id: recordId,
      dateAdded: data.records[index].dateAdded
    };

    if (req.body.smi !== undefined) {
      const v = req.body.smi === null || req.body.smi === '' ? null : parseFloat(req.body.smi);
      if (v !== null) {
        const validIncrements = [1.0,1.25,1.5,1.75,2.0,2.25,2.5,2.75,3.0,3.25,3.5,3.75,4.0,4.25,4.5,4.75,5.0];
        if (isNaN(v) || !validIncrements.includes(v)) return res.status(400).json({ error: `smi must be a valid 0.25-increment value between 1.0 and 5.0. Got: "${req.body.smi}"` });
      }
      updatedRecord.smi = v;
    }
    if (req.body.cli !== undefined) {
      const v = parseFloat(req.body.cli);
      if (isNaN(v) || v < 1.0 || v > 5.0) return res.status(400).json({ error: 'cli must be 1.00 to 5.00' });
      updatedRecord.cli = v;
    }
    if (req.body.ri_integer !== undefined || req.body.ri_decimal !== undefined) {
      if (req.body.ri_integer === undefined || req.body.ri_decimal === undefined) {
        return res.status(400).json({ error: 'ri_integer and ri_decimal must both be provided together.' });
      }
      const riInt = parseInt(req.body.ri_integer);
      const riDec = parseInt(req.body.ri_decimal);
      if (isNaN(riInt) || riInt < 1 || riInt > 5) {
        return res.status(400).json({ error: 'ri_integer must be 1 to 5.' });
      }
      if (isNaN(riDec) || riDec < 0 || riDec > 9) {
        return res.status(400).json({ error: 'ri_decimal must be 0 to 9.' });
      }
      if (riInt <= 2 && riDec !== 0) {
        return res.status(400).json({ error: `RI validation failed: ri_integer ${riInt} requires ri_decimal 0, got ${riDec}.` });
      }
      if (riInt >= 3 && riDec === 0) {
        return res.status(400).json({ error: `RI validation failed: ri_integer ${riInt} requires ri_decimal 1–9, got 0.` });
      }
      updatedRecord.ri_integer = riInt;
      updatedRecord.ri_decimal = riDec;
    }

    delete updatedRecord.size;
    delete updatedRecord.artOnlyPrice;
    delete updatedRecord.ppsi;
    delete updatedRecord.imagePath;

    // If caller explicitly sets pendingScores (e.g. batch error handler), honor it.
    // Otherwise recalculate from the current state of all three score groups.
    if (req.body.pendingScores === true) {
      updatedRecord.pendingScores = true;
    } else {
      updatedRecord.pendingScores = (
        updatedRecord.smi        === null || updatedRecord.smi        === undefined ||
        updatedRecord.cli        === null || updatedRecord.cli        === undefined ||
        updatedRecord.ri_integer === null || updatedRecord.ri_integer === undefined ||
        updatedRecord.ri_decimal === null || updatedRecord.ri_decimal === undefined
      );
    }

    calculateDerivedFields(updatedRecord, data.metadata);

    if (req.body.imageBase64) {
      try {
        const base64Data = updatedRecord.imageBase64.replace(/^data:image\/\w+;base64,/, '');
        const imageBuffer = Buffer.from(base64Data, 'base64');
        const imagePath = path.join("/mnt/data/images", `record_${recordId}.jpg`);
        await sharp(imageBuffer).jpeg({ quality: 90 }).toFile(imagePath);
        console.log(`Full image saved: ${imagePath}`);
        const thumbnailBuffer = await sharp(imageBuffer)
          .resize(120, 120, { fit: 'inside' })
          .jpeg({ quality: 70 })
          .toBuffer();
        updatedRecord.thumbnailBase64 = `data:image/jpeg;base64,${thumbnailBuffer.toString('base64')}`;
        delete updatedRecord.imageBase64;
      } catch (imgError) {
        console.error('Image processing failed:', imgError.message);
      }
    }

    data.records[index] = updatedRecord;
    writeDatabase(data);
    console.log(`Updated record ${recordId}: aop=${updatedRecord.aop}, appsi=${updatedRecord.appsi}, smi=${updatedRecord.smi}`);
    res.json(updatedRecord);
  } catch (error) {
    console.error('Error updating record:', error);
    res.status(500).json({ error: error.message });
  }
});

// Recalculate all derived fields across all records (admin utility)
app.post("/api/records/recalculate-all", (req, res) => {
  try {
    const data = readDatabase();
    let updatedCount = 0;
    data.records.forEach(record => {
      calculateDerivedFields(record, data.metadata);
      updatedCount++;
    });
    writeDatabase(data);
    res.json({
      message: "Successfully recalculated all derived fields for all records",
      updatedRecords: updatedCount
    });
  } catch (error) {
    console.error("Error in recalculate-all:", error);
    res.status(500).json({ error: "Failed to recalculate derived fields", details: error.message });
  }
});

// POST /api/records/remove-obsolete-fields
app.post("/api/records/remove-obsolete-fields", (req, res) => {
  try {
    const data = readDatabase();
    const obsoleteFields = ['smi_subject', 'smi_render', 'integer', 'gate1_score', 'gate2_score'];
    let recordsUpdated = 0;
    let fieldsRemoved = 0;
    data.records.forEach(record => {
      let touched = false;
      obsoleteFields.forEach(field => {
        if (field in record) { delete record[field]; fieldsRemoved++; touched = true; }
      });
      if (touched) recordsUpdated++;
    });
    writeDatabase(data);
    res.json({ message: `Obsolete record fields removed successfully`, recordsUpdated, fieldsRemoved });
  } catch (error) {
    console.error("Error removing obsolete record fields:", error.message);
    res.status(500).json({ error: "Failed to remove obsolete record fields", details: error.message });
  }
});

// POST /api/metadata/remove-obsolete-fields
app.post("/api/metadata/remove-obsolete-fields", (req, res) => {
  try {
    const data = readDatabase();
    const obsoleteFields = ['coef_smi_subject', 'coef_smi_render'];
    const fieldsRemoved = [];
    obsoleteFields.forEach(field => {
      if (field in data.metadata.coefficients) {
        delete data.metadata.coefficients[field];
        fieldsRemoved.push(field);
      }
    });
    data.metadata.lastUpdated = new Date().toISOString();
    writeDatabase(data);
    res.json({ message: `Obsolete metadata fields removed successfully`, fieldsRemoved });
  } catch (error) {
    console.error("Error removing obsolete metadata fields:", error.message);
    res.status(500).json({ error: "Failed to remove obsolete metadata fields", details: error.message });
  }
});

// POST /api/coefficients — Save metadata and recalculate all derived fields
app.post("/api/coefficients", (req, res) => {
  try {
    const data = readDatabase();
    const numericFields = ['coef_size_constant', 'coef_size_exponent', 'coef_frame_constant', 'coef_frame_exponent',
                           'target_quantity', 'target_multiple'];
    for (const field of numericFields) {
      if (req.body[field] !== undefined) {
        const v = parseFloat(req.body[field]);
        if (isNaN(v)) return res.status(400).json({ error: `${field} must be a valid number. Got: "${req.body[field]}"` });
      }
    }

    if (!data.metadata.coefficients) {
      data.metadata.coefficients = {};
    }
    Object.keys(req.body).forEach(key => {
      if (key !== "medium" && key !== "mobileApp") {
        data.metadata.coefficients[key] = req.body[key];
      }
    });
    if (req.body.medium) {
      data.metadata.medium = { ...data.metadata.medium, ...req.body.medium };
    }
    if (req.body.mobileApp) {
      data.metadata.mobileApp = { ...data.metadata.mobileApp, ...req.body.mobileApp };
    }
    data.metadata.lastUpdated = new Date().toISOString();
    let recalculatedCount = 0;
    data.records.forEach(record => {
      calculateDerivedFields(record, data.metadata);
      recalculatedCount++;
    });
    writeDatabase(data);
    res.json({
      message: "Coefficients updated successfully",
      recalculatedRecords: recalculatedCount,
      coefficients: data.metadata.coefficients,
      medium: data.metadata.medium,
      mobileApp: data.metadata.mobileApp
    });
  } catch (error) {
    console.error("Error updating coefficients:", error);
    res.status(500).json({ error: error.message });
  }
});

app.get("/api/sizeyourprice", (req, res) => {
  try {
    const data = readDatabase();
    const coefficients = {
      coef_size_constant: data.metadata.coefficients.coef_size_constant,
      coef_size_exponent: data.metadata.coefficients.coef_size_exponent
    };
    const mobileApp = data.metadata.mobileApp || {};
    res.json({
      ...coefficients,
      syp_video_heading: mobileApp.syp_video_heading,
      syp_video_id:      mobileApp.syp_video_id,
      syp_cta_text:      mobileApp.syp_cta_text,
      syp_cta_url:       mobileApp.syp_cta_url,
      syp_youtube_id:     mobileApp.syp_youtube_id,
      syp_book_image_url: mobileApp.syp_book_image_url,
      syp_book_link_url:  mobileApp.syp_book_link_url,
      syp_min_version:    mobileApp.syp_min_version,
    });
  } catch (error) {
    console.error("Error in Size Your Price endpoint:", error);
    res.status(500).json({ error: { message: error.message || "An error occurred retrieving the coefficients" } });
  }
});

app.post("/analyze-art", async (req, res) => {
  try {
    console.log("Received art analysis request");
    const { prompt, image, artTitle, artistName, subjectPhrase, medium, temperature: requestedTemp } = req.body;
    const temperature = typeof requestedTemp === "number" ? requestedTemp : DEFAULT_TEMPERATURE;

    if (!prompt || !image) {
      return res.status(400).json({ error: { message: "Missing prompt or image" } });
    }

    const finalPrompt = prompt
      .replace("{{TITLE}}", artTitle)
      .replace("{{ARTIST}}", artistName)
      .replace("{{SUBJECT}}", subjectPhrase)
      .replace("{{MEDIUM}}", medium)
      .replace("{{INTENT}}", subjectPhrase);

    let processedImageBase64 = image;
    let processedImageType = "image/jpeg";

    try {
      const sharp = require('sharp');
      const inputBuffer = Buffer.from(image, 'base64');
      console.log(`analyze-art original image buffer size: ${(inputBuffer.length / 1024 / 1024).toFixed(2)} MB`);
      const resized = await sharp(inputBuffer)
        .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 90 })
        .toBuffer();
      console.log(`analyze-art processed image buffer size: ${(resized.length / 1024 / 1024).toFixed(2)} MB`);
      if (resized.length > 4.5 * 1024 * 1024) {
        const recompressed = await sharp(resized).jpeg({ quality: 75 }).toBuffer();
        processedImageBase64 = recompressed.toString('base64');
        console.log(`analyze-art recompressed image buffer size: ${(recompressed.length / 1024 / 1024).toFixed(2)} MB`);
      } else {
        processedImageBase64 = resized.toString('base64');
      }
      processedImageType = 'image/jpeg';
    } catch (sharpError) {
      console.error("analyze-art sharp preprocessing failed:", sharpError.message);
      return res.status(500).json({
        error: { message: "We were unable to process your image. Please try a different image or contact support at support@theartisansascent.com." }
      });
    }

    const messages = [
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:${processedImageType};base64,${processedImageBase64}` } },
          { type: "text", text: finalPrompt }
        ]
      }
    ];

    const systemContent = "You are an expert fine art analyst specializing in providing constructive feedback and refinement recommendations for artworks. Always respond with valid JSON only.";
    const parsedAnalysis = await callAI(messages, 4000, systemContent, true, temperature);

    if (!parsedAnalysis.overview) {
      console.error("AI response missing required field: overview");
      return res.status(500).json({ error: { message: "The analysis could not be completed — the AI response was missing required content. Please try again. If this continues, contact support@theartisansascent.com." } });
    }
    if (!parsedAnalysis.strengths) {
      console.error("AI response missing required field: strengths");
      return res.status(500).json({ error: { message: "The analysis could not be completed — the AI response was missing required content. Please try again. If this continues, contact support@theartisansascent.com." } });
    }
    if (!parsedAnalysis.opportunities) {
      console.error("AI response missing required field: opportunities");
      return res.status(500).json({ error: { message: "The analysis could not be completed — the AI response was missing required content. Please try again. If this continues, contact support@theartisansascent.com." } });
    }

    if (!parsedAnalysis.recommendedStudy || !Array.isArray(parsedAnalysis.recommendedStudy)) {
      console.error("AI response missing recommendedStudy array");
      return res.status(500).json({ error: { message: "The analysis could not be completed — recommended study factors were missing from the AI response. Please try again. If this continues, contact support@theartisansascent.com." } });
    }

    if (parsedAnalysis.recommendedStudy.length !== 3) {
      console.warn(`Expected 3 recommended study factors, got ${parsedAnalysis.recommendedStudy.length}`);
    }

    const invalidFactors = [];
    parsedAnalysis.recommendedStudy = parsedAnalysis.recommendedStudy.map((study, index) => {
      if (typeof study === 'string') {
        const cleanName = study.replace(/^\d+\.\s*/, "").trim();
        if (VALID_FACTOR_NAMES.includes(cleanName)) {
          return { factor: cleanName, definition: FACTOR_DEFINITIONS[cleanName] };
        } else {
          invalidFactors.push(study);
          return null;
        }
      }
      if (!study || !study.factor) {
        console.error(`Study item at index ${index} missing factor:`, study);
        invalidFactors.push(`[Missing factor at index ${index}]`);
        return null;
      }
      const cleanName = study.factor.replace(/^\d+\.\s*/, "").trim();
      if (VALID_FACTOR_NAMES.includes(cleanName)) {
        return { factor: cleanName, definition: study.definition || FACTOR_DEFINITIONS[cleanName] };
      } else {
        invalidFactors.push(study.factor);
        return null;
      }
    }).filter(Boolean);

    if (invalidFactors.length > 0) {
      console.error("Invalid factors:", invalidFactors);
      return res.status(500).json({ error: { message: "The analysis could not be completed — the AI returned unrecognized study factors. Please try again. If this continues, contact support@theartisansascent.com." } });
    }

    const finalResponse = {
      title: "Analysis: 33 Essential Factors",
      artTitle: artTitle,
      artistName: artistName,
      subjectPhrase: subjectPhrase,
      overview: parsedAnalysis.overview,
      strengths: parsedAnalysis.strengths,
      opportunities: parsedAnalysis.opportunities,
      recommendedStudy: parsedAnalysis.recommendedStudy,
      timestamp: new Date().toISOString()
    };

    console.log("Sending structured art analysis response to client");
    res.json(finalResponse);
  } catch (error) {
    console.error("Error in /analyze-art:", error.message);
    const errMsg = error.response?.data?.error?.message || error.message || "Unknown error";
    res.status(500).json({ error: { message: errMsg } });
  }
});

function formatAIAnalysisForReport(aiResponse) {
  if (!aiResponse || typeof aiResponse !== 'string') {
    console.warn("No AI response to format");
    return "Analysis not available";
  }
  try {
    const jsonMatch = aiResponse.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      return parsed;
    }
  } catch (e) {
    console.log("AI response is not JSON, returning as plain text");
  }
  return aiResponse.trim();
}

app.post("/api/valuation", async (req, res) => {
  try {
    console.log("Starting valuation process");

    const {
      smi, ri_integer, ri_decimal, cli,
      subjectImageBase64, skipNarrative,
      media, title, artist, subjectDescription, height, width
    } = req.body;

    const narrativeTemperature = 0.5;

    if (smi === undefined || smi === null) throw new Error("Missing required input: smi");
    if (ri_integer === undefined || ri_integer === null) throw new Error("Missing required input: ri_integer");
    if (ri_decimal === undefined || ri_decimal === null) throw new Error("Missing required input: ri_decimal");
    if (cli === undefined || cli === null) throw new Error("Missing required input: cli");
    if (!height) throw new Error("Missing required input: height");
    if (!width) throw new Error("Missing required input: width");
    if (!media) throw new Error("Missing required input: media");
    if (!skipNarrative && !subjectImageBase64) throw new Error("Missing required input: subjectImageBase64");

    const db           = readDatabase();
    const allRecords   = db.records || [];
    const coefficients = db.metadata.coefficients;
    const mediumTable  = db.metadata.medium;

    const requiredCoefs = [
      'coef_size_constant', 'coef_size_exponent',
      'coef_frame_constant', 'coef_frame_exponent',
      'target_quantity', 'target_multiple',
      'coef_A', 'coef_B', 'coef_C',
      'size_prefilter_reduction',
      'w_smi', 'w_adj'
    ];
    for (const field of requiredCoefs) {
      if (coefficients[field] === undefined || coefficients[field] === null) {
        throw new Error(`Server configuration error: metadata field "${field}" is missing.`);
      }
    }

    const targetQuantity         = parseInt(coefficients['target_quantity']);
    const targetMultiple         = parseFloat(coefficients['target_multiple']);
    const targetRangeHigh        = targetQuantity * targetMultiple;
    const sizePrefilterReduction = parseFloat(coefficients['size_prefilter_reduction']);
    const wSMI                   = parseFloat(coefficients['w_smi']);
    const wADJ                   = parseFloat(coefficients['w_adj']);
    const wCLI                   = parseFloat((1 - wSMI - wADJ).toFixed(10));
    if (Math.abs(wSMI + wCLI + wADJ - 1.0) > 0.0001) {
      throw new Error(`Metadata error: w_smi (${wSMI}) + w_adj (${wADJ}) + w_cli (${wCLI}) must equal 1.0.`);
    }
    const subjectSSI             = parseFloat(height) * parseFloat(width);

    const filterCounts = [{ label: 'Database', count: allRecords.length }];

    let pool = allRecords.filter(r =>
      typeof r.appsi      === "number" && r.appsi  > 0 &&
      typeof r.aop        === "number" && r.aop    > 0 &&
      typeof r.ssi        === "number" && r.ssi    > 0 &&
      typeof r.smi        === "number" &&
      typeof r.cli        === "number" &&
      r.ri_integer !== undefined && r.ri_integer !== null &&
      r.ri_decimal !== undefined && r.ri_decimal !== null &&
      r.thumbnailBase64 && r.artistName && r.title &&
      r.height && r.width && r.medium && r.price && r.framed !== undefined
    );

    console.log(`Valid pool: ${pool.length} records with all required fields`);
    if (pool.length < targetQuantity) {
      throw new Error(`Insufficient valid records in database: ${pool.length} found, ${targetQuantity} required.`);
    }

    // Step 1 — Artist multiples
    // Keep highest appsi record per artist across the full valid pool.
    {
      const best = new Map();
      pool.forEach(r => {
        const key = r.artistName.trim().toLowerCase();
        if (!best.has(key) || r.appsi > best.get(key).appsi) {
          best.set(key, r);
        }
      });
      const dedupedPool = Array.from(best.values());
      console.log(`Step 1 — Artist multiples: ${pool.length} → ${dedupedPool.length} records (removed ${pool.length - dedupedPool.length} duplicate artist entries)`);
      pool = dedupedPool;
    }
    filterCounts.push({ label: 'After artist multiples', count: pool.length });
    if (pool.length < targetQuantity) {
      throw new Error(`Insufficient comps after artist multiples: ${pool.length} records remain.`);
    }

    // Step 2 — RI bracket
    const riMin = Math.max(1, ri_integer - 1);
    const riMax = Math.min(5, ri_integer + 1);
    pool = pool.filter(r => r.ri_integer >= riMin && r.ri_integer <= riMax);
    filterCounts.push({ label: 'After RI bracket', count: pool.length });
    console.log(`Step 2 — RI bracket [${riMin}–${riMax}]: ${pool.length} records`);
    if (pool.length < targetQuantity) {
      throw new Error(`Insufficient comps after RI bracket filter: ${pool.length} records remain.`);
    }

    // Step 3 — Size pre-filter
    // Sort by absolute SSI distance from subject (symmetric, both directions).
    // Retain the top (1 - sizePrefilterReduction) fraction, dropping the most
    // distant records first. Guaranteed exactly sizePrefilterReduction reduction.
    {
      const keepCount = Math.ceil(pool.length * (1 - sizePrefilterReduction));
      pool = pool
        .map(r => ({ ...r, _ssiDist: Math.abs(r.ssi - subjectSSI) }))
        .sort((a, b) => a._ssiDist - b._ssiDist)
        .slice(0, keepCount)
        .map(({ _ssiDist, ...r }) => r);
      console.log(`Step 3 — Size pre-filter: kept ${pool.length} closest by |ssi - ${subjectSSI}| (${(sizePrefilterReduction * 100).toFixed(0)}% reduction)`);
    }
    filterCounts.push({ label: 'After size pre-filter', count: pool.length });
    if (pool.length < targetQuantity) {
      throw new Error(`Insufficient comps after size pre-filter: ${pool.length} records remain.`);
    }

    // Step 4 — Medium filter
    if (media === 'Oil') {
      pool = pool.filter(r => r.medium === 'Oil');
    } else if (media === 'Acrylic') {
      pool = pool.filter(r => r.medium === 'Acrylic');
    } else {
      pool = pool.filter(r => r.medium !== 'Oil');
    }
    filterCounts.push({ label: 'After medium filter', count: pool.length });
    console.log(`Step 4 — Medium filter (subject: ${media}): ${pool.length} records`);
    if (pool.length < targetQuantity) {
      throw new Error(`Insufficient comps after medium filter: ${pool.length} records remain.`);
    }

    // Step 5 — Subject filter (ri_decimal rules)
    // If strict filter would drop below targetRangeHigh, supplement with the
    // highest-ID records from the Step 4 pool that did not pass the filter.
    const step4Pool     = pool.slice(); // preserve Step 4 pool for supplementation
    const subjectDecimal = parseInt(ri_decimal);
    const decimalMap = {
      0: [0], 1: 'portrait_special', 2: [2],
      3: [3, 4, 5], 4: [3, 4, 5], 5: [3, 4, 5],
      6: [6, 7, 9, 3], 7: [6, 7, 9, 3], 8: [8, 0], 9: [6, 7, 9, 3]
    };
    const decimalRule = decimalMap[subjectDecimal];
    if (decimalRule === undefined) {
      throw new Error(`No subject category mapping found for ri_decimal: ${subjectDecimal}`);
    }

    let strictFiltered;
    if (decimalRule === 'portrait_special') {
      const portraits   = pool.filter(r => parseInt(r.ri_decimal) === 1);
      const figuratives = pool.filter(r => parseInt(r.ri_decimal) === 2);
      const shuffled    = figuratives.sort(() => Math.random() - 0.5).slice(0, portraits.length);
      strictFiltered    = [...portraits, ...shuffled];
      console.log(`Step 5 — Subject filter (Portrait special): ${portraits.length} portraits + ${shuffled.length} figuratives = ${strictFiltered.length} records`);
    } else {
      strictFiltered = pool.filter(r => decimalRule.includes(parseInt(r.ri_decimal)));
      console.log(`Step 5 — Subject filter (ri_decimal=${subjectDecimal}, allowed: [${decimalRule.join(',')}]): ${strictFiltered.length} records`);
    }

    if (strictFiltered.length >= targetRangeHigh) {
      pool = strictFiltered;
    } else {
      // Supplement with highest-ID records from Step 4 pool that didn't pass subject filter
      const strictIds    = new Set(strictFiltered.map(r => r.id));
      const remainder    = step4Pool
        .filter(r => !strictIds.has(r.id))
        .sort((a, b) => b.id - a.id);
      const needed       = targetRangeHigh - strictFiltered.length;
      const supplemental = remainder.slice(0, needed);
      pool = [...strictFiltered, ...supplemental];
      console.log(`Step 5 — Subject filter supplemented: ${strictFiltered.length} subject matches + ${supplemental.length} newest records = ${pool.length} records`);
    }
    filterCounts.push({ label: 'After subject filter', count: pool.length });
    if (pool.length < targetQuantity) {
      throw new Error(`Insufficient comps after subject filter: ${pool.length} records remain.`);
    }

    // Step 6 — Combined similarity scalar → targetQuantity
    // Z-score normalize SMI, CLI, and |netAdjPct| across the pool.
    // score = w_smi×|z_smi| + w_cli×|z_cli| + w_adj×|z_adj|
    // Lower score = better match. Ties broken by higher appsi.
    // Runs post-adjustment since netAdjPct requires adjPrice.
    console.log(`Phase 1 complete: ${pool.length} records entering Phase 2 adjustments (similarity scalar will select final ${targetQuantity})`);

    let aiAnalysis = "";
    if (!skipNarrative) {
      try {
        const promptPath = path.join(__dirname, "public", "prompts", "VALUATION_DESCRIPTION.txt");
        const prompt = fs.readFileSync(promptPath, "utf8").trim();
        if (prompt.length < 50) throw new Error("VALUATION_DESCRIPTION.txt not found or too short");

        const textContent = subjectDescription
          ? `Title: "${title}"\nArtist: "${artist}"\nMedium: ${media}\nArtist's subject description: "${subjectDescription}"`
          : `Title: "${title}"\nArtist: "${artist}"\nMedium: ${media}`;

        let processedImageBase64 = subjectImageBase64;
        let processedImageType   = "image/jpeg";

        try {
          const sharp       = require('sharp');
          const inputBuffer = Buffer.from(subjectImageBase64, 'base64');
          console.log(`Valuation original image buffer size: ${(inputBuffer.length / 1024 / 1024).toFixed(2)} MB`);
          const resized = await sharp(inputBuffer)
            .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality: 90 })
            .toBuffer();
          console.log(`Valuation processed image buffer size: ${(resized.length / 1024 / 1024).toFixed(2)} MB`);
          if (resized.length > 4.5 * 1024 * 1024) {
            const recompressed = await sharp(resized).jpeg({ quality: 75 }).toBuffer();
            processedImageBase64 = recompressed.toString('base64');
            console.log(`Valuation recompressed image buffer size: ${(recompressed.length / 1024 / 1024).toFixed(2)} MB`);
          } else {
            processedImageBase64 = resized.toString('base64');
          }
          processedImageType = 'image/jpeg';
        } catch (sharpError) {
          console.error("Valuation sharp preprocessing failed:", sharpError.message);
          return res.status(500).json({
            error: "We were unable to process your image. Please try a different image or contact support@theartisansascent.com."
          });
        }

        const messages = [{
          role: "user",
          content: [
            { type: "text", text: textContent },
            { type: "image_url", image_url: { url: `data:${processedImageType};base64,${processedImageBase64}` } }
          ]
        }];

        aiAnalysis = await callAI(messages, 300, prompt, false, narrativeTemperature);
        console.log("AI analysis completed successfully");
      } catch (error) {
        console.error("Analysis failed:", error.message);
        return res.status(500).json({
          error: "Analysis failed",
          details: error.response?.data?.error?.message || error.message
        });
      }
    }

    const sizeConstant = parseFloat(coefficients['coef_size_constant']);
    const sizeExponent = parseFloat(coefficients['coef_size_exponent']);
    const coef_A       = parseFloat(coefficients['coef_A']);
    const coef_B       = parseFloat(coefficients['coef_B']);
    const coef_C       = parseFloat(coefficients['coef_C']);
    const coef_p5      = parseFloat(coefficients['coef_p5']);
    const coef_p25     = parseFloat(coefficients['coef_p25']);
    const coef_p50     = parseFloat(coefficients['coef_p50']);
    const coef_p75     = parseFloat(coefficients['coef_p75']);
    const coef_p95     = parseFloat(coefficients['coef_p95']);

    if (mediumTable[media] === undefined) {
      throw new Error(`Phase 2: no medium index found for subject medium: ${media}`);
    }
    const subjectMediumIdx = parseFloat(mediumTable[media]);
    const predictedPPSI_at_subject = sizeConstant * Math.pow(Math.log(subjectSSI), sizeExponent);

    // Capture the full Step 5 pool before similarity filter — used for CoV computation
    const coVPool = pool.slice();

    const adjComps = coVPool.map(r => {
      if (mediumTable[r.medium] === undefined) {
        throw new Error(`Phase 2: no medium index found for comp medium: ${r.medium} (comp ID: ${r.id})`);
      }
      const compMediumIdx = parseFloat(mediumTable[r.medium]);
      const mediumAdjPPSI = r.aoppsi * (subjectMediumIdx / compMediumIdx);
      const predictedPPSI_at_comp = sizeConstant * Math.pow(Math.log(r.ssi), sizeExponent);
      const residualFactor = mediumAdjPPSI / predictedPPSI_at_comp;
      const adjPPSI = predictedPPSI_at_subject * residualFactor;
      const adjPrice = adjPPSI * subjectSSI;
      const compSSI = r.height * r.width;
      const signs = {
        frame:  r.framed === 'Y' ? '−' : '=',
        size:   compSSI > subjectSSI ? '−' : compSSI < subjectSSI ? '+' : '=',
        medium: compMediumIdx > subjectMediumIdx ? '−' : compMediumIdx < subjectMediumIdx ? '+' : '='
      };
      const netAdjPct = Math.round(((adjPrice / r.price) - 1) * 100);
      console.log(`Comp ${r.id}: aoppsi=${r.aoppsi.toFixed(4)}, mediumAdj=${mediumAdjPPSI.toFixed(4)}, residual=${residualFactor.toFixed(4)}, adjPPSI=${adjPPSI.toFixed(4)}, adjPrice=${adjPrice.toFixed(2)}`);
      return {
        id: r.id, aop: r.aop, aoppsi: r.aoppsi, appsi: r.appsi, ssi: r.ssi,
        framed: r.framed, smi: r.smi, cli: r.cli, ri_integer: r.ri_integer, ri_decimal: r.ri_decimal,
        medium: r.medium, artistName: r.artistName, title: r.title,
        height: r.height, width: r.width, price: r.price, thumbnailBase64: r.thumbnailBase64,
        adjPrice, adjPPSI, residualFactor, netAdjPct, signs
      };
    });

    // CoV computed from the full coVPool (target_multiple × targetQuantity records)
    // for stability — not affected by which specific records survive the similarity filter
    const coVAdjPrices = adjComps.map(c => c.adjPrice);
    const poolMean     = coVAdjPrices.reduce((s, v) => s + v, 0) / coVAdjPrices.length;
    const poolStd      = Math.sqrt(coVAdjPrices.reduce((s, v) => s + Math.pow(v - poolMean, 2), 0) / (coVAdjPrices.length - 1));
    const pooledCoV    = poolStd / poolMean;
    console.log(`CoV pool (${adjComps.length} records): mean=${poolMean.toFixed(2)}, std=${poolStd.toFixed(2)}, CoV=${pooledCoV.toFixed(4)}`);

    // Step 6 (post-adjustment) — Combined similarity scalar → targetQuantity
    // Z-score normalize SMI, CLI, and |netAdjPct| across adjComps.
    // score = w_smi×|z_smi| + w_cli×|z_cli| + w_adj×|z_adj|
    // Lower score = better match. Ties broken by higher appsi.
    {
      const smiValues = adjComps.map(c => c.smi);
      const cliValues = adjComps.map(c => c.cli);
      const adjValues = adjComps.map(c => Math.abs(c.netAdjPct));

      const mean = arr => arr.reduce((s, v) => s + v, 0) / arr.length;
      const std  = (arr, m) => Math.sqrt(arr.reduce((s, v) => s + Math.pow(v - m, 2), 0) / arr.length);

      const smiMean = mean(smiValues);  const smiStd = std(smiValues, smiMean);
      const cliMean = mean(cliValues);  const cliStd = std(cliValues, cliMean);
      const adjMean = mean(adjValues);  const adjStd = std(adjValues, adjMean);

      const subjectSMIz = smiStd > 0 ? (smi - smiMean) / smiStd : 0;
      const subjectCLIz = cliStd > 0 ? (cli - cliMean) / cliStd : 0;

      const scored = adjComps.map(c => {
        const zSMI  = smiStd > 0 ? (c.smi - smiMean) / smiStd : 0;
        const zCLI  = cliStd > 0 ? (c.cli - cliMean) / cliStd : 0;
        const zADJ  = adjStd > 0 ? Math.abs(c.netAdjPct) / adjStd : 0;  // distance from zero
        const score = wSMI * Math.abs(zSMI - subjectSMIz)
                    + wCLI * Math.abs(zCLI - subjectCLIz)
                    + wADJ * zADJ;
        return { ...c, _score: score };
      });

      scored.sort((a, b) => a._score !== b._score ? a._score - b._score : b.appsi - a.appsi);

      console.log(`Step 6 — Similarity scalar (w_smi=${wSMI}, w_cli=${wCLI}, w_adj=${wADJ}):`);
      scored.forEach((c, i) => {
        console.log(`  ${i + 1}. ID=${c.id} score=${c._score.toFixed(4)} smi=${c.smi} cli=${c.cli} netAdj=${c.netAdjPct}%`);
      });

      const similarityFiltered = scored.slice(0, targetQuantity).map(({ _score, ...c }) => c);
      filterCounts.push({ label: 'After similarity filter', count: similarityFiltered.length });
      console.log(`Step 6 — Similarity filter: kept ${similarityFiltered.length} from ${adjComps.length}`);

      var topComps = similarityFiltered.sort((a, b) => a.id - b.id);
    }

    // centralValue = median of final targetQuantity adjPrices
    const adjPrices   = topComps.map(c => c.adjPrice);
    const sortedAdj   = [...adjPrices].sort((a, b) => a - b);
    const mid         = Math.floor(sortedAdj.length / 2);
    const centralValue = sortedAdj.length % 2 !== 0
      ? sortedAdj[mid]
      : (sortedAdj[mid - 1] + sortedAdj[mid]) / 2;

    console.log(`Reconciliation: centralValue=${centralValue.toFixed(2)} (median of ${topComps.length}), poolMean=${poolMean.toFixed(2)}, pooledCoV=${pooledCoV.toFixed(4)} (from ${adjComps.length} records)`);

    const premiumValue     = centralValue * (1 + (coef_A * pooledCoV));
    const marketValue      = centralValue * (1 + (coef_B * pooledCoV));
    const competitiveValue = centralValue * (1 + (coef_C * pooledCoV));

    const qPrice = coef => centralValue * (1 + coef * pooledCoV);
    const qLow   = qPrice(coef_p5);
    const qQ1    = qPrice(coef_p25);
    const qQ2    = qPrice(coef_p50);
    const qQ3    = qPrice(coef_p75);
    const qHigh  = qPrice(coef_p95);

    const poolMinSMI = Math.min(...topComps.map(c => c.smi));
    const poolMaxSMI = Math.max(...topComps.map(c => c.smi));
    const poolMinCLI = Math.min(...topComps.map(c => c.cli));
    const poolMaxCLI = Math.max(...topComps.map(c => c.cli));
    const smiBelow   = smi < poolMinSMI;
    const smiAbove   = smi > poolMaxSMI;
    const cliBelow   = cli < poolMinCLI;
    const cliAbove   = cli > poolMaxCLI;
    const isOutlier  = smiBelow || smiAbove || cliBelow || cliAbove;

    console.log(`Strategic prices: competitive=${competitiveValue.toFixed(2)}, market=${marketValue.toFixed(2)}, premium=${premiumValue.toFixed(2)}`);

    res.json({
      topComps, filterCounts, centralValue, pooledCoV,
      competitiveValue, marketValue, premiumValue,
      qLow, qQ1, qQ2, qQ3, qHigh,
      smiBelow, smiAbove, cliBelow, cliAbove, isOutlier,
      metadata: { coefficients: db.metadata.coefficients, medium: db.metadata.medium },
      ...(skipNarrative ? {} : { aiAnalysis: formatAIAnalysisForReport(aiAnalysis) })
    });

  } catch (error) {
    console.error("Valuation request failed:", error.message);
    console.error("Error stack:", error.stack);
    res.status(500).json({
      error: "Valuation processing failed",
      details: error.response?.data?.error?.message || error.message
    });
  }
});

app.get("/download/:filename", (req, res) => {
  const { filename } = req.params;
  const filePath = path.join("/mnt/data", filename);
  if (!fs.existsSync(filePath)) {
    return res.status(404).send("File not found.");
  }
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  const fileStream = fs.createReadStream(filePath);
  fileStream.pipe(res);
  fileStream.on("error", err => {
    console.error("❌ Download failed:", err);
    res.status(500).send("Error downloading file.");
  });
});

app.get("/api/health", (req, res) => {
  try {
    const stats = fs.statSync(DB_PATH);
    res.json({
      status: "healthy",
      db: { path: DB_PATH, exists: true, size: stats.size, lastModified: stats.mtime }
    });
  } catch (error) {
    res.status(500).json({ status: "unhealthy", error: error.message, dbPath: DB_PATH });
  }
});

// =============================================================
// POST /api/batch/process-record
// =============================================================

function calculateCLI(questionnaire) {
  const weights = {
    education: 0.10, exhibitions: 0.25, awards: 0.15,
    commissions: 0.10, collections: 0.15, publications: 0.15, institutional: 0.10
  };
  const scores = { high: 5.0, mid: 3.0, none: 1.0 };
  let totalScore  = 0;
  let totalWeight = 0;
  for (const [category, weight] of Object.entries(weights)) {
    if (questionnaire[category]) {
      const score = scores[questionnaire[category]] || 1.0;
      totalScore  += score * weight;
      totalWeight += weight;
    }
  }
  const cli = totalWeight > 0 ? totalScore / totalWeight : 1.0;
  return Math.round(cli * 100) / 100;
}

app.post('/api/batch/process-record', async (req, res) => {
  try {
    const { recordId, mode } = req.body;
    if (!recordId || isNaN(parseInt(recordId))) {
      return res.status(400).json({ error: 'recordId is required and must be a valid integer.' });
    }
    if (!mode || typeof mode !== 'object') {
      return res.status(400).json({ error: 'mode must be an object with smi, ri, cli boolean properties.' });
    }
    if (!mode.smi && !mode.ri && !mode.cli) {
      return res.status(400).json({ error: 'At least one of smi, ri, cli must be true in mode.' });
    }

    const id = parseInt(recordId);
    const data = readDatabase();
    const record = data.records.find(r => r.id === id);
    if (!record) {
      return res.status(404).json({ error: `Record ${id} not found.` });
    }
    if (!record.title)      throw new Error(`Record ${id} is missing title`);
    if (!record.artistName) throw new Error(`Record ${id} is missing artistName`);


    const result = { recordId: id };

    let processedImageBase64 = null;
    if (mode.smi || mode.ri) {
      const imagePath = path.join('/mnt/data/images', `record_${id}.jpg`);
      if (!fs.existsSync(imagePath)) {
        throw new Error(`Record ${id}: image not found at ${imagePath}. Cannot process SMI/RI without an image.`);
      }
      const rawImageBuffer = fs.readFileSync(imagePath);
      try {
        const resized = await sharp(rawImageBuffer)
          .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 90 })
          .toBuffer();
        processedImageBase64 = (resized.length > 4.5 * 1024 * 1024)
          ? (await sharp(resized).jpeg({ quality: 75 }).toBuffer()).toString('base64')
          : resized.toString('base64');
        console.log(`Record ${id}: image preprocessed (${(processedImageBase64.length / 1024).toFixed(0)}kb base64)`);
      } catch (sharpError) {
        throw new Error(`Record ${id}: image preprocessing failed — ${sharpError.message}`);
      }
    }

    if (mode.smi) {
      console.log(`Record ${id}: running SMI...`);
      const smiResult = await computeSMI(processedImageBase64, record.title, `record ${id}`, getActiveSMIModel());
      result.smi = smiResult.smi;
      result.smi_rc = smiResult.rc;
      result.smi_rc_votes = smiResult.rcVotes;
      result.smi_rc_disagreement = smiResult.rcDisagreement;
      result.smi_contradiction = smiResult.contradiction;
      result.smi_contradiction_detail = smiResult.contradictionDetail;
      result.smi_version = smiResult.version;
      console.log(`Record ${id}: RC${result.smi_rc} SMI=${result.smi}`);
    }

    if (mode.ri) {
      console.log(`Record ${id}: running RI...`);
      const riPromptPath = path.join(__dirname, 'public', 'prompts', 'RI_decimal_prompt.txt');
      if (!fs.existsSync(riPromptPath)) throw new Error('RI_decimal_prompt.txt not found on disk.');
      const riPrompt = fs.readFileSync(riPromptPath, 'utf8');
      const riSystemContent = 'You are an expert fine art analyst specializing in evaluating representational accuracy. Respond with ONLY valid JSON.';
      const riMessages = [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${processedImageBase64}` } },
            { type: 'text', text: riPrompt }
          ]
        }
      ];
      let riAiResponse;
      try {
        riAiResponse = await callAI(riMessages, 2000, riSystemContent, true, DEFAULT_TEMPERATURE);
      } catch (err) {
        throw new Error(`Record ${id}: RI AI call failed — ${err.message}`);
      }
      const requiredRiFields = ['ri_integer', 'ri_decimal', 'ri_score', 'category', 'subject_category'];
      for (const field of requiredRiFields) {
        if (riAiResponse[field] === undefined || riAiResponse[field] === null) {
          throw new Error(`Record ${id}: RI response missing required field: ${field}`);
        }
      }
      const riInteger = parseInt(riAiResponse.ri_integer);
      if (isNaN(riInteger) || riInteger < 1 || riInteger > 5) {
        throw new Error(`Record ${id}: RI returned invalid ri_integer: ${riAiResponse.ri_integer}. Must be 1–5.`);
      }
      const riDecimal = parseInt(riAiResponse.ri_decimal);
      if (isNaN(riDecimal) || riDecimal < 0 || riDecimal > 9) {
        throw new Error(`Record ${id}: RI returned invalid ri_decimal: ${riAiResponse.ri_decimal}. Must be 0–9.`);
      }
      if (riInteger <= 2 && riDecimal !== 0) {
        throw new Error(`Record ${id}: RI business rule violation — integer ${riInteger} requires decimal 0, got ${riDecimal}.`);
      }
      if (riInteger >= 3 && riDecimal === 0) {
        throw new Error(`Record ${id}: RI business rule violation — integer ${riInteger} requires decimal 1–9, got 0.`);
      }
      result.ri_integer = riInteger;
      result.ri_decimal = riDecimal;
      console.log(`Record ${id}: RI=${riInteger}.${riDecimal}`);
    }

    if (mode.cli) {
      if (!record.artistBio || record.artistBio.trim().length < 10) {
        console.log(`Record ${id}: CLI skipped — no artistBio. Using existing CLI value.`);
        result.cli = record.cli || null;
      } else {
        console.log(`Record ${id}: running CLI...`);
        const cliPromptPath = path.join(__dirname, 'public', 'prompts', 'CLI_prompt.txt');
        if (!fs.existsSync(cliPromptPath)) throw new Error('CLI_prompt.txt not found on disk.');
        const cliPrompt = fs.readFileSync(cliPromptPath, 'utf8');
        const cliMessages = [
          {
            role: 'user',
            content: `Artist: "${record.artistName}"\n\nArtist Career Information:\n${record.artistBio}\n\n${cliPrompt}`
          }
        ];
        const cliSystemContent = 'You are an expert art career analyst. Analyze the artist\'s bio and respond with only the requested JSON format.';
        let cliAiResponse;
        try {
          cliAiResponse = await callAI(cliMessages, 3000, cliSystemContent, true, DEFAULT_TEMPERATURE);
        } catch (err) {
          throw new Error(`Record ${id}: CLI AI call failed — ${err.message}`);
        }
        const requiredFields = ['education', 'exhibitions', 'awards', 'commissions', 'collections', 'publications', 'institutional'];
        const missingFields  = requiredFields.filter(f => !cliAiResponse[f]);
        if (missingFields.length > 0) {
          throw new Error(`Record ${id}: CLI response missing fields: ${missingFields.join(', ')}`);
        }
        const cli = calculateCLI(cliAiResponse);
        if (isNaN(cli) || cli < 1.0 || cli > 5.0) {
          throw new Error(`Record ${id}: CLI calculated invalid value: ${cli}`);
        }
        result.cli = cli;
        console.log(`Record ${id}: CLI=${result.cli}`);
      }
    }

    res.json(result);

  } catch (error) {
    console.error(`Batch process-record error:`, error.message);
    res.status(500).json({ error: error.message });
  }
});

// =============================================================
// SCRAPER ENDPOINTS
// =============================================================

let activeScrapeJob = null;

app.post('/api/scrape/start', (req, res) => {
  const limit = parseInt(req.body.limit);
  if (isNaN(limit) || limit < 1) {
    return res.status(400).json({ error: 'limit must be a positive integer.' });
  }
  const skip = req.body.skip !== undefined ? parseInt(req.body.skip) : 0;
  if (isNaN(skip) || skip < 0) {
    return res.status(400).json({ error: 'skip must be a non-negative integer.' });
  }
  if (activeScrapeJob && activeScrapeJob.status === 'running') {
    return res.status(409).json({ error: 'A scrape job is already running. Wait for it to complete.' });
  }
  const jobId   = Date.now().toString();
  const scraper = path.join(__dirname, 'scraper_saatchi.js');
  const outputDir = path.join(__dirname, 'scraper_output');
  if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(PROGRESS_PATH, JSON.stringify({
    status: 'starting', current: 0, total: limit, message: 'Launching scraper...'
  }));
  const child = spawn('node', [scraper, '--limit', String(limit), '--skip', String(skip)], {
    detached: false,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  activeScrapeJob = { jobId, status: 'running', pid: child.pid, limit, skip };
  child.stdout.on('data', d => console.log('[scraper]', d.toString().trim()));
  child.stderr.on('data', d => console.error('[scraper ERR]', d.toString().trim()));
  child.on('close', (code) => {
    if (activeScrapeJob && activeScrapeJob.jobId === jobId) {
      activeScrapeJob.status = code === 0 ? 'complete' : 'error';
    }
    console.log(`Scraper process exited with code ${code}`);
  });
  res.json({ jobId, status: 'started', limit, skip });
});

app.get('/api/scrape/status/:jobId', (req, res) => {
  if (!activeScrapeJob || activeScrapeJob.jobId !== req.params.jobId) {
    return res.status(404).json({ error: 'Job not found.' });
  }
  if (!fs.existsSync(PROGRESS_PATH)) {
    return res.json({ status: 'starting', current: 0, total: activeScrapeJob.limit, message: 'Starting...' });
  }
  try {
    const progress = JSON.parse(fs.readFileSync(PROGRESS_PATH, 'utf8'));
    res.json(progress);
  } catch {
    res.json({ status: 'running', current: 0, total: activeScrapeJob.limit, message: 'Working...' });
  }
});

// POST /api/records/import
app.post('/api/records/import', async (req, res) => {
  try {
    if (!Array.isArray(req.body.records) || req.body.records.length === 0) {
      return res.status(400).json({ error: 'records array is required and must not be empty.' });
    }
    const data = readDatabase();
    const report = {
      imported: 0, updated: [], unchanged: 0, probableDuplicates: [], errors: [], skipped: 0
    };

    const byLocationUrl = new Map();
    const byNameTitle   = new Map();
    for (const r of data.records) {
      if (r.locationURL) byLocationUrl.set(r.locationURL.trim().toLowerCase(), r);
      const nameTitle = normalizeNameTitle(r.artistName, r.title);
      if (nameTitle) byNameTitle.set(nameTitle, r);
    }

    let maxId = data.records.length > 0
      ? data.records.reduce((max, r) => {
          const id = Number(r.id);
          return isNaN(id) ? max : Math.max(max, id);
        }, 0)
      : 0;

    for (const incoming of req.body.records) {
      if (incoming.scrapeError) {
        report.errors.push({ locationURL: incoming.locationURL || 'Missing', error: incoming.scrapeError });
        report.skipped++;
        continue;
      }
      const missing = [];
      if (!incoming.artistName || incoming.artistName === 'Missing') missing.push('artistName');
      if (!incoming.title      || incoming.title      === 'Missing') missing.push('title');
      if (!incoming.height     || incoming.height     === 'Missing') missing.push('height');
      if (!incoming.width      || incoming.width      === 'Missing') missing.push('width');
      if (!incoming.price      || incoming.price      === 'Missing') missing.push('price');
      if (missing.length > 0) {
        report.errors.push({ locationURL: incoming.locationURL || 'Missing', error: `Missing required fields: ${missing.join(', ')}` });
        report.skipped++;
        continue;
      }
      const incomingKey = incoming.locationURL ? incoming.locationURL.trim().toLowerCase() : null;
      if (incomingKey && byLocationUrl.has(incomingKey)) {
        const existing = byLocationUrl.get(incomingKey);
        const changes  = {};
        for (const field of ['price', 'lorS', 'framed']) {
          if (incoming[field] !== undefined && incoming[field] !== 'Missing' &&
              String(incoming[field]) !== String(existing[field])) {
            changes[field] = { from: existing[field], to: incoming[field] };
            existing[field] = incoming[field];
          }
        }
        if (Object.keys(changes).length > 0) {
          report.updated.push({ id: existing.id, artistName: existing.artistName, title: existing.title, changes });
        } else {
          report.unchanged++;
        }
        continue;
      }
      const incomingNameTitle = normalizeNameTitle(incoming.artistName, incoming.title);
      if (incomingNameTitle && byNameTitle.has(incomingNameTitle)) {
        report.probableDuplicates.push({
          artistName: incoming.artistName, title: incoming.title,
          locationURL: incoming.locationURL || 'Missing',
          reason: 'Artist name + title match existing record (URL did not match)'
        });
        report.skipped++;
        continue;
      }
      maxId++;
      const newRecord = {
        id: maxId, isActive: true,
        dateAdded: incoming.dateAdded || new Date().toISOString().slice(0, 10),
        pendingScores: true,
        artistName: incoming.artistName, title: incoming.title,
        height: incoming.height, width: incoming.width,
        depth: incoming.depth || 'Missing', price: incoming.price,
        medium: incoming.medium || 'Missing', framed: incoming.framed || 'Missing',
        lorS: incoming.lorS || 'L',
        shortDescription: incoming.shortDescription || 'Missing',
        locationURL: incoming.locationURL || 'Missing',
        website: 'Saatchi Art',
        imageUrl: incoming.imageUrl || 'Missing',
        artistProfileUrl: incoming.artistProfileUrl || 'Missing',
        artistBio: incoming.artistBio || null,
        smi: null, cli: null,
        ri_integer: null, ri_decimal: null,
        ssi: null, aop: null, aoppsi: null, appsi: null,
        pendingScores: true
      };
	  
	  // NEW — uses imageBase64 already fetched by the scraper
if (incoming.imageBase64) {
  try {
    const match = incoming.imageBase64.match(/^data:image\/(jpeg|png|gif|webp);base64,(.+)$/);
    if (!match) throw new Error('imageBase64 is not a valid data URI');
    const imageBuffer = Buffer.from(match[2], 'base64');
    const imagePath = path.join('/mnt/data/images', `record_${maxId}.jpg`);
    await sharp(imageBuffer).jpeg({ quality: 90 }).toFile(imagePath);
    const thumbnailBuffer = await sharp(imageBuffer)
      .resize(120, 120, { fit: 'inside' })
      .jpeg({ quality: 70 })
      .toBuffer();
    newRecord.thumbnailBase64 = `data:image/jpeg;base64,${thumbnailBuffer.toString('base64')}`;
    console.log(`Image saved for imported record ${maxId}`);
  } catch (imgError) {
    console.error(`Image processing failed for record ${maxId}:`, imgError.message);
  }
} else if (incoming.imageUrl && incoming.imageUrl !== 'Missing') {
  // Fallback for any staging records that pre-date imageBase64 storage
  try {
    const imgResponse = await axios.get(incoming.imageUrl, {
      responseType: 'arraybuffer', timeout: 15000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': 'https://www.saatchiart.com/'
      }
    });
    const imageBuffer = Buffer.from(imgResponse.data);
    const imagePath = path.join('/mnt/data/images', `record_${maxId}.jpg`);
    await sharp(imageBuffer).jpeg({ quality: 90 }).toFile(imagePath);
    const thumbnailBuffer = await sharp(imageBuffer)
      .resize(120, 120, { fit: 'inside' })
      .jpeg({ quality: 70 })
      .toBuffer();
    newRecord.thumbnailBase64 = `data:image/jpeg;base64,${thumbnailBuffer.toString('base64')}`;
    console.log(`Image saved for imported record ${maxId} (CDN fallback)`);
  } catch (imgError) {
    console.error(`Image fetch/processing failed for record ${maxId}:`, imgError.message);
  }
}
 
      data.records.push(newRecord);
      if (incoming.locationURL) byLocationUrl.set(incoming.locationURL.trim().toLowerCase(), newRecord);
      if (incomingNameTitle) byNameTitle.set(incomingNameTitle, newRecord);
      report.imported++;
    }

    writeDatabase(data);
    res.json({ success: true, report });
  } catch (error) {
    console.error('Import error:', error.message, error.stack);
    res.status(500).json({ error: error.message });
  }
});

function normalizeNameTitle(artistName, title) {
  if (!artistName || !title) return null;
  const parts    = artistName.trim().split(/\s+/);
  const lastName = parts[parts.length - 1].toLowerCase().replace(/[^a-z0-9]/g, '');
  const normTitle = title.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!lastName || !normTitle) return null;
  return `${lastName}::${normTitle}`;
}



// Serve static files from the "public" folder
// ====================
// SMI ANCHOR FINDER (maintenance tool)
// ====================
// Searches the database for better SMI anchors. Runs on the server in the
// background, saves its progress to disk after every few calls, and can be
// paused and resumed (also across server restarts).
//   Stage 1 "class":      one class question per database image.
//   Stage 2 "rough":      one 1–5 rating per image on its class rubric (sorting only).
//   Stage 3 shortlist:    per class, the 8 images nearest each level + the 5 current anchors.
//   Stage 4 "tournament": every shortlisted pair in a class compared once
//                         (left/right picked at random).
//   Results:              ranking + consistency per image, 5 suggested anchors per class.
// Engine: Sonnet 5.5 only. Uses its own API call so it can read token usage;
// the shared callClaude used by every TAA app is not changed.

const ANCHOR_FINDER_DIR = "/mnt/data/anchor_finder";
const ANCHOR_FINDER_STATE_PATH = path.join(ANCHOR_FINDER_DIR, "state.json");
const ANCHOR_FINDER_MODEL = "claude-sonnet-5-5";
const ANCHOR_FINDER_USD_PER_INPUT_TOKEN = 2 / 1000000;   // Sonnet 5.5: $2 per million input tokens
const ANCHOR_FINDER_USD_PER_OUTPUT_TOKEN = 10 / 1000000; // Sonnet 5.5: $10 per million output tokens
const ANCHOR_FINDER_ESTIMATE_USD = 150;                  // estimate given to Robert
const ANCHOR_FINDER_STOP_USD = ANCHOR_FINDER_ESTIMATE_USD * 1.4; // Robert: stop only past +40%
const ANCHOR_FINDER_COST_CHECK_AFTER = 20;               // class calls before the projection check
const ANCHOR_FINDER_PAIR_COST_RATIO = 1.4;               // a pair call carries two images
const ANCHOR_FINDER_CONCURRENCY = 10;
const ANCHOR_FINDER_PER_LEVEL = 8;
const ANCHOR_FINDER_MAX_CONSECUTIVE_FAILURES = 10;
const ANCHOR_FINDER_RETRY_WAITS_MS = [20000, 40000, 80000];
const ANCHOR_FINDER_SUGGEST_MIN_CONSISTENCY = 0.8;

let anchorFinderState = null;        // in memory while the server runs; mirrored to disk
let anchorFinderLoopRunning = false;
let anchorFinderLastSave = 0;
const anchorFinderImageCache = new Map(); // item key -> base64 (shortlist images only)

function anchorFinderSave(force) {
  if (anchorFinderState === null) {
    throw new Error("anchorFinderSave: no anchor finder state to save");
  }
  const now = Date.now();
  if (force !== true && now - anchorFinderLastSave < 10000) return;
  anchorFinderState.updatedAt = new Date().toISOString();
  fs.mkdirSync(ANCHOR_FINDER_DIR, { recursive: true });
  const tmp = `${ANCHOR_FINDER_STATE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(anchorFinderState));
  fs.renameSync(tmp, ANCHOR_FINDER_STATE_PATH);
  anchorFinderLastSave = now;
}

function anchorFinderLoad() {
  if (anchorFinderState !== null) return anchorFinderState;
  if (!fs.existsSync(ANCHOR_FINDER_STATE_PATH)) return null;
  anchorFinderState = JSON.parse(fs.readFileSync(ANCHOR_FINDER_STATE_PATH, "utf8"));
  return anchorFinderState;
}

// Called once at server start: a job that was running when the server stopped
// is marked paused, so it only continues when Robert presses Resume.
function anchorFinderOnStartup() {
  const state = anchorFinderLoad();
  if (state !== null && state.status === "running") {
    state.status = "paused";
    state.pauseReason = "The server restarted while the job was running. Press Resume to continue.";
    anchorFinderSave(true);
    console.log("Anchor finder: job was running at shutdown; marked paused");
  }
}

function anchorFinderPause(reason) {
  anchorFinderState.status = "paused";
  anchorFinderState.pauseReason = reason;
  console.warn(`Anchor finder PAUSED: ${reason}`);
  anchorFinderSave(true);
}

function anchorFinderSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// One Sonnet call with images. Returns { json, usage }. Same request shape as
// callClaude (no temperature; max_tokens + 16000 for thinking).
// addCost(usage, stage) records the cost of each call in the caller's job.
async function anchorFinderCallAI(content, maxTokens, stage, addCost) {
  if (typeof addCost !== "function") {
    throw new Error(`anchorFinderCallAI (${stage}): addCost function is missing`);
  }
  if (!ANTHROPIC_API_KEY) {
    throw new Error("anchorFinderCallAI: Anthropic API key not found");
  }
  const claudeContent = content.map(item => {
    if (item.type !== "image_url") return item;
    const match = item.image_url.url.match(/^data:image\/(jpeg|png|gif|webp);base64,(.+)$/);
    if (!match) {
      throw new Error(`anchorFinderCallAI (${stage}): image is not a base64 data URL`);
    }
    return { type: "image", source: { type: "base64", media_type: `image/${match[1]}`, data: match[2] } };
  });
  const requestBody = {
    model: ANCHOR_FINDER_MODEL,
    messages: [{ role: "user", content: claudeContent }],
    max_tokens: maxTokens + 16000
  };

  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await axios.post("https://api.anthropic.com/v1/messages", requestBody, {
        headers: {
          "Content-Type": "application/json",
          "x-api-key": ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01"
        }
      });
    } catch (err) {
      const status = err.response !== undefined ? err.response.status : null;
      const retryable = status === 429 || status === 500 || status === 502 || status === 503 || status === 529;
      if (retryable && attempt < ANCHOR_FINDER_RETRY_WAITS_MS.length) {
        const wait = ANCHOR_FINDER_RETRY_WAITS_MS[attempt];
        console.warn(`Anchor finder ${stage}: HTTP ${status}, retry ${attempt + 1} in ${wait / 1000}s`);
        await anchorFinderSleep(wait);
        continue;
      }
      const detail = err.response !== undefined ? JSON.stringify(err.response.data) : err.message;
      throw new Error(`anchorFinderCallAI (${stage}): AI call failed${status !== null ? ` (HTTP ${status})` : ""} — ${detail}`);
    }

    const usage = response.data.usage;
    if (usage === undefined || typeof usage.input_tokens !== "number" || typeof usage.output_tokens !== "number") {
      throw new Error(`anchorFinderCallAI (${stage}): response has no token usage`);
    }
    // Count the cost before checking the answer: a bad answer is still billed.
    addCost(usage, stage);

    const textBlock = response.data.content.find(block => block.type === "text");
    if (textBlock === undefined || textBlock.text === "") {
      throw new Error(`anchorFinderCallAI (${stage}): no text in reply (stop_reason: ${response.data.stop_reason})`);
    }
    let cleaned = textBlock.text.trim();
    if (cleaned.startsWith("```json")) {
      cleaned = cleaned.replace(/^```json\s*/, "").replace(/\s*```\s*$/, "");
    } else if (cleaned.startsWith("```")) {
      cleaned = cleaned.replace(/^```\s*/, "").replace(/\s*```\s*$/, "");
    }
    let json;
    try {
      json = JSON.parse(cleaned.trim());
    } catch (parseError) {
      throw new Error(`anchorFinderCallAI (${stage}): reply is not valid JSON: ${textBlock.text}`);
    }
    if (json === null || typeof json !== "object") {
      throw new Error(`anchorFinderCallAI (${stage}): reply is not a JSON object`);
    }
    return { json, usage };
  }
}

function anchorFinderAddCost(usage, stage) {
  const usd = usage.input_tokens * ANCHOR_FINDER_USD_PER_INPUT_TOKEN + usage.output_tokens * ANCHOR_FINDER_USD_PER_OUTPUT_TOKEN;
  const cost = anchorFinderState.cost;
  cost.inputTokens += usage.input_tokens;
  cost.outputTokens += usage.output_tokens;
  cost.usd += usd;
  cost.calls += 1;
  if (stage === "class") {
    cost.classCalls += 1;
    cost.classUsd += usd;
  }
}

// Cost guard (Robert: stop only if cost runs more than 40% over the estimate).
// 1) After the first 20 class calls, project the full job; pause if the projection
//    passes the stop line. 2) Pause whenever actual spend passes the stop line.
// Either pause can be overridden from the Maintenance page.
function anchorFinderCheckCost() {
  const state = anchorFinderState;
  const cost = state.cost;
  if (state.costOverride === true) return;
  if (state.costCheckDone !== true && cost.classCalls >= ANCHOR_FINDER_COST_CHECK_AFTER) {
    state.costCheckDone = true;
    const perCall = cost.classUsd / cost.classCalls;
    const n = state.recordIds.length;
    const shortlistPerClass = 5 * ANCHOR_FINDER_PER_LEVEL + 5;
    const pairs = 3 * (shortlistPerClass * (shortlistPerClass - 1)) / 2;
    const projected = perCall * n * 2 + perCall * ANCHOR_FINDER_PAIR_COST_RATIO * pairs;
    state.cost.projectedUsd = projected;
    console.log(`Anchor finder cost check: $${perCall.toFixed(4)} per class call, projected total $${projected.toFixed(0)}`);
    if (projected > ANCHOR_FINDER_STOP_USD) {
      anchorFinderPause(`Cost check: the first ${cost.classCalls} calls cost $${perCall.toFixed(4)} each, so the whole job would cost about $${projected.toFixed(0)}, more than $${ANCHOR_FINDER_STOP_USD.toFixed(0)} (estimate +40%).`);
      return;
    }
  }
  if (cost.usd > ANCHOR_FINDER_STOP_USD) {
    anchorFinderPause(`Spend so far ($${cost.usd.toFixed(2)}) passed $${ANCHOR_FINDER_STOP_USD.toFixed(0)} (estimate +40%).`);
  }
}

// Prepares a database image the same way the batch SMI does.
async function anchorFinderRecordImage(recordId) {
  const imagePath = path.join("/mnt/data/images", `record_${recordId}.jpg`);
  if (!fs.existsSync(imagePath)) {
    throw new Error(`anchorFinderRecordImage: image not found for record ${recordId}`);
  }
  const resized = await sharp(fs.readFileSync(imagePath))
    .resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: 90 })
    .toBuffer();
  return (resized.length > 4.5 * 1024 * 1024)
    ? (await sharp(resized).jpeg({ quality: 75 }).toBuffer()).toString("base64")
    : resized.toString("base64");
}

// Item keys: "r123" = database record 123; "a:rc2_3" = current anchor rc2_3.
async function anchorFinderItemImage(key) {
  if (anchorFinderImageCache.has(key)) return anchorFinderImageCache.get(key);
  let base64;
  if (key.startsWith("a:")) {
    const m = key.match(/^a:rc([1-3])_([1-5])$/);
    if (!m) throw new Error(`anchorFinderItemImage: bad anchor key ${key}`);
    const anchor = anchorImages[parseInt(m[1])][parseInt(m[2])];
    if (anchor === undefined) throw new Error(`anchorFinderItemImage: anchor ${key} is not loaded`);
    base64 = anchor.base64;
  } else {
    base64 = await anchorFinderRecordImage(parseInt(key.slice(1)));
  }
  anchorFinderImageCache.set(key, base64);
  return base64;
}

function anchorFinderItemTitle(key) {
  if (key.startsWith("a:")) return "Untitled"; // same as the Anchor Test
  const title = anchorFinderState.titles[key.slice(1)];
  if (typeof title !== "string" || title.trim().length === 0) {
    throw new Error(`anchorFinderItemTitle: title missing for ${key}`);
  }
  return title.trim();
}

// ---- Stage tasks ----

async function anchorFinderClassTask(recordId) {
  const base64 = await anchorFinderRecordImage(recordId);
  const title = anchorFinderItemTitle(`r${recordId}`);
  const { json } = await anchorFinderCallAI([
    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64}` } },
    { type: "text", text: `TITLE: ${title}\n\n${SMI_CLASSIFY_PROMPT}` }
  ], 1000, "class", anchorFinderAddCost);
  if (typeof json.photorealism !== "boolean") throw new Error(`class (record ${recordId}): photorealism must be true or false`);
  if (typeof json.recognizable !== "boolean") throw new Error(`class (record ${recordId}): recognizable must be true or false`);
  if (typeof json.reason !== "string" || json.reason.trim().length === 0) throw new Error(`class (record ${recordId}): reason missing`);
  const rc = json.photorealism === true ? 3 : (json.recognizable === true ? 2 : 1);
  anchorFinderState.classResults[recordId] = { rc, reason: json.reason.trim() };
}

function anchorFinderRoughPrompt(rc) {
  const classRubric = SMI_CLASS_RUBRICS[rc];
  if (classRubric === undefined) throw new Error(`anchorFinderRoughPrompt: no rubric for class ${rc}`);
  return `ROUGH STRENGTH RATING

Look at the painting above. Its title is given only because it can help interpret what is shown. The painting belongs to the class described below.

Question: "Using the rubric below, how strong is this painting, from 1 (weakest) to 5 (strongest)?"

${SMI_SHARED_RUBRIC}

${classRubric}

Rules:
${SMI_NO_ARTIST_RULES}
- FIRST write a one- or two-sentence reason using the rubric, THEN give the score that matches it.
- The score is a number from 1 to 5 in steps of 0.25.

Return ONLY valid JSON in exactly this shape:
{ "reason": "...", "score": 3.25 }`;
}

async function anchorFinderRoughTask(recordId) {
  const classResult = anchorFinderState.classResults[recordId];
  if (classResult === undefined) throw new Error(`rough (record ${recordId}): class result missing`);
  const base64 = await anchorFinderRecordImage(recordId);
  const title = anchorFinderItemTitle(`r${recordId}`);
  const { json } = await anchorFinderCallAI([
    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64}` } },
    { type: "text", text: `TITLE: ${title}\n\n${anchorFinderRoughPrompt(classResult.rc)}` }
  ], 1000, "rough", anchorFinderAddCost);
  if (typeof json.score !== "number" || json.score < 1 || json.score > 5) {
    throw new Error(`rough (record ${recordId}): score must be a number from 1 to 5, got ${json.score}`);
  }
  if (typeof json.reason !== "string" || json.reason.trim().length === 0) throw new Error(`rough (record ${recordId}): reason missing`);
  anchorFinderState.roughResults[recordId] = { score: json.score, reason: json.reason.trim() };
}

async function anchorFinderPairTask(pairIndex) {
  const pair = anchorFinderState.pairs[pairIndex];
  if (pair === undefined) throw new Error(`tournament: pair ${pairIndex} missing`);
  const refBase64 = await anchorFinderItemImage(pair.ref);
  const judgeBase64 = await anchorFinderItemImage(pair.judge);
  const { json } = await anchorFinderCallAI([
    { type: "text", text: "REFERENCE painting:" },
    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${refBase64}` } },
    { type: "text", text: `PAINTING TO JUDGE (title: ${anchorFinderItemTitle(pair.judge)}):` },
    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${judgeBase64}` } },
    { type: "text", text: buildSMIPairwisePrompt(pair.rc) }
  ], 1500, "tournament", anchorFinderAddCost);
  if (!Object.prototype.hasOwnProperty.call(SMI_JUDGMENT_STRENGTH, json.judgment)) {
    throw new Error(`tournament (pair ${pairIndex}): invalid judgment "${json.judgment}"`);
  }
  if (typeof json.reason !== "string" || json.reason.trim().length === 0) throw new Error(`tournament (pair ${pairIndex}): reason missing`);
  anchorFinderState.pairResults[pairIndex] = {
    judgment: json.judgment,
    strength: SMI_JUDGMENT_STRENGTH[json.judgment],
    reason: json.reason.trim()
  };
}

// ---- Shortlist ----

function anchorFinderBuildShortlist() {
  const state = anchorFinderState;
  state.shortlist = { 1: [], 2: [], 3: [] };
  for (let rc = 1; rc <= 3; rc++) {
    const candidates = state.recordIds.filter(id =>
      state.classResults[id] !== undefined && state.classResults[id].rc === rc && state.roughResults[id] !== undefined);
    const chosen = new Set();
    for (let level = 1; level <= 5; level++) {
      const nearest = candidates
        .filter(id => !chosen.has(id))
        .sort((a, b) => {
          const da = Math.abs(state.roughResults[a].score - level);
          const db = Math.abs(state.roughResults[b].score - level);
          return da !== db ? da - db : a - b;
        })
        .slice(0, ANCHOR_FINDER_PER_LEVEL);
      nearest.forEach(id => chosen.add(id));
    }
    const keys = [...chosen].map(id => `r${id}`);
    for (let level = 1; level <= 5; level++) keys.push(`a:rc${rc}_${level}`);
    state.shortlist[rc] = keys;
  }
  state.pairs = [];
  for (let rc = 1; rc <= 3; rc++) {
    const keys = state.shortlist[rc];
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        const swap = Math.random() < 0.5;
        state.pairs.push({ rc, ref: swap ? keys[j] : keys[i], judge: swap ? keys[i] : keys[j] });
      }
    }
  }
  console.log(`Anchor finder shortlist: RC1 ${state.shortlist[1].length}, RC2 ${state.shortlist[2].length}, RC3 ${state.shortlist[3].length} items; ${state.pairs.length} pairs`);
}

// ---- Runner ----

function anchorFinderPending(stage) {
  const state = anchorFinderState;
  const failed = new Set(state.failures.filter(f => f.stage === stage).map(f => String(f.item)));
  if (stage === "class") {
    return state.recordIds.filter(id => state.classResults[id] === undefined && !failed.has(String(id)));
  }
  if (stage === "rough") {
    return state.recordIds.filter(id => state.classResults[id] !== undefined && state.roughResults[id] === undefined && !failed.has(String(id)));
  }
  if (stage === "tournament") {
    const pending = [];
    state.pairs.forEach((p, idx) => {
      if (state.pairResults[idx] === undefined && !failed.has(String(idx))) pending.push(idx);
    });
    return pending;
  }
  throw new Error(`anchorFinderPending: unknown stage ${stage}`);
}

async function anchorFinderRunStage(stage, taskFn) {
  const tasks = anchorFinderPending(stage);
  let next = 0;
  let consecutiveFailures = 0;
  const worker = async () => {
    while (anchorFinderState.status === "running" && next < tasks.length) {
      const item = tasks[next++];
      try {
        await taskFn(item);
        consecutiveFailures = 0;
      } catch (err) {
        consecutiveFailures++;
        anchorFinderState.failures.push({ stage, item, error: err.message, at: new Date().toISOString() });
        console.error(`Anchor finder ${stage} ${item} FAILED: ${err.message}`);
        if (consecutiveFailures >= ANCHOR_FINDER_MAX_CONSECUTIVE_FAILURES && anchorFinderState.status === "running") {
          anchorFinderPause(`${consecutiveFailures} calls in a row failed. Last error: ${err.message}`);
        }
      }
      if (anchorFinderState.status === "running") anchorFinderCheckCost();
      anchorFinderSave(false);
    }
  };
  const workers = [];
  for (let w = 0; w < ANCHOR_FINDER_CONCURRENCY; w++) workers.push(worker());
  await Promise.all(workers);
  anchorFinderSave(true);
}

async function anchorFinderRunLoop() {
  if (anchorFinderLoopRunning) return;
  anchorFinderLoopRunning = true;
  const state = anchorFinderState;
  try {
    while (state.status === "running") {
      if (state.stage === "class") {
        await anchorFinderRunStage("class", anchorFinderClassTask);
        if (state.status === "running") { state.stage = "rough"; anchorFinderSave(true); }
      } else if (state.stage === "rough") {
        await anchorFinderRunStage("rough", anchorFinderRoughTask);
        if (state.status === "running") {
          anchorFinderBuildShortlist();
          state.stage = "tournament";
          anchorFinderSave(true);
        }
      } else if (state.stage === "tournament") {
        await anchorFinderRunStage("tournament", anchorFinderPairTask);
        if (state.status === "running") {
          state.stage = "done";
          state.status = "done";
          state.pauseReason = null;
          anchorFinderSave(true);
          console.log(`Anchor finder FINISHED. Cost $${state.cost.usd.toFixed(2)} over ${state.cost.calls} calls`);
        }
      } else {
        throw new Error(`anchorFinderRunLoop: unknown stage ${state.stage}`);
      }
    }
  } catch (err) {
    anchorFinderPause(`Stopped by an error: ${err.message}`);
  } finally {
    anchorFinderLoopRunning = false;
  }
}

// ---- Ranking ----

// Least-squares placement on the SMI scale: for every compared pair,
// position(judge) - position(reference) should equal the judgment's value
// (more = +0.5, slightly_less = -0.25, ...). Consistency = share of an item's
// comparisons whose direction agrees with the final ranking.
function anchorFinderRankClass(rc) {
  const state = anchorFinderState;
  const keys = state.shortlist[rc];
  const edges = [];
  state.pairs.forEach((p, idx) => {
    if (p.rc === rc && state.pairResults[idx] !== undefined) {
      edges.push({ ref: p.ref, judge: p.judge, d: state.pairResults[idx].strength });
    }
  });
  const x = {};
  const byItem = {};
  keys.forEach(k => { x[k] = 0; byItem[k] = []; });
  edges.forEach(e => { byItem[e.ref].push(e); byItem[e.judge].push(e); });

  for (let iter = 0; iter < 500; iter++) {
    keys.forEach(k => {
      if (byItem[k].length === 0) return;
      let sum = 0;
      byItem[k].forEach(e => { sum += (e.judge === k) ? x[e.ref] + e.d : x[e.judge] - e.d; });
      x[k] = sum / byItem[k].length;
    });
    const mean = keys.reduce((a, k) => a + x[k], 0) / keys.length;
    keys.forEach(k => { x[k] -= mean; });
  }

  const ranked = keys.filter(k => byItem[k].length > 0);
  if (ranked.length < 2) return { rc, items: [], suggestions: [], note: "Not enough comparisons yet." };
  const lo = Math.min(...ranked.map(k => x[k]));
  const hi = Math.max(...ranked.map(k => x[k]));
  if (hi === lo) return { rc, items: [], suggestions: [], note: "All items placed equal; ranking not possible." };

  const items = ranked.map(k => {
    let agree = 0;
    byItem[k].forEach(e => {
      const predicted = x[e.judge] - x[e.ref];
      if ((e.d > 0 && predicted > 0) || (e.d < 0 && predicted < 0) || (e.d === 0 && Math.abs(predicted) <= 0.25)) agree++;
    });
    const isAnchor = k.startsWith("a:");
    const recordId = isAnchor ? null : parseInt(k.slice(1));
    return {
      key: k,
      label: isAnchor ? `current anchor ${k.slice(2)}` : `record ${recordId}`,
      recordId,
      title: isAnchor ? "Untitled" : state.titles[recordId],
      rough: isAnchor ? null : state.roughResults[recordId].score,
      position: x[k],
      scaled: 1 + 4 * (x[k] - lo) / (hi - lo),
      comparisons: byItem[k].length,
      consistency: agree / byItem[k].length,
      imagePath: isAnchor ? `/anchors/${k.slice(2)}.jpg` : `/api/records/${recordId}/full-image`
    };
  }).sort((a, b) => a.position - b.position);

  // Suggest 5 evenly spaced items among the consistent ones.
  const qualified = items.filter(it => it.consistency >= ANCHOR_FINDER_SUGGEST_MIN_CONSISTENCY);
  const suggestions = [];
  let note = null;
  if (qualified.length < 5) {
    note = `Only ${qualified.length} items reach ${ANCHOR_FINDER_SUGGEST_MIN_CONSISTENCY * 100}% consistency, so fewer than 5 suggestions.`;
  }
  if (qualified.length > 0) {
    const qlo = qualified[0].position;
    const qhi = qualified[qualified.length - 1].position;
    const used = new Set();
    for (let level = 1; level <= 5 && used.size < qualified.length; level++) {
      const target = qlo + (level - 1) * (qhi - qlo) / 4;
      let best = null;
      qualified.forEach(it => {
        if (used.has(it.key)) return;
        if (best === null || Math.abs(it.position - target) < Math.abs(best.position - target)) best = it;
      });
      used.add(best.key);
      suggestions.push({ level, key: best.key });
    }
  }
  return { rc, items, suggestions, note };
}

function anchorFinderStatusSummary() {
  const state = anchorFinderState;
  const failuresByStage = { class: 0, rough: 0, tournament: 0 };
  state.failures.forEach(f => { failuresByStage[f.stage] += 1; });
  return {
    exists: true,
    status: state.status,
    stage: state.stage,
    pauseReason: state.pauseReason,
    model: state.model,
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    eligible: state.recordIds.length,
    skipped: state.skipped.length,
    classDone: Object.keys(state.classResults).length,
    roughDone: Object.keys(state.roughResults).length,
    pairsTotal: state.pairs.length,
    pairsDone: Object.keys(state.pairResults).length,
    failures: failuresByStage,
    cost: {
      usd: state.cost.usd,
      calls: state.cost.calls,
      projectedUsd: state.cost.projectedUsd,
      estimateUsd: ANCHOR_FINDER_ESTIMATE_USD,
      stopUsd: ANCHOR_FINDER_STOP_USD,
      override: state.costOverride === true
    }
  };
}

// ---- Endpoints (used by the Maintenance page) ----

app.get("/api/anchor-finder/status", (req, res) => {
  try {
    const state = anchorFinderLoad();
    if (state === null) return res.json({ exists: false });
    res.json(anchorFinderStatusSummary());
  } catch (err) {
    console.error("Anchor finder status error:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/anchor-finder/start", (req, res) => {
  try {
    const existing = anchorFinderLoad();
    if (existing !== null) {
      return res.status(409).json({ error: "A job already exists. Resume it, or Reset it first." });
    }
    assertAnchorsReady("anchor finder start");
    const data = readDatabase();
    const recordIds = [];
    const skipped = [];
    const titles = {};
    data.records.forEach(r => {
      const id = parseInt(r.id);
      if (typeof r.title !== "string" || r.title.trim().length === 0) {
        skipped.push({ id, reason: "no title" });
        return;
      }
      if (!fs.existsSync(path.join("/mnt/data/images", `record_${id}.jpg`))) {
        skipped.push({ id, reason: "no image file" });
        return;
      }
      recordIds.push(id);
      titles[id] = r.title;
    });
    if (recordIds.length === 0) {
      return res.status(400).json({ error: "No database records have both a title and an image." });
    }
    anchorFinderState = {
      version: 1,
      model: ANCHOR_FINDER_MODEL,
      promptVersion: SMI_PROMPT_VERSION,
      rubricVersion: SMI_RUBRIC_VERSION,
      anchorSet: anchorSetHash,
      status: "running",
      stage: "class",
      pauseReason: null,
      startedAt: new Date().toISOString(),
      updatedAt: null,
      recordIds,
      titles,
      skipped,
      classResults: {},
      roughResults: {},
      shortlist: null,
      pairs: [],
      pairResults: {},
      failures: [],
      cost: { inputTokens: 0, outputTokens: 0, usd: 0, calls: 0, classCalls: 0, classUsd: 0, projectedUsd: null },
      costCheckDone: false,
      costOverride: false
    };
    anchorFinderImageCache.clear();
    anchorFinderSave(true);
    console.log(`Anchor finder STARTED: ${recordIds.length} images, ${skipped.length} skipped`);
    anchorFinderRunLoop();
    res.json(anchorFinderStatusSummary());
  } catch (err) {
    console.error("Anchor finder start error:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/anchor-finder/pause", (req, res) => {
  try {
    const state = anchorFinderLoad();
    if (state === null) return res.status(404).json({ error: "No job exists." });
    if (state.status !== "running") return res.status(409).json({ error: `Job is ${state.status}, not running.` });
    anchorFinderPause("Paused from the Maintenance page.");
    res.json(anchorFinderStatusSummary());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Body: { overrideCost: true } to continue past a cost pause; { retryFailed: true }
// to retry the failed calls of the current stage.
app.post("/api/anchor-finder/resume", (req, res) => {
  try {
    const state = anchorFinderLoad();
    if (state === null) return res.status(404).json({ error: "No job exists." });
    if (state.status !== "paused") return res.status(409).json({ error: `Job is ${state.status}, not paused.` });
    if (anchorFinderLoopRunning) return res.status(409).json({ error: "The job is still finishing its current calls. Try again in a minute." });
    if (req.body !== undefined && req.body.overrideCost === true) state.costOverride = true;
    if (req.body !== undefined && req.body.retryFailed === true) {
      state.failures = state.failures.filter(f => f.stage !== state.stage);
    }
    state.status = "running";
    state.pauseReason = null;
    anchorFinderSave(true);
    console.log(`Anchor finder RESUMED at stage ${state.stage}`);
    anchorFinderRunLoop();
    res.json(anchorFinderStatusSummary());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Keeps the old job as a dated file instead of deleting it.
app.post("/api/anchor-finder/reset", (req, res) => {
  try {
    const state = anchorFinderLoad();
    if (state === null) return res.status(404).json({ error: "No job exists." });
    if (state.status === "running" || anchorFinderLoopRunning) {
      return res.status(409).json({ error: "Pause the job and wait for it to stop before resetting." });
    }
    const archivePath = path.join(ANCHOR_FINDER_DIR, `state_${Date.now()}.json`);
    fs.renameSync(ANCHOR_FINDER_STATE_PATH, archivePath);
    anchorFinderState = null;
    anchorFinderImageCache.clear();
    console.log(`Anchor finder reset; old job kept at ${archivePath}`);
    res.json({ exists: false, archivedTo: archivePath });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/anchor-finder/results", (req, res) => {
  try {
    const state = anchorFinderLoad();
    if (state === null) return res.status(404).json({ error: "No job exists." });
    if (state.shortlist === null) {
      return res.status(409).json({ error: `No ranking yet: the job is at stage "${state.stage}".` });
    }
    res.json({
      status: anchorFinderStatusSummary(),
      complete: state.stage === "done",
      classes: [1, 2, 3].map(rc => anchorFinderRankClass(rc)),
      skipped: state.skipped,
      failures: state.failures
    });
  } catch (err) {
    console.error("Anchor finder results error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ====================
// SMI ANCHOR FINDER v2 (deeper run; maintenance tool)
// ====================
// Builds on the finished run 1 (its class and rough-score results are reused).
//   Stage "retry":      run 1's failed class calls, retried (class + rough score).
//   Stage "lock":       per class, a pool of candidates (20 nearest each level +
//                       the 5 current anchors) gets the class question 3 times.
//                       Only items given their class all 3 times are "locked".
//   Shortlist:          per class, 13 locked records nearest each level (65) + the
//                       5 current anchors = about 70.
//   Stage "tournament": every pair compared twice, left/right swapped.
//   Stage "select":     no AI. Tries many 5-anchor sets per class, scores every
//                       other shortlisted painting with the real SMI placement
//                       (placeSMIFromComparisons) using the judgments already in
//                       hand, and ranks the sets.
// Engine: Sonnet 5.5 only. Nothing replaces the anchors automatically.

const AFV2_STATE_PATH = path.join(ANCHOR_FINDER_DIR, "v2_state.json");
const AFV2_LOCK_POOL_PER_LEVEL = 20;
const AFV2_LOCK_CALLS = 3;
const AFV2_SHORTLIST_PER_LEVEL = 13;
const AFV2_ESTIMATE_USD = 155;                  // estimate for the 2026-12-12 run (jobs from then lack a stored estimate)
const AFV2_MIN_CONSISTENCY = 0.75;              // to be eligible as an anchor
const AFV2_EXHAUSTIVE_LIMIT = 50000;            // try every set if there are this few
const AFV2_RANDOM_SETS = 100000;                // otherwise this many random sets
const AFV2_INVERSION_WEIGHT = 0.5;              // set score = MAE + 0.5 x out-of-order rate

let afv2State = null;
let afv2LoopRunning = false;
let afv2LastSave = 0;
const afv2ImageCache = new Map();

function afv2Save(force) {
  if (afv2State === null) throw new Error("afv2Save: no v2 state to save");
  const now = Date.now();
  if (force !== true && now - afv2LastSave < 10000) return;
  afv2State.updatedAt = new Date().toISOString();
  fs.mkdirSync(ANCHOR_FINDER_DIR, { recursive: true });
  const tmp = `${AFV2_STATE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(afv2State));
  fs.renameSync(tmp, AFV2_STATE_PATH);
  afv2LastSave = now;
}

function afv2Load() {
  if (afv2State !== null) return afv2State;
  if (!fs.existsSync(AFV2_STATE_PATH)) return null;
  afv2State = JSON.parse(fs.readFileSync(AFV2_STATE_PATH, "utf8"));
  return afv2State;
}

function afv2OnStartup() {
  const state = afv2Load();
  if (state !== null && state.status === "running") {
    state.status = "paused";
    state.pauseReason = "The server restarted while the job was running. Press Resume to continue.";
    afv2Save(true);
    console.log("Anchor finder v2: job was running at shutdown; marked paused");
  }
}

function afv2Pause(reason) {
  afv2State.status = "paused";
  afv2State.pauseReason = reason;
  console.warn(`Anchor finder v2 PAUSED: ${reason}`);
  afv2Save(true);
}

function afv2AddCost(usage, stage) {
  const usd = usage.input_tokens * ANCHOR_FINDER_USD_PER_INPUT_TOKEN + usage.output_tokens * ANCHOR_FINDER_USD_PER_OUTPUT_TOKEN;
  const cost = afv2State.cost;
  cost.usd += usd;
  cost.calls += 1;
  if (cost.byStage[stage] === undefined) {
    throw new Error(`afv2AddCost: unknown stage ${stage}`);
  }
  cost.byStage[stage].calls += 1;
  cost.byStage[stage].usd += usd;
}

// Class and rough score of a record: run 1's result, or this run's retry result.
function afv2Class(recordId) {
  const retried = afv2State.retryClass[recordId];
  if (retried !== undefined) return retried;
  return afv2State.run1.classResults[recordId];
}
function afv2Rough(recordId) {
  const retried = afv2State.retryRough[recordId];
  if (retried !== undefined) return retried;
  return afv2State.run1.roughResults[recordId];
}

// ---- Cost projection (recomputed after every call) ----
// Remaining calls of each stage x that stage's average cost so far. A stage with
// fewer than 20 calls yet uses its prior: run 1's measured cost for that kind of call.
function afv2RemainingCalls() {
  const s = afv2State;
  const remaining = { base: 0, retry: 0, lock: 0, tournament: 0 };
  remaining.base = afv2Pending("baseClass").length + s.run1.recordIds.filter(id => s.run1.roughResults[id] === undefined).length;
  remaining.retry = afv2Pending("retryClass").length + afv2Pending("retryRough").length;
  if (s.lockPool === null) {
    remaining.lock = 3 * (5 * AFV2_LOCK_POOL_PER_LEVEL + 5) * AFV2_LOCK_CALLS;
  } else {
    remaining.lock = afv2Pending("lock").length;
  }
  if (s.pairs.length === 0) {
    const n = 5 * AFV2_SHORTLIST_PER_LEVEL + 5;
    remaining.tournament = 3 * n * (n - 1);
  } else {
    remaining.tournament = afv2Pending("tournament").length;
  }
  return remaining;
}

function afv2Project() {
  const s = afv2State;
  const remaining = afv2RemainingCalls();
  let projected = s.cost.usd;
  Object.keys(s.cost.byStage).forEach(stage => {
    const st = s.cost.byStage[stage];
    const perCall = st.calls >= 20 ? st.usd / st.calls : s.cost.priorPerCall[stage];
    projected += remaining[stage] * perCall;
  });
  s.cost.projectedUsd = projected;
  return projected;
}

// Stop line = the job's own starting estimate + 40% (Robert). Jobs started
// before the estimate was stored used the fixed $155 estimate.
function afv2StopUsd(s) {
  const estimate = s.cost.estimateUsd !== undefined ? s.cost.estimateUsd : AFV2_ESTIMATE_USD;
  return estimate * 1.4;
}

function afv2CheckCost() {
  const s = afv2State;
  const projected = afv2Project();
  const AFV2_STOP_USD = afv2StopUsd(s);
  if (s.costOverride === true) return;
  if (s.cost.usd > AFV2_STOP_USD) {
    afv2Pause(`Spend so far ($${s.cost.usd.toFixed(2)}) passed $${AFV2_STOP_USD.toFixed(0)} (estimate +40%).`);
  } else if (projected > AFV2_STOP_USD && s.cost.calls >= 40) {
    afv2Pause(`Projected total $${projected.toFixed(0)} is above $${AFV2_STOP_USD.toFixed(0)} (estimate +40%).`);
  }
}

// ---- Items ----

async function afv2ItemImage(key) {
  if (afv2ImageCache.has(key)) return afv2ImageCache.get(key);
  let base64;
  if (key.startsWith("a:")) {
    const m = key.match(/^a:rc([1-3])_([1-5])$/);
    if (!m) throw new Error(`afv2ItemImage: bad anchor key ${key}`);
    const anchor = anchorImages[parseInt(m[1])][parseInt(m[2])];
    if (anchor === undefined) throw new Error(`afv2ItemImage: anchor ${key} is not loaded`);
    base64 = anchor.base64;
  } else {
    base64 = await anchorFinderRecordImage(parseInt(key.slice(1)));
  }
  afv2ImageCache.set(key, base64);
  return base64;
}

function afv2ItemTitle(key) {
  if (key.startsWith("a:")) return "Untitled";
  const title = afv2State.run1.titles[key.slice(1)];
  if (typeof title !== "string" || title.trim().length === 0) {
    throw new Error(`afv2ItemTitle: title missing for ${key}`);
  }
  return title.trim();
}

function afv2ItemClass(key) {
  if (key.startsWith("a:")) return parseInt(key.charAt(4));
  const c = afv2Class(parseInt(key.slice(1)));
  if (c === undefined) throw new Error(`afv2ItemClass: no class for ${key}`);
  return c.rc;
}

async function afv2AskClass(key, stage) {
  const base64 = await afv2ItemImage(key);
  const { json } = await anchorFinderCallAI([
    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64}` } },
    { type: "text", text: `TITLE: ${afv2ItemTitle(key)}\n\n${SMI_CLASSIFY_PROMPT}` }
  ], 1000, stage, afv2AddCost);
  if (typeof json.photorealism !== "boolean") throw new Error(`class (${key}): photorealism must be true or false`);
  if (typeof json.recognizable !== "boolean") throw new Error(`class (${key}): recognizable must be true or false`);
  if (typeof json.reason !== "string" || json.reason.trim().length === 0) throw new Error(`class (${key}): reason missing`);
  return { rc: json.photorealism === true ? 3 : (json.recognizable === true ? 2 : 1), reason: json.reason.trim() };
}

// ---- Tasks ----

async function afv2BaseClassTask(recordId) {
  afv2State.run1.classResults[recordId] = await afv2AskClass(`r${recordId}`, "base");
}

async function afv2BaseRoughTask(recordId) {
  afv2State.run1.roughResults[recordId] = await afv2AskRough(recordId, "base");
}

async function afv2RetryClassTask(recordId) {
  afv2State.retryClass[recordId] = await afv2AskClass(`r${recordId}`, "retry");
}

async function afv2RetryRoughTask(recordId) {
  afv2State.retryRough[recordId] = await afv2AskRough(recordId, "retry");
}

async function afv2AskRough(recordId, stage) {
  const c = afv2Class(recordId);
  if (c === undefined) throw new Error(`rough (record ${recordId}): class missing`);
  const base64 = await afv2ItemImage(`r${recordId}`);
  const { json } = await anchorFinderCallAI([
    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64}` } },
    { type: "text", text: `TITLE: ${afv2ItemTitle(`r${recordId}`)}\n\n${anchorFinderRoughPrompt(c.rc)}` }
  ], 1000, stage, afv2AddCost);
  if (typeof json.score !== "number" || json.score < 1 || json.score > 5) {
    throw new Error(`rough (record ${recordId}): score must be a number from 1 to 5, got ${json.score}`);
  }
  if (typeof json.reason !== "string" || json.reason.trim().length === 0) throw new Error(`rough (record ${recordId}): reason missing`);
  return { score: json.score, reason: json.reason.trim() };
}

// Lock task item = "key#n" (n = 0, 1, 2).
async function afv2LockTask(item) {
  const [key, nText] = item.split("#");
  const result = await afv2AskClass(key, "lock");
  if (afv2State.lockVotes[key] === undefined) afv2State.lockVotes[key] = {};
  afv2State.lockVotes[key][nText] = result.rc;
}

async function afv2PairTask(pairIndex) {
  const pair = afv2State.pairs[pairIndex];
  if (pair === undefined) throw new Error(`tournament: pair ${pairIndex} missing`);
  const refBase64 = await afv2ItemImage(pair.ref);
  const judgeBase64 = await afv2ItemImage(pair.judge);
  const { json } = await anchorFinderCallAI([
    { type: "text", text: "REFERENCE painting:" },
    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${refBase64}` } },
    { type: "text", text: `PAINTING TO JUDGE (title: ${afv2ItemTitle(pair.judge)}):` },
    { type: "image_url", image_url: { url: `data:image/jpeg;base64,${judgeBase64}` } },
    { type: "text", text: buildSMIPairwisePrompt(pair.rc) }
  ], 1500, "tournament", afv2AddCost);
  if (!Object.prototype.hasOwnProperty.call(SMI_JUDGMENT_STRENGTH, json.judgment)) {
    throw new Error(`tournament (pair ${pairIndex}): invalid judgment "${json.judgment}"`);
  }
  if (typeof json.reason !== "string" || json.reason.trim().length === 0) throw new Error(`tournament (pair ${pairIndex}): reason missing`);
  afv2State.pairResults[pairIndex] = { judgment: json.judgment, strength: SMI_JUDGMENT_STRENGTH[json.judgment], reason: json.reason.trim() };
}

// ---- Pools ----

function afv2Nearest(candidates, perLevel) {
  const chosen = new Set();
  for (let level = 1; level <= 5; level++) {
    candidates
      .filter(id => !chosen.has(id))
      .sort((a, b) => {
        const da = Math.abs(afv2Rough(a).score - level);
        const db = Math.abs(afv2Rough(b).score - level);
        return da !== db ? da - db : a - b;
      })
      .slice(0, perLevel)
      .forEach(id => chosen.add(id));
  }
  return [...chosen];
}

function afv2BuildLockPool() {
  const s = afv2State;
  s.lockPool = { 1: [], 2: [], 3: [] };
  for (let rc = 1; rc <= 3; rc++) {
    const candidates = s.run1.recordIds.filter(id => {
      const c = afv2Class(id);
      return c !== undefined && c.rc === rc && afv2Rough(id) !== undefined;
    });
    const keys = afv2Nearest(candidates, AFV2_LOCK_POOL_PER_LEVEL).map(id => `r${id}`);
    for (let level = 1; level <= 5; level++) keys.push(`a:rc${rc}_${level}`);
    s.lockPool[rc] = keys;
  }
  console.log(`Anchor finder v2 lock pool: RC1 ${s.lockPool[1].length}, RC2 ${s.lockPool[2].length}, RC3 ${s.lockPool[3].length}`);
}

function afv2IsLocked(key) {
  const votes = afv2State.lockVotes[key];
  if (votes === undefined) return false;
  const values = [];
  for (let n = 0; n < AFV2_LOCK_CALLS; n++) {
    if (votes[n] === undefined) return false;
    values.push(votes[n]);
  }
  const rc = afv2ItemClass(key);
  return values.every(v => v === rc);
}

function afv2BuildShortlist() {
  const s = afv2State;
  s.shortlist = { 1: [], 2: [], 3: [] };
  s.pairs = [];
  for (let rc = 1; rc <= 3; rc++) {
    const lockedRecords = s.lockPool[rc]
      .filter(k => !k.startsWith("a:") && afv2IsLocked(k))
      .map(k => parseInt(k.slice(1)));
    const keys = afv2Nearest(lockedRecords, AFV2_SHORTLIST_PER_LEVEL).map(id => `r${id}`);
    for (let level = 1; level <= 5; level++) keys.push(`a:rc${rc}_${level}`);
    s.shortlist[rc] = keys;
    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        s.pairs.push({ rc, ref: keys[i], judge: keys[j] });
        s.pairs.push({ rc, ref: keys[j], judge: keys[i] });
      }
    }
  }
  console.log(`Anchor finder v2 shortlist: RC1 ${s.shortlist[1].length}, RC2 ${s.shortlist[2].length}, RC3 ${s.shortlist[3].length}; ${s.pairs.length} pair calls`);
}

// ---- Runner ----

function afv2Pending(stage) {
  const s = afv2State;
  const failed = new Set(s.failures.filter(f => f.stage === stage).map(f => String(f.item)));
  if (stage === "baseClass") {
    return s.run1.recordIds.filter(id => s.run1.classResults[id] === undefined && !failed.has(String(id)));
  }
  if (stage === "baseRough") {
    return s.run1.recordIds.filter(id => s.run1.classResults[id] !== undefined && s.run1.roughResults[id] === undefined && !failed.has(String(id)));
  }
  if (stage === "retryClass") {
    return s.run1FailedClassIds.filter(id => s.retryClass[id] === undefined && !failed.has(String(id)));
  }
  if (stage === "retryRough") {
    return s.run1FailedClassIds.filter(id => s.retryClass[id] !== undefined && s.retryRough[id] === undefined && !failed.has(String(id)));
  }
  if (stage === "lock") {
    if (s.lockPool === null) return [];
    const items = [];
    [1, 2, 3].forEach(rc => s.lockPool[rc].forEach(key => {
      for (let n = 0; n < AFV2_LOCK_CALLS; n++) {
        const votes = s.lockVotes[key];
        const item = `${key}#${n}`;
        if ((votes === undefined || votes[n] === undefined) && !failed.has(item)) items.push(item);
      }
    }));
    return items;
  }
  if (stage === "tournament") {
    const items = [];
    s.pairs.forEach((p, idx) => {
      if (s.pairResults[idx] === undefined && !failed.has(String(idx))) items.push(idx);
    });
    return items;
  }
  throw new Error(`afv2Pending: unknown stage ${stage}`);
}

async function afv2RunStage(stage, taskFn) {
  const tasks = afv2Pending(stage);
  let next = 0;
  let consecutiveFailures = 0;
  const worker = async () => {
    while (afv2State.status === "running" && next < tasks.length) {
      const item = tasks[next++];
      try {
        await taskFn(item);
        consecutiveFailures = 0;
      } catch (err) {
        consecutiveFailures++;
        afv2State.failures.push({ stage, item, error: err.message, at: new Date().toISOString() });
        console.error(`Anchor finder v2 ${stage} ${item} FAILED: ${err.message}`);
        if (consecutiveFailures >= ANCHOR_FINDER_MAX_CONSECUTIVE_FAILURES && afv2State.status === "running") {
          afv2Pause(`${consecutiveFailures} calls in a row failed. Last error: ${err.message}`);
        }
      }
      if (afv2State.status === "running") afv2CheckCost();
      afv2Save(false);
    }
  };
  const workers = [];
  for (let w = 0; w < ANCHOR_FINDER_CONCURRENCY; w++) workers.push(worker());
  await Promise.all(workers);
  afv2Save(true);
}

async function afv2RunLoop() {
  if (afv2LoopRunning) return;
  afv2LoopRunning = true;
  const s = afv2State;
  try {
    while (s.status === "running") {
      if (s.stage === "base") {
        await afv2RunStage("baseClass", afv2BaseClassTask);
        if (s.status === "running") await afv2RunStage("baseRough", afv2BaseRoughTask);
        if (s.status === "running") {
          // Images whose class call failed get one more try in the retry step.
          s.run1FailedClassIds = s.run1.recordIds.filter(id => s.run1.classResults[id] === undefined);
          s.stage = "retry";
          afv2Save(true);
        }
      } else if (s.stage === "retry") {
        await afv2RunStage("retryClass", afv2RetryClassTask);
        if (s.status === "running") await afv2RunStage("retryRough", afv2RetryRoughTask);
        if (s.status === "running") { afv2BuildLockPool(); s.stage = "lock"; afv2Save(true); }
      } else if (s.stage === "lock") {
        await afv2RunStage("lock", afv2LockTask);
        if (s.status === "running") { afv2BuildShortlist(); s.stage = "tournament"; afv2Save(true); }
      } else if (s.stage === "tournament") {
        await afv2RunStage("tournament", afv2PairTask);
        if (s.status === "running") { s.stage = "select"; afv2Save(true); }
      } else if (s.stage === "select") {
        const selection = [];
        for (const rc of [1, 2, 3]) selection.push(await afv2SelectForClass(rc));
        s.selection = selection;
        s.stage = "done";
        s.status = "done";
        s.pauseReason = null;
        afv2Save(true);
        console.log(`Anchor finder v2 FINISHED. Cost $${s.cost.usd.toFixed(2)} over ${s.cost.calls} calls`);
      } else {
        throw new Error(`afv2RunLoop: unknown stage ${s.stage}`);
      }
    }
  } catch (err) {
    afv2Pause(`Stopped by an error: ${err.message}`);
  } finally {
    afv2LoopRunning = false;
  }
}

// ---- Ranking and set selection (no AI) ----

const AFV2_STRENGTH_LABEL = {};
Object.keys(SMI_JUDGMENT_STRENGTH).forEach(label => { AFV2_STRENGTH_LABEL[SMI_JUDGMENT_STRENGTH[label]] = label; });

// Tournament ranking from both orders (least squares) + consistency per item.
function afv2RankClass(rc) {
  const s = afv2State;
  const keys = s.shortlist[rc];
  const judgments = {};  // "ref|judge" -> strength (judge vs ref)
  const byItem = {};
  const x = {};
  keys.forEach(k => { byItem[k] = []; x[k] = 0; });
  s.pairs.forEach((p, idx) => {
    if (p.rc !== rc || s.pairResults[idx] === undefined) return;
    const e = { ref: p.ref, judge: p.judge, d: s.pairResults[idx].strength };
    judgments[`${p.ref}|${p.judge}`] = e.d;
    byItem[p.ref].push(e);
    byItem[p.judge].push(e);
  });
  for (let iter = 0; iter < 500; iter++) {
    keys.forEach(k => {
      if (byItem[k].length === 0) return;
      let sum = 0;
      byItem[k].forEach(e => { sum += (e.judge === k) ? x[e.ref] + e.d : x[e.judge] - e.d; });
      x[k] = sum / byItem[k].length;
    });
    const mean = keys.reduce((a, k) => a + x[k], 0) / keys.length;
    keys.forEach(k => { x[k] -= mean; });
  }
  const consistency = {};
  keys.forEach(k => {
    if (byItem[k].length === 0) return;
    let agree = 0;
    byItem[k].forEach(e => {
      const predicted = x[e.judge] - x[e.ref];
      if ((e.d > 0 && predicted > 0) || (e.d < 0 && predicted < 0) || (e.d === 0 && Math.abs(predicted) <= 0.25)) agree++;
    });
    consistency[k] = agree / byItem[k].length;
  });
  return { keys: keys.filter(k => byItem[k].length > 0), x, consistency, judgments, comparisons: Object.fromEntries(keys.map(k => [k, byItem[k].length])) };
}

function afv2Spearman(a, b) {
  const rank = arr => {
    const idx = arr.map((v, i) => [v, i]).sort((p, q) => p[0] - q[0]);
    const r = new Array(arr.length);
    let i = 0;
    while (i < idx.length) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
      for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2;
      i = j + 1;
    }
    return r;
  };
  const ra = rank(a), rb = rank(b);
  const n = a.length;
  const ma = ra.reduce((p, v) => p + v, 0) / n, mb = rb.reduce((p, v) => p + v, 0) / n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    num += (ra[i] - ma) * (rb[i] - mb);
    da += (ra[i] - ma) ** 2;
    db += (rb[i] - mb) ** 2;
  }
  if (da === 0 || db === 0) return null;
  return num / Math.sqrt(da * db);
}

// Scores every other shortlisted painting against anchor set S (5 keys, weakest
// first) with the real SMI placement. Run A = the painting judged against each
// anchor (the real SMI order); run B = the swapped calls, reversed.
function afv2EvaluateSet(S, rank, withExpected) {
  const inSet = new Set(S);
  const preds = [], positions = [], errors = [];
  let runs = 0, inverted = 0, incomplete = 0;
  const ax = S.map(k => rank.x[k]);
  rank.keys.forEach(P => {
    if (inSet.has(P)) return;
    const runA = [], runB = [];
    for (let k = 0; k < 5; k++) {
      const dA = rank.judgments[`${S[k]}|${P}`];
      const dB = rank.judgments[`${P}|${S[k]}`];
      if (dA !== undefined) runA.push({ anchor: k + 1, judgment: AFV2_STRENGTH_LABEL[dA], strength: dA });
      if (dB !== undefined) runB.push({ anchor: k + 1, judgment: AFV2_STRENGTH_LABEL[-dB], strength: -dB });
    }
    const raws = [];
    [runA, runB].forEach(run => {
      if (run.length !== 5) { incomplete++; return; }
      const placed = placeSMIFromComparisons(run);
      runs++;
      if (placed.contradiction !== null) inverted++;
      raws.push(placed.raw);
    });
    if (raws.length === 0) return;
    const pred = roundSMIToQuarter(raws.reduce((a, b) => a + b, 0) / raws.length);
    preds.push(pred);
    positions.push(rank.x[P]);
    if (withExpected) {
      const px = rank.x[P];
      let expected;
      if (px <= ax[0]) expected = 1;
      else if (px >= ax[4]) expected = 5;
      else {
        let k = 0;
        while (!(px >= ax[k] && px <= ax[k + 1])) k++;
        expected = (k + 1) + (px - ax[k]) / (ax[k + 1] - ax[k]);
      }
      errors.push(Math.abs(pred - expected));
    }
  });
  const inversionRate = runs > 0 ? inverted / runs : null;
  const mae = withExpected && errors.length > 0 ? errors.reduce((a, b) => a + b, 0) / errors.length : null;
  const spearman = preds.length >= 3 ? afv2Spearman(preds, positions) : null;
  const score = (mae !== null && inversionRate !== null) ? mae + AFV2_INVERSION_WEIGHT * inversionRate : null;
  return { score, mae, inversionRate, spearman, scored: preds.length, runs, incomplete };
}

function afv2Describe(key, rank) {
  const isAnchor = key.startsWith("a:");
  const recordId = isAnchor ? null : parseInt(key.slice(1));
  const votes = afv2State.lockVotes[key];
  return {
    key,
    label: isAnchor ? `current anchor ${key.slice(2)}` : `record ${recordId}`,
    recordId,
    title: isAnchor ? "Untitled" : afv2State.run1.titles[recordId],
    position: rank.x[key],
    consistency: rank.consistency[key],
    comparisons: rank.comparisons[key],
    locked: afv2IsLocked(key),
    lockVotes: votes === undefined ? [] : Object.keys(votes).sort().map(n => votes[n]),
    imagePath: isAnchor ? `/anchors/${key.slice(2)}.jpg` : `/api/records/${recordId}/full-image`
  };
}

async function afv2SelectForClass(rc) {
  const rank = afv2RankClass(rc);
  const result = { rc, note: null, eligibleCount: 0, setsTried: 0, method: null, winner: null, runnersUp: null, currentAnchors: null, ranking: [] };
  if (rank.keys.length < 2) {
    result.note = "Not enough compared items in this class.";
    return result;
  }
  const lo = Math.min(...rank.keys.map(k => rank.x[k]));
  const hi = Math.max(...rank.keys.map(k => rank.x[k]));
  result.ranking = rank.keys
    .map(k => ({ ...afv2Describe(k, rank), scaled: hi > lo ? 1 + 4 * (rank.x[k] - lo) / (hi - lo) : null }))
    .sort((a, b) => a.position - b.position);

  // Current anchors as a set (in their level order), for comparison.
  const current = [1, 2, 3, 4, 5].map(l => `a:rc${rc}_${l}`);
  if (current.every(k => rank.x[k] !== undefined)) {
    const inOrder = current.every((k, i) => i === 0 || rank.x[k] > rank.x[current[i - 1]]);
    const m = afv2EvaluateSet(current, rank, inOrder);
    result.currentAnchors = { ...m, inOrder, anchors: current.map(k => afv2Describe(k, rank)) };
  }

  const eligible = rank.keys
    .filter(k => afv2IsLocked(k) && rank.consistency[k] >= AFV2_MIN_CONSISTENCY)
    .sort((a, b) => rank.x[a] - rank.x[b]);
  result.eligibleCount = eligible.length;
  if (eligible.length < 5) {
    result.note = `Only ${eligible.length} items are class-locked with ${AFV2_MIN_CONSISTENCY * 100}%+ consistency, so no set can be chosen.`;
    return result;
  }

  // Five groups by strength (equal counts); each set takes one item per group.
  const buckets = [[], [], [], [], []];
  eligible.forEach((k, i) => { buckets[Math.min(4, Math.floor(i * 5 / eligible.length))].push(k); });
  const combos = buckets.reduce((p, b) => p * b.length, 1);

  let best = null;
  const consider = async S => {
    const m = afv2EvaluateSet(S, rank, true);
    result.setsTried++;
    // Let other requests through now and then (this loop is pure computation).
    if (result.setsTried % 500 === 0) await new Promise(resolve => setImmediate(resolve));
    if (m.score === null) return;
    if (best === null || m.score < best.metrics.score) best = { set: S, metrics: m };
  };
  if (combos <= AFV2_EXHAUSTIVE_LIMIT) {
    result.method = `all ${combos} sets`;
    const walk = async (level, chosen) => {
      if (level === 5) { await consider(chosen); return; }
      for (const k of buckets[level]) await walk(level + 1, [...chosen, k]);
    };
    await walk(0, []);
  } else {
    result.method = `${AFV2_RANDOM_SETS} random sets out of ${combos}`;
    for (let i = 0; i < AFV2_RANDOM_SETS; i++) {
      await consider(buckets.map(b => b[Math.floor(Math.random() * b.length)]));
    }
  }
  if (best === null) {
    result.note = "No set could be scored (missing comparisons).";
    return result;
  }
  result.winner = { ...best.metrics, anchors: best.set.map(k => afv2Describe(k, rank)) };

  // Runners-up: for each level, the 2 best swaps from that level's group.
  result.runnersUp = [];
  for (let level = 0; level < 5; level++) {
    const swaps = buckets[level]
      .filter(k => k !== best.set[level])
      .map(k => {
        const S = [...best.set];
        S[level] = k;
        return { key: k, metrics: afv2EvaluateSet(S, rank, true) };
      })
      .filter(sw => sw.metrics.score !== null)
      .sort((a, b) => a.metrics.score - b.metrics.score)
      .slice(0, 2)
      .map(sw => ({ ...afv2Describe(sw.key, rank), setIfSwapped: sw.metrics }));
    result.runnersUp.push({ level: level + 1, candidates: swaps });
  }
  return result;
}

function afv2StatusSummary() {
  const s = afv2State;
  const failuresByStage = { baseClass: 0, baseRough: 0, retryClass: 0, retryRough: 0, lock: 0, tournament: 0 };
  s.failures.forEach(f => { failuresByStage[f.stage] += 1; });
  const lockItems = s.lockPool === null ? null : [1, 2, 3].reduce((n, rc) => n + s.lockPool[rc].length, 0) * AFV2_LOCK_CALLS;
  const lockDone = Object.values(s.lockVotes).reduce((n, v) => n + Object.keys(v).length, 0);
  const lockedCount = s.lockPool === null ? null : [1, 2, 3].map(rc => s.lockPool[rc].filter(k => afv2IsLocked(k)).length);
  return {
    exists: true,
    status: s.status,
    stage: s.stage,
    pauseReason: s.pauseReason,
    startedAt: s.startedAt,
    updatedAt: s.updatedAt,
    base: {
      total: s.run1.recordIds.length,
      classDone: Object.keys(s.run1.classResults).length,
      roughDone: Object.keys(s.run1.roughResults).length
    },
    retry: {
      ids: s.run1FailedClassIds,
      classDone: Object.keys(s.retryClass).length,
      roughDone: Object.keys(s.retryRough).length
    },
    lock: { total: lockItems, done: lockDone, lockedPerClass: lockedCount },
    shortlist: s.shortlist === null ? null : [1, 2, 3].map(rc => s.shortlist[rc].length),
    pairsTotal: s.pairs.length,
    pairsDone: Object.keys(s.pairResults).length,
    failures: failuresByStage,
    failureList: s.failures,
    cost: {
      usd: s.cost.usd,
      calls: s.cost.calls,
      byStage: s.cost.byStage,
      projectedUsd: s.cost.projectedUsd,
      estimateUsd: s.cost.estimateUsd !== undefined ? s.cost.estimateUsd : AFV2_ESTIMATE_USD,
      stopUsd: afv2StopUsd(s),
      override: s.costOverride === true
    }
  };
}

// ---- Endpoints ----

app.get("/api/anchor-finder-v2/status", (req, res) => {
  try {
    const run1 = anchorFinderLoad();
    const run1Failures = run1 === null ? [] : run1.failures;
    const state = afv2Load();
    if (state === null) return res.json({ exists: false, run1Status: run1 === null ? null : run1.status, run1Failures });
    res.json({ ...afv2StatusSummary(), run1Failures });
  } catch (err) {
    console.error("Anchor finder v2 status error:", err);
    res.status(500).json({ error: err.message });
  }
});

// Cost per call measured on the 2026-12-12 runs (Sonnet 5.5); used for the
// projection until a stage has 20 calls of its own.
const AFV2_MEASURED_CLASS_USD = 0.0039;
const AFV2_MEASURED_PAIR_USD = 0.0104;

// Body: { reuse: true } reuses the class and rough scores saved by the earlier
// run (skipping that pass); { reuse: false } does the class and rough pass fresh.
app.post("/api/anchor-finder-v2/start", (req, res) => {
  try {
    if (afv2Load() !== null) return res.status(409).json({ error: "A job already exists. Resume it, or Reset it first." });
    if (req.body === undefined || typeof req.body.reuse !== "boolean") {
      return res.status(400).json({ error: "reuse (true or false) is required" });
    }
    assertAnchorsReady("anchor finder start");
    let base;
    let stage;
    let failedClassIds = [];
    if (req.body.reuse === true) {
      const run1 = anchorFinderLoad();
      if (run1 === null || run1.status !== "done") {
        return res.status(409).json({ error: "There are no finished saved class and rough scores to reuse. Start fresh instead." });
      }
      base = { recordIds: run1.recordIds, titles: run1.titles, classResults: run1.classResults, roughResults: run1.roughResults };
      failedClassIds = run1.recordIds.filter(id => run1.classResults[id] === undefined);
      stage = "retry";
    } else {
      const data = readDatabase();
      const recordIds = [];
      const titles = {};
      data.records.forEach(r => {
        const id = parseInt(r.id);
        if (typeof r.title !== "string" || r.title.trim().length === 0) return;
        if (!fs.existsSync(path.join("/mnt/data/images", `record_${id}.jpg`))) return;
        recordIds.push(id);
        titles[id] = r.title;
      });
      if (recordIds.length === 0) return res.status(400).json({ error: "No database records have both a title and an image." });
      base = { recordIds, titles, classResults: {}, roughResults: {} };
      stage = "base";
    }
    afv2State = {
      version: 3,
      model: ANCHOR_FINDER_MODEL,
      promptVersion: SMI_PROMPT_VERSION,
      rubricVersion: SMI_RUBRIC_VERSION,
      anchorSet: anchorSetHash,
      status: "running",
      stage,
      pauseReason: null,
      startedAt: new Date().toISOString(),
      updatedAt: null,
      run1: base,
      run1FailedClassIds: failedClassIds,
      retryClass: {},
      retryRough: {},
      lockPool: null,
      lockVotes: {},
      shortlist: null,
      pairs: [],
      pairResults: {},
      selection: null,
      failures: [],
      cost: {
        usd: 0,
        calls: 0,
        byStage: { base: { calls: 0, usd: 0 }, retry: { calls: 0, usd: 0 }, lock: { calls: 0, usd: 0 }, tournament: { calls: 0, usd: 0 } },
        priorPerCall: { base: AFV2_MEASURED_CLASS_USD, retry: AFV2_MEASURED_CLASS_USD, lock: AFV2_MEASURED_CLASS_USD, tournament: AFV2_MEASURED_PAIR_USD },
        projectedUsd: null
      },
      costOverride: false
    };
    afv2ImageCache.clear();
    afv2State.cost.estimateUsd = afv2Project();
    afv2Save(true);
    console.log(`Anchor finder STARTED (${req.body.reuse ? "reusing saved class/rough" : "fresh class/rough pass"}), ${base.recordIds.length} images; projected $${afv2State.cost.projectedUsd.toFixed(0)}`);
    afv2RunLoop();
    res.json(afv2StatusSummary());
  } catch (err) {
    console.error("Anchor finder start error:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/anchor-finder-v2/pause", (req, res) => {
  try {
    const state = afv2Load();
    if (state === null) return res.status(404).json({ error: "No v2 job exists." });
    if (state.status !== "running") return res.status(409).json({ error: `Job is ${state.status}, not running.` });
    afv2Pause("Paused from the Maintenance page.");
    res.json(afv2StatusSummary());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/anchor-finder-v2/resume", (req, res) => {
  try {
    const state = afv2Load();
    if (state === null) return res.status(404).json({ error: "No v2 job exists." });
    if (state.status !== "paused") return res.status(409).json({ error: `Job is ${state.status}, not paused.` });
    if (afv2LoopRunning) return res.status(409).json({ error: "The job is still finishing its current calls. Try again in a minute." });
    if (req.body !== undefined && req.body.overrideCost === true) state.costOverride = true;
    if (req.body !== undefined && req.body.retryFailed === true) state.failures = [];
    state.status = "running";
    state.pauseReason = null;
    afv2Save(true);
    console.log(`Anchor finder v2 RESUMED at stage ${state.stage}`);
    afv2RunLoop();
    res.json(afv2StatusSummary());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/anchor-finder-v2/reset", (req, res) => {
  try {
    const state = afv2Load();
    if (state === null) return res.status(404).json({ error: "No v2 job exists." });
    if (state.status === "running" || afv2LoopRunning) {
      return res.status(409).json({ error: "Pause the job and wait for it to stop before resetting." });
    }
    const archivePath = path.join(ANCHOR_FINDER_DIR, `v2_state_${Date.now()}.json`);
    fs.renameSync(AFV2_STATE_PATH, archivePath);
    afv2State = null;
    afv2ImageCache.clear();
    res.json({ exists: false, archivedTo: archivePath });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/anchor-finder-v2/results", (req, res) => {
  try {
    const state = afv2Load();
    if (state === null) return res.status(404).json({ error: "No v2 job exists." });
    if (state.selection === null) {
      return res.status(409).json({ error: `No results yet: the job is at stage "${state.stage}".` });
    }
    res.json({ status: afv2StatusSummary(), classes: state.selection });
  } catch (err) {
    console.error("Anchor finder v2 results error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ====================
// FIND AN ANCHOR'S SOURCE RECORD (read-only maintenance tool)
// ====================
// Compares one anchor image with every database image and returns the closest
// matches. No AI, no changes to any record.
//   Shape distance: difference hash (9x8 greyscale), 0 = identical, 64 = unrelated.
//     Robust to resizing and recompression; 0-5 is almost surely the same picture.
//   Color difference: average per-channel difference of 16x16 thumbnails (0-255).
async function anchorSourceFingerprint(input) {
  const grey = await sharp(input).resize(9, 8, { fit: "fill" }).greyscale().raw().toBuffer();
  const bits = [];
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) bits.push(grey[y * 9 + x] > grey[y * 9 + x + 1] ? 1 : 0);
  }
  const color = await sharp(input).resize(16, 16, { fit: "fill" }).removeAlpha().raw().toBuffer();
  const meta = await sharp(input).metadata();
  if (meta.width === undefined || meta.height === undefined) {
    throw new Error("anchorSourceFingerprint: image size missing");
  }
  return { bits, color, aspect: meta.width / meta.height };
}

app.get("/api/smi/anchor-source/:anchor", async (req, res) => {
  try {
    const anchor = req.params.anchor;
    if (!/^rc[1-3]_[1-5]$/.test(anchor)) {
      return res.status(400).json({ error: "anchor must look like rc1_4" });
    }
    const anchorPath = path.join(__dirname, "public", "anchors", `${anchor}.jpg`);
    if (!fs.existsSync(anchorPath)) return res.status(404).json({ error: `${anchor}.jpg not found` });
    const target = await anchorSourceFingerprint(fs.readFileSync(anchorPath));

    const data = readDatabase();
    const matches = [];
    const problems = [];
    const ids = data.records.map(r => parseInt(r.id));
    const titles = {};
    data.records.forEach(r => { titles[parseInt(r.id)] = r.title; });
    for (let i = 0; i < ids.length; i += 8) {
      await Promise.all(ids.slice(i, i + 8).map(async id => {
        const imagePath = path.join("/mnt/data/images", `record_${id}.jpg`);
        if (!fs.existsSync(imagePath)) { problems.push({ id, error: "no image file" }); return; }
        try {
          const fp = await anchorSourceFingerprint(fs.readFileSync(imagePath));
          let shape = 0;
          for (let b = 0; b < 64; b++) if (fp.bits[b] !== target.bits[b]) shape++;
          let colorSum = 0;
          for (let c = 0; c < target.color.length; c++) colorSum += Math.abs(fp.color[c] - target.color[c]);
          matches.push({
            recordId: id,
            title: titles[id] === undefined ? null : titles[id],
            shapeDistance: shape,
            colorDifference: colorSum / target.color.length,
            aspectRatio: fp.aspect,
            imagePath: `/api/records/${id}/full-image`
          });
        } catch (err) {
          problems.push({ id, error: err.message });
        }
      }));
    }
    matches.sort((a, b) => (a.shapeDistance - b.shapeDistance) || (a.colorDifference - b.colorDifference));
    res.json({
      anchor,
      anchorAspectRatio: target.aspect,
      imagesCompared: matches.length,
      problems,
      top: matches.slice(0, 10)
    });
  } catch (err) {
    console.error("Anchor source search error:", err);
    res.status(500).json({ error: err.message });
  }
});

app.use(express.static("public"));

// ====================
// START THE SERVER
// ====================
const PORT = process.env.PORT || 5000;
app.listen(PORT, async () => {
  console.log(`Server running on port ${PORT}`);
  try {
    await initializeAnchors();
  } catch (err) {
    console.error("FATAL: SMI anchor initialization failed:", err.message);
    process.exit(1);
  }
  try {
    anchorFinderOnStartup();
  } catch (err) {
    console.error("ANCHOR FINDER: could not read its saved job at startup:", err.message);
  }
  try {
    afv2OnStartup();
  } catch (err) {
    console.error("ANCHOR FINDER v2: could not read its saved job at startup:", err.message);
  }
});

// ====================
// ANCHOR INITIALIZATION
// ====================

// Loads the 15 anchor images (5 per Representational Class) once at startup.
// Files: public/anchors/rc1_1.jpg … rc1_5.jpg, rc2_1.jpg … rc2_5.jpg, rc3_1.jpg … rc3_5.jpg
// No AI calls here: the anchors are shown to the AI as images alongside every painting.
async function initializeAnchors() {
  console.log("Initializing SMI anchors...");
  const crypto = require("crypto");
  const anchorsDir = path.join(__dirname, "public", "anchors");
  const hashes = [];

  for (let rc = 1; rc <= 3; rc++) {
    for (let level = 1; level <= 5; level++) {
      const fileName = `rc${rc}_${level}.jpg`;
      const imagePath = path.join(anchorsDir, fileName);
      let imageBuffer;
      try {
        imageBuffer = fs.readFileSync(imagePath);
      } catch (err) {
        throw new Error(`initializeAnchors: Failed to read anchor image ${fileName} — ${err.message}`);
      }

      let resized;
      try {
        resized = await sharp(imageBuffer)
          .resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
          .jpeg({ quality: 90 })
          .toBuffer();
      } catch (err) {
        throw new Error(`initializeAnchors: Failed to process anchor image ${fileName} — ${err.message}`);
      }

      const sha256 = crypto.createHash("sha256").update(imageBuffer).digest("hex");
      anchorImages[rc][level] = { base64: resized.toString("base64"), sha256 };
      hashes.push(`${fileName}:${sha256}`);
      console.log(`Anchor ${fileName} loaded (${(resized.length / 1024).toFixed(0)} KB, sha256 ${sha256.slice(0, 12)})`);
    }
  }

  anchorSetHash = crypto.createHash("sha256").update(hashes.join("|")).digest("hex").slice(0, 12);
  console.log(`All 15 SMI anchors loaded. Anchor set fingerprint: ${anchorSetHash}`);
}
