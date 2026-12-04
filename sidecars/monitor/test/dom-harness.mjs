import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MONITOR_DIR = dirname(__dirname);
const INDEX_HTML_PATH = join(MONITOR_DIR, 'index.html');
const UI_UTILS_JS_PATH = join(MONITOR_DIR, 'ui-utils.js');
const UPDATER_UI_JS_PATH = join(MONITOR_DIR, 'updater-ui.js');
const HEADS_UP_JS_PATH = join(MONITOR_DIR, 'heads-up.js');
const CHANGE_NOTE_JS_PATH = join(MONITOR_DIR, 'change-note.js');
const CHART_GUIDES_JS_PATH = join(MONITOR_DIR, 'chart-guides.js');
const CALM_SUMMARY_JS_PATH = join(MONITOR_DIR, 'calm-summary.js');
const APP_JS_PATH = join(MONITOR_DIR, 'app.js');

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);
const RAW_TEXT_TAGS = new Set(['script', 'style']);

function decodeEntities(str) {
  return String(str).replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|#39|nbsp);/g, (m, ent) => {
    if (ent === 'amp') return '&';
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos' || ent === '#39') return "'";
    if (ent === 'nbsp') return '\u00a0';
    if (ent.startsWith('#x')) return String.fromCodePoint(parseInt(ent.slice(2), 16));
    if (ent.startsWith('#')) return String.fromCodePoint(parseInt(ent.slice(1), 10));
    return m;
  });
}

