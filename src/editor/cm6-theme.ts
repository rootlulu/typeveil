import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { tags } from '@lezer/highlight';

export const typeveilSyntaxHighlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: tags.heading, fontWeight: '600', color: 'var(--code-token-heading)' },
    { tag: [tags.keyword, tags.operatorKeyword, tags.modifier], color: 'var(--code-token-keyword)' },
    { tag: [tags.string, tags.special(tags.string)], color: 'var(--code-token-string)' },
    { tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'var(--code-token-number)' },
    { tag: [tags.function(tags.variableName), tags.labelName], color: 'var(--code-token-func)' },
    { tag: [tags.typeName, tags.className, tags.namespace], color: 'var(--code-token-type)' },
    { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--code-token-comment)', fontStyle: 'italic' },
    { tag: [tags.emphasis], fontStyle: 'italic' },
    { tag: [tags.strong], fontWeight: '600' },
    { tag: [tags.link, tags.url], color: 'var(--accent-color)', textDecoration: 'underline' },
    { tag: [tags.monospace], fontFamily: 'var(--font-mono)' },
  ]),
);

export const minimalCmBaseTheme = EditorView.theme({
  '&': {
    backgroundColor: 'transparent',
    color: 'var(--text-primary)',
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--code-font-size)',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    lineHeight: '1.65',
  },
  '.cm-content': {
    caretColor: 'var(--caret-color)',
    padding: '0',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--caret-color)',
    borderLeftWidth: '1.5px',
  },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--selection-bg) !important',
  },
});

export const COMMON_EDITOR_CONTENT_ATTRS = {
  spellcheck: 'false',
  autocorrect: 'off',
  autocapitalize: 'off',
  translate: 'no',
};
