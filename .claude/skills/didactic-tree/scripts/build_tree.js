#!/usr/bin/env node
// Build a Hebrew (RTL) didactic tree diagram from a JSON spec.
//
//   node build_tree.js spec.json out/basename [--scale 2]
//
// Writes out/basename.png (for docs/slides), out/basename.drawio (editable
// in diagrams.net / draw.io) and out/basename.html (the page the PNG is
// rendered from). Layout follows the classic Technoda tree: title box at the
// top right, a trunk line down the right side, goal boxes to its left, and
// activity boxes in the far-left column. A goal may have sub-goals, drawn in
// a middle column with their own activities.
//
// Spec:
// {
//   "title": "לראות את הקול",
//   "goals": [
//     { "text": "התלמיד ילמד כי קול הוא גל",
//       "activities": [ { "type": "הדגמה", "text": "מדמיין הקול (לייזר)", "part": "1" } ],
//       "subgoals": [ { "text": "...", "activities": [ ... ] } ] }
//   ]
// }
// "type" is one of הדגמה / הסבר / התנסות / סיכום (any label works).
// "part" is optional: the lesson-plan section number, shown as a small tag.

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
if (args.length < 2) {
  console.error('usage: node build_tree.js spec.json out/basename [--scale 2]');
  process.exit(1);
}
const spec = JSON.parse(fs.readFileSync(args[0], 'utf8'));
const outBase = args[1];
const scaleIdx = args.indexOf('--scale');
const scale = scaleIdx > 0 ? Number(args[scaleIdx + 1]) : 2;

// ── Geometry (px). Columns run right → left, like the reading direction. ──
const G = {
  pad: 8,
  actW: 330, actH: 124, actGap: 56,      // activity boxes (far-left column)
  subW: 360, subH: 160,                   // sub-goal boxes (middle column)
  goalW: 428, goalH: 210,                 // goal boxes
  titleW: 376, titleH: 160,
  colGap: 52,                             // spacing between columns
  blockGap: 110,                          // extra space between goal blocks
};
const X = {};
X.act = G.pad;                                       // activity column left edge
X.actRight = X.act + G.actW;
X.subBus = X.actRight + 70;                          // vertical line feeding sub-goal activities
X.sub = X.subBus + 70;                               // sub-goal column left edge
X.subRight = X.sub + G.subW;
X.goalBus = X.sub + G.subW / 2 - 6;                  // vertical line feeding goal activities
X.subLink = X.subRight + 60;                         // goal → sub-goal connector
X.goal = X.subLink + 62;
X.goalRight = X.goal + G.goalW;
X.trunk = X.goalRight + 70;
X.title = X.trunk - G.titleW / 2;
const WIDTH = Math.max(X.title + G.titleW, X.trunk + 20) + G.pad;

// ── Layout ────────────────────────────────────────────────────────────────
const boxes = [];   // {id, kind, x, y, w, h, html, label}
const lines = [];   // {pts:[[x,y],...], arrow:bool}
let nextId = 2;
const id = () => String(nextId++);

const title = { id: id(), kind: 'title', x: X.title, y: G.pad, w: G.titleW, h: G.titleH, label: spec.title };
boxes.push(title);

const rowMid = (y) => y + G.actH / 2;
let y = G.pad + G.titleH + 60;
const trunkTop = title.y + title.h;
let trunkBottom = trunkTop;

function actLabel(a) {
  return (a.type ? `${a.type}: ` : '') + a.text;
}
function addActivities(list, startY) {
  const placed = [];
  let yy = startY;
  for (const a of list) {
    const b = { id: id(), kind: 'act', x: X.act, y: yy, w: G.actW, h: G.actH, label: actLabel(a), part: a.part };
    boxes.push(b);
    placed.push(b);
    yy += G.actH + G.actGap;
  }
  return { placed, endY: yy - G.actGap };
}

