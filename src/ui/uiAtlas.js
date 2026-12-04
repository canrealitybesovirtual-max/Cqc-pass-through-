// @ts-check
import { GlyphAtlas } from './Glyphs.js';

/**
 * The one glyph atlas of the UI (v0.5): the card panels' fonts. Built on first
 * use (at load: App), uploaded by the warm-up with the card's mesh, never
 * redrawn. Every GlyphBoard shares its material (one program).
 * b0.1: the shooter's watch art (dial, menu) left with the watch.
 */
/** @type {{ atlas: GlyphAtlas, panel: { head: number, body: number } }|null} */
let ui = null;

/** The shared UI atlas, created on the first call. */
export function uiAtlas() {
  if (ui) return ui;
  const atlas = new GlyphAtlas({ width: 1024, height: 512 });
  const panel = { head: atlas.addFont('p.head', '600 33px system-ui, sans-serif'), body: atlas.addFont('p.body', '28px system-ui, sans-serif') };
  if (atlas.overflow) atlas.notes.push(`atlas overflow: ${atlas.overflow} cells did not fit`);
  ui = { atlas, panel };
  return ui;
}
