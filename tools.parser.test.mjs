import test from 'node:test'
import assert from 'node:assert/strict'
import { createToolParser } from './tools.mjs'

const F = '`'.repeat(3)
const NAMES = ['Write', 'Read']
const J = (content) => JSON.stringify({ status: 'need_tool', calls: [{ name: 'Write', input: { file_path: 'a.md', content } }] })
const RAW_CONTENT = 'line1\n' + F + 'js\ncode\n' + F + '\nend'
const RAW = '{"status":"need_tool","calls":[{"name":"Write","input":{"file_path":"a.md","content":"' + RAW_CONTENT + '"}}]}'
const TAG = '<tool_call>{"name":"Read","arguments":{"file_path":"a"}}</tool_call>'
const UNKNOWN = J('x').replace('Write', 'Nope')
const EXAMPLE = F + 'json\n{"a":1}\n' + F + '\n'
const BRACES = 'use {"a": 1} here\n{ not a call }\n'

// [name, text, expected number of calls, expected visible text]
const cases = [
  ['bare json', J('x'), 1, ''],
  ['bare json, <tool_call> literal in content', J('x <tool_call> y'), 1, ''],
  ['bare json after prose', '好的\n' + J('x'), 1, '好的\n'],
  ['bare json, indented', '  ' + J('x'), 1, '  '],
  ['bare json, raw newlines and inner fence lines', RAW, 1, ''],
  ['proper fence', F + 'json\n' + J('x') + '\n' + F + '\n', 1, ''],
  ['fence closed with glued text', F + 'json\n' + J('x') + '\n' + F + 'Groovy! wait', 1, ''],
  ['fence, raw newlines and inner fence lines', F + 'json\n' + RAW + '\n' + F + '\n', 1, ''],
  ['tag', TAG, 1, ''],
  ['text after the call is dropped', J('x') + '\ndone', 1, ''],
  ['unknown tool passes through', UNKNOWN, 0, UNKNOWN],
  ['plain json example passes through', EXAMPLE, 0, EXAMPLE],
  ['braces in prose pass through', BRACES, 0, BRACES],
]

function run(text, size) {
  const p = createToolParser(NAMES)
  let out = ''
  for (let i = 0; i < text.length; i += size) out += p.push(text.slice(i, i + size))
  out += p.end()
  return { out, calls: p.calls }
}

for (const [name, text, n, visible] of cases) {
  for (const size of [1, 3, 7, 100000]) {
    test(name + ' (chunk ' + size + ')', () => {
      const r = run(text, size)
      assert.equal(r.calls.length, n)
      assert.equal(r.out, visible)
    })
  }
}

test('raw newlines and fence lines inside content are kept', () => {
  for (const t of [RAW, F + 'json\n' + RAW + '\n' + F + '\n']) {
    const r = run(t, 5)
    assert.equal(r.calls[0].name, 'Write')
    assert.equal(r.calls[0].input.content, RAW_CONTENT)
  }
})
