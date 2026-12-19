// @vitest-environment jsdom
import { history } from '@codemirror/commands';
import { indentUnit } from '@codemirror/language';
import { EditorSelection, EditorState, type Extension, type TransactionSpec } from '@codemirror/state';
import { Decoration, EditorView } from '@codemirror/view';
import { Vim, getCM, vim } from '@replit/codemirror-vim';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { render } from '../../src/core/render';
import { NO_GROUP, type WindowState } from '../../src/core/types';

// The decorations ask Chrome for favicon URLs.
(globalThis as { chrome?: unknown }).chrome = { runtime: { getURL: (p: string) => `chrome-extension://test${p}` } };

const { atomicOf, build, bufferExtensions, clampedSelection, protectIds, setContext } = await import(
  '../../src/editor/tabs/decorations'
);

beforeAll(() => {
  // jsdom has no layout; CodeMirror only needs these to exist.
  const rect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} });
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = rect as () => DOMRect;
});

const tab = (id: number, title: string, url: string, groupId = NO_GROUP) => ({ id, title, url, pinned: false, active: false, groupId });

const state: WindowState = {
  windowId: 1,
  groups: [{ id: 9, title: 'Reading', color: 'cyan', collapsed: false }],
  tabs: [
    tab(11, 'Example Domain', 'https://example.com/?id=1'),
    tab(12, 'Vim (text editor) - Wikipedia', 'https://en.wikipedia.org/wiki/Vim_(text_editor)', 9),
    tab(13, 'Hacker News', 'https://news.ycombinator.com/', 9),
    tab(14, 'GitHub - oil.nvim', 'https://github.com/stevearc/oil.nvim'),
    tab(15, 'GitHub - oil.nvim', 'https://github.com/stevearc/oil.nvim'),
  ],
};
const rendered = render(state);

function context(titleWidth = 80) {
  return {
    tabs: new Map(state.tabs.map((t) => [t.id, t])),
    groups: new Map(state.groups.map((g) => [g.id, g])),
    titles: rendered.titles,
    urls: rendered.urls,
    errors: [],
    titleWidth,
  };
}

let view: EditorView | undefined;
afterEach(() => {
  view?.destroy();
  view = undefined;
});

function editor(onRefused = () => {}): EditorView {
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc: rendered.text, extensions: [vim({ status: false }), history(), bufferExtensions(onRefused)] }),
  });
  view.dispatch({ effects: setContext.of(context()) });
  return view;
}

/** Sends Vim keys; text after `i`, `a`, `c…` must be inserted with `insert`. */
function keys(v: EditorView, ...list: string[]) {
  const cm = getCM(v)!;
  for (const k of list) Vim.handleKey(cm, k, 'user');
}

const insert = (v: EditorView, text: string) => v.dispatch(v.state.replaceSelection(text));
const line = (v: EditorView, n: number) => v.state.doc.line(n).text;
const cursorOn = (v: EditorView, n: number, col: number) => v.dispatch({ selection: EditorSelection.cursor(v.state.doc.line(n).from + col) });
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('Vim text objects on URLs', () => {
  it.each([
    ['ending in /', 4],
    ['ending in )', 3],
  ])('ciW at the end of a line replaces only the URL %s', (_what, n) => {
    const v = editor();
    const next = line(v, n + 1);
    cursorOn(v, n, line(v, n).length - 1);
    keys(v, 'c', 'i', 'W');
    insert(v, 'https://example.org/');
    keys(v, '<Esc>');
    expect(line(v, n)).toMatch(/\thttps:\/\/example\.org\/$/);
    expect(line(v, n + 1)).toBe(next);
  });

  it('daW at the end of a line deletes the URL and keeps the next line', () => {
    const v = editor();
    const next = line(v, 5);
    cursorOn(v, 4, line(v, 4).length - 1);
    keys(v, 'd', 'a', 'W');
    expect(line(v, 4)).toBe('    /13 Hacker News');
    expect(line(v, 5)).toBe(next);
  });

  it('$x deletes the last character of the URL', () => {
    const v = editor();
    cursorOn(v, 1, 0);
    keys(v, '$', 'x');
    expect(line(v, 1)).toBe('/11 Example Domain\thttps://example.com/?id=');
  });
});

