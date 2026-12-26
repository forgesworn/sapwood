import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { parse, type AST } from 'svelte/compiler'

/** Classes that give a field a look in their own component. */
const OWN_LOOK = ['app-name-input', 'custom-kind-input']
const NOT_TEXT = ['checkbox', 'radio', 'range', 'file']

function* elements(node: unknown): Generator<AST.RegularElement> {
  if (!node || typeof node !== 'object') return
  if ('type' in node && node.type === 'RegularElement') yield node as AST.RegularElement
  for (const child of Object.values(node)) yield* elements(child)
}

function attribute(element: AST.RegularElement, name: string): string {
  const found = element.attributes.find((a) => a.type === 'Attribute' && a.name === name)
  if (found?.type !== 'Attribute' || !Array.isArray(found.value)) return ''
  return found.value.map((part) => (part.type === 'Text' ? part.data : '')).join('')
}

// A class that no stylesheet knows is no error, and leaves a white box on a dark page.
it('gives every text field a look', () => {
  const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.svelte'))
  const bare = files.flatMap((file) => [...elements(parse(readFileSync(`src/${file}`, 'utf8'), { modern: true }).fragment)]
    .filter((element) => ['input', 'textarea', 'select'].includes(element.name) && !NOT_TEXT.includes(attribute(element, 'type')))
    .map((element) => attribute(element, 'class').split(/\s+/))
    .filter((classes) => !['field-input', ...OWN_LOOK].some((look) => classes.includes(look)))
    .map((classes) => `${file}: "${classes.join(' ')}"`))
  expect(files.length).toBeGreaterThan(20)
  expect(bare).toEqual([])
})
