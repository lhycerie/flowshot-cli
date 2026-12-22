import { parseHexColor } from './frame.js';
import { FlowshotError } from './errors.js';

export const DEFAULT_BLUR_RADIUS = 8;
export const DEFAULT_HIGHLIGHT_COLOR = '#3F55CE';
export const DEFAULT_HIGHLIGHT_PADDING = 6;
export const DEFAULT_HIGHLIGHT_DIM = 0.35;

export function validateSelectorArray(value, label) {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((sel) => typeof sel === 'string' && sel.trim().length > 0)
  ) {
    throw new FlowshotError(`${label} must be a non-empty array of CSS selector strings.`);
  }
  return value.map((s) => s.trim());
}

export function parseBlurRadius(value, label = 'blurRadius') {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1 || value > 64) {
    throw new FlowshotError(`${label} must be a number between 1 and 64.`);
  }
  return value;
}

// normalize highlight from string | string[] | { selector?, selectors?, color?, padding?, dim? }
export function normalizeHighlightConfig(raw, label = 'highlight') {
  if (typeof raw === 'string') {
    if (raw.trim().length === 0) {
      throw new FlowshotError(`${label} selector cannot be empty.`);
    }
    return {
      selectors: [raw.trim()],
      color: DEFAULT_HIGHLIGHT_COLOR,
      padding: DEFAULT_HIGHLIGHT_PADDING,
      dim: DEFAULT_HIGHLIGHT_DIM,
    };
  }

  if (Array.isArray(raw)) {
    return {
      selectors: validateSelectorArray(raw, label),
      color: DEFAULT_HIGHLIGHT_COLOR,
      padding: DEFAULT_HIGHLIGHT_PADDING,
      dim: DEFAULT_HIGHLIGHT_DIM,
    };
  }

  if (raw && typeof raw === 'object') {
    let selectors = [];
    if (raw.selector !== undefined) {
      if (typeof raw.selector !== 'string' || raw.selector.trim().length === 0) {
        throw new FlowshotError(`${label}.selector must be a non-empty string.`);
      }
      selectors.push(raw.selector.trim());
    }
    if (raw.selectors !== undefined) {
      selectors.push(...validateSelectorArray(raw.selectors, `${label}.selectors`));
    }
    if (selectors.length === 0) {
      throw new FlowshotError(`${label} object requires "selector" or "selectors".`);
    }

    const color = raw.color !== undefined ? parseHexColor(raw.color) : DEFAULT_HIGHLIGHT_COLOR;
    const padding = raw.padding !== undefined ? raw.padding : DEFAULT_HIGHLIGHT_PADDING;
    if (typeof padding !== 'number' || !Number.isFinite(padding) || padding < 0 || padding > 64) {
      throw new FlowshotError(`${label}.padding must be a number between 0 and 64.`);
    }

    const dim = raw.dim !== undefined ? raw.dim : DEFAULT_HIGHLIGHT_DIM;
    if (typeof dim !== 'number' || !Number.isFinite(dim) || dim < 0 || dim > 0.9) {
      throw new FlowshotError(`${label}.dim must be a number between 0 and 0.9.`);
    }

    return { selectors, color, padding, dim };
  }

  throw new FlowshotError(
    `Invalid ${label}: expected a selector string, array of selectors, or { selector, color, padding, dim } object.`
  );
}