describe('Ex command names', () => {
  it('end at the first non-letter, so :m0 runs :m with address 0', () => {
    const v = editor();
    let seen: { argString?: string } | undefined;
    (Vim as unknown as { defineEx(name: string, short: string, fn: (cm: unknown, p: { argString?: string }) => void): void }).defineEx('tbprobe', 'tbp', (_cm: unknown, p: { argString?: string }) => (seen = p));
    Vim.handleEx(getCM(v)! as Parameters<typeof Vim.handleEx>[0], 'tbp0');
    expect(seen?.argString).toBe('0');
  });
});

describe('hidden id protection', () => {
  function apply(doc: string, spec: TransactionSpec) {
    const refused = vi.fn();
    const s = EditorState.create({ doc, extensions: [history(), protectIds(refused)] });
    return { doc: s.update(spec).state.doc.toString(), refused };
  }
  const doc = '/12 Alpha\thttps://a.com/\n    /345 Beta\thttps://b.com/';

  it('refuses edits inside an id', async () => {
    const r = apply(doc, { changes: { from: 1, to: 2, insert: '9' } });
    expect(r.doc).toBe(doc);
    await settle();
    expect(r.refused).toHaveBeenCalled();
  });

  it('refuses text typed in front of an id, also after indentation', () => {
    expect(apply(doc, { changes: { from: 0, insert: 'X' } }).doc).toBe(doc);
    const second = doc.indexOf('    /345');
    expect(apply(doc, { changes: { from: second, insert: 'X' } }).doc).toBe(doc);
  });

  // `I` puts the cursor after the hidden id; spaces typed there looked like indentation but
  // were not read as such (manual test, 2026-12-16).
  it('moves spaces typed right after an id in front of it, as indentation', () => {
    const second = doc.indexOf('/345') + '/345 '.length;
    const s = EditorState.create({ doc, selection: { anchor: second }, extensions: [protectIds(() => {})] });
    const next = s.update({ changes: { from: second, insert: '    ' }, selection: { anchor: second + 4 }, userEvent: 'input.type' }).state;
    expect(next.doc.line(2).text).toBe('        /345 Beta\thttps://b.com/');
    expect(next.selection.main.head).toBe(next.doc.line(2).from + '        /345 '.length);
    expect(apply(doc, { changes: { from: 4, insert: ' ' } }).doc).toBe(' ' + doc);
  });

  it('refuses a change that runs from one line into the next id', () => {
    const end = doc.indexOf('\n');
    expect(apply(doc, { changes: { from: end - 3, to: doc.indexOf('345') + 3 } }).doc).toBe(doc);
  });

  it('allows whole-line deletes, indenting, outdenting and title edits', () => {
    const end = doc.indexOf('\n');
    expect(apply(doc, { changes: { from: end, to: doc.length } }).doc).toBe('/12 Alpha\thttps://a.com/');
    expect(apply(doc, { changes: { from: 0, insert: '    ' } }).doc).toBe('    ' + doc);
    expect(apply(doc, { changes: { from: end + 1, to: end + 5 } }).doc).toBe('/12 Alpha\thttps://a.com/\n/345 Beta\thttps://b.com/');
    expect(apply(doc, { changes: { from: 4, to: 9, insert: 'Gamma' } }).doc).toContain('/12 Gamma');
  });

  it('allows pasting whole lines above a line', () => {
    expect(apply(doc, { changes: { from: 0, insert: '/77 New\n' } }).doc).toBe('/77 New\n' + doc);
  });

  it('keeps the changes of a substitution that are outside ids', async () => {
    const r = apply(doc, { changes: [{ from: 1, to: 2, insert: '9' }, { from: 4, to: 9, insert: 'Gamma' }] });
    expect(r.doc).toBe(doc.replace('Alpha', 'Gamma'));
    await settle();
    expect(r.refused).toHaveBeenCalledWith(1, 1);
  });

  it('applies :%s/1/2/g through Vim everywhere except in ids', async () => {
    const refused = vi.fn();
    const v = editor(refused);
    Vim.handleEx(getCM(v)! as Parameters<typeof Vim.handleEx>[0], '%s/1/2/g');
    await settle();
    expect(line(v, 1)).toBe('/11 Example Domain\thttps://example.com/?id=2');
    expect(v.state.doc.toString().match(/^\s*\/1\d /gm)).toHaveLength(5);
    expect(refused).toHaveBeenCalled();
  });

  it('refuses a substitution on digits through Vim', async () => {
    const refused = vi.fn();
    const v = editor(refused);
    const before = v.state.doc.toString();
    Vim.handleEx(getCM(v)! as Parameters<typeof Vim.handleEx>[0], '%s/1/2/');
    await settle();
    expect(v.state.doc.toString()).toBe(before);
    expect(refused).toHaveBeenCalled();
  });
});