function escapeAttr(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeText(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function toKebabCase(prop) {
  return String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function toCamelCase(attr) {
  return String(attr).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function normalizeRect(raw) {
  const left = Number(raw?.left ?? raw?.x ?? 0);
  const top = Number(raw?.top ?? raw?.y ?? 0);
  const width = Number(raw?.width ?? (raw?.right != null ? raw.right - left : 0));
  const height = Number(raw?.height ?? (raw?.bottom != null ? raw.bottom - top : 0));
  const right = Number(raw?.right ?? left + width);
  const bottom = Number(raw?.bottom ?? top + height);
  return { x: left, y: top, left, top, right, bottom, width, height };
}

class DomEvent {
  constructor(type, init = {}) {
    this.type = String(type);
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.defaultPrevented = false;
    this.target = null;
    this.currentTarget = null;
    this.eventPhase = 0;
    this._stopPropagation = false;
    this._stopImmediatePropagation = false;
    for (const [k, v] of Object.entries(init)) {
      if (k !== 'type' && k !== 'bubbles' && k !== 'cancelable') {
        this[k] = v;
      }
    }
  }

  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }

  stopPropagation() {
    this._stopPropagation = true;
  }

  stopImmediatePropagation() {
    this._stopPropagation = true;
    this._stopImmediatePropagation = true;
  }
}

class DomEventTarget {
  constructor() {
    this._listeners = new Map();
  }

  addEventListener(type, fn, options = false) {
    if (typeof fn !== 'function') return;
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const once = typeof options === 'object' && Boolean(options?.once);
    let list = this._listeners.get(type);
    if (!list) {
      list = [];
      this._listeners.set(type, list);
    }
    if (!list.some((item) => item.fn === fn && item.capture === capture)) {
      list.push({ fn, capture, once });
    }
  }

  removeEventListener(type, fn, options = false) {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this._listeners.get(type);
    if (!list) return;
    const next = list.filter((item) => !(item.fn === fn && item.capture === capture));
    if (next.length) this._listeners.set(type, next);
    else this._listeners.delete(type);
  }

  _invokeListeners(event, capturePhase, targetPhase = false) {
    const list = this._listeners.get(event.type);
    if (!list || !list.length) return;
    event.currentTarget = this;
    for (const entry of [...list]) {
      if (event._stopImmediatePropagation) break;
      if (!targetPhase && entry.capture !== capturePhase) continue;
      if (entry.once) {
        this.removeEventListener(event.type, entry.fn, entry.capture);
      }
      entry.fn.call(this, event);
    }
  }

  dispatchEvent(eventOrType) {
    const event = typeof eventOrType === 'string' ? new DomEvent(eventOrType) : eventOrType;
    event.target = this;
    const bubbleAncestors = [];
    let cur = this._getEventParent();
    while (cur) {
      bubbleAncestors.push(cur);
      cur = cur._getEventParent();
    }
    const captureAncestors = [...bubbleAncestors].reverse();

    event.eventPhase = 1;
    for (const anc of captureAncestors) {
      if (event._stopPropagation) break;
      anc._invokeListeners(event, true, false);
    }

    if (!event._stopPropagation) {
      event.eventPhase = 2;
      this._invokeListeners(event, false, true);
    }

    if (event.bubbles && !event._stopPropagation) {
      event.eventPhase = 3;
      for (const anc of bubbleAncestors) {
        if (event._stopPropagation) break;
        anc._invokeListeners(event, false, false);
      }
    }
    event.currentTarget = null;
    event.eventPhase = 0;
    return !event.defaultPrevented;
  }

  _getEventParent() {
    return this.parentNode || null;
  }
}

class ClassList {
  constructor(el) {
    this._el = el;
  }

  _tokens() {
    const raw = this._el._attrs.get('class') || '';
    return raw.trim() ? raw.trim().split(/\s+/) : [];
  }

  _save(tokens) {
    const next = tokens.join(' ');
    if (next) this._el._setAttrRaw('class', next);
    else this._el._deleteAttrRaw('class');
  }

  get length() {
    return this._tokens().length;
  }

  item(idx) {
    return this._tokens()[idx] ?? null;
  }

  contains(token) {
    return this._tokens().includes(String(token));
  }

  add(...tokens) {
    const list = this._tokens();
    for (const t of tokens) {
      const s = String(t);
      if (s && !list.includes(s)) list.push(s);
    }
    this._save(list);
  }

  remove(...tokens) {
    const removeSet = new Set(tokens.map(String));
    const list = this._tokens().filter((t) => !removeSet.has(t));
    this._save(list);
  }

  toggle(token, force) {
    const s = String(token);
    const list = this._tokens();
    const has = list.includes(s);
    const shouldAdd = force === undefined ? !has : Boolean(force);
    if (shouldAdd && !has) {
      list.push(s);
      this._save(list);
      return true;
    }
    if (!shouldAdd && has) {
      this._save(list.filter((t) => t !== s));
      return false;
    }
    return has;
  }

  replace(oldToken, newToken) {
    const list = this._tokens();
    const idx = list.indexOf(String(oldToken));
    if (idx === -1) return false;
    list[idx] = String(newToken);
    this._save(list);
    return true;
  }

  [Symbol.iterator]() {
    return this._tokens()[Symbol.iterator]();
  }
}

function createStyleProxy(el) {
  const map = new Map();
  const parseCssText = (text) => {
    map.clear();
    for (const decl of String(text || '').split(';')) {
      const colon = decl.indexOf(':');
      if (colon === -1) continue;
      const prop = decl.slice(0, colon).trim().toLowerCase();
      const val = decl.slice(colon + 1).trim();
      if (prop && val) map.set(prop, val);
    }
  };
  const serialize = () =>
    Array.from(map.entries())
      .map(([k, v]) => `${k}: ${v}`)
      .join('; ');

  const target = {
    get cssText() {
      return serialize();
    },
    set cssText(val) {
      parseCssText(val);
      el._syncStyleAttr(serialize());
    },
    getPropertyValue(prop) {
      return map.get(String(prop).toLowerCase()) || '';
    },
    setProperty(prop, val) {
      const key = String(prop).toLowerCase();
      if (val == null || val === '') map.delete(key);
      else map.set(key, String(val));
      el._syncStyleAttr(serialize());
    },
    removeProperty(prop) {
      const key = String(prop).toLowerCase();
      const prev = map.get(key) || '';
      map.delete(key);
      el._syncStyleAttr(serialize());
      return prev;
    },
    _loadFromAttr(val) {
      parseCssText(val);
    },
  };

  return new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) {
        const v = obj[prop];
        return typeof v === 'function' ? v.bind(obj) : v;
      }
      if (typeof prop === 'symbol') return undefined;
      return map.get(toKebabCase(prop).toLowerCase()) || '';
    },
    set(obj, prop, value) {
      if (prop === 'cssText') {
        obj.cssText = value;
        return true;
      }
      if (typeof prop === 'symbol') return false;
      obj.setProperty(toKebabCase(prop), value);
      return true;
    },
  });
}

function createDatasetProxy(el) {
  return new Proxy({}, {
    get(_, prop) {
      if (typeof prop === 'symbol') return undefined;
      return el.getAttribute(`data-${toKebabCase(prop)}`) ?? undefined;
    },
    set(_, prop, value) {
      if (typeof prop === 'symbol') return false;
      el.setAttribute(`data-${toKebabCase(prop)}`, String(value));
      return true;
    },
    has(_, prop) {
      if (typeof prop === 'symbol') return false;
      return el.hasAttribute(`data-${toKebabCase(prop)}`);
    },
    deleteProperty(_, prop) {
      if (typeof prop === 'symbol') return false;
      el.removeAttribute(`data-${toKebabCase(prop)}`);
      return true;
    },
    ownKeys() {
      const keys = [];
      for (const name of el._attrs.keys()) {
        if (name.startsWith('data-')) keys.push(toCamelCase(name.slice(5)));
      }
      return keys;
    },
    getOwnPropertyDescriptor(_, prop) {
      if (typeof prop === 'symbol') return undefined;
      const attr = `data-${toKebabCase(prop)}`;
      if (!el.hasAttribute(attr)) return undefined;
      return {
        enumerable: true,
        configurable: true,
        value: el.getAttribute(attr),
      };
    },
  });
}

