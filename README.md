# AdaCAD Headless Runner

Runs an AdaCAD `.ada` workspace without the browser and exports the woven draft as a bitmap. Lets you process drafts too large for the AdaCAD web app to render.

## Install

Requires Node 18+.

```bash
npm install adacad-drafting-lib pngjs
```

## Run

```bash
node --max-old-space-size=12288 run_ada.cjs config/4_layer_system.ada images/newemotions.png out.png 8840 8273
```

Arguments: `<workspace.ada> <image.png> <output.png> [ends] [picks]`

- `ends` / `picks` set the imagemap output resolution (width × height). Omit them to use the values stored in the file.
- `--max-old-space-size` raises Node's heap limit (MB); large drafts need it. Set it below your available RAM.