describe('cursor next to hidden ids', () => {
  const s = EditorState.create({ doc: '/11 One two\n/12 Three' });
  const second = s.doc.line(2);

  it('moves a cursor out of the id to the title', () => {
    const inside = s.update({ selection: EditorSelection.cursor(second.from + 1) }).state;
    expect(clampedSelection(inside)?.main.head).toBe(second.from + 4);
  });

  it('continues b from the start of a title to the last word of the previous line', () => {
    const before = EditorSelection.single(second.from + 4);
    const jumped = s.update({ selection: EditorSelection.cursor(second.from + 1) }).state;
    expect(clampedSelection(jumped, before)?.main.head).toBe(s.doc.line(1).from + 8);
  });

  it('stops h at the start of the title', () => {
    const before = EditorSelection.single(second.from + 4);
    const stepped = s.update({ selection: EditorSelection.cursor(second.from + 3) }).state;
    expect(clampedSelection(stepped, before)?.main.head).toBe(second.from + 4);
  });

  it('leaves a cursor in the title alone', () => {
    expect(clampedSelection(s.update({ selection: EditorSelection.cursor(5) }).state)).toBeUndefined();
  });
});

describe('decorations', () => {
  const doc = EditorState.create({ doc: rendered.text }).doc;

  it('make only the id and the tab character atomic, not the URL text', () => {
    const atomic = atomicOf(build(doc, context()));
    const ranges: [number, number][] = [];
    atomic.between(0, doc.length, (from, to) => void ranges.push([from, to]));
    for (const [from, to] of ranges) {
      const text = doc.sliceString(from, to);
      expect(text === '\t' || /^\/g?\d+ $/.test(text)).toBe(true);
    }
    expect(ranges.some(([from, to]) => doc.sliceString(from, to) === '\t')).toBe(true);
  });

  /** Width in characters of the separator drawn for each line's tab character. */
  function separators(d = doc, titleWidth = 80) {
    const widths = new Map<number, string>();
    build(d, context(titleWidth)).between(0, d.length, (from, _to, deco: Decoration) => {
      const widget = deco.spec.widget as { width?: number; badge?: string } | undefined;
      if (widget?.width !== undefined) widths.set(d.lineAt(from).number, `${widget.width}${widget.badge ? ` ${widget.badge}` : ''}`);
    });
    return widths;
  }

  it('line URLs up in one column, with duplicate badges in the gap', () => {
    const doc2 = EditorState.create({ doc: rendered.text }).doc;
    const ends = [...separators(doc2)].map(([n, w]) => {
      const text = doc2.line(n).text;
      const title = text.slice(0, text.indexOf('\t')).replace(/^(\s*)\/\d+ /, '$1');
      return title.length + Number.parseInt(w, 10);
    });
    expect(new Set(ends).size).toBe(1);
    expect([...separators(doc2).values()].filter((w) => w.endsWith('dup ×2'))).toHaveLength(2);
  });

  it('cap the title column at the given width', () => {
    // Titles longer than the cap get only the gap (3) and room for the badge (10).
    const narrow = separators(doc, 10);
    expect(Math.min(...[...narrow.values()].map((w) => Number.parseInt(w, 10)))).toBe(13);
  });

  it('mark an edited URL and an ignored title edit', () => {
    const edited = rendered.text.replace('https://news.ycombinator.com/', 'https://lobste.rs/').replace('Example Domain', 'Example');
    const d = EditorState.create({ doc: edited }).doc;
    const classes: string[] = [];
    build(d, context()).between(0, d.length, (from, _to, deco: Decoration) => {
      const spec = deco.spec as { class?: string; widget?: { text?: string } };
      if (spec.class) classes.push(`${d.lineAt(from).number}:${spec.class}`);
      if (spec.widget?.text) classes.push(`${d.lineAt(from).number}:${spec.widget.text}`);
    });
    expect(classes).toContain('4:tb-edited');
    expect(classes).toContain('4:~');
    expect(classes).toContain('1:title edits are ignored');
    expect(classes).not.toContain('1:tb-edited');
  });
});

