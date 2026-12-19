import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  asContentText,
  findReplaceText,
  insertText,
  mutationLocus,
  outlineContent,
  replaceLinesText,
  resolveContentCommand,
  strReplaceText,
  viewContent,
} from './content-edit.ts'

test('view numbers lines and defaults to an 80-line window', () => {
  const text = Array.from({ length: 100 }, (_, i) => `L${i + 1}`).join('\n')
  const viewed = viewContent(text, undefined)
  assert.equal(viewed.start, 1)
  assert.equal(viewed.end, 80)
  assert.equal(viewed.total, 100)
  assert.equal(viewed.truncated, true)
  assert.match(viewed.text, /^  1\tL1/)
  assert.match(viewed.text, /80\tL80$/)
  const ranged = viewContent(text, [90, -1])
  assert.equal(ranged.start, 90)
  assert.equal(ranged.end, 100)
  assert.equal(ranged.truncated, true)
})

test('str_replace requires a unique old_str', () => {
  assert.equal(strReplaceText('aa\nbb\n', 'bb', 'cc'), 'aa\ncc\n')
  assert.throws(() => strReplaceText('aa\naa\n', 'aa', 'x'), /not unique/)
  assert.throws(() => strReplaceText('aa\n', 'zz', 'x'), /not found/)
})

test('insert and replace_lines edit by 1-based line numbers', () => {
  assert.equal(insertText('a\nb\nc', 1, 'x'), 'a\nx\nb\nc')
  assert.equal(insertText('a\nb', 0, 'x'), 'x\na\nb')
  assert.equal(replaceLinesText('a\nb\nc', 2, 3, 'x\ny'), 'a\nx\ny')
  assert.equal(replaceLinesText('a\nb\nc', 2, 2, ''), 'a\nc')
})

test('command defaults to view, or write when value or from is passed', () => {
  assert.equal(resolveContentCommand({}), 'view')
  assert.equal(resolveContentCommand({ value: 'x' }), 'write')
  assert.equal(resolveContentCommand({ from: '/tmp/x.md' }), 'write')
  assert.equal(resolveContentCommand({ command: 'str_replace' }), 'str_replace')
  assert.equal(resolveContentCommand({ command: 'find_replace' }), 'find_replace')
  assert.equal(asContentText({ a: 1 }), '{\n  "a": 1\n}')
})

test('find_replace defaults to str_replace semantics', () => {
  assert.deepEqual(findReplaceText('aa\nbb\n', 'bb', 'cc'), { text: 'aa\ncc\n', replaced: 1 })
  assert.throws(() => findReplaceText('aa\naa\n', 'aa', 'x'), /not unique/)
  assert.throws(() => findReplaceText('aa\n', 'zz', 'x'), /not found/)
  assert.throws(() => findReplaceText('aa\n', '', 'x'), /old_str is required/)
})

test('find_replace with all=true replaces every occurrence', () => {
  assert.deepEqual(findReplaceText('aa\naa\n', 'aa', 'x', { all: true }), { text: 'x\nx\n', replaced: 2 })
  assert.deepEqual(findReplaceText('a b a b a', 'a', 'x', { all: true, count: 2 }), { text: 'x b x b a', replaced: 2 })
  assert.deepEqual(findReplaceText('a', 'a', 'b', { all: true, count: 5 }), { text: 'b', replaced: 1 })
})

test('find_replace with regex=true compiles old_str as a global pattern', () => {
  assert.deepEqual(findReplaceText('a1 b2 c3', '\\d', '#', { regex: true, all: true }), {
    text: 'a# b# c#',
    replaced: 3,
  })
  assert.deepEqual(findReplaceText('  x  ', '\\s+', '', { regex: true, all: true }), { text: 'x', replaced: 2 })
  assert.throws(() => findReplaceText('abc', '(', 'x', { regex: true, all: true }), /invalid regex/)
  assert.throws(() => findReplaceText('abc', '\\d', 'x', { regex: true }), /not found/)
  assert.throws(() => findReplaceText('a1 b2', '\\d', 'x', { regex: true }), /not unique/)
})

test('find_replace reports a locus at the first match', () => {
  const before = 'one\ntwo\nthree'
  assert.deepEqual(
    mutationLocus('find_replace', before, 'one\nTWO\nthree', { old_str: 'two', new_str: 'TWO' }),
    { start_line: 2, end_line: 2, text: 'TWO' },
  )
})

