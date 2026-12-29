// Ambient declaration so CSS side-effect imports type-check.
declare module '*.css' {
  const content: string
  export default content
}

// Vite's asset-suffix imports (used to bundle the pdf.js worker locally so the
// renderer's `script-src 'self'` CSP never has to reach a CDN).
declare module '*?url' {
  const url: string
  export default url
}