class DomNode extends DomEventTarget {
  constructor(nodeType, ownerDocument) {
    super();
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.childNodes = [];
  }

  get parentElement() {
    return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur === this.ownerDocument) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get firstChild() {
    return this.childNodes[0] || null;
  }

  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] || null;
  }

  get nextSibling() {
    if (!this.parentNode) return null;
    const list = this.parentNode.childNodes;
    const idx = list.indexOf(this);
    return idx >= 0 && idx + 1 < list.length ? list[idx + 1] : null;
  }

  get previousSibling() {
    if (!this.parentNode) return null;
    const list = this.parentNode.childNodes;
    const idx = list.indexOf(this);
    return idx > 0 ? list[idx - 1] : null;
  }

  get children() {
    return this.childNodes.filter((n) => n.nodeType === 1);
  }

  contains(other) {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  appendChild(node) {
    return this.insertBefore(node, null);
  }

  insertBefore(node, refNode) {
    if (!node) throw new Error('insertBefore requires a node');
    if (refNode && refNode.parentNode !== this) {
      throw new Error('Reference node is not a child of this parent');
    }
    if (node === refNode) return node;

    const wasConnected = node.isConnected;
    const oldParent = node.parentNode;
    if (oldParent) {
      // Moving an existing node in the DOM drops active focus if it contains activeElement
      if (wasConnected && this.ownerDocument?._activeElement && node.contains(this.ownerDocument._activeElement)) {
        this.ownerDocument._dropFocusToBody();
      }
      const oldIdx = oldParent.childNodes.indexOf(node);
      if (oldIdx !== -1) oldParent.childNodes.splice(oldIdx, 1);
    }

    node.parentNode = this;
    if (!refNode) {
      this.childNodes.push(node);
    } else {
      const idx = this.childNodes.indexOf(refNode);
      this.childNodes.splice(idx, 0, node);
    }
    return node;
  }

  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx === -1) throw new Error('Node is not a child');
    if (child.isConnected && this.ownerDocument?._activeElement && child.contains(this.ownerDocument._activeElement)) {
      this.ownerDocument._dropFocusToBody();
    }
    this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  replaceChildren(...nodes) {
    while (this.childNodes.length) {
      this.removeChild(this.childNodes[this.childNodes.length - 1]);
    }
    for (const n of nodes) this.appendChild(n);
  }
}

class DomText extends DomNode {
  constructor(data, ownerDocument) {
    super(3, ownerDocument);
    this.data = String(data ?? '');
  }

  get textContent() {
    return this.data;
  }

  set textContent(val) {
    this.data = String(val ?? '');
  }
}

