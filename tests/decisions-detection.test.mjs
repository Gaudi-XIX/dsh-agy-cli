import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import ts from 'typescript'

// client/decisions.ts is a browser module bundled by scripts/build-client.mjs and
// is not part of the tsc src build. Transpile the source in-process so this test
// exercises the shipped detection logic without adding a runtime dependency.
const source = readFileSync(new URL('../client/decisions.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
  fileName: 'decisions.ts',
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
})
const moduleRecord = { exports: {} }
const load = new Function('exports', 'module', 'require', outputText)
load(moduleRecord.exports, moduleRecord, () => { throw new Error('unexpected require') })
const {
  EXPLANATORY_LEAD_IN_RE,
  hasSubsequentSection,
  isDecisionPromptPara,
  isInterveningPromptPara,
  scanAndEnhanceDecisions,
} = moduleRecord.exports

// Minimal DOM fake: only the shapes decisions.ts actually touches.

class FakeElement {
  constructor(tagName) {
    this.tagName = String(tagName).toUpperCase()
    this.children = []
    this.parentNode = null
    this.dataset = {}
    this.className = ''
    this.id = ''
    this._text = ''
    this.classList = { add() {}, remove() {} }
  }

  get textContent() { return this._text }
  set textContent(value) { this._text = String(value) }

  get innerHTML() { return this._text }
  set innerHTML(value) { this._text = String(value).replace(/<[^>]*>/g, '') }

  appendChild(child) {
    child.parentNode = this
    this.children.push(child)
    return child
  }

  insertBefore(node, reference) {
    node.parentNode = this
    const index = reference ? this.children.indexOf(reference) : -1
    if (index >= 0) this.children.splice(index, 0, node)
    else this.children.push(node)
    return node
  }

  get nextElementSibling() {
    if (!this.parentNode) return null
    const index = this.parentNode.children.indexOf(this)
    return this.parentNode.children[index + 1] ?? null
  }

  querySelectorAll(selector) {
    const found = []
    const walk = (node) => {
      for (const child of node.children) {
        if (selector === 'li' && child.tagName === 'LI') found.push(child)
        if (selector.includes('h2') && ['H2', 'H3', 'H4'].includes(child.tagName)) found.push(child)
        if (selector.includes('p > strong') && child.tagName === 'P') {
          for (const grandchild of child.children) if (grandchild.tagName === 'STRONG') found.push(grandchild)
        }
        walk(child)
      }
    }
    walk(this)
    return found
  }

  focus() {}
  dispatchEvent() {}
}

class FakeHTMLTextAreaElement extends FakeElement {
  constructor() {
    super('TEXTAREA')
    this.value = ''
    this.selectionStart = 0
    this.selectionEnd = 0
  }

  setRangeText(text, start, end) {
    this.value = this.value.slice(0, start) + text + this.value.slice(end)
    this.selectionStart = this.selectionEnd = start + text.length
  }
}

const containers = []
const composer = new FakeHTMLTextAreaElement()
globalThis.HTMLTextAreaElement = FakeHTMLTextAreaElement
globalThis.HTMLInputElement = class extends FakeElement {}
globalThis.document = {
  querySelectorAll(selector) {
    return selector.includes('_markdown_') ? containers : []
  },
  querySelector(selector) {
    return selector === '[data-composer-input]' ? composer : null
  },
  createElement(tagName) { return new FakeElement(tagName) },
  getElementById() { return null },
  head: new FakeElement('HEAD'),
  documentElement: new FakeElement('HTML'),
  execCommand() { return false },
}

function heading(text) {
  const el = new FakeElement('H3')
  el.textContent = text
  return el
}

function list(items) {
  const ol = new FakeElement('OL')
  for (const text of items) {
    const li = new FakeElement('LI')
    li.textContent = text
    ol.appendChild(li)
  }
  return ol
}

function mount(...children) {
  const container = new FakeElement('DIV')
  container.className = '_markdown_test_'
  for (const child of children) container.appendChild(child)
  containers.length = 0
  containers.push(container)
  scanAndEnhanceDecisions()
  return container
}

function chipBoxes(container) {
  return container.children.filter((child) => child.className === 'agy-decision-container')
}

test('explanatory lead-in with a list does not mount decision chips', () => {
  const container = mount(heading('这个问题分为两类：'), list(['第一类：只读', '第二类：可写']))
  assert.equal(EXPLANATORY_LEAD_IN_RE.test('这个问题分为两类：'), true)
  assert.equal(chipBoxes(container).length, 0)
})

test('list followed by <hr> is not the final decision block', () => {
  const first = list(['解释项 A', '解释项 B'])
  const hr = new FakeElement('HR')
  const after = list(['后续章节 A', '后续章节 B'])
  const container = mount(heading('请选择：'), first, hr, after)
  assert.equal(hasSubsequentSection(first), true)
  assert.equal(chipBoxes(container).length, 0)
})

test('list followed by another list is not the final decision block', () => {
  const first = list(['解释项 A'])
  const second = list(['后续项 B'])
  const container = mount(heading('请选择：'), first, second)
  assert.equal(hasSubsequentSection(first), true)
  assert.equal(chipBoxes(container).length, 0)
})

test('bare English decision inside a narrative heading does not mount chips', () => {
  const container = mount(heading('How we make a decision'), list(['A', 'B']))
  assert.equal(isDecisionPromptPara('How we make a decision'), false)
  assert.equal(chipBoxes(container).length, 0)
})

test('a later decision paragraph stops the scan before its list', () => {
  const firstHeading = heading('请您拍板：')
  const prose = new FakeElement('P')
  prose.textContent = '下面先说明背景。'
  const promptPara = new FakeElement('P')
  promptPara.textContent = '请选择：'
  const trailingList = list(['A', 'B'])
  const container = mount(firstHeading, prose, promptPara, trailingList)
  assert.equal(isInterveningPromptPara(promptPara), true)
  assert.equal(chipBoxes(container).length, 0)
})

test('normal Chinese decision heading still mounts chips and click inserts text', () => {
  const container = mount(heading('💬 请您拍板：'), list(['1、采用方案 A', '2、采用方案 B']))
  const boxes = chipBoxes(container)
  assert.equal(boxes.length, 1)
  const chips = boxes[0].children.find((child) => child.className === 'agy-decision-chips').children
  assert.equal(chips.length, 2)
  chips[0].onclick({ stopPropagation() {} })
  assert.match(composer.value, /^我选择 1、 采用方案 A/)
})

test('decision prompt shapes are bounded to real prompt wording', () => {
  assert.equal(isDecisionPromptPara('Decision needed'), true)
  assert.equal(isDecisionPromptPara('Choose from the following'), true)
  assert.equal(isDecisionPromptPara('Next steps:'), true)
  assert.equal(isDecisionPromptPara('the decision process'), false)
  assert.equal(isDecisionPromptPara('we choose based on cost'), false)
  assert.equal(isDecisionPromptPara('修复方案包括以下几类：'), false)
})