for (const goal of spec.goals) {
  const acts = goal.activities || [];
  const subs = goal.subgoals || [];
  const blockTop = y;

  // goal's own activities
  const own = addActivities(acts, y);
  let cursor = acts.length ? own.endY + G.actGap : y;

  // goal box: aligned with its first activity (or centred on the block)
  // no sub-goals: centre on its activities; with sub-goals: level with the first one
  const firstMid = !acts.length ? y + G.goalH / 2
    : subs.length ? rowMid(own.placed[0].y)
    : (rowMid(own.placed[0].y) + rowMid(own.placed[own.placed.length - 1].y)) / 2;
  const gBox = { id: id(), kind: 'goal', x: X.goal, w: G.goalW, h: G.goalH, label: goal.text };
  gBox.y = Math.max(blockTop, firstMid - G.goalH / 2);
  boxes.push(gBox);
  const gMid = gBox.y + G.goalH / 2;

  // trunk → goal
  lines.push({ pts: [[X.trunk, gMid], [X.goalRight, gMid]], arrow: true, from: title, to: gBox, kind: 'trunk' });
  trunkBottom = Math.max(trunkBottom, gMid);

  // goal → its activities through a vertical bus
  if (acts.length) {
    const mids = own.placed.map((b) => rowMid(b.y));
    lines.push({ pts: [[X.goal, gMid], [X.goalBus, gMid]], arrow: false });
    lines.push({ pts: [[X.goalBus, Math.min(gMid, mids[0])], [X.goalBus, mids[mids.length - 1]]], arrow: false });
    own.placed.forEach((b, i) => lines.push({ pts: [[X.goalBus, mids[i]], [X.actRight, mids[i]]], arrow: true, from: gBox, to: b, bus: X.goalBus }));
  }

  // sub-goals
  for (const sg of subs) {
    const sActs = sg.activities || [];
    const placed = addActivities(sActs, cursor);
    const mids = placed.placed.map((b) => rowMid(b.y));
    const sMidTarget = mids.length ? (mids[0] + mids[mids.length - 1]) / 2 : cursor + G.subH / 2;
    const sBox = { id: id(), kind: 'sub', x: X.sub, w: G.subW, h: G.subH, label: sg.text, y: sMidTarget - G.subH / 2 };
    boxes.push(sBox);
    const sMid = sBox.y + G.subH / 2;
    // goal → sub-goal: down the link line, then left into the box
    lines.push({ pts: [[X.subLink, gMid], [X.subLink, sMid], [X.subRight, sMid]], arrow: true, from: gBox, to: sBox, link: X.subLink });
    if (!acts.length) lines.push({ pts: [[X.goal, gMid], [X.subLink, gMid]], arrow: false });
    if (mids.length) {
      lines.push({ pts: [[X.sub, sMid], [X.subBus, sMid]], arrow: false });
      lines.push({ pts: [[X.subBus, mids[0]], [X.subBus, mids[mids.length - 1]]], arrow: false });
      placed.placed.forEach((b, i) => lines.push({ pts: [[X.subBus, mids[i]], [X.actRight, mids[i]]], arrow: true, from: sBox, to: b, bus: X.subBus }));
    }
    cursor = (mids.length ? placed.endY : sBox.y + G.subH) + G.actGap;
  }

  const blockBottom = Math.max(cursor - G.actGap, gBox.y + G.goalH);
  y = blockBottom + G.blockGap;
}
// optional closing activity that sums up every goal: last row, fed straight from the trunk
if (spec.summary) {
  const a = spec.summary;
  const b = { id: id(), kind: 'summary', x: X.act, y, w: X.goalRight - X.act, h: G.actH, label: actLabel(a), part: a.part };
  boxes.push(b);
  const m = y + G.actH / 2;
  lines.push({ pts: [[X.trunk, m], [X.goalRight, m]], arrow: true, from: title, to: b, kind: 'trunk' });
  trunkBottom = m;
  y += G.actH + G.blockGap;
}
lines.unshift({ pts: [[X.trunk, trunkTop], [X.trunk, trunkBottom]], arrow: false });
const HEIGHT = y - G.blockGap + G.pad + 4;

// ── HTML (rendered to PNG) ────────────────────────────────────────────────
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const FONT = { title: 44, goal: 32, sub: 24, act: 22, summary: 28 };
const boxHtml = boxes.map((b) => {
  const bold = b.kind === 'title' ? 'font-weight:700;' : '';
  const tag = b.part ? `<span class="part">חלק ${esc(b.part)}</span>` : '';
  return `<div class="box ${b.kind}" style="left:${b.x}px;top:${b.y}px;width:${b.w}px;height:${b.h}px;font-size:${FONT[b.kind]}px;${bold}"><div class="t">${esc(b.label)}</div>${tag}</div>`;
}).join('\n');
const lineSvg = lines.map((l) => {
  const d = l.pts.map((p, i) => `${i ? 'L' : 'M'}${p[0]},${p[1]}`).join(' ');
  return `<path d="${d}" fill="none" stroke="#000" stroke-width="2.2"${l.arrow ? ' marker-end="url(#ah)"' : ''}/>`;
}).join('\n');

