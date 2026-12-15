import { joinBackward } from '@milkdown/kit/prose/commands';
import { Schema } from '@milkdown/kit/prose/model';
import { EditorState, TextSelection } from '@milkdown/kit/prose/state';
import { describe, expect, it } from 'vitest';
import { handleListItemBackspace } from '../../src/editor/milkdown-headless';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { content: 'inline*', group: 'block' },
    blockquote: { content: 'block+', group: 'block' },
    ordered_list: {
      content: 'list_item+',
      group: 'block',
      attrs: { order: { default: 1 } },
    },
    bullet_list: {
      content: 'list_item+',
      group: 'block',
    },
    list_item: {
      content: 'paragraph block*',
      defining: true,
      attrs: {
        label: { default: '•' },
        listType: { default: 'bullet' },
      },
    },
    text: { group: 'inline' },
  },
});

const p = (text?: string) => schema.node('paragraph', null, text ? [schema.text(text)] : []);
const li = (label: string, ...children: ReturnType<typeof schema.node>[]) =>
  schema.node(
    'list_item',
    { label, listType: label.endsWith('.') ? 'ordered' : 'bullet' },
    children,
  );
const ol = (order: number, ...items: ReturnType<typeof schema.node>[]) =>
  schema.node('ordered_list', { order }, items);
const ul = (...items: ReturnType<typeof schema.node>[]) => schema.node('bullet_list', null, items);

function stateWithCaretAt(doc: ReturnType<typeof schema.node>, needle: string, offset = 0) {
  let targetPos = -1;
  doc.descendants((node, pos) => {
    if (targetPos < 0 && node.isText && node.text?.startsWith(needle)) {
      targetPos = pos + offset;
    }
  });
  if (targetPos < 0) throw new Error(`needle not found: ${needle}`);
  return EditorState.create({
    schema,
    doc,
    selection: TextSelection.create(doc, targetPos),
  });
}

function runBackspace(state: EditorState): { handled: boolean; state: EditorState } {
  let next = state;
  const dispatch = (tr: typeof state.tr) => {
    next = state.apply(tr);
  };
  const handled = handleListItemBackspace(state, dispatch);
  return { handled, state: next };
}