// Selector tokenizer/matcher supporting tags, #id, .class, [attr...], :not(...), combinators, commas
function splitSelectorTopLevel(input, sepChar) {
  const parts = [];
  let buf = '';
  let bracket = 0;
  let paren = 0;
  let quote = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      buf += ch;
      if (ch === quote && input[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (bracket === 0 && paren === 0 && ch === sepChar) {
      parts.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  parts.push(buf);
  return parts;
}

function parseComplexSelector(selectorStr) {
  const tokens = [];
  let i = 0;
  const s = selectorStr.trim();
  const len = s.length;
  let pendingCombinator = null;

  while (i < len) {
    if (/\s/.test(s[i])) {
      while (i < len && /\s/.test(s[i])) i++;
      if (i < len && !pendingCombinator && tokens.length > 0) pendingCombinator = ' ';
      continue;
    }
    if (s[i] === '>' || s[i] === '+' || s[i] === '~') {
      pendingCombinator = s[i];
      i++;
      while (i < len && /\s/.test(s[i])) i++;
      continue;
    }

    if (pendingCombinator) {
      tokens.push({ combinator: pendingCombinator });
      pendingCombinator = null;
    }

    const compound = { tag: null, id: null, classes: [], attrs: [], nots: [] };
    const start = i;
    while (i < len && !/[\s>+~]/.test(s[i])) {
      const ch = s[i];
      if (ch === '#') {
        i++;
        const m = s.slice(i).match(/^[A-Za-z0-9_-]+/);
        if (m) {
          compound.id = m[0];
          i += m[0].length;
        }
      } else if (ch === '.') {
        i++;
        const m = s.slice(i).match(/^[A-Za-z0-9_-]+/);
        if (m) {
          compound.classes.push(m[0]);
          i += m[0].length;
        }
      } else if (ch === '[') {
        i++;
        let depth = 1;
        let q = '';
        const aStart = i;
        while (i < len && depth > 0) {
          const c = s[i];
          if (q) {
            if (c === q && s[i - 1] !== '\\') q = '';
          } else if (c === '"' || c === "'") {
            q = c;
          } else if (c === '[') {
            depth++;
          } else if (c === ']') {
            depth--;
            if (depth === 0) break;
          }
          i++;
        }
        const inside = s.slice(aStart, i).trim();
        i++; // skip ']'
        const attrMatch = inside.match(/^([A-Za-z0-9_:-]+)\s*(?:(=|\^=|\$=|\*=|~=|\|=)\s*(.+))?$/);
        if (attrMatch) {
          let val = attrMatch[3] ?? null;
          if (val != null) {
            val = val.trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
              val = val.slice(1, -1);
            }
          }
          compound.attrs.push({ name: attrMatch[1].toLowerCase(), op: attrMatch[2] || null, val });
        }
      } else if (ch === ':') {
        if (s.slice(i).startsWith(':not(')) {
          i += 5;
          let depth = 1;
          let q = '';
          const nStart = i;
          while (i < len && depth > 0) {
            const c = s[i];
            if (q) {
              if (c === q && s[i - 1] !== '\\') q = '';
            } else if (c === '"' || c === "'") {
              q = c;
            } else if (c === '(') {
              depth++;
            } else if (c === ')') {
              depth--;
              if (depth === 0) break;
            }
            i++;
          }
          const inner = s.slice(nStart, i).trim();
          i++; // skip ')'
          compound.nots.push(inner);
        } else {
          i++;
          const m = s.slice(i).match(/^[A-Za-z0-9_-]+(?:\([^)]*\))?/);
          if (m) i += m[0].length;
        }
      } else if (ch === '*') {
        compound.tag = '*';
        i++;
      } else {
        const m = s.slice(i).match(/^[A-Za-z0-9_-]+/);
        if (m) {
          compound.tag = m[0].toLowerCase();
          i += m[0].length;
        } else {
          i++;
        }
      }
      if (i === start) break;
    }
    tokens.push({ compound });
  }
  return tokens;
}

function matchesCompound(el, compound) {
  if (!el || el.nodeType !== 1) return false;
  if (compound.tag && compound.tag !== '*' && el.tagName.toLowerCase() !== compound.tag) return false;
  if (compound.id !== null && el.id !== compound.id) return false;
  for (const cls of compound.classes) {
    if (!el.classList.contains(cls)) return false;
  }
  for (const attr of compound.attrs) {
    if (!el.hasAttribute(attr.name)) return false;
    if (attr.op !== null) {
      const actual = el.getAttribute(attr.name) ?? '';
      if (attr.op === '=' && actual !== attr.val) return false;
      if (attr.op === '^=' && (!attr.val || !actual.startsWith(attr.val))) return false;
      if (attr.op === '$=' && (!attr.val || !actual.endsWith(attr.val))) return false;
      if (attr.op === '*=' && (!attr.val || !actual.includes(attr.val))) return false;
      if (attr.op === '~=' && !actual.trim().split(/\s+/).includes(attr.val)) return false;
      if (attr.op === '|=' && actual !== attr.val && !actual.startsWith(`${attr.val}-`)) return false;
    }
  }
  for (const notSel of compound.nots) {
    if (el.matches(notSel)) return false;
  }
  return true;
}

function matchesComplex(el, tokens) {
  if (!tokens.length) return false;
  const matchAt = (node, idx) => {
    if (!node || node.nodeType !== 1) return false;
    const tok = tokens[idx];
    if (!tok.compound || !matchesCompound(node, tok.compound)) return false;
    if (idx === 0) return true;
    const comb = tokens[idx - 1].combinator;
    const prevIdx = idx - 2;
    if (comb === '>') return matchAt(node.parentElement, prevIdx);
    if (comb === ' ') {
      let anc = node.parentElement;
      while (anc) {
        if (matchAt(anc, prevIdx)) return true;
        anc = anc.parentElement;
      }
      return false;
    }
    if (comb === '+') {
      let sib = node.previousSibling;
      while (sib && sib.nodeType !== 1) sib = sib.previousSibling;
      return matchAt(sib, prevIdx);
    }
    if (comb === '~') {
      let sib = node.previousSibling;
      while (sib) {
        if (sib.nodeType === 1 && matchAt(sib, prevIdx)) return true;
        sib = sib.previousSibling;
      }
      return false;
    }
    return false;
  };
  return matchAt(el, tokens.length - 1);
}

function matchesSelector(el, selector) {
  const branches = splitSelectorTopLevel(String(selector || ''), ',');
  for (const branch of branches) {
    const trimmed = branch.trim();
    if (!trimmed) continue;
    if (matchesComplex(el, parseComplexSelector(trimmed))) return true;
  }
  return false;
}

function parseHtmlInto(html, ownerDocument, rootParent) {
  const stack = [rootParent];
  const src = String(html ?? '');
  let i = 0;

  const appendText = (raw) => {
    if (!raw) return;
    const decoded = decodeEntities(raw);
    if (!decoded) return;
    const parent = stack[stack.length - 1];
    parent.appendChild(new DomText(decoded, ownerDocument));
  };

  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt === -1) {
      appendText(src.slice(i));
      break;
    }
    if (lt > i) {
      appendText(src.slice(i, lt));
    }

    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end === -1 ? src.length : end + 3;
      continue;
    }

    if (src.slice(lt, lt + 9).toUpperCase() === '<!DOCTYPE') {
      const gt = src.indexOf('>', lt);
      i = gt === -1 ? src.length : gt + 1;
      continue;
    }

    if (src[lt + 1] === '/') {
      const gt = src.indexOf('>', lt + 2);
      if (gt === -1) break;
      const closeName = src.slice(lt + 2, gt).trim().toLowerCase();
      for (let sIdx = stack.length - 1; sIdx >= 1; sIdx--) {
        if (stack[sIdx].tagName.toLowerCase() === closeName) {
          stack.length = sIdx;
          break;
        }
      }
      i = gt + 1;
      continue;
    }

    // Parse opening tag with attributes safely handling quotes inside attribute values
    let pos = lt + 1;
    const nameMatch = src.slice(pos).match(/^[A-Za-z][A-Za-z0-9:-]*/);
    if (!nameMatch) {
      appendText('<');
      i = lt + 1;
      continue;
    }
    const tagName = nameMatch[0].toLowerCase();
    pos += nameMatch[0].length;

    const attrs = [];
    let selfClosing = false;
    while (pos < src.length) {
      while (pos < src.length && /\s/.test(src[pos])) pos++;
      if (pos >= src.length) break;
      if (src[pos] === '/' && src[pos + 1] === '>') {
        selfClosing = true;
        pos += 2;
        break;
      }
      if (src[pos] === '>') {
        pos++;
        break;
      }
      const attrNameMatch = src.slice(pos).match(/^[^\s=/>"']+/);
      if (!attrNameMatch) {
        pos++;
        continue;
      }
      const attrName = attrNameMatch[0].toLowerCase();
      pos += attrName.length;
      while (pos < src.length && /\s/.test(src[pos])) pos++;
      let attrVal = '';
      if (src[pos] === '=') {
        pos++;
        while (pos < src.length && /\s/.test(src[pos])) pos++;
        if (src[pos] === '"' || src[pos] === "'") {
          const quote = src[pos++];
          const endQ = src.indexOf(quote, pos);
          if (endQ === -1) {
            attrVal = decodeEntities(src.slice(pos));
            pos = src.length;
          } else {
            attrVal = decodeEntities(src.slice(pos, endQ));
            pos = endQ + 1;
          }
        } else {
          const valMatch = src.slice(pos).match(/^[^\s>]+/);
          if (valMatch) {
            attrVal = decodeEntities(valMatch[0]);
            pos += valMatch[0].length;
          }
        }
      }
      attrs.push([attrName, attrVal]);
    }

    const el = ownerDocument.createElement(tagName);
    for (const [k, v] of attrs) el.setAttribute(k, v);
    stack[stack.length - 1].appendChild(el);
    i = pos;

    if (RAW_TEXT_TAGS.has(tagName) && !selfClosing) {
      const closeRe = new RegExp(`</${tagName}\\s*>`, 'i');
      const rest = src.slice(i);
      const m = closeRe.exec(rest);
      if (m) {
        if (m.index > 0) el.appendChild(new DomText(rest.slice(0, m.index), ownerDocument));
        i += m.index + m[0].length;
      } else {
        if (rest) el.appendChild(new DomText(rest, ownerDocument));
        i = src.length;
      }
      continue;
    }

    if (!selfClosing && !VOID_TAGS.has(tagName)) {
      stack.push(el);
    }
  }
}

