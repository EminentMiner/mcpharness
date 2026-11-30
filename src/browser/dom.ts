/**
 * DOM automation scripts for snapshotting, target resolution, and form interaction in browser pages.
 */

export interface DomElementRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface DomElementRef {
  readonly ref: string
  readonly tag: string
  readonly role: string
  readonly name: string
  readonly type?: string
  readonly value?: string
  readonly disabled?: boolean
  readonly checked?: boolean
  readonly visible?: boolean
  readonly rect: DomElementRect
}

export interface DomSnapshotResult {
  readonly url: string
  readonly title: string
  readonly elements: readonly DomElementRef[]
  readonly hiddenCount?: number
  readonly viewport?: {
    readonly width: number
    readonly height: number
    readonly dpr: number
    readonly scrollX: number
    readonly scrollY: number
  }
  readonly text: string
}

/**
 * Build self-contained JS IIFE for Runtime.evaluate in an isolated world to snapshot interactive DOM elements.
 */
export function buildSnapshotScript(maxChars = 10000): string {
  return `(() => {
    const old = document.querySelectorAll('[data-mcph-ref]');
    old.forEach(el => el.removeAttribute('data-mcph-ref'));

    const candidates = document.querySelectorAll('a, button, input, select, textarea, [role="button"], [role="link"], [tabindex], canvas');
    const elements = [];
    let count = 1;
    let hiddenCount = 0;

    for (const el of candidates) {
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      const isVisible = style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      if (!isVisible) {
        hiddenCount++;
        continue;
      }

      const ref = 'e' + count++;
      el.setAttribute('data-mcph-ref', ref);

      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'input' || tag === 'textarea' ? 'textbox' : tag === 'select' ? 'combobox' : tag === 'canvas' ? 'canvas' : 'generic');

      let name = '';
      const ariaLabel = el.getAttribute('aria-label');
      if (ariaLabel) {
        name = ariaLabel;
      } else {
        const ariaLabelledBy = el.getAttribute('aria-labelledby');
        if (ariaLabelledBy) {
          const refEl = document.getElementById(ariaLabelledBy);
          if (refEl) name = refEl.innerText || refEl.textContent || '';
        }
      }
      if (!name) {
        if ('labels' in el && el.labels && el.labels.length > 0) {
          name = Array.from(el.labels).map(l => l.innerText || l.textContent || '').join(' ');
        } else {
          const closestLabel = el.closest('label');
          if (closestLabel) name = closestLabel.innerText || closestLabel.textContent || '';
        }
      }
      if (!name) {
        name = el.innerText || el.textContent || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || '';
      }
      if (!name && 'value' in el && typeof el.value === 'string' && el.type !== 'password' && el.type !== 'hidden') {
        name = el.value;
      }
      name = name.trim().replace(/\\s+/g, ' ').slice(0, 100);

      const type = el.getAttribute('type') || undefined;
      const isPassword = type && type.toLowerCase() === 'password';
      const rawVal = ('value' in el && typeof el.value === 'string') ? el.value : el.getAttribute('value') || undefined;
      const value = isPassword && rawVal ? '[REDACTED]' : rawVal;
      const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
      const checked = (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) ? Boolean(el.checked) : undefined;

      elements.push({
        ref,
        tag,
        role,
        name,
        type,
        value,
        disabled: disabled ? true : undefined,
        checked,
        visible: true,
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height)
        }
      });
    }

    const text = (document.body?.innerText || '').trim().slice(0, ${maxChars});
    return {
      url: window.location.href,
      title: document.title,
      elements,
      hiddenCount,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        dpr: window.devicePixelRatio,
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY)
      },
      text
    };
  })()`
}

/**
 * Build JS IIFE to resolve a target element by data-mcph-ref or CSS selector, scroll it into view, and return its center coordinates.
 */
export function buildResolveTargetScript(target: {
  readonly ref?: string
  readonly selector?: string
}): string {
  const refJson = JSON.stringify(target.ref || '')
  const selJson = JSON.stringify(target.selector || '')
  return `(() => {
    let el = null;
    const ref = ${refJson};
    const sel = ${selJson};
    if (ref) {
      el = document.querySelector('[data-mcph-ref="' + ref + '"]');
    } else if (sel) {
      el = document.querySelector(sel);
    }
    if (!el) {
      return { found: false, x: 0, y: 0, tag: '', disabled: false, visible: false };
    }
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    const visible = style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
    return {
      found: true,
      x: Math.round(x),
      y: Math.round(y),
      tag: el.tagName.toLowerCase(),
      disabled,
      visible
    };
  })()`
}

/**
 * Build JS IIFE to select an option in a <select> element by value or text.
 */
export function buildSelectOptionScript(
  target: { readonly ref?: string; readonly selector?: string },
  value: string,
): string {
  const refJson = JSON.stringify(target.ref || '')
  const selJson = JSON.stringify(target.selector || '')
  const valJson = JSON.stringify(value)
  return `(() => {
    let el = null;
    const ref = ${refJson};
    const sel = ${selJson};
    if (ref) {
      el = document.querySelector('[data-mcph-ref="' + ref + '"]');
    } else if (sel) {
      el = document.querySelector(sel);
    }
    if (!el || el.tagName.toLowerCase() !== 'select') {
      return { found: false, error: 'Select element not found' };
    }
    const opts = Array.from(el.options);
    const targetVal = ${valJson};
    let matched = null;
    for (const opt of opts) {
      if (opt.value === targetVal || opt.text.trim() === targetVal.trim()) {
        matched = opt;
        break;
      }
    }
    if (!matched) {
      return { found: true, error: 'Option not found: ' + targetVal };
    }
    el.value = matched.value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      found: true,
      selectedValue: matched.value
    };
  })()`
}

/**
 * Build JS IIFE returning an element's bounding box in page (document) CSS pixels, for clipped screenshots.
 */
export function buildElementRectScript(target: {
  readonly ref?: string
  readonly selector?: string
}): string {
  const refJson = JSON.stringify(target.ref || '')
  const selJson = JSON.stringify(target.selector || '')
  return `(() => {
    const ref = ${refJson};
    const sel = ${selJson};
    const el = ref ? document.querySelector('[data-mcph-ref="' + ref + '"]') : sel ? document.querySelector(sel) : null;
    if (!el) return { found: false };
    const r = el.getBoundingClientRect();
    return { found: true, x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height };
  })()`
}
