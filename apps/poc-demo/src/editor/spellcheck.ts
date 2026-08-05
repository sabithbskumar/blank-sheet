import type { Node as PMNode } from "prosemirror-model";
import NSpell from "nspell";

export interface Misspelling {
  from: number;
  to: number;
  word: string;
}

/**
 * Runs of letters/digits, with single interior apostrophes absorbed — so a
 * contraction ("don't") or possessive ("editor's") checks as one word, not
 * two. Deliberately NOT the same `WORD_CHAR`-based classifier state.ts's
 * Ctrl+Left/Right word navigation uses (`classify`/`wordBoundaryForward`) —
 * that one has no reason to treat an apostrophe as part of a word, this one
 * does.
 */
const WORD_PATTERN = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
const ALL_DIGITS = /^\p{N}+$/u;

/** Fetches the vendored en_US hunspell dictionary (public/dictionaries/, see DECISIONS.md for why it's vendored as static files rather than the `dictionary-en` package's own JS entry) and constructs a ready-to-use spell checker. */
export async function loadSpellChecker(): Promise<NSpell> {
  const [aff, dic] = await Promise.all([
    fetch("/dictionaries/en.aff").then((r) => r.text()),
    fetch("/dictionaries/en.dic").then((r) => r.text()),
  ]);
  return new NSpell(aff, dic);
}

/** Correct as typed, or correct once lowercased (handles ordinary capitalization — "Hello" shouldn't flag just for starting a sentence — without special-casing sentence position). */
function isCorrect(spell: NSpell, word: string): boolean {
  if (spell.correct(word)) return true;
  const lower = word.toLowerCase();
  return lower !== word && spell.correct(lower);
}

/** Word tokens with their SPAN RELATIVE TO `node`'s own text content — pure function of the node's text, safe to cache by node identity regardless of where the node currently sits in the doc. */
function wordsIn(node: PMNode): Misspelling[] {
  const text = node.textContent;
  const out: Misspelling[] = [];
  for (const match of text.matchAll(WORD_PATTERN)) {
    const word = match[0];
    if (ALL_DIGITS.test(word)) continue; // a run of pure digits isn't a spelling question
    out.push({ from: match.index, to: match.index + word.length, word });
  }
  return out;
}

// Reassignable (not just mutated) so `resetMisspellingCache` can drop every
// entry at once — a plain `WeakMap` has no `.clear()`. Needed after "Add to
// Dictionary": a paragraph's cached misspellings can reference a word that's
// now correct, and there's no cheap way to know which paragraphs to touch
// individually, so wholesale invalidation (same trade-off layout.ts's own
// paragraph cache makes on a font/width change) is simplest.
let misspellingCache = new WeakMap<PMNode, Misspelling[]>();

export function resetMisspellingCache(): void {
  misspellingCache = new WeakMap();
}

/**
 * Misspelled words across the whole document, as absolute doc positions.
 * Per-textblock results are cached by node IDENTITY — ProseMirror reuses
 * node references for any subtree a transaction didn't touch, the same
 * free reference-equality cache hit `layout.ts`'s own paragraph cache
 * relies on — so re-running this after every keystroke only re-tokenizes
 * and re-checks the paragraph(s) that actually changed.
 *
 * `ignored` filtering happens AFTER the cache lookup, not baked into the
 * cached value itself, so adding a word to the session's ignore list never
 * needs to invalidate anything.
 */
export function findMisspellings(doc: PMNode, spell: NSpell, ignored: Set<string>): Misspelling[] {
  const out: Misspelling[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    let relative = misspellingCache.get(node);
    if (!relative) {
      relative = wordsIn(node).filter((m) => !isCorrect(spell, m.word));
      misspellingCache.set(node, relative);
    }
    if (relative.length === 0) return false;
    const contentStart = pos + 1;
    for (const m of relative) {
      if (ignored.has(m.word.toLowerCase())) continue;
      out.push({ from: contentStart + m.from, to: contentStart + m.to, word: m.word });
    }
    return false;
  });
  return out;
}