// apply temporary hide, blur, highlight, and reduced-motion freeze styles on the page, returning an async cleanup fn
export async function applyPageAnnotations(
  page,
  {
    hide = [],
    blur = [],
    blurRadius = DEFAULT_BLUR_RADIUS,
    highlight = null,
    freezeMotion = false,
  } = {}
) {
  const hasHide = Array.isArray(hide) && hide.length > 0;
  const hasBlur = Array.isArray(blur) && blur.length > 0;
  const hasHighlight = Boolean(highlight && highlight.selectors && highlight.selectors.length > 0);

  if (!hasHide && !hasBlur && !hasHighlight && !freezeMotion) {
    return async () => {};
  }

  await page.evaluate(
    ({ hideSels, blurSels, radius, highlightCfg, freeze }) => {
      // clean any stale artifacts first
      document.getElementById('__flowshot_ann_style__')?.remove();
      document.getElementById('__flowshot_ann_overlay__')?.remove();

      const styleEl = document.createElement('style');
      styleEl.id = '__flowshot_ann_style__';
      let css = `
        [data-flowshot-hidden="1"] {
          display: none !important;
          visibility: hidden !important;
        }
        [data-flowshot-blurred="1"] {
          filter: blur(${Number(radius)}px) !important;
          -webkit-filter: blur(${Number(radius)}px) !important;
          user-select: none !important;
        }
        * {
          caret-color: transparent !important;
        }
      `;
      if (freeze) {
        css += `
          *, *::before, *::after {
            animation-play-state: paused !important;
            transition-duration: 0s !important;
            transition-delay: 0s !important;
            scroll-behavior: auto !important;
          }
        `;
      }
      styleEl.textContent = css;
      (document.head || document.documentElement).appendChild(styleEl);

      for (const sel of hideSels) {
        for (const el of document.querySelectorAll(sel)) {
          el.setAttribute('data-flowshot-hidden', '1');
        }
      }

      for (const sel of blurSels) {
        for (const el of document.querySelectorAll(sel)) {
          el.setAttribute('data-flowshot-blurred', '1');
        }
      }

      if (highlightCfg && Array.isArray(highlightCfg.selectors)) {
        const rects = [];
        const pad = Number(highlightCfg.padding) || 0;
        const scrollX = window.scrollX || window.pageXOffset || 0;
        const scrollY = window.scrollY || window.pageYOffset || 0;

        for (const sel of highlightCfg.selectors) {
          for (const el of document.querySelectorAll(sel)) {
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
              rects.push({
                x: Math.max(0, r.left + scrollX - pad),
                y: Math.max(0, r.top + scrollY - pad),
                width: r.width + pad * 2,
                height: r.height + pad * 2,
              });
            }
          }
        }

        if (rects.length > 0) {
          const docWidth = Math.max(
            document.documentElement.scrollWidth,
            document.body ? document.body.scrollWidth : 0,
            window.innerWidth
          );
          const docHeight = Math.max(
            document.documentElement.scrollHeight,
            document.body ? document.body.scrollHeight : 0,
            window.innerHeight
          );

          const overlay = document.createElement('div');
          overlay.id = '__flowshot_ann_overlay__';
          overlay.style.cssText = [
            'position:absolute',
            'top:0',
            'left:0',
            `width:${docWidth}px`,
            `height:${docHeight}px`,
            'pointer-events:none',
            'z-index:2147483646',
            'overflow:hidden',
          ].join(';');

          if (highlightCfg.dim > 0) {
            const svgNs = 'http://www.w3.org/2000/svg';
            const svg = document.createElementNS(svgNs, 'svg');
            svg.setAttribute('width', String(docWidth));
            svg.setAttribute('height', String(docHeight));
            svg.style.cssText = 'position:absolute;top:0;left:0;display:block;';

            const defs = document.createElementNS(svgNs, 'defs');
            const mask = document.createElementNS(svgNs, 'mask');
            mask.setAttribute('id', '__flowshot_spotlight_mask__');

            const bgRect = document.createElementNS(svgNs, 'rect');
            bgRect.setAttribute('x', '0');
            bgRect.setAttribute('y', '0');
            bgRect.setAttribute('width', String(docWidth));
            bgRect.setAttribute('height', String(docHeight));
            bgRect.setAttribute('fill', 'white');
            mask.appendChild(bgRect);

            for (const box of rects) {
              const hole = document.createElementNS(svgNs, 'rect');
              hole.setAttribute('x', String(box.x));
              hole.setAttribute('y', String(box.y));
              hole.setAttribute('width', String(box.width));
              hole.setAttribute('height', String(box.height));
              hole.setAttribute('rx', '8');
              hole.setAttribute('ry', '8');
              hole.setAttribute('fill', 'black');
              mask.appendChild(hole);
            }

            defs.appendChild(mask);
            svg.appendChild(defs);

            const backdrop = document.createElementNS(svgNs, 'rect');
            backdrop.setAttribute('x', '0');
            backdrop.setAttribute('y', '0');
            backdrop.setAttribute('width', String(docWidth));
            backdrop.setAttribute('height', String(docHeight));
            backdrop.setAttribute('fill', `rgba(0, 0, 0, ${Number(highlightCfg.dim)})`);
            backdrop.setAttribute('mask', 'url(#__flowshot_spotlight_mask__)');
            svg.appendChild(backdrop);

            overlay.appendChild(svg);
          }

          for (const box of rects) {
            const ring = document.createElement('div');
            ring.style.cssText = [
              'position:absolute',
              `left:${box.x}px`,
              `top:${box.y}px`,
              `width:${box.width}px`,
              `height:${box.height}px`,
              'border-radius:8px',
              `border:2.5px solid ${highlightCfg.color}`,
              `box-shadow:0 0 0 4px ${highlightCfg.color}33`,
              'box-sizing:border-box',
            ].join(';');
            overlay.appendChild(ring);
          }

          (document.body || document.documentElement).appendChild(overlay);
        }
      }
    },
    {
      hideSels: hasHide ? hide : [],
      blurSels: hasBlur ? blur : [],
      radius: blurRadius,
      highlightCfg: hasHighlight ? highlight : null,
      freeze: Boolean(freezeMotion),
    }
  );

  return async () => {
    try {
      await page.evaluate(() => {
        document.getElementById('__flowshot_ann_style__')?.remove();
        document.getElementById('__flowshot_ann_overlay__')?.remove();
        for (const el of document.querySelectorAll('[data-flowshot-hidden]')) {
          el.removeAttribute('data-flowshot-hidden');
        }
        for (const el of document.querySelectorAll('[data-flowshot-blurred]')) {
          el.removeAttribute('data-flowshot-blurred');
        }
      });
    } catch {
      // ignore cleanup errors if page already navigated or closed
    }
  };
}