const html = `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8">
<style>
  html,body{margin:0;background:#fff}
  #c{position:relative;width:${WIDTH}px;height:${HEIGHT}px;font-family:Arial,"Liberation Sans","Noto Sans Hebrew",sans-serif;color:#000}
  svg{position:absolute;inset:0}
  .box{position:absolute;box-sizing:border-box;border:2.5px solid #000;background:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:10px 18px;line-height:1.35}
  .box .t{direction:rtl;unicode-bidi:plaintext}
  .box.act,.box.summary{padding-top:24px}
  .part{position:absolute;top:3px;left:7px;font-size:17px;font-weight:700;color:#333}
</style></head><body><div id="c">
<svg width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
<defs><marker id="ah" viewBox="0 0 10 10" refX="9.5" refY="5" markerWidth="9" markerHeight="9" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#000"/></marker></defs>
${lineSvg}
</svg>
${boxHtml}
</div>
<script>
  // shrink text that does not fit its box
  for (const b of document.querySelectorAll('.box')) {
    let fs = parseFloat(b.style.fontSize);
    while ((b.scrollHeight > b.clientHeight + 1 || b.scrollWidth > b.clientWidth + 1) && fs > 11) {
      fs -= 1; b.style.fontSize = fs + 'px';
    }
  }
</script></body></html>`;

fs.mkdirSync(path.dirname(path.resolve(outBase)), { recursive: true });
fs.writeFileSync(outBase + '.html', html);

// ── draw.io (editable) ────────────────────────────────────────────────────
const xa = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '&#10;');
const cellStyle = (b) =>
  `rounded=0;whiteSpace=wrap;html=1;strokeWidth=2;fillColor=#FFFFFF;strokeColor=#000000;fontColor=#000000;fontFamily=Arial;textDirection=rtl;fontSize=${FONT[b.kind]};${b.kind === 'title' ? 'fontStyle=1;' : ''}`;
const cells = boxes.map((b) => {
  const label = b.label + (b.part ? ` (חלק ${b.part})` : '');
  return `<mxCell id="${b.id}" value="${xa(label)}" style="${cellStyle(b)}" vertex="1" parent="1"><mxGeometry x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" as="geometry"/></mxCell>`;
});
let eid = 1000;
const edgeStyle = 'edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;strokeWidth=2;strokeColor=#000000;endArrow=block;endFill=1;';
for (const l of lines) {
  if (!l.from || !l.to) continue;
  let pts = [];
  let exit = 'exitX=0;exitY=0.5;';
  if (l.kind === 'trunk') { exit = 'exitX=0.5;exitY=1;'; pts = [[X.trunk, l.to.y + l.to.h / 2]]; }
  else if (l.link) pts = [[l.link, l.from.y + l.from.h / 2], [l.link, l.to.y + l.to.h / 2]];
  else if (l.bus) pts = [[l.bus, l.from.y + l.from.h / 2], [l.bus, l.to.y + l.to.h / 2]];
  const ptsXml = pts.map((p) => `<mxPoint x="${p[0]}" y="${p[1]}"/>`).join('');
  cells.push(`<mxCell id="${eid++}" style="${edgeStyle}${exit}entryX=1;entryY=0.5;" edge="1" parent="1" source="${l.from.id}" target="${l.to.id}"><mxGeometry relative="1" as="geometry"><Array as="points">${ptsXml}</Array></mxGeometry></mxCell>`);
}
const drawio = `<mxfile host="build_tree.js"><diagram name="${xa(spec.title)}" id="tree"><mxGraphModel dx="${WIDTH}" dy="${HEIGHT}" grid="0" gridSize="10" guides="1" page="1" pageScale="1" pageWidth="${WIDTH}" pageHeight="${HEIGHT}" math="0" shadow="0"><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells.join('')}</root></mxGraphModel></diagram></mxfile>\n`;
fs.writeFileSync(outBase + '.drawio', drawio);

// ── PNG via Playwright (Chromium renders Hebrew/RTL correctly) ────────────
(async () => {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch (e) {
    console.warn('playwright not found: wrote HTML and draw.io only');
    console.log(JSON.stringify({ html: outBase + '.html', drawio: outBase + '.drawio', width: WIDTH, height: HEIGHT }));
    return;
  }
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: scale });
  await page.goto('file://' + path.resolve(outBase + '.html'));
  await page.waitForTimeout(150);
  const shrunk = await page.evaluate(() => [...document.querySelectorAll('.box')].filter((b) => b.style.fontSize && parseFloat(b.style.fontSize) < 20 && !b.classList.contains('act')).map((b) => b.innerText.slice(0, 40)));
  await page.locator('#c').screenshot({ path: outBase + '.png' });
  await browser.close();
  console.log(JSON.stringify({ png: outBase + '.png', drawio: outBase + '.drawio', html: outBase + '.html', width: WIDTH, height: HEIGHT, scale, shrunkText: shrunk }));
})();