describe('editor setup', () => {
  it('accepts the full set of buffer extensions', () => {
    const ext: Extension = bufferExtensions(() => {});
    expect(() => EditorState.create({ doc: rendered.text, extensions: ext })).not.toThrow();
    expect(Decoration.none.size).toBe(0);
  });

  it('shows invisible characters in titles', async () => {
    const { makeState } = await import('../../src/editor/setup');
    const app = { numbers: 'off', active: 'tabs' } as never;
    view = new EditorView({ parent: document.body, state: makeState(app, 'A\u200bB\u202eC', 0, []) });
    expect(document.querySelectorAll('.cm-specialChar').length).toBeGreaterThan(0);
  });
});

const FOLDED_DOC = ['/b1 Bar/', '    /b2 Work/', '        /b3 Jira', '        /b4 CI', '    /b5 Weather'].join('\n');

/** An editor on FOLDED_DOC with Work/ folded and the cursor on it, wired as main.ts does. */
async function foldedEditor(): Promise<EditorView> {
  const { folding, foldedEnd, foldLines, openLineIndent } = await import('../../src/editor/folding');
  const v = new EditorView({
    parent: document.body,
    state: EditorState.create({ doc: FOLDED_DOC, extensions: [vim({ status: false }), history(), folding(), indentUnit.of('    ')] }),
  });
  v.dispatch({ effects: foldLines(v.state, (t) => t.includes('/b2 ')) });
  const hooks = getCM(v) as unknown as { foldedEnd: (l: number) => number; openLineIndent: (l: number, after: boolean) => string };
  hooks.foldedEnd = (l) => foldedEnd(v.state, l);
  hooks.openLineIndent = (l, after) => openLineIndent(v.state, l, after, (t) => t.endsWith('/'));
  cursorOn(v, 2, 8);
  view = v;
  return v;
}

