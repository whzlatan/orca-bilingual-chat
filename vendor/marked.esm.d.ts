// Minimal typings for the vendored marked v15.0.12 ESM build (only what the panel uses).
export type MarkedOptions = { async?: false; gfm?: boolean; breaks?: boolean }
export declare const marked: {
  parse(src: string, options?: MarkedOptions): string
}
