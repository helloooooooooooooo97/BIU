export function kindLabel(kind: string) {
  return (
    {
      paragraph: '段落',
      heading: '标题',
      blockquote: '引用',
      bulletList: '列表',
      orderedList: '有序列表',
      codeBlock: '代码',
      horizontalRule: '分隔线',
      table: '表格',
      editorBlock: '组件',
      pageBlock: '组件',
      slide: '幻灯片',
      blockMath: '公式',
      image: '图片',
    }[kind] ?? kind
  )
}
