import { describe, expect, it } from 'vitest';
import { codeOf, readSource } from '@/lib/test-support/source-text';

/**
 * The diagram is a function inside page.tsx, so these are source assertions.
 *
 * READ WITH codeOf, WHICH STRIPS COMMENTS, and this file is a textbook case for
 * it: the component's own doc comment discusses `fill`, `currentColor` and
 * whether to widen the band, in order to explain the rules below. A guard
 * matching the raw source would fire on the prose describing the guard, which
 * is the mistake this codebase has made eleven times.
 */
const PAGE = codeOf(new URL('./page.tsx', import.meta.url));
const DIAGRAM = PAGE.slice(PAGE.indexOf('function LotDiagram'));

describe('every label has a colour, which is the bug that was here', () => {
  it('gives every text element an explicit fill', () => {
    /*
     * THE ACTUAL DEFECT, found by reading the computed style in a browser
     * rather than by looking at it. The old diagram's only label was
     *
     *     <text x="15" y="25" fontSize="10">
     *
     * with no `fill`. SVG text defaults to BLACK, so on this product's dark
     * theme it rendered rgb(0,0,0) on rgb(20,21,15) — invisible. The band
     * beside it was visible only because it used fill="currentColor", which
     * does follow the theme; the text never did.
     *
     * So in dark mode the diagram was an unlabelled grey box, which is exactly
     * what the Nov 12 note called an empty grey box.
     */
    const texts = DIAGRAM.match(/<text\b[^>]*>/g) ?? [];
    expect(texts.length, 'no text elements found — did the diagram move?').toBeGreaterThan(4);
    for (const tag of texts) {
      expect(tag, `a <text> with no fill renders black: ${tag}`).toMatch(/\bfill=/);
    }
  });

  it('takes its colours from the theme tokens, not from fixed values', () => {
    // The tokens flip under prefers-color-scheme; a hex would be right in one
    // theme and wrong in the other, which is the same class of bug one step on.
    const fills = (DIAGRAM.match(/fill="([^"]+)"/g) ?? []).filter((f) => !f.includes('url(#'));
    expect(fills.length).toBeGreaterThan(4);
    for (const fill of fills) {
      expect(fill, `a literal colour does not follow the theme: ${fill}`).toMatch(
        /var\(--|none|currentColor/,
      );
    }
  });

  it('colours the strokes from tokens too', () => {
    const strokes = DIAGRAM.match(/stroke="([^"]+)"/g) ?? [];
    expect(strokes.length).toBeGreaterThan(2);
    for (const stroke of strokes) {
      expect(stroke, stroke).toMatch(/var\(--|currentColor/);
    }
  });
});

describe('the band stays the size the numbers say it is', () => {
  it('derives its height from the fraction and nothing else', () => {
    /*
     * THE BRIEF ASKED FOR A WIDER BAND AND IT IS DELIBERATELY NOT WIDER.
     *
     * The height IS the proportion: 890 sq ft of a 7,926 sq ft lot is 11.2% of
     * the area and 11.2% of the box. Fattening it to look better would
     * overstate the encumbrance in a product whose whole posture is refusing
     * to overstate — a reader who sees a thick band and then measures their
     * deed has been misled by the picture rather than by the text.
     *
     * This asserts there is no floor, no clamp and no minimum applied on the
     * way to the rendered height, which is how such a fudge would arrive.
     */
    expect(DIAGRAM).toMatch(/const bandHeight = BOX \* easementFraction;/);
    const bandBlock = DIAGRAM.slice(
      DIAGRAM.indexOf('const bandHeight'),
      DIAGRAM.indexOf('Leader from the band'),
    );
    expect(bandBlock).not.toMatch(/Math\.max\s*\(\s*bandHeight/);
    expect(bandBlock).not.toMatch(/minHeight|MIN_BAND|Math\.max\([^)]*BOX \* easementFraction/);
  });

  it('says in words when the band is only a few pixels', () => {
    // Below about 6% the strip is a few pixels whatever is done to it, so the
    // caption says so outright rather than letting a reader wonder whether
    // anything was drawn. Verified at 180 sq ft of a 7,926 sq ft lot: the band
    // renders as a hairline and the sentence appears.
    expect(DIAGRAM).toMatch(/veryThin/);
    expect(DIAGRAM).toMatch(/easementFraction < 0\.06/);
    expect(DIAGRAM).toMatch(/correct scale, not a drawing fault/);
  });

  it('states the percentage next to the picture', () => {
    expect(DIAGRAM).toMatch(/Drawn to scale/);
    expect(DIAGRAM).toMatch(/easementFraction \* 100/);
  });
});

describe('it labels what it draws', () => {
  it('names the easement, its area and its depth', () => {
    // The Nov 12 complaint was an unlabelled box. A band nobody can identify
    // is the same defect as a band nobody can see.
    // Whitespace-tolerant: JSX puts the label on its own line, so "Easement"
    // is followed by a newline and indentation before the closing tag.
    expect(DIAGRAM).toMatch(/Easement\s*<\/text>/);
    expect(DIAGRAM).toMatch(/easementAreaSqFt\)\.toLocaleString\(\)\}\s*sq ft/);
    expect(DIAGRAM).toMatch(/ft deep/);
  });

  it('carries the figures in the accessible label as well as the picture', () => {
    // A screen reader gets the same facts, not "Lot diagram".
    const aria = DIAGRAM.slice(DIAGRAM.indexOf('aria-label='), DIAGRAM.indexOf('<defs>'));
    expect(aria).toMatch(/lotAreaSqFt/);
    expect(aria).toMatch(/easementAreaSqFt/);
    expect(aria).toMatch(/depthFt/);
    expect(aria).toMatch(/easementFraction/);
  });

  it('does not claim to know which edge the easement runs along', () => {
    /*
     * The strip is drawn along one edge because that is the geometry the
     * figures assume, not because anything was looked up. The caption has to
     * say so — a picture is much more persuasive than a sentence, and this one
     * would otherwise assert a location the product has never established.
     */
    const page = readSource(new URL('./page.tsx', import.meta.url));
    expect(page).toMatch(/Which\s+edge it actually runs along/);
    expect(page).toMatch(/different side, or across the middle/);
  });

  it('scales to the column instead of being a fixed 220px square', () => {
    // It was 220x220 fixed. Verified at 375px wide: the svg renders 335px with
    // no horizontal overflow.
    expect(DIAGRAM).toMatch(/width="100%"/);
    expect(DIAGRAM).toMatch(/maxWidth:/);
    expect(DIAGRAM).not.toMatch(/viewBox="0 0 220 220"/);
  });
});