describe('closed folds', () => {
  it('dd, yy and >> take a closed fold as a whole', async () => {
    const { foldedEnd } = await import('../../src/editor/folding');
    let v = await foldedEditor();
    expect(foldedEnd(v.state, 1)).toBe(3);
    keys(v, 'd', 'd');
    expect(v.state.doc.toString()).toBe('/b1 Bar/\n    /b5 Weather');
    v.destroy();

    v = await foldedEditor();
    keys(v, 'y', 'y', 'G', 'p');
    expect(v.state.doc.lines).toBe(8);
    expect(line(v, 8)).toBe('        /b4 CI');
    v.destroy();

    v = await foldedEditor();
    keys(v, '>', '>');
    expect(v.state.doc.toString().split('\n').slice(1, 4)).toEqual(['        /b2 Work/', '            /b3 Jira', '            /b4 CI']);
  });

  // p and ]p put between the folder and its hidden contents (manual test, 2026-12-16).
  it('p on a closed fold puts after the fold, as Vim does', async () => {
    const v = await foldedEditor();
    cursorOn(v, 5, 8);
    keys(v, 'y', 'y');
    cursorOn(v, 2, 8);
    keys(v, 'p');
    expect(v.state.doc.toString().split('\n')).toEqual([
      '/b1 Bar/',
      '    /b2 Work/',
      '        /b3 Jira',
      '        /b4 CI',
      '    /b5 Weather',
      '    /b5 Weather',
    ]);
  });

  // Smaller issues from the manual test of 2026-12-16.
  it('zM closes nested folds too, so za on the top folder opens one level', async () => {
    const { foldCommands, foldedLines } = await import('../../src/editor/folding');
    const v = await foldedEditor();
    foldCommands.zR(v);
    cursorOn(v, 1, 4);
    foldCommands.zM(v);
    expect([...foldedLines(v.state)].sort()).toEqual(['    /b2 Work/', '/b1 Bar/']);
    foldCommands.za(v);
    expect([...foldedLines(v.state)]).toEqual(['    /b2 Work/']);
  });

  it('o on an open folder indents the new line one level', async () => {
    const { foldCommands } = await import('../../src/editor/folding');
    const v = await foldedEditor();
    foldCommands.zR(v);
    cursorOn(v, 2, 8);
    keys(v, 'o');
    insert(v, 'New');
    expect(line(v, 3)).toBe('        New');
  });

  it('o on a closed folder opens a sibling line after the fold', async () => {
    const v = await foldedEditor();
    keys(v, 'o');
    insert(v, 'New');
    expect(v.state.doc.toString().split('\n').slice(3, 6)).toEqual(['        /b4 CI', '    New', '    /b5 Weather']);
  });

  it('o on an empty new folder indents; O keeps the line\'s own indentation', async () => {
    const v = await foldedEditor();
    cursorOn(v, 5, 8);
    keys(v, 'o');
    insert(v, 'Later/');
    keys(v, '<Esc>', 'o');
    insert(v, 'x');
    expect(line(v, 7)).toBe('        x');
    keys(v, '<Esc>');
    cursorOn(v, 5, 8);
    keys(v, 'O');
    insert(v, 'y');
    expect(line(v, 5)).toBe('    y');
  });

  it(']p on a closed fold puts after the fold at the folder\'s indentation', async () => {
    const v = await foldedEditor();
    cursorOn(v, 1, 4);
    keys(v, 'y', 'y');
    cursorOn(v, 2, 8);
    keys(v, ']', 'p');
    expect(v.state.doc.toString().split('\n')).toEqual([
      '/b1 Bar/',
      '    /b2 Work/',
      '        /b3 Jira',
      '        /b4 CI',
      '    /b1 Bar/',
      '    /b5 Weather',
    ]);
  });
});

describe('undo steps in insert mode', () => {
  async function undoEditor(): Promise<EditorView> {
    const { insertUndoGroups } = await import('../../src/editor/undoGroups');
    const v = new EditorView({
      parent: document.body,
      state: EditorState.create({ doc: FOLDED_DOC, extensions: [vim({ status: false }), insertUndoGroups(), history(), indentUnit.of('    ')] }),
    });
    view = v;
    return v;
  }
  /** Types as the browser does: one input transaction per character. */
  async function type(v: EditorView, text: string) {
    await Promise.resolve(); // the insert-mode effect is sent after the mode change
    for (const ch of text) v.dispatch({ ...v.state.replaceSelection(ch), userEvent: 'input.type' });
  }

  it('one u undoes a cw with what was typed', async () => {
    const v = await undoEditor();
    cursorOn(v, 2, 8);
    keys(v, 'c', 'w');
    await type(v, 'Job');
    keys(v, '<Esc>');
    expect(line(v, 2)).toBe('    /b2 Job/');
    keys(v, 'u');
    expect(line(v, 2)).toBe('    /b2 Work/');
  });

  it('an insert is its own undo step, apart from the edit before it', async () => {
    const v = await undoEditor();
    cursorOn(v, 5, 8);
    keys(v, 'd', 'd');
    cursorOn(v, 1, 8);
    keys(v, 'i');
    await type(v, 'My ');
    keys(v, '<Esc>');
    keys(v, 'u');
    expect(v.state.doc.toString()).toBe(FOLDED_DOC.split('\n').slice(0, 4).join('\n'));
  });
});
