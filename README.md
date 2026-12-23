# nopurge

Print multi-colour models without purging, and let the colours bleed into each other on purpose.

When an AMS changes filament, the printer normally flushes the old colour into a tower or down the chute. Turn that off and the old colour washes out into the model instead, leaving soft-edged bands. nopurge takes a single-colour model, changes colour as it prints, shows you roughly how it will look, and gives you a project to slice and print in Bambu Studio.

![A bird with overlapping feathers, striped in two blues, black and green, next to the colour controls and a checklist of blends](docs/preview.png)

Everything runs in your browser. Your model is never uploaded.

**Try it:** https://v4.io/nopurge/

**Status:** first version, for a Bambu Lab X1 Carbon with an AMS and a 0.4 mm nozzle. Projects made from an STL or a sample haven't been opened in Bambu Studio's window or test printed yet, so check that Studio shows an X1 Carbon and your filaments before you print. A `.3mf` keeps its own printer settings. Painted models aren't supported yet.

## Which models work well

Anything with gentle slopes: feathers, scales, fur, shallow relief. A layer is only 0.2 mm tall, but on a nearly flat surface it shows as a stripe several times wider, and small ridges make the stripes wavy, like contour lines on a map. Steep walls get plain rings. Start with no linger, and add some if you want broader bands.

## How it works

1. The model is cut into layers, and the filament each layer needs is estimated from its walls and infill.
2. A bleed model predicts the colour of the plastic at every point: after a change nothing is visible for about 24 mm of filament, then the new colour takes over. Dark into light takes several times longer than light into dark.
3. Each colour stays until it is 90% of the way there, plus any extra layers you give it with the Linger slider. Then the next one starts. Bands get taller where the model gets thin.
4. Colours repeat in the order you list them, or you can choose "Every combination". That lists every blend, such as black into blue and blue into black, for you to untick the ones you don't want. nopurge then finds the shortest loop that uses all the rest.
5. The download is a normal Bambu Studio project with the filament changes added, the prime tower off and flushing set to 0.

The estimate is for the preview only. Bambu Studio does the real slicing.

## How accurate is the preview?

Treat it as a guide. The bleed numbers in [`src/core/bleed.ts`](src/core/bleed.ts) come from one calibration print on one X1 Carbon with two colour pairs. Other printers have different hotends and will differ.

Filament use on the sample shapes and one real model lands within 6% of Bambu Studio's own slice in total, and typically within 6% per colour band. Very small bands can be further off.

## Develop

```bash
npm install
npm run dev
npm test             # the core
npm run test:page    # the page, in a real browser
```

`npm run check:studio -- bird --settings project.3mf` slices the result with Bambu Studio on a Mac and checks that it makes exactly the colour changes nopurge asked for. `project.3mf` is any X1 Carbon project of yours.

[`reference/bleed.py`](reference/bleed.py) is the script this started as. It slices with Bambu Studio, so its preview uses the real toolpaths.

## Licence

MIT. No Bambu Studio code or settings are included.

nopurge is not affiliated with Bambu Lab.
