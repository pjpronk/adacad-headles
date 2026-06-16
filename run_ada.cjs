/*
 * Headless AdaCAD workspace runner (clean-route scaffold)
 * -------------------------------------------------------
 * Loads a .ada file, rebuilds the operation graph, executes every op
 * via adacad-drafting-lib (no Angular, no DOM), and exports the terminal
 * draft as a bitmap. Feeds an external PNG into the `imagemap` node.
 *
 * Usage: node run_ada.cjs <workspace.ada> <image.png> <out.png>
 */
const fs = require("fs");
const { PNG } = require("pngjs");
const ada = require("adacad-drafting-lib");

const { getOp, call } = ada;
const { warps, wefts, isUp } = ada;

const [, , ADA_PATH, IMG_PATH, OUT_PATH, RES_W, RES_H] = process.argv;
// optional resolution overrides (else use whatever the imagemap node stored)
const ovrW = RES_W ? parseInt(RES_W, 10) : null;
const ovrH = RES_H ? parseInt(RES_H, 10) : null;

function log(...a) { console.log(...a); }

// ---- 1. load workspace ---------------------------------------------------
const ws = JSON.parse(fs.readFileSync(ADA_PATH, "utf8"));
const byId = new Map();
for (const n of ws.nodes) byId.set(n.node_id, n);
const opMap = new Map(ws.ops.map((o) => [o.node_id, o]));
const treeMap = new Map(ws.tree.map((t) => [t.node, t]));

// draft node id -> computed Draft (filled as we execute)
const computed = new Map();

// ---- 1b. preload stored "seed" drafts -----------------------------------
// Some draft nodes are not produced by any op — they're stored directly in
// the file (e.g. notation's systems draft, which carries the layer/system
// mappings). Their drawdown lives in `compressed_draft`, so decompress and
// cache them before execution, or notation gets an empty systems map and bails.
const { unpackDrawdownFromArray, initDraftFromDrawdown } = ada;
const producedBy = new Set();
for (const id of opMap.keys()) {
  const t = treeMap.get(id);
  for (const o of (t.outputs || [])) {
    const cxn = treeMap.get(o.tn);
    const dst = cxn && (cxn.outputs || [])[0];
    if (dst) producedBy.add(dst.tn);
  }
}
let seeds = 0;
for (const dn of ws.draft_nodes) {
  if (producedBy.has(dn.node_id)) continue;          // op output, computed later
  const cd = dn.compressed_draft;
  if (!cd || !cd.compressed_drawdown) continue;
  try {
    const dd = unpackDrawdownFromArray(cd.compressed_drawdown, cd.warps, cd.wefts);
    const draft = initDraftFromDrawdown(dd);
    draft.id = cd.id;
    for (const m of ["rowSystemMapping", "colSystemMapping",
                     "rowShuttleMapping", "colShuttleMapping"])
      if (cd[m]) draft[m] = cd[m];
    computed.set(dn.node_id, draft);
    seeds++;
  } catch (e) { /* skip unreadable seed */ }
}

// ---- 2. build the input PNG into the AnalyzedImage shape imagemap reads ---
// imagemap.perform only uses: colors, colors_mapping, width, height, image_map.
// We hand it the FULL-resolution image; with res == native size, perform does
// no resampling at all, so no detail is ever lost.
let _srcPng = null;
function srcPng() {
  if (!_srcPng) _srcPng = PNG.sync.read(fs.readFileSync(IMG_PATH));
  return _srcPng;
}

function buildImg(imageParamId) {
  const png = srcPng();
  const stored = ws.indexed_image_data[0];
  const colors = stored.colors;
  const pal = colors.map((c) => [c.r, c.g, c.b]);
  const nearest = (r, g, b) => {
    let best = 0, bd = Infinity;
    for (let k = 0; k < pal.length; k++) {
      const dr = r - pal[k][0], dg = g - pal[k][1], db = b - pal[k][2];
      const d = dr * dr + dg * dg + db * db;
      if (d < bd) { bd = d; best = k; }
    }
    return best;
  };
  // full-resolution index map: one color id per source pixel (heavy: width*height ints)
  const image_map = new Array(png.height);
  for (let i = 0; i < png.height; i++) {
    const row = new Array(png.width);
    for (let j = 0; j < png.width; j++) {
      const idx = (i * png.width + j) * 4;
      row[j] = nearest(png.data[idx], png.data[idx + 1], png.data[idx + 2]);
    }
    image_map[i] = row;
  }
  const analyzed = {
    name: "newemotions.png",
    data: null,            // ImageData — unused by perform
    image: null,           // HTMLImageElement — unused by perform
    colors,
    colors_mapping: stored.color_mapping,
    proximity_map: [],
    image_map,
    width: png.width,      // native — perform downsamples from here to res_w/res_h
    height: png.height,
    type: "png",
    warning: "",
  };
  return { id: String(imageParamId || "img"), data: analyzed };
}

// ---- 3. graph helpers ----------------------------------------------------
// op -> draft nodes feeding each inlet, by following  op<-cxn<-draftnode
function inputDraftNodes(opId) {
  const t = treeMap.get(opId);
  const groups = new Map(); // inlet ndx -> [draftNodeId,...]
  for (const inp of t.inputs || []) {
    const cxn = treeMap.get(inp.tn);
    if (!cxn) continue;
    const src = (cxn.inputs || [])[0];
    if (!src) continue;
    if (!groups.has(inp.ndx)) groups.set(inp.ndx, []);
    groups.get(inp.ndx).push(src.tn);
  }
  return groups;
}

