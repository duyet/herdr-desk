import { describe, expect, test } from 'bun:test'
import { initBlock, patchInit, rexConfigPath } from './rexInstall'

const block = initBlock('/opt/herdr-desk')

describe('patchInit', () => {
  test('an empty init.lua gets the block', () => {
    expect(patchInit('', block)).toBe(`${block}\n`)
  })

  test("the owner's config is kept, and the block is appended once", () => {
    const owner = 'rex.bind("cmd+d", "pane.split")\n'
    const once = patchInit(owner, block)
    expect(once.startsWith(owner)).toBe(true)
    expect(patchInit(once, block)).toBe(once)
  })

  test('a block from another checkout is replaced in place', () => {
    const old = patchInit('a()\n', initBlock('/old/checkout'))
    const moved = patchInit(`${old}b()\n`, block)
    expect(moved).toContain('/opt/herdr-desk/rex/desk.lua')
    expect(moved).not.toContain('/old/checkout')
    expect(moved.indexOf('a()')).toBeLessThan(moved.indexOf('/opt/herdr-desk'))
    expect(moved.endsWith('b()\n')).toBe(true)
  })
})

test('REX_CONFIG wins over the XDG config dir', () => {
  expect(rexConfigPath({ REX_CONFIG: '/tmp/x.lua' })).toBe('/tmp/x.lua')
  expect(rexConfigPath({ XDG_CONFIG_HOME: '/c' })).toBe('/c/rex/init.lua')
})
