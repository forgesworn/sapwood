import { describe, expect, it } from 'vitest'
import { atOldAddress, linkAddress } from './address.js'

describe('the address in a link for a phone', () => {
  it.each([
    ['https://sapwood.forgesworn.dev/', 'https://sapwood.forgesworn.dev'],
    ['http://localhost:4173/index.html', 'http://localhost:4173'],
    ['http://bridge.lan:4000/sapwood/', 'http://bridge.lan:4000/sapwood'],
    // Never the address that is being retired.
    ['https://forgesworn.github.io/sapwood/', 'https://sapwood.forgesworn.dev'],
  ])('%s hands out %s', (page, link) => {
    expect(linkAddress(new URL(page))).toBe(link)
  })

  it('knows the old address by its host alone', () => {
    expect(atOldAddress(new URL('https://forgesworn.github.io/sapwood/'))).toBe(true)
    expect(atOldAddress(new URL('https://sapwood.forgesworn.dev/?from=forgesworn.github.io'))).toBe(false)
  })
})
