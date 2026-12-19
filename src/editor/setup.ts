import { defaultKeymap, history, historyKeymap, insertTab } from '@codemirror/commands';
import { indentUnit } from '@codemirror/language';
import { Compartment, EditorSelection, EditorState, Prec, type Extension } from '@codemirror/state';
import { EditorView, drawSelection, highlightActiveLine, highlightSpecialChars, keymap, lineNumbers, showPanel } from '@codemirror/view';
import { getCM, vim } from '@replit/codemirror-vim';
import { bookmarkContext } from './bookmarks/decorations';
import { showMessage } from './dialogs';
import { folding } from './folding';
import type { EditorApp, Numbers } from './state';
import { statusPanel, updateBar } from './status';
import { contextField, setContext } from './tabs/decorations';
import { context, titleWidth } from './tabs/model';
import { plural } from './ui';
import { insertUndoGroups } from './undoGroups';

const numbersCompartment = new Compartment();

function lineNumberExtension(numbers: Numbers) {
  if (numbers === 'off') return [];
  if (numbers === 'absolute') return lineNumbers();
  return lineNumbers({
    formatNumber: (n, state) => {
      const current = state.doc.lineAt(state.selection.main.head).number;
      return String(n === current ? n : Math.abs(n - current));
    },
  });
}

export function setNumbers(app: EditorApp, next: Numbers) {
  app.numbers = next;
  app.view.dispatch({ effects: numbersCompartment.reconfigure(lineNumberExtension(next)) });
}

/** The title column depends on the editor's width, known only after layout. */
const fitTitles = (app: EditorApp) =>
  EditorView.updateListener.of((u) => {
    if (!u.geometryChanged) return;
    const width = titleWidth(app);
    const tabs = u.state.field(contextField, false);
    if (tabs && width !== tabs.titleWidth) queueMicrotask(() => app.view.dispatch({ effects: setContext.of(context(app)) }));
    const marks = u.state.field(bookmarkContext, false);
    if (marks && width !== marks.titleWidth) queueMicrotask(() => app.bookmarks.refreshContext());
  });

/** Relative numbers depend on the cursor line; redraw them when it changes. */
const relativeNumbers = (app: EditorApp) =>
  EditorView.updateListener.of((u) => {
    if (app.numbers !== 'relative' || !u.selectionSet) return;
    const before = u.startState.doc.lineAt(u.startState.selection.main.head).number;
    const after = u.state.doc.lineAt(u.state.selection.main.head).number;
    if (before !== after) queueMicrotask(() => setNumbers(app, 'relative'));
  });

/** Reports an edit that was cut down or refused because it touched a hidden id. */
export function refused(app: EditorApp) {
  return (dropped: number, kept: number) => {
    const what = app.active === 'tabs' ? 'tab' : 'bookmark';
    if (kept === 0) showMessage(app, `Refused: that edit would change a hidden ${what} id and point the line at another ${what}`, 'error');
    else showMessage(app, `Skipped ${plural(dropped, 'change')} inside hidden ${what} ids; made the other ${kept}`, 'error');
  };
}

/** A buffer's state: the editor shared by the tab and bookmark buffers, plus `own`. */
export function makeState(app: EditorApp, text: string, cursor: number, own: Extension): EditorState {
  return EditorState.create({
    doc: text,
    selection: EditorSelection.cursor(cursor),
    extensions: [
      // Vim first: its plugin attaches view.cm, which the Vim panel needs when setState
      // brings back a parked buffer whose `:` panel was open.
      vim({ status: false }),
      insertUndoGroups(),
      showPanel.of(statusPanel(app)),
      history(),
      indentUnit.of('    '),
      EditorState.tabSize.of(4),
      drawSelection(),
      highlightActiveLine(),
      highlightSpecialChars(),
      Prec.highest(
        keymap.of([{ key: 'Tab', run: (v) => (getCM(v)?.state.vim?.insertMode ? insertTab(v) : false) }]),
      ),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      EditorView.contentAttributes.of({ spellcheck: 'false', autocapitalize: 'off' }),
      numbersCompartment.of(lineNumberExtension(app.numbers)),
      relativeNumbers(app),
      fitTitles(app),
      folding(),
      own,
      EditorView.updateListener.of((u) => {
        if (u.docChanged) {
          updateBar(app);
          if (app.dom.message.classList.contains('error')) showMessage(app, '');
        }
      }),
    ],
  });
}
