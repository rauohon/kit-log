// Prompts and answer schemas for the local vision model (tuned in tools/localai-bench, docs §06).
// The model only REPORTS what is printed; Kitlog's reading rules are applied in code (resolve.js).
// English prompts: the model follows them more reliably than Korean ones.

const POINT = { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 }; // [x, y] on 0..1000

export const CLASSIFY = {
  prompt: `This is one page of a plastic model kit instruction manual. Which kinds of content does it contain? Choose all that apply:
- "assembly": numbered assembly steps (step numbers like "01-3", "05-2") showing parts with runner letter + number (e.g. A13, H4) being put together.
- "decal": a decal / sticker / marking placement guide: the finished model with many small numbered circles or diamonds pointing at spots (also titles like "Marking Locations", "水贴示意图", "マーキングシール", "Decal").
- "parts_list": pictures of the whole runners (sprue frames) labelled A, B, C...
- "other": cover, cautions, basic instructions, painting guide only, advertising.
Answer JSON only: {"kinds":["assembly"]}`,
  schema: {
    type: 'object',
    properties: { kinds: { type: 'array', items: { type: 'string', enum: ['assembly', 'decal', 'parts_list', 'other'] } } },
    required: ['kinds'],
  },
};

export const PARTS = {
  prompt: `This image is an assembly page from a plastic model kit manual.
For every assembly step (step numbers like "01-1", "01-3") list every part label used in that step. A part label is a runner name followed by a part number in a circle or box, e.g. H④ → "H4", E③ → "E3". The runner name is usually one letter but can be longer, even a word: copy ALL of it exactly as printed, never shorten it to its last letter: BaseD⑯ → "BaseD-16" (not "D16"), PCB⑤ → "PCB-5". The runner name is printed right beside its circled number; a title or unit name elsewhere on the page (BODY, SHIELD, HEAD UNIT) is never a runner name. A circled number with no runner name beside it: write only the number, "5". If the runner name has a digit (D1, D2) or more than one letter, join with a hyphen: D1① → "D1-1". Never drop that hyphen: P1⑯ is "P1-16", not "P116". If the same part is used twice in a step, list it twice. An underlined 6 is 6 (not 9).
Also give the centre of each printed step number box as "point_2d": [x, y] on a 0-1000 scale of the image width and height.
If a step number is followed by "×2" (or x2, x4...), often in a small box right after it, set "repeat" to that number.
Big chapter numbers (01, 02, 03, 04) in a strip or tab along the page edge are page decoration, not steps: never use them as step numbers.
A panel with no printed step number of its own (e.g. a page that only continues a step from an earlier page) is reported as "step": "+", one entry per panel, with that panel's ×N as "repeat" and the panel's top-left corner as "point_2d". Do not invent a number for it.
If a section box lists the runners it uses ("使用するパーツ / Parts to be used"), report it in "sections" with the section number and title.
Only runner name + number labels are parts. Do NOT list references to earlier sub-assemblies (a step number such as "03-5" in a box, or a bare number without a runner name). Decal / sticker numbers are not parts. Ignore pages or areas that only show whole runners.
Answer JSON only: {"sections":[{"section":"01","title":"HEAD UNIT","runners":["A","B","H"]}],"steps":[{"step":"01-1","repeat":1,"point_2d":[81,153],"parts":["H4","E3","H3"]}]}`,
  schema: {
    type: 'object',
    properties: {
      sections: {
        type: 'array',
        items: { type: 'object', properties: { section: { type: 'string' }, title: { type: 'string' }, runners: { type: 'array', items: { type: 'string' } } }, required: ['section'] },
      },
      steps: {
        type: 'array',
        items: {
          type: 'object',
          properties: { step: { type: 'string' }, repeat: { type: 'integer' }, point_2d: POINT, parts: { type: 'array', items: { type: 'string' } } },
          required: ['step', 'parts'],
        },
      },
    },
    required: ['steps'],
  },
};

export const DECAL_ITEMS = {
  prompt: `This image is (part of) a decal / marking placement page from a plastic model kit manual. Report what is printed; do not interpret.

Report two kinds of items:
1. "mark": a decal number inside a small circle, diamond or box (usually at the end of a leader line). Every mark is its own item, even when the number repeats.
2. "label": a short text printed next to a mark that refers to the other side or both sides of the model, such as "另一边:18", "侧面:13", "对侧 18", "反対側は ⑱", "For the other side ⑱", "両側", "对侧相同", "Both sides", "same on opposite".
   For a label give:
   - "text": the words of the label without the number (e.g. "另一边", "侧面", "反対側は", "両側"),
   - "number": the number written in the label, if any (omit if none),
   - "for": the number of the mark this label is attached to (the mark right next to it).

For every item give "point_2d": [x, y], the centre of the mark, or of the label's number (or of the label text if it has no number), on a 0-1000 scale of this image's width and height.
List everything, including small items near the edges.

Answer with JSON only:
{"items":[{"kind":"mark","number":"17","point_2d":[412,530]},{"kind":"label","text":"另一边","number":"18","for":"17","point_2d":[455,532]},{"kind":"mark","number":"15","point_2d":[300,610]},{"kind":"label","text":"両側","for":"15","point_2d":[330,612]}]}`,
  schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: { kind: { type: 'string', enum: ['mark', 'label'] }, number: { type: 'string' }, text: { type: 'string' }, for: { type: 'string' }, point_2d: POINT },
          required: ['kind', 'point_2d'],
        },
      },
    },
    required: ['items'],
  },
};

// Second pass for a label whose number was not read: a zoomed crop and one question.
export const LABEL_NUMBER = {
  prompt: 'This is a zoomed crop of a plastic model manual. It contains a short label such as "另一边:35" or "侧面:13" (meaning: the other side uses decal number N). Read the number written right after the colon of that label. If several labels are visible, use the one closest to the centre of the crop. Answer JSON only: {"number":"35"} or {"number":null} if you cannot read it.',
  schema: { type: 'object', properties: { number: { type: ['string', 'null'] } }, required: ['number'] },
};

// Where are the step parts printed? Asked per assembly page after the parts are known (trial
// 2026-11-20, tools/localai-bench/partpos.mjs): the labels are an enum and the list length is bounded,
// so the model cannot run away enumerating "H1, H2, H3…" like it does when asked to find every label.
export const PART_LOCATE_HEAD = 'This image is an assembly page from a plastic model kit manual. Part labels are printed';
export function partLocate(labels) {
  return {
    prompt: `${PART_LOCATE_HEAD} as a runner letter (or letters with a digit, like D1) followed by a part number in a small circle or box: H④ is "H4", D1① is "D1-1". An underlined 6 is 6.
Find where each of these part labels is printed on the page: ${labels.join(', ')}.
A label may be printed more than once (e.g. again in a detail inset): report each printed occurrence. Do not report labels from the "Parts to be used" runner list. Skip a label you cannot find.
For each occurrence give "point_2d": [x, y], the centre of the circled part number, on a 0-1000 scale of the image width and height.
Answer JSON only: {"labels":[{"label":"${labels[0]}","point_2d":[412,530]}]}`,
    schema: {
      type: 'object',
      properties: {
        labels: {
          type: 'array',
          maxItems: labels.length * 3,
          items: { type: 'object', properties: { label: { type: 'string', enum: labels }, point_2d: POINT }, required: ['label', 'point_2d'] },
        },
      },
      required: ['labels'],
    },
    numPredict: 40 * labels.length * 3 + 200,
  };
}