// op -> the draft node(s) it writes to, by following op->cxn->draftnode
function outputDraftNodes(opId) {
  const t = treeMap.get(opId);
  const outs = [];
  for (const o of t.outputs || []) {
    const cxn = treeMap.get(o.tn);
    if (!cxn) continue;
    const dst = (cxn.outputs || [])[0];
    if (dst) outs.push(dst.tn);
  }
  return outs;
}

// ---- 4. topological order of ops ----------------------------------------
function topoOps() {
  const opIds = [...opMap.keys()];
  const deps = new Map(); // opId -> Set(opId it depends on)
  for (const id of opIds) {
    const set = new Set();
    for (const [, dns] of inputDraftNodes(id)) {
      for (const dn of dns) {
        const parent = (treeMap.get(dn) || {}).parent;
        if (parent != null && parent !== -1 && opMap.has(parent)) set.add(parent);
      }
    }
    deps.set(id, set);
  }
  const order = [], done = new Set();
  let guard = 0;
  while (order.length < opIds.length && guard++ < opIds.length + 5) {
    for (const id of opIds) {
      if (done.has(id)) continue;
      if ([...deps.get(id)].every((d) => done.has(d))) { order.push(id); done.add(id); }
    }
  }
  return { order, complete: order.length === opIds.length };
}

// ---- 5. execute ----------------------------------------------------------
(async () => {
  const { order, complete } = topoOps();
  log(`graph: ${ws.ops.length} ops, ${ws.draft_nodes.length} drafts, ` +
      `${ws.nodes.filter(n => n.type === "cxn").length} connections`);
  log(`preloaded ${seeds} stored seed draft(s)`);
  log(`topo order resolved for ${order.length}/${ws.ops.length} ops` +
      (complete ? "" : "  (cycle or missing dep!)"));
  log("---");

  let ran = 0;
  const failed = [];
  for (const opId of order) {
    const node = opMap.get(opId);
    const op = getOp(node.name);
    if (!op) { failed.push([node.name, "no such op in lib"]); continue; }

    // assemble inlets
    const groups = inputDraftNodes(opId);
    const inlets = [];
    for (const [ndx, dns] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
      const drafts = dns.map((d) => computed.get(d)).filter(Boolean);
      inlets.push({ drafts, inlet_params: [node.inlets[ndx]], inlet_id: ndx });
    }

    // params (special-case imagemap: param 0 must carry the Img)
    let params = node.params.slice();
    if (node.name === "imagemap") {
      const png = srcPng();
      const w = ovrW || png.width;   // default: native image resolution (no downsample)
      const h = ovrH || png.height;
      log(`    imagemap resolution: ${w} ends x ${h} picks` +
          (ovrW || ovrH ? "  (overridden)" : `  (native ${png.width}x${png.height})`));
      params = [buildImg(node.params[0]), w, h];
    }

    try {
      const outputs = await call(op, params, inlets);
      const outNodes = outputDraftNodes(opId);
      outputs.forEach((out, i) => {
        if (out.draft && outNodes[i] != null) computed.set(outNodes[i], out.draft);
      });
      const dd = outputs[0] && outputs[0].draft && outputs[0].draft.drawdown;
      ran++;
      log(`ok  ${node.name.padEnd(16)} -> ` +
          (dd ? `${warps(dd)}x${wefts(dd)} draft` : "(no drawdown)"));
    } catch (e) {
      failed.push([node.name, e.message]);
      log(`FAIL ${node.name.padEnd(15)} ${e.message}`);
    }
  }

  log("---");
  log(`executed ${ran}/${ws.ops.length} ops; ${failed.length} failed`);

  // ---- 6. find terminal draft(s) and export the largest ------------------
  const consumed = new Set();
  for (const id of opMap.keys())
    for (const [, dns] of inputDraftNodes(id)) dns.forEach((d) => consumed.add(d));
  const terminals = [...computed.keys()].filter((d) => !consumed.has(d));

  let best = null;
  for (const d of (terminals.length ? terminals : [...computed.keys()])) {
    const dr = computed.get(d);
    if (dr && dr.drawdown && (!best || warps(dr.drawdown) * wefts(dr.drawdown) >
        warps(best.drawdown) * wefts(best.drawdown))) best = dr;
  }
  if (!best) { log("no terminal draft produced — stopped at the boundary above"); return; }

  const W = warps(best.drawdown), H = wefts(best.drawdown);
  log(`terminal draft: ${W}x${H}  (writing bitmap)`);
  const out = new PNG({ width: W, height: H });
  for (let i = 0; i < H; i++)
    for (let j = 0; j < W; j++) {
      const v = isUp(best.drawdown, i, j) ? 0 : 255;
      const k = (i * W + j) * 4;
      out.data[k] = out.data[k + 1] = out.data[k + 2] = v;
      out.data[k + 3] = 255;
    }
  fs.writeFileSync(OUT_PATH, PNG.sync.write(out));
  log(`wrote ${OUT_PATH}`);
})();
