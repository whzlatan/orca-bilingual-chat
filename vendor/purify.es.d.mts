// Minimal typings for the vendored DOMPurify v3.2.6 ESM build (only what the panel uses).
export type SanitizeConfig = {
  FORBID_TAGS?: string[]
  FORBID_ATTR?: string[]
  ADD_ATTR?: string[]
  ALLOW_DATA_ATTR?: boolean
}
declare const DOMPurify: {
  sanitize(dirty: string, config?: SanitizeConfig): string
  addHook(entryPoint: 'afterSanitizeAttributes', hook: (node: Element) => void): void
  isSupported: boolean
}
export default DOMPurify
