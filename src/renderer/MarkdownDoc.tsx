/**
 * Markdown renderer shared by the timeline and the plugin detail pages.
 *
 * Third-party plugin READMEs lean on raw HTML (`<div align="center">`, badge
 * `<a><img></a>` rows, `<details>/<summary>` blocks). react-markdown drops raw
 * HTML by default, so those documents rendered as literal angle-bracket soup.
 *
 * `rehype-raw` reparses the HTML into the tree; `rehype-sanitize` then strips
 * anything executable. Plugin docs are untrusted input, so nothing here may
 * run scripts, inline styles or event handlers — `hast-util-sanitize`'s default
 * schema (GitHub's) already drops those and `javascript:` URLs. The overrides
 * below only widen what a documentation README legitimately needs.
 */
import { createContext, useContext, useMemo } from 'react'
import Markdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import { classifyLink } from '../shared/fileLinks.ts'
import { CMD, invoke } from './store.ts'

const defaultAttributes = defaultSchema.attributes ?? {}

const schema = {
  ...defaultSchema,
  protocols: {
    ...defaultSchema.protocols,
    // Badges and inlined assets arrive as data URLs; links stay web-only.
    src: [...(defaultSchema.protocols?.src ?? []), 'data'],
  },
  attributes: {
    ...defaultAttributes,
    // README centering and badge sizing are layout, not behaviour.
    div: [...(defaultAttributes.div ?? []), 'align'],
    p: [...(defaultAttributes.p ?? []), 'align'],
    img: [...(defaultAttributes.img ?? []), 'width', 'height', 'alt'],
    details: [...(defaultAttributes.details ?? []), 'open'],
  },
}

/**
 * A link inside the app must not unload the renderer: route it through the
 * window's link handler (embedded pane or OS browser, per user preference).
 *
 * `preventDefault` comes first on purpose. An anchor whose href the sanitizer
 * emptied still navigates to the current document, which reloads the whole
 * app — the symptom the user reports as "clicking the file just scrolled the
 * chat to the end".
 */
function ExternalLink({
  href,
  children,
  ...rest
}: React.AnchorHTMLAttributes<HTMLAnchorElement>): React.JSX.Element {
  const target = useLinkTarget()
  return (
    <a
      {...rest}
      href={href}
      onClick={(event) => {
        event.preventDefault()
        if (!href) return
        const resolved = classifyLink(href, target.cwd)
        if (!resolved) return
        if (resolved.kind === 'file' && target.onOpenFile) {
          target.onOpenFile(resolved.path)
          return
        }
        void invoke(CMD.openExternal, resolved.kind === 'file' ? resolved.path : resolved.href)
      }}
    >
      {children}
    </a>
  )
}

interface LinkTargets {
  /** Absolute path a relative artifact name resolves against. */
  cwd: string | null
  /** Open a local file in the file pane; absent where no pane exists. */
  onOpenFile: ((path: string) => void) | null
}

const LinkContext = createContext<LinkTargets>({ cwd: null, onOpenFile: null })

function useLinkTarget(): LinkTargets {
  return useContext(LinkContext)
}

/**
 * Keep `file:` and `oh-file:` links that react-markdown's default sanitizer
 * empties (it only allows `https?|ircs?|mailto|xmpp`). Without this the
 * agent's artifact links arrive with an empty href and cannot be routed.
 */
function urlTransform(value: string): string {
  if (/^(?:file|oh-file):/i.test(value.trim())) return value
  return defaultUrlTransform(value)
}

/**
 * Only inlined (`data:`) images are rendered. A remote `src` would make the
 * renderer fetch a third-party URL, which CSP already blocks — and a document
 * (or a model reply) must not be able to beacon data through an image request.
 * Rendering nothing beats a broken-image icon.
 */
function InlineImage({ src, alt }: React.ImgHTMLAttributes<HTMLImageElement>): React.JSX.Element | null {
  if (typeof src !== 'string' || !src.startsWith('data:')) return null
  return <img src={src} alt={alt ?? ''} loading="lazy" />
}

export function MarkdownDoc({
  children,
  rawHtml = false,
  cwd = null,
  onOpenFile = null,
  renderImage = null,
}: {
  children: string
  /** Plugin READMEs are HTML-heavy documents; chat text keeps Markdown-only so
   *  a model writing markup is still shown as source, not rendered. */
  rawHtml?: boolean
  /** Base a relative artifact name (`简报.md`) resolves against. */
  cwd?: string | null
  /** Open a local file link in the file pane instead of the browser. */
  onOpenFile?: ((path: string) => void) | null
  /** Override image rendering (OhChat proxies signed OSS URLs through main). */
  renderImage?: ((props: React.ImgHTMLAttributes<HTMLImageElement>) => React.JSX.Element | null) | null
}): React.JSX.Element {
  const links = useMemo<LinkTargets>(() => ({ cwd, onOpenFile }), [cwd, onOpenFile])
  return (
    <LinkContext.Provider value={links}>
      <Markdown
        remarkPlugins={[remarkGfm]}
        // Raw HTML first, sanitize second: sanitize must see the real tree.
        rehypePlugins={rawHtml ? [rehypeRaw, [rehypeSanitize, schema]] : []}
        urlTransform={urlTransform}
        components={{ a: ExternalLink, img: renderImage ?? InlineImage }}
      >
        {children}
      </Markdown>
    </LinkContext.Provider>
  )
}