'use strict';

// Every figure in docs/ is a screenshot of the shipped dashboard, taken at deviceScaleFactor 2
// so it stays sharp on a display that has the pixels, and the README pulls the whole directory
// over the network. Both properties have drifted before: the figures were re-shot at 1x while the
// editor shot stayed 2x, and a 2x truecolour set put docs/ at 1.5 MB. This holds the directory to
// the set that was reviewed — 2x, in a 256-colour palette — instead of leaving it to the next
// person who re-shoots one and does not look at the size.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describe, test } = require('node:test');

const DIR = path.join(__dirname, '..', 'docs');

// Half of a budget is not the point; this is one so a figure cannot creep back to truecolour
// unnoticed: the five figures are 239 KB together, and one of them at 2x truecolour is 285 KB.
const BUDGET = 512 * 1024;

// Widths only, because height follows the content a figure happens to show (a dialog with four
// versions is taller than one with two) while the width follows the layout, and half of each of
// these is what the same shot at deviceScaleFactor 1 would measure — it lands under the floor.
const FLOOR_WIDTH = {
  'netwatch-dashboard.png': 2800,
  'netwatch-narrow.png': 1000,
  'netwatch-alerts.png': 900,
  'netwatch-history.png': 1200,
  'netwatch-edit-node.png': 1400,
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// The dimensions are in the first chunk, so this reads them without a decoder or a dependency —
// which is also why the suite stays offline.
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
  return { bytes, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

const figures = fs
  .readdirSync(DIR)
  .filter((file) => file.toLowerCase().endsWith('.png'))
  .sort();

describe('the figures in docs/', () => {
  test('are the reviewed set, at 2x', () => {
    assert.deepEqual(
      figures,
      Object.keys(FLOOR_WIDTH).sort(),
      'the figures changed: a new or renamed shot needs a width floor here and a place in the README',
    );
    for (const file of figures) {
      const { width, height } = readFigure(file);
      assert.ok(
        width >= FLOOR_WIDTH[file],
        `docs/${file} is ${width}x${height}; ${FLOOR_WIDTH[file]} px wide is the 2x floor — a ` +
          'deviceScaleFactor 1 re-shoot would be half this and look soft on a retina display',
      );
    }
  });

  test('fit in half a megabyte together', () => {
    const sizes = figures.map((file) => [file, readFigure(file).bytes.length]);
    const total = sizes.reduce((sum, [, bytes]) => sum + bytes, 0);
    const listing = sizes
      .map(([file, bytes]) => `  ${file}: ${Math.round(bytes / 1024)} KB`)
      .join('\n');
    assert.ok(
      total <= BUDGET,
      `docs/ is ${Math.round(total / 1024)} KB across ${sizes.length} figures, over the ` +
        `${BUDGET / 1024} KB budget. A 2x truecolour PNG is about four times the size of the ` +
        `same pixels in a 256-colour palette, which is what these are meant to be:\n${listing}`,
    );
  });
});
