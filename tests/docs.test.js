'use strict';

// Every figure in docs/ is a screenshot of the shipped dashboard, taken at deviceScaleFactor 2
// so it stays sharp on a display that has the pixels, and the README pulls the whole directory
// over the network. Both properties have drifted before: the figures were re-shot at 1x while the
// editor shot stayed 2x, and a 2x truecolour set put docs/ at 1.5 MB. This holds the directory to
// the set that was reviewed — 2x, in an 8-bit palette — instead of leaving it to the next person
// who re-shoots one and does not look at the size.
//
// A directory total is not enough on its own: with the set at 239 KB a single figure could go back
// to truecolour (the alerts dialog is 180 KB that way) and still pass half a megabyte, so each
// figure also carries its own ceiling and has to be a palette image at all.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, test } = require('node:test');

const DIR = path.join(__dirname, '..', 'docs');

// Half a megabyte for everything, so a figure cannot creep back to truecolour unnoticed: the five
// figures are 366 KB together, and one of them at 2x truecolour is 285 KB.
const BUDGET = 512 * 1024;

// Per figure: a width floor and a byte ceiling. The floor is the reviewed 2x width and half of it
// is what the same shot at deviceScaleFactor 1 would measure; the ceiling is a little under 1.3x
// what the figure ships at, so a figure that doubles there is caught before the directory total
// is. Widths only for the floor, because height follows the content a figure happens to show (a
// dialog with four versions is taller than one with two) while the width follows the layout.
//
// The two dashboard figures went up by about 1.7x when the drawing stopped scaling itself to fit
// its panel: the same screen at 1:1 draws its text at the size it ships at instead of a reduced
// size, which is more distinct pixels and more bytes, and the hero had to get taller for the whole
// demo tree to fit at that size. The ceilings followed to keep their distance from the shots.
const FIGURES = {
  'netwatch-dashboard.png': { width: 2800, maxBytes: 200 * 1024 },
  'netwatch-narrow.png': { width: 1000, maxBytes: 170 * 1024 },
  'netwatch-alerts.png': { width: 900, maxBytes: 48 * 1024 },
  'netwatch-history.png': { width: 1200, maxBytes: 36 * 1024 },
  'netwatch-edit-node.png': { width: 1400, maxBytes: 28 * 1024 },
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// 8 bits per channel and a palette: the format the figures were quantized to, and the reason five
// 2x shots fit in a quarter of a megabyte. In IHDR, byte 24 is the bit depth and byte 25 the
// colour type, where 3 is a palette image.
const PALETTE = 3;

// Everything here comes from the header, so this reads the figures without a decoder or a
// dependency — which is also why the suite stays offline.
function readFigure(file) {
  const bytes = fs.readFileSync(path.join(DIR, file));
  assert.ok(
    bytes.subarray(0, 8).equals(PNG_SIGNATURE),
    `docs/${file} is not a PNG; the figures are screenshots, and a renamed file would render as nothing`,
  );
  assert.equal(
    bytes.toString('latin1', 12, 16),
    'IHDR',
    `docs/${file} does not start its data with an IHDR chunk`,
  );
  return {
    bytes,
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    bitDepth: bytes[24],
    colourType: bytes[25],
  };
}

const figures = fs
  .readdirSync(DIR)
  .filter((file) => file.toLowerCase().endsWith('.png'))
  .sort();

const kb = (bytes) => `${Math.round(bytes / 1024)} KB`;

describe('the figures in docs/', () => {
  test('are the reviewed set, at 2x', () => {
    assert.deepEqual(
      figures,
      Object.keys(FIGURES).sort(),
      'the figures changed: a new or renamed shot needs a width floor here and a place in the README',
    );
    for (const file of figures) {
      const { width, height } = readFigure(file);
      assert.ok(
        width >= FIGURES[file].width,
        `docs/${file} is ${width}x${height}; ${FIGURES[file].width} px wide is the 2x floor — a ` +
          'deviceScaleFactor 1 re-shoot would be half this and look soft on a retina display',
      );
    }
  });

  test('are 8-bit palette images, not truecolour', () => {
    for (const file of figures) {
      const { bitDepth, colourType, bytes } = readFigure(file);
      assert.equal(
        colourType,
        PALETTE,
        `docs/${file} is a ${colourType === 2 ? 'truecolour' : `colour type ${colourType}`} PNG ` +
          `at ${kb(bytes.length)}; the set is quantized to an 8-bit palette, which is what keeps ` +
          'five 2x shots under a quarter of a megabyte — re-shoot it, then quantize it',
      );
      assert.equal(
        bitDepth,
        8,
        `docs/${file} has a bit depth of ${bitDepth}; the set is 8 bits per channel`,
      );
    }
  });

  test('fit their own ceiling, and half a megabyte together', () => {
    const sizes = figures.map((file) => [file, readFigure(file).bytes.length]);
    for (const [file, bytes] of sizes) {
      assert.ok(
        bytes <= FIGURES[file].maxBytes,
        `docs/${file} is ${kb(bytes)}, over its ${kb(FIGURES[file].maxBytes)} ceiling — something ` +
          'other than the palette changed, a larger capture or more of the page than the figure shows',
      );
    }
    const total = sizes.reduce((sum, [, bytes]) => sum + bytes, 0);
    const listing = sizes.map(([file, bytes]) => `  ${file}: ${kb(bytes)}`).join('\n');
    assert.ok(
      total <= BUDGET,
      `docs/ is ${kb(total)} across ${sizes.length} figures, over the ${kb(BUDGET)} budget:\n${listing}`,
    );
  });
});
