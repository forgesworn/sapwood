// Where this copy of Sapwood is served from. The one on GitHub Pages is being
// retired: browsers keep storage per address, so two addresses split one owner's
// keys, and all of forgesworn.github.io shares one storage.

const OLD_HOST = 'forgesworn.github.io'
export const OLD_ADDRESS = `https://${OLD_HOST}/sapwood/`
export const NEW_ADDRESS = 'https://sapwood.forgesworn.dev'

type At = Pick<Location, 'hostname' | 'origin' | 'pathname'>

/** Whether this is the copy that is being retired. */
export function atOldAddress(at: At = location): boolean {
  return at.hostname === OLD_HOST
}

/** What to put in front of `/#/…` in a link that opens Sapwood on a phone. The
 *  old address hands out the new one, so that no phone starts at the old one. */
export function linkAddress(at: At = location): string {
  return atOldAddress(at) ? NEW_ADDRESS : at.origin + at.pathname.replace(/\/(index\.html)?$/, '')
}