class DomElement extends DomNode {
  constructor(tagName, ownerDocument) {
    super(1, ownerDocument);
    this.tagName = String(tagName).toUpperCase();
    this._attrs = new Map();
    this.classList = new ClassList(this);
    this.style = createStyleProxy(this);
    this.dataset = createDatasetProxy(this);
    this._rectOverride = null;
    this._lastFocusOptions = null;
    this._scrollIntoViewCalls = [];
    this._value = '';
  }

  _setAttrRaw(name, val) {
    this._attrs.set(String(name).toLowerCase(), String(val));
  }

  _deleteAttrRaw(name) {
    this._attrs.delete(String(name).toLowerCase());
  }

  _syncStyleAttr(cssText) {
    if (cssText) this._setAttrRaw('style', cssText);
    else this._deleteAttrRaw('style');
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }

  setAttribute(name, value) {
    const key = String(name).toLowerCase();
    const strVal = String(value);
    const prev = this.getAttribute(key);
    this._attrs.set(key, strVal);
    if (key === 'style') this.style._loadFromAttr(strVal);
    if (prev !== strVal) {
      this.ownerDocument?._notifyAttributeMutation(this, key);
    }
  }

  removeAttribute(name) {
    const key = String(name).toLowerCase();
    if (!this._attrs.has(key)) return;
    this._attrs.delete(key);
    if (key === 'style') this.style._loadFromAttr('');
    this.ownerDocument?._notifyAttributeMutation(this, key);
  }