test('mutationLocus strips trailing biu block anchor comments from preview text', () => {
  assert.deepEqual(
    mutationLocus(
      'str_replace',
      '第一段 alpha <!-- biu:8bc12db8 -->',
      '第一段 ALPHA <!-- biu:8bc12db8 -->',
      { old_str: 'alpha', new_str: 'ALPHA' },
    ),
    { start_line: 1, end_line: 1, text: '第一段 ALPHA' },
  )
  assert.deepEqual(
    mutationLocus(
      'str_replace',
      '## 旧标题 <!-- biu:a1b2c3d4 -->',
      '## 新标题 <!-- biu:a1b2c3d4 -->',
      { old_str: '旧标题', new_str: '新标题' },
    ),
    { start_line: 1, end_line: 1, text: '新标题' },
  )
})

test('mutationLocus reports 1-based lines in the new text', () => {
  const before = 'one\ntwo\nthree\nfour'
  assert.deepEqual(
    mutationLocus('str_replace', before, 'one\nTWO\nthree\nfour', { old_str: 'two', new_str: 'TWO' }),
    { start_line: 2, end_line: 2, text: 'TWO' },
  )
  assert.deepEqual(
    mutationLocus('replace_lines', before, 'one\ntwo\nC\nD', { start_line: 3, end_line: 4, new_str: 'C\nD' }),
    { start_line: 3, end_line: 4, text: 'C\nD' },
  )
  assert.deepEqual(mutationLocus('insert', before, 'one\nmid\ntwo\nthree\nfour', { insert_line: 1, new_str: 'mid' }), {
    start_line: 2,
    end_line: 2,
    text: 'mid',
  })
  assert.deepEqual(mutationLocus('write', before, 'done', { value: 'done' }), { start_line: 1, end_line: 1, text: 'done' })
  assert.deepEqual(mutationLocus('write', before, 'one\ntwo\nTHREE\nfour', { value: 'one\ntwo\nTHREE\nfour' }), {
    start_line: 3,
    end_line: 3,
    text: 'THREE',
  })
  assert.deepEqual(mutationLocus('write', '', '# 标题\n\n第一段全文\n\n第二段也在', { value: '# 标题\n\n第一段全文\n\n第二段也在' }), {
    start_line: 1,
    end_line: 5,
    text: '标题\n第一段全文\n第二段也在',
  })
  const multi = mutationLocus('write', '一\n旧二\n三\n旧四\n五', '一\n新二\n三\n新四\n五', { value: '一\n新二\n三\n新四\n五' })
  assert.equal(multi?.start_line, 2)
  assert.equal(multi?.end_line, 4)
  assert.equal(multi?.hunks?.length, 2)
  assert.deepEqual(
    multi?.hunks?.map((h) => ({ start_line: h.start_line, end_line: h.end_line, text: h.text, before_text: h.before_text })),
    [
      { start_line: 2, end_line: 2, text: '新二', before_text: '旧二' },
      { start_line: 4, end_line: 4, text: '新四', before_text: '旧四' },
    ],
  )
})

test('outlineContent extracts numbered markdown headings and viewContent grep filters lines', () => {
  const doc = ['# 总览', '正文1', '## 架构设计', '关键词 foo 在这里', '### 细节', '另一行 FOO'].join('\n')
  const outline = outlineContent(doc)
  assert.equal(outline.total, 6)
  assert.deepEqual(outline.headings, [
    { line: 1, level: 1, title: '总览' },
    { line: 3, level: 2, title: '架构设计' },
    { line: 5, level: 3, title: '细节' },
  ])
  assert.match(outline.text, /3\t## 架构设计/)

  const grepped = viewContent(doc, undefined, 'foo')
  assert.equal(grepped.matched, 2)
  assert.match(grepped.text, /4\t关键词 foo 在这里/)
  assert.match(grepped.text, /6\t另一行 FOO/)
})

test('strReplaceText includes nearest line hint when old_str is not found', () => {
  const doc = 'alpha\nbeta target line\ngamma'
  assert.throws(() => strReplaceText(doc, 'beta target line\nwrong next', 'x'), /nearest line\(s\): 2/)
})

test('findReplaceText rejects catastrophic ReDoS patterns while allowing safe regexes', () => {
  const evil = 'a'.repeat(40) + '!'
  assert.throws(() => findReplaceText(evil, '(a+)+$', 'x', { regex: true }), /unsafe regex/)
  assert.throws(() => findReplaceText(evil, '(a|aa)+$', 'x', { regex: true }), /unsafe regex/)
  assert.throws(() => findReplaceText(evil, 'a{1,5000}', 'x', { regex: true }), /unsafe regex/)
  assert.throws(() => findReplaceText(evil, 'a'.repeat(600), 'x', { regex: true }), /too long/)

  const safe = findReplaceText('v1=10 v2=20', 'v(\\d+)=(\\d+)', 'k$1:$2', { regex: true, all: true })
  assert.equal(safe.text, 'k1:10 k2:20')
  assert.equal(safe.replaced, 2)
})
