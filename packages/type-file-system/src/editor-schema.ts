import { Schema, type MarkSpec, type NodeSpec } from '@tiptap/pm/model'

/**
 * Zero-DOM, pure ProseMirror Schema shared between host (Yjs/Node/SQLite) and web (TipTap).
 *
 * Kept strictly isomorphic to `packages/core-editor/src/web/kit.ts` (`recordEditorExtensions()`),
 * verified continuously by `packages/core-editor/src/web/editor-schema-isomorphism.test.ts`.
 *
 * NOTE: `paragraph` MUST remain the first node in the `block` group so ProseMirror's
 * `createAndFill()` fills `block+` containers (`doc`, `column`, `slideCell`, `tableCell`,
 * `tableHeader`, `blockquote`) with a `paragraph`, matching TipTap's priority order.
 */

function createNodeSpecs(): Record<string, NodeSpec> {
  return {
    doc: {
      content: 'block+',
    },

    paragraph: {
      content: 'inline*',
      group: 'block',
      attrs: {
        blockId: { default: '' },
      },
    },

    text: {
      group: 'inline',
    },

    blockquote: {
      content: 'block+',
      group: 'block',
      defining: true,
      attrs: {
        blockId: { default: '' },
      },
    },

    bulletList: {
      content: 'listItem+',
      group: 'block list',
      attrs: {
        blockId: { default: '' },
      },
    },

    orderedList: {
      content: 'listItem+',
      group: 'block list',
      attrs: {
        blockId: { default: '' },
        start: { default: 1 },
        type: { default: null },
      },
    },

    listItem: {
      content: 'paragraph block*',
      defining: true,
      attrs: {
        blockId: { default: '' },
      },
    },

    taskList: {
      content: 'taskItem+',
      group: 'block list',
      attrs: {
        blockId: { default: '' },
      },
    },

    taskItem: {
      content: 'paragraph block*',
      defining: true,
      attrs: {
        blockId: { default: '' },
        checked: { default: false },
      },
    },

    heading: {
      content: 'inline*',
      group: 'block',
      defining: true,
      attrs: {
        blockId: { default: '' },
        level: { default: 1 },
      },
    },

    horizontalRule: {
      group: 'block',
      attrs: {
        blockId: { default: '' },
      },
    },

    hardBreak: {
      group: 'inline',
      inline: true,
      selectable: false,
    },

    codeBlock: {
      content: 'text*',
      group: 'block',
      defining: true,
      code: true,
      marks: '',
      attrs: {
        blockId: { default: '' },
        language: { default: null },
      },
    },

    image: {
      group: 'block',
      inline: false,
      draggable: true,
      attrs: {
        blockId: { default: '' },
        src: { default: null },
        alt: { default: null },
        title: { default: null },
        width: { default: null },
        height: { default: null },
        align: { default: 'left' },
      },
    },

    table: {
      content: 'tableRow+',
      group: 'block',
      isolating: true,
      tableRole: 'table',
      attrs: {
        blockId: { default: '' },
      },
    },

    tableRow: {
      content: '(tableCell | tableHeader)*',
      tableRole: 'row',
      attrs: {
        blockId: { default: '' },
      },
    },

    tableCell: {
      content: 'block+',
      isolating: true,
      tableRole: 'cell',
      attrs: {
        blockId: { default: '' },
        colspan: { default: 1 },
        rowspan: { default: 1 },
        colwidth: { default: null },
        align: { default: null },
        background: { default: null },
      },
    },

    tableHeader: {
      content: 'block+',
      isolating: true,
      tableRole: 'header_cell',
      attrs: {
        blockId: { default: '' },
        colspan: { default: 1 },
        rowspan: { default: 1 },
        colwidth: { default: null },
        align: { default: null },
        background: { default: null },
      },
    },

    blockMath: {
      group: 'block',
      atom: true,
      attrs: {
        blockId: { default: '' },
        latex: { default: '' },
      },
    },

    inlineMath: {
      group: 'inline',
      inline: true,
      atom: true,
      attrs: {
        latex: { default: '' },
      },
    },

    mention: {
      group: 'inline',
      inline: true,
      atom: true,
      selectable: false,
      attrs: {
        id: { default: null },
        label: { default: null },
        mentionSuggestionChar: { default: '@' },
      },
    },

    slide: {
      content: 'slideCell+',
      group: 'block',
      isolating: true,
      defining: true,
      selectable: false,
      attrs: {
        blockId: { default: '' },
        layout: { default: 'split' },
        title: { default: '' },
        bg: { default: '' },
      },
    },

    slideCell: {
      content: 'block+',
      isolating: true,
      defining: true,
    },

    columns: {
      content: 'column+',
      group: 'block',
      isolating: true,
      defining: true,
      selectable: false,
      attrs: {
        blockId: { default: '' },
        ratios: { default: [1, 1] },
      },
    },

    column: {
      content: 'block+',
      isolating: true,
      defining: true,
      attrs: {
        blockId: { default: '' },
      },
    },

    editorBlock: {
      group: 'block',
      atom: true,
      selectable: true,
      draggable: false,
      attrs: {
        blockId: { default: '' },
        kind: { default: 'card' },
        plugin: { default: '' },
        id: { default: '' },
        data: { default: {} },
      },
    },
  }
}

function createMarkSpecs(): Record<string, MarkSpec> {
  return {
    link: {
      inclusive: true,
      attrs: {
        href: { default: null },
        target: { default: '_blank' },
        rel: { default: 'noopener noreferrer nofollow' },
        class: { default: null },
        title: { default: null },
      },
    },
    bold: {},
    code: {
      excludes: '_',
      code: true,
    },
    italic: {},
    strike: {},
    underline: {},
    textStyle: {
      attrs: {
        color: { default: null },
      },
    },
    highlight: {
      attrs: {
        color: { default: null },
      },
    },
  }
}

export function createEditorSchema(): Schema {
  return new Schema({
    topNode: 'doc',
    nodes: createNodeSpecs(),
    marks: createMarkSpecs(),
  })
}

export const editorSchema: Schema = createEditorSchema()