describe('handleListItemBackspace', () => {
  it('promotes next sibling item directly onto an empty preceding list item instead of creating a double paragraph', () => {
    const doc = schema.node('doc', null, [
      ol(4, li('4.', p('测试')), li('5.', p()), li('6.', p('是的方式飞'))),
    ]);
    const res = runBackspace(stateWithCaretAt(doc, '是的方式飞'));

    expect(res.handled).toBe(true);
    const list = res.state.doc.firstChild!;
    expect(list.type.name).toBe('ordered_list');
    expect(list.childCount).toBe(2);
    expect(list.child(0).textContent).toBe('测试');
    expect(list.child(1).childCount).toBe(1);
    expect(list.child(1).textContent).toBe('是的方式飞');
    expect(res.state.selection.$from.parent.textContent).toBe('是的方式飞');
    expect(res.state.selection.$from.parentOffset).toBe(0);
  });

  it('promotes first nested list item directly into an empty parent list item and keeps remaining nested siblings', () => {
    const doc = schema.node('doc', null, [
      ol(
        4,
        li('4.', p('测试')),
        li('5.', p(), ul(li('•', p('是的方式飞')), li('•', p('后续子项')))),
      ),
    ]);
    const res = runBackspace(stateWithCaretAt(doc, '是的方式飞'));

    expect(res.handled).toBe(true);
    const list = res.state.doc.firstChild!;
    expect(list.childCount).toBe(2);
    const item5 = list.child(1);
    expect(item5.childCount).toBe(2);
    expect(item5.child(0).type.name).toBe('paragraph');
    expect(item5.child(0).textContent).toBe('是的方式飞');
    expect(item5.child(1).type.name).toBe('bullet_list');
    expect(item5.child(1).childCount).toBe(1);
    expect(item5.child(1).child(0).textContent).toBe('后续子项');
    expect(res.state.selection.$from.parent.textContent).toBe('是的方式飞');
    expect(res.state.selection.$from.parentOffset).toBe(0);
  });

  it('promotes sole nested list item into empty parent item and removes empty nested list wrapper', () => {
    const doc = schema.node('doc', null, [
      ol(4, li('4.', p('测试')), li('5.', p(), ul(li('•', p('是的方式飞'))))),
    ]);
    const res = runBackspace(stateWithCaretAt(doc, '是的方式飞'));

    expect(res.handled).toBe(true);
    const item5 = res.state.doc.firstChild!.child(1);
    expect(item5.childCount).toBe(1);
    expect(item5.firstChild!.textContent).toBe('是的方式飞');
  });

  it('lifts a top-level list item cleanly out of the list instead of swallowing it as a 2nd paragraph of the previous item', () => {
    const doc = schema.node('doc', null, [
      ol(4, li('4.', p('测试')), li('5.', p('是的方式飞'))),
    ]);
    const res = runBackspace(stateWithCaretAt(doc, '是的方式飞'));

    expect(res.handled).toBe(true);
    expect(res.state.doc.childCount).toBe(2);
    const list = res.state.doc.child(0);
    expect(list.type.name).toBe('ordered_list');
    expect(list.childCount).toBe(1);
    expect(list.child(0).childCount).toBe(1);
    expect(list.child(0).textContent).toBe('测试');

    const para = res.state.doc.child(1);
    expect(para.type.name).toBe('paragraph');
    expect(para.textContent).toBe('是的方式飞');
    expect(res.state.selection.$from.parent.textContent).toBe('是的方式飞');
    expect(res.state.selection.$from.parentOffset).toBe(0);
  });

  it('lifts a nested list item out one level when its parent list item is non-empty', () => {
    const doc = schema.node('doc', null, [
      ol(3, li('3.', p('功能扩展'), ul(li('•', p('增加收藏')), li('•', p('对接大类'))))),
    ]);
    const res = runBackspace(stateWithCaretAt(doc, '增加收藏'));

    expect(res.handled).toBe(true);
    const list = res.state.doc.firstChild!;
    expect(list.type.name).toBe('ordered_list');
    expect(list.childCount).toBe(2);
    expect(list.child(0).textContent).toBe('功能扩展');
    expect(list.child(1).firstChild!.textContent).toBe('增加收藏');
    expect(list.child(1).child(1).type.name).toBe('bullet_list');
    expect(list.child(1).child(1).textContent).toBe('对接大类');
  });

  it('defers to joinBackward on a 2nd paragraph inside a list item so an empty first paragraph collapses onto item 5', () => {
    const doc = schema.node('doc', null, [
      ol(4, li('4.', p('测试')), li('5.', p(), p('是的方式飞'))),
    ]);
    const init = stateWithCaretAt(doc, '是的方式飞');
    const first = runBackspace(init);
    expect(first.handled).toBe(false);

    let afterJoin = init;
    expect(
      joinBackward(init, (tr) => {
        afterJoin = init.apply(tr);
      }),
    ).toBe(true);
    const list = afterJoin.doc.firstChild!;
    expect(list.childCount).toBe(2);
    expect(list.child(1).childCount).toBe(1);
    expect(list.child(1).textContent).toBe('是的方式飞');
  });

  it('returns false when caret is mid-text, selection is non-empty, or paragraph is outside a list', () => {
    const listDoc = schema.node('doc', null, [ol(4, li('4.', p('测试')), li('5.', p('是的方式飞')))]);
    expect(runBackspace(stateWithCaretAt(listDoc, '是的方式飞', 1)).handled).toBe(false);

    const base = stateWithCaretAt(listDoc, '是的方式飞', 0);
    const ranged = EditorState.create({
      schema,
      doc: listDoc,
      selection: TextSelection.create(listDoc, base.selection.from, base.selection.from + 2),
    });
    expect(runBackspace(ranged).handled).toBe(false);

    const plainDoc = schema.node('doc', null, [p('普通段落')]);
    expect(runBackspace(stateWithCaretAt(plainDoc, '普通段落')).handled).toBe(false);
  });
});