  hasAttribute(name) {
    return this._attrs.has(String(name).toLowerCase());
  }

  get id() {
    return this.getAttribute('id') || '';
  }

  set id(val) {
    this.setAttribute('id', val);
  }

  get className() {
    return this.getAttribute('class') || '';
  }

  set className(val) {
    const s = String(val ?? '');
    if (s) this.setAttribute('class', s);
    else this.removeAttribute('class');
  }

  get title() {
    return this.getAttribute('title') || '';
  }

  set title(val) {
    this.setAttribute('title', val);
  }

  get tabIndex() {
    if (this.hasAttribute('tabindex')) {
      const n = Number(this.getAttribute('tabindex'));
      return Number.isNaN(n) ? 0 : n;
    }
    const t = this.tagName;
    if (t === 'BUTTON' || t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT') return 0;
    if (t === 'A' && this.hasAttribute('href')) return 0;
    return -1;
  }

  set tabIndex(val) {
    this.setAttribute('tabindex', String(val));
  }

  get value() {
    return this._value;
  }

  set value(v) {
    this._value = String(v ?? '');
  }

  get disabled() {
    return this.hasAttribute('disabled');
  }

  set disabled(val) {
    if (val) this.setAttribute('disabled', '');
    else this.removeAttribute('disabled');
  }

  get textContent() {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(val) {
    const str = String(val ?? '');
    while (this.childNodes.length) {
      this.removeChild(this.childNodes[this.childNodes.length - 1]);
    }
    if (str !== '') {
      this.appendChild(new DomText(str, this.ownerDocument));
    }
  }

  get innerHTML() {
    return this.childNodes
      .map((c) => {
        if (c.nodeType === 3) return escapeText(c.data);
        if (c.nodeType !== 1) return '';
        const tag = c.tagName.toLowerCase();
        const attrStr = Array.from(c._attrs.entries())
          .map(([k, v]) => (v === '' && k === 'readonly' ? k : `${k}="${escapeAttr(v)}"`))
          .join(' ');
        const open = attrStr ? `<${tag} ${attrStr}>` : `<${tag}>`;
        if (VOID_TAGS.has(tag)) return open;
        return `${open}${c.innerHTML}</${tag}>`;
      })
      .join('');
  }

  set innerHTML(html) {
    while (this.childNodes.length) {
      this.removeChild(this.childNodes[this.childNodes.length - 1]);
    }
    parseHtmlInto(html, this.ownerDocument, this);
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  closest(selector) {
    let cur = this;
    while (cur && cur.nodeType === 1) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(selector) {
    for (const child of this.children) {
      if (child.matches(selector)) return child;
      const found = child.querySelector(selector);
      if (found) return found;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  getBoundingClientRect() {
    if (typeof this._rectOverride === 'function') {
      return normalizeRect(this._rectOverride(this));
    }
    if (this._rectOverride) {
      return normalizeRect(this._rectOverride);
    }
    if (typeof this.ownerDocument?._measureRect === 'function') {
      const measured = this.ownerDocument._measureRect(this);
      if (measured) return normalizeRect(measured);
    }
    return normalizeRect({});
  }

  setBoundingClientRect(rectOrFn) {
    this._rectOverride = rectOrFn;
  }

  focus(options) {
    this._lastFocusOptions = options ?? null;
    if (!this.isConnected) return;
    if (this.tabIndex < 0 && !this.hasAttribute('tabindex')) return;
    this.ownerDocument?._setFocus(this);
  }

  blur() {
    if (this.ownerDocument?._activeElement === this) {
      this.ownerDocument._blurActive();
    }
  }

  select() {}

  scrollIntoView(opts) {
    this._scrollIntoViewCalls.push(opts ?? null);
  }

  _getEventParent() {
    return this.parentNode || null;
  }
}

class DomDocument extends DomEventTarget {
  constructor(windowObj, measureRect) {
    super();
    this.nodeType = 9;
    this.childNodes = [];
    this.ownerDocument = this;
    this.defaultView = windowObj;
    this.hidden = false;
    this.documentElement = null;
    this.head = null;
    this.body = null;
    this._activeElement = null;
    this._measureRect = measureRect || null;
    this._observers = new Set();
    this._execCommand = () => false;
  }

  get activeElement() {
    return this._activeElement || this.body || this.documentElement || null;
  }

  _dropFocusToBody() {
    const prev = this._activeElement;
    this._activeElement = this.body || this.documentElement || null;
    if (prev && prev !== this.body && prev !== this.documentElement) {
      prev.dispatchEvent(new DomEvent('focusout', { bubbles: true, relatedTarget: null }));
      prev.dispatchEvent(new DomEvent('blur', { bubbles: false, relatedTarget: null }));
    }
  }

  _setFocus(nextEl) {
    const prev = this.activeElement;
    if (prev === nextEl) return;
    this._activeElement = nextEl;
    if (prev && prev !== this.body && prev !== this.documentElement) {
      prev.dispatchEvent(new DomEvent('focusout', { bubbles: true, relatedTarget: nextEl }));
      prev.dispatchEvent(new DomEvent('blur', { bubbles: false, relatedTarget: nextEl }));
    }
    nextEl.dispatchEvent(new DomEvent('focusin', { bubbles: true, relatedTarget: prev }));
    nextEl.dispatchEvent(new DomEvent('focus', { bubbles: false, relatedTarget: prev }));
  }

  _blurActive() {
    const prev = this._activeElement;
    if (!prev || prev === this.body || prev === this.documentElement) return;
    this._activeElement = this.body || this.documentElement || null;
    prev.dispatchEvent(new DomEvent('focusout', { bubbles: true, relatedTarget: null }));
    prev.dispatchEvent(new DomEvent('blur', { bubbles: false, relatedTarget: null }));
  }

  _notifyAttributeMutation(target, attrName) {
    for (const obs of this._observers) {
      obs._notify(target, attrName);
    }
  }

  createElement(tagName) {
    return new DomElement(tagName, this);
  }

  createTextNode(data) {
    return new DomText(data, this);
  }

  getElementById(id) {
    const targetId = String(id);
    const root = this.documentElement;
    if (!root) return null;
    const walk = (node) => {
      if (node.id === targetId) return node;
      for (const child of node.children) {
        const hit = walk(child);
        if (hit) return hit;
      }
      return null;
    };
    return walk(root);
  }

  querySelector(selector) {
    return this.documentElement ? this.documentElement.querySelector(selector) : null;
  }

  querySelectorAll(selector) {
    return this.documentElement ? this.documentElement.querySelectorAll(selector) : [];
  }

  execCommand(cmd) {
    return Boolean(this._execCommand?.(cmd));
  }

  _getEventParent() {
    return this.defaultView || null;
  }
}

class DomWindow extends DomEventTarget {
  constructor({ width = 380, height = 680, search = '' } = {}) {
    super();
    this.innerWidth = width;
    this.innerHeight = height;
    this.location = { search, reload() {} };
    this.navigator = { clipboard: null };
    this.sidecar = null;
    this.document = null;
  }

  _getEventParent() {
    return null;
  }
}

export function createFakeClock(startMs = Date.parse('2026-12-01T10:00:00Z')) {
  let currentMs = startMs;
  let nextId = 1;
  const timers = new Map();
  const rafs = new Map();

  const setTimeoutFn = (fn, delay = 0, ...args) => {
    const id = nextId++;
    timers.set(id, {
      id,
      type: 'timeout',
      runAt: currentMs + Math.max(0, Number(delay) || 0),
      fn,
      args,
    });
    return id;
  };

  const clearTimeoutFn = (id) => {
    timers.delete(id);
  };

  const setIntervalFn = (fn, delay = 0, ...args) => {
    const interval = Math.max(1, Number(delay) || 0);
    const id = nextId++;
    timers.set(id, {
      id,
      type: 'interval',
      interval,
      runAt: currentMs + interval,
      fn,
      args,
    });
    return id;
  };

  const clearIntervalFn = (id) => {
    timers.delete(id);
  };

  const rafFn = (fn) => {
    const id = nextId++;
    rafs.set(id, fn);
    return id;
  };

  const cafFn = (id) => {
    rafs.delete(id);
  };

  async function flushMicrotasks(rounds = 6) {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
    }
  }

  async function advanceTime(ms) {
    const targetMs = currentMs + Math.max(0, Number(ms) || 0);
    while (true) {
      let next = null;
      for (const entry of timers.values()) {
        if (entry.runAt <= targetMs) {
          if (!next || entry.runAt < next.runAt || (entry.runAt === next.runAt && entry.id < next.id)) {
            next = entry;
          }
        }
      }
      if (!next) break;
      currentMs = next.runAt;
      if (next.type === 'interval') {
        next.runAt += next.interval;
      } else {
        timers.delete(next.id);
      }
      next.fn(...next.args);
      await flushMicrotasks();
    }
    currentMs = targetMs;
  }

  function flushAnimationFrames() {
    const entries = Array.from(rafs.entries());
    rafs.clear();
    for (const [, fn] of entries) {
      fn(currentMs);
    }
  }

  function setTime(ms) {
    currentMs = ms;
  }

  function pendingTimers() {
    let timeouts = 0;
    let intervals = 0;
    for (const entry of timers.values()) {
      if (entry.type === 'interval') intervals++;
      else timeouts++;
    }
    return { timeouts, intervals, rafs: rafs.size };
  }

  return {
    now: () => currentMs,
    setTime,
    setTimeout: setTimeoutFn,
    clearTimeout: clearTimeoutFn,
    setInterval: setIntervalFn,
    clearInterval: clearIntervalFn,
    requestAnimationFrame: rafFn,
    cancelAnimationFrame: cafFn,
    advanceTime,
    flushAnimationFrames,
    flushMicrotasks,
    pendingTimers,
  };
}

export function createDomFromHtml(html, options = {}) {
  const win = new DomWindow({
    width: options.width ?? 380,
    height: options.height ?? 680,
    search: options.search ?? '',
  });
  const doc = new DomDocument(win, options.measureRect ?? null);
  win.document = doc;

  const container = {
    childrenList: [],
    appendChild(node) {
      node.parentNode = doc;
      this.childrenList.push(node);
      return node;
    },
  };
  parseHtmlInto(html, doc, container);
  const htmlEl = container.childrenList.find((n) => n.nodeType === 1 && n.tagName === 'HTML') || doc.createElement('html');
  htmlEl.parentNode = doc;
  doc.documentElement = htmlEl;
  doc.head = htmlEl.querySelector('head') || doc.createElement('head');
  doc.body = htmlEl.querySelector('body') || doc.createElement('body');
  doc._activeElement = doc.body;

  class MockMutationObserver {
    constructor(cb) {
      this._cb = cb;
      this._target = null;
      this._attrFilter = null;
    }

    observe(target, opts = {}) {
      this._target = target;
      this._attrFilter = opts.attributeFilter ? new Set(opts.attributeFilter) : null;
      doc._observers.add(this);
    }

    disconnect() {
      doc._observers.delete(this);
    }

    _notify(target, attrName) {
      if (target !== this._target) return;
      if (this._attrFilter && !this._attrFilter.has(attrName)) return;
      this._cb([{ type: 'attributes', target, attributeName: attrName }], this);
    }
  }

  return { window: win, document: doc, MutationObserver: MockMutationObserver, DomEvent };
}

export function createMonitorDom(options = {}) {
  const html = readFileSync(INDEX_HTML_PATH, 'utf8');
  return createDomFromHtml(html, options);
}

export function loadMonitorAppModule({ window, document, disableAutoBoot = true, globals = {} } = {}) {
  const utilsCode = readFileSync(UI_UTILS_JS_PATH, 'utf8');
  const updaterUiCode = readFileSync(UPDATER_UI_JS_PATH, 'utf8');
  const headsUpCode = readFileSync(HEADS_UP_JS_PATH, 'utf8');
  const changeNoteCode = readFileSync(CHANGE_NOTE_JS_PATH, 'utf8');
  const guidesCode = readFileSync(CHART_GUIDES_JS_PATH, 'utf8');
  const calmSummaryCode = readFileSync(CALM_SUMMARY_JS_PATH, 'utf8');
  const code = readFileSync(APP_JS_PATH, 'utf8');
  if (window && disableAutoBoot) {
    window.__CM_DISABLE_AUTO_BOOT__ = true;
  }
  const sandbox = {
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    ...globals,
  };
  if (window !== undefined) sandbox.window = window;
  if (document !== undefined) sandbox.document = document;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(utilsCode, ctx, { filename: UI_UTILS_JS_PATH });
  vm.runInContext(updaterUiCode, ctx, { filename: UPDATER_UI_JS_PATH });
  vm.runInContext(headsUpCode, ctx, { filename: HEADS_UP_JS_PATH });
  vm.runInContext(changeNoteCode, ctx, { filename: CHANGE_NOTE_JS_PATH });
  vm.runInContext(guidesCode, ctx, { filename: CHART_GUIDES_JS_PATH });
  vm.runInContext(calmSummaryCode, ctx, { filename: CALM_SUMMARY_JS_PATH });
  vm.runInContext(code, ctx, { filename: APP_JS_PATH });
  return {
    context: ctx,
    api: ctx.__ContextMonitorApp,
    uiUtils: ctx.__ContextMonitorUiUtils,
    updaterUi: ctx.__ContextMonitorUpdater,
    headsUp: ctx.__ContextMonitorHeadsUp,
    changeNote: ctx.__ContextMonitorChangeNote,
    chartGuides: ctx.__ContextMonitorChartGuides,
    calmSummary: ctx.__ContextMonitorCalmSummary,
  };
}

export function dispatchPointer(target, type, init = {}) {
  const ev = new DomEvent(type, { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(ev);
  return ev;
}

export function dispatchKey(target, key, init = {}) {
  const ev = new DomEvent('keydown', { bubbles: true, cancelable: true, key, ...init });
  target.dispatchEvent(ev);
  return ev;
}

export function dispatchScroll(target) {
  const ev = new DomEvent('scroll', { bubbles: false, cancelable: false });
  target.dispatchEvent(ev);
  return ev;
}
