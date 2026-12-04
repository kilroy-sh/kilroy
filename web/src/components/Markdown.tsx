import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MathJaxBaseContext } from 'better-react-mathjax';
import { Marked, type RendererExtensionFunction, type TokenizerExtensionFunction } from 'marked';
import type { HighlighterCore } from 'shiki/core';
import { getHighlighter, resolveLang } from '../lib/shiki/highlighter';
import { parseObjectUrl } from '../lib/objectUrl';
import { AttachmentChip } from './AttachmentChip';
import { MarkdownImage } from './MarkdownImage';
import { MarkdownObjectEmbed } from './MarkdownObjectEmbed';

type MathToken = {
  type: 'mathInline' | 'mathBlock';
  raw: string;
  body: string;
};

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function isEscaped(value: string, index: number) {
  let backslashes = 0;
  for (let cursor = index - 1; cursor >= 0 && value[cursor] === '\\'; cursor -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function readDollarMathInline(src: string) {
  if (!src.startsWith('$') || src.startsWith('$$')) return null;

  for (let index = 1; index < src.length; index += 1) {
    if (src[index] === '\n') return null;
    if (src[index] !== '$' || isEscaped(src, index)) continue;

    const inner = src.slice(1, index);
    if (!inner.trim() || /^\s|\s$/.test(inner)) return null;

    return {
      raw: src.slice(0, index + 1),
      body: inner,
    };
  }

  return null;
}

function readParenMathInline(src: string) {
  if (!src.startsWith('\\(')) return null;

  for (let index = 2; index < src.length - 1; index += 1) {
    if (src[index] === '\n') return null;
    if (src[index] !== '\\' || src[index + 1] !== ')' || isEscaped(src, index)) continue;

    const inner = src.slice(2, index);
    if (!inner.trim()) return null;

    return {
      raw: src.slice(0, index + 2),
      body: inner,
    };
  }

  return null;
}

function readMathBlock(src: string, open: string, close: string) {
  if (!src.startsWith(open)) return null;

  for (let index = open.length; index < src.length; index += 1) {
    if (!src.startsWith(close, index) || isEscaped(src, index)) continue;

    let tail = index + close.length;
    while (tail < src.length && (src[tail] === ' ' || src[tail] === '\t')) {
      tail += 1;
    }

    if (tail < src.length && src[tail] !== '\n' && src[tail] !== '\r') {
      continue;
    }

    if (src[tail] === '\r') tail += 1;
    if (src[tail] === '\n') tail += 1;

    return {
      raw: src.slice(0, tail),
      body: src.slice(open.length, index),
    };
  }

  return null;
}

const renderMath: RendererExtensionFunction = (token) => {
  const mathToken = token as MathToken;
  if (mathToken.type === 'mathBlock') {
    return `<div class="math-block">${escapeHtml(`\\[${mathToken.body}\\]`)}</div>`;
  }

  return `<span class="math-inline">${escapeHtml(`\\(${mathToken.body}\\)`)}</span>`;
};

const mathInlineTokenizer: TokenizerExtensionFunction = function (src) {
  const token = readDollarMathInline(src) ?? readParenMathInline(src);
  if (!token) return;

  return {
    type: 'mathInline',
    raw: token.raw,
    body: token.body,
  };
};

const mathBlockTokenizer: TokenizerExtensionFunction = function (src) {
  const token = readMathBlock(src, '$$', '$$') ?? readMathBlock(src, '\\[', '\\]');
  if (!token) return;

  return {
    type: 'mathBlock',
    raw: token.raw,
    body: token.body,
  };
};

function buildMarked(highlighter: HighlighterCore | null) {
  const instance = new Marked({
    breaks: true,
    gfm: true,
    extensions: [
      {
        name: 'mathBlock',
        level: 'block',
        tokenizer: mathBlockTokenizer,
        renderer: renderMath,
      },
      {
        name: 'mathInline',
        level: 'inline',
        tokenizer: mathInlineTokenizer,
        renderer: renderMath,
      },
    ],
  });

  instance.use({
    renderer: {
      // Detect Kilroy object URLs at parse time and emit a placeholder span.
      // The placeholder is part of the rendered HTML (so it survives across
      // effect re-runs and StrictMode double-invokes), and a separate effect
      // mounts an <AttachmentChip> React tree into each placeholder.
      link({ href, text }) {
        const parsed = parseObjectUrl(href);
        if (!parsed) return false;
        return (
          `<span class="kilroy-attachment-placeholder"` +
          ` data-href="${escapeHtml(href)}"` +
          ` data-account="${escapeHtml(parsed.accountSlug)}"` +
          ` data-project="${escapeHtml(parsed.projectSlug)}"` +
          ` data-id="${escapeHtml(parsed.objectId)}"` +
          ` data-label="${escapeHtml(text)}"></span>`
        );
      },
      image({ href, title, text }) {
        const parsed = parseObjectUrl(href);
        if (parsed) {
          // Image-syntax pointing at a Kilroy object: dispatch by mime at
          // mount time. HTML → sandboxed widget, image/* → inline <img>,
          // anything else → fall back to a chip.
          return (
            `<span class="kilroy-object-embed-placeholder"` +
            ` data-href="${escapeHtml(href)}"` +
            ` data-account="${escapeHtml(parsed.accountSlug)}"` +
            ` data-project="${escapeHtml(parsed.projectSlug)}"` +
            ` data-id="${escapeHtml(parsed.objectId)}"` +
            ` data-alt="${escapeHtml(text)}"` +
            ` data-title="${escapeHtml(title ?? '')}"></span>`
          );
        }
        return (
          `<span class="kilroy-image-placeholder"` +
          ` data-src="${escapeHtml(href)}"` +
          ` data-alt="${escapeHtml(text)}"` +
          ` data-title="${escapeHtml(title ?? '')}"></span>`
        );
      },
    },
  });

  if (highlighter) {
    instance.use({
      renderer: {
        code({ text, lang }) {
          const resolved = resolveLang(lang, highlighter);
          if (resolved) {
            try {
              return highlighter.codeToHtml(text, {
                lang: resolved,
                themes: { light: 'vitesse-light', dark: 'vitesse-dark' },
                defaultColor: false,
              });
            } catch (error) {
              console.warn('Shiki highlight failed', error);
            }
          }
          return `<pre><code>${escapeHtml(text)}</code></pre>`;
        },
      },
    });
  }

  // Registered last so it runs before the Shiki renderer. The source stays
  // visible as a code block until (or if) the diagram renders.
  instance.use({
    renderer: {
      code({ text, lang }) {
        if (lang?.trim().split(/\s/)[0].toLowerCase() !== 'mermaid') return false;
        return `<div class="kilroy-mermaid"><pre><code>${escapeHtml(text)}</code></pre></div>`;
      },
    },
  });

  return instance;
}

let mermaidSeq = 0;

// Categorical series colors for pie and xychart, checked for colorblind
// separation against --bg in each theme. Slot 1 is the Kilroy accent.
const CHART_COLORS = {
  light: ['#C8642A', '#257de0', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'],
  dark: ['#C8642A', '#338ced', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'],
};

// Mermaid is large, so it loads only when a post contains a diagram.
async function renderMermaid(container: HTMLElement, isStale: () => boolean) {
  const els = container.querySelectorAll<HTMLElement>('.kilroy-mermaid');
  if (!els.length) return;
  const { default: mermaid } = await import('mermaid');
  const css = getComputedStyle(document.documentElement);
  const cssVar = (name: string) => css.getPropertyValue(name).trim();
  const dark = document.documentElement.dataset.theme === 'dark';
  const series = dark ? CHART_COLORS.dark : CHART_COLORS.light;
  mermaid.initialize({
    startOnLoad: false,
    // strict sanitizes labels with DOMPurify, so render() output is safe for innerHTML.
    securityLevel: 'strict',
    // Gantt draws at 1200px and scales down, shrinking its text; match the column.
    gantt: { useWidth: container.clientWidth, axisFormat: '%b %d' },
    theme: 'base',
    themeVariables: {
      darkMode: dark,
      ...Object.fromEntries(series.map((color, i) => [`pie${i + 1}`, color])),
      // Section colors for timeline and mindmap; the dark label clears 3.6:1 on every slot.
      ...Object.fromEntries(series.flatMap((color, i) => [[`cScale${i}`, color], [`cScaleLabel${i}`, '#1C1917']])),
      pieOpacity: '1',
      pieStrokeColor: cssVar('--bg'),
      pieOuterStrokeColor: cssVar('--bg'),
      xyChart: { plotColorPalette: series.join(',') },
      background: cssVar('--bg'),
      primaryColor: cssVar('--bg-surface'),
      primaryTextColor: cssVar('--text'),
      primaryBorderColor: cssVar('--text-muted'),
      lineColor: cssVar('--text-muted'),
      edgeLabelBackground: cssVar('--bg'),
      secondaryColor: cssVar('--bg-inset'),
      tertiaryColor: cssVar('--bg-hover'),
      fontFamily: cssVar('--font-sans'),
    },
  });
  for (const el of els) {
    // Keep the source: a theme change re-renders over the previous SVG.
    const source = (el.dataset.source ??= el.textContent ?? '');
    try {
      if (!(await mermaid.parse(source, { suppressErrors: true }))) continue;
      const { svg } = await mermaid.render(`kilroy-mermaid-${++mermaidSeq}`, source);
      if (isStale()) return;
      el.innerHTML = svg;
    } catch (error) {
      console.warn('Mermaid render failed', error);
    }
  }
}

const fallbackMarkdown = buildMarked(null);
let cachedHighlighter: HighlighterCore | null = null;
let cachedMarkdown: Marked | null = null;

function getMarkdown(highlighter: HighlighterCore | null): Marked {
  if (!highlighter) return fallbackMarkdown;
  if (!cachedMarkdown || cachedHighlighter !== highlighter) {
    cachedHighlighter = highlighter;
    cachedMarkdown = buildMarked(highlighter);
  }
  return cachedMarkdown;
}

export function Markdown({ content, className }: { content: string; className?: string }) {
  const mathJax = useContext(MathJaxBaseContext);
  const containerRef = useRef<HTMLDivElement>(null);
  const [highlighter, setHighlighter] = useState<HighlighterCore | null>(cachedHighlighter);

  useEffect(() => {
    if (cachedHighlighter) return;
    let cancelled = false;
    getHighlighter().then((instance) => {
      if (cancelled) return;
      cachedHighlighter = instance;
      setHighlighter(instance);
    }).catch((error) => {
      console.error('Failed to load Shiki highlighter', error);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const html = useMemo(
    () => getMarkdown(highlighter).parse(content || '') as string,
    [content, highlighter],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !mathJax) return;

    let cancelled = false;

    mathJax.promise
      .then(async (instance) => {
        if (cancelled || !container) return;

        if (mathJax.version === 2) {
          instance.Hub.Queue(['Typeset', instance.Hub, container]);
          return;
        }

        await instance.startup.promise;
        if (cancelled || !container) return;
        instance.typesetClear([container]);
        await instance.typesetPromise([container]);
      })
      .catch((error) => {
        console.error('MathJax typesetting failed', error);
      });

    return () => {
      cancelled = true;
    };
  }, [html, mathJax]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // Placeholders are written by the marked link renderer (see buildMarked);
    // they're part of the dangerouslySetInnerHTML payload, so they survive
    // across renders (the inner HTML wrapper is memoized — see below).
    const attachmentEls = Array.from(
      container.querySelectorAll<HTMLSpanElement>('.kilroy-attachment-placeholder'),
    );
    const imageEls = Array.from(
      container.querySelectorAll<HTMLSpanElement>('.kilroy-image-placeholder'),
    );
    const objectEmbedEls = Array.from(
      container.querySelectorAll<HTMLSpanElement>('.kilroy-object-embed-placeholder'),
    );
    const roots: Root[] = [];

    for (const el of attachmentEls) {
      const root = createRoot(el);
      root.render(
        <AttachmentChip
          accountSlug={el.dataset.account ?? ''}
          projectSlug={el.dataset.project ?? ''}
          objectId={el.dataset.id ?? ''}
          href={el.dataset.href ?? ''}
          label={el.dataset.label ?? null}
        />,
      );
      roots.push(root);
    }

    for (const el of imageEls) {
      const root = createRoot(el);
      root.render(
        <MarkdownImage
          src={el.dataset.src ?? ''}
          alt={el.dataset.alt ?? ''}
          title={el.dataset.title ? el.dataset.title : null}
        />,
      );
      roots.push(root);
    }

    for (const el of objectEmbedEls) {
      const root = createRoot(el);
      root.render(
        <MarkdownObjectEmbed
          accountSlug={el.dataset.account ?? ''}
          projectSlug={el.dataset.project ?? ''}
          objectId={el.dataset.id ?? ''}
          href={el.dataset.href ?? ''}
          alt={el.dataset.alt ?? ''}
          title={el.dataset.title ? el.dataset.title : null}
        />,
      );
      roots.push(root);
    }

    return () => {
      for (const root of roots) root.unmount();
    };
  }, [html]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container?.querySelector('.kilroy-mermaid')) return;

    let generation = 0;
    let cancelled = false;
    const run = () => {
      const current = ++generation;
      renderMermaid(container, () => cancelled || current !== generation).catch((error) => {
        console.error('Failed to load Mermaid', error);
      });
    };
    run();
    // Diagram colors come from the theme tokens, so redraw on theme toggle.
    const observer = new MutationObserver(run);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [html]);

  // Memoize the wrapper object — React diffs dangerouslySetInnerHTML by
  // reference equality on the wrapper, not on the inner string. A fresh
  // `{__html: html}` literal each render makes React re-set innerHTML on
  // every render, which would wipe any React roots we mount into children
  // (e.g. AttachmentChip).
  const innerHTML = useMemo(() => ({ __html: html }), [html]);
  return <div ref={containerRef} className={className} dangerouslySetInnerHTML={innerHTML} />;
}
