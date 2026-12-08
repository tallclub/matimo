/**
 * A small XML reader and writer that keeps everything it reads: prefixes, namespaces, comments
 * and unknown elements. It is used to change a few parts of an .xlsx file and nothing else.
 * Mirrors: python/packages/spreadsheet/src/matimo_spreadsheet/_xml.py
 */

export interface XmlElement {
  name: string;
  /** Values are kept as they are written, still escaped. */
  attributes: [string, string][];
  children: XmlNode[];
}

/** Text, comments and declarations are kept as the characters in the file. */
export type XmlNode = XmlElement | string;

const TOKEN =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<\/\s*([^\s>]+)\s*>|<([^\s/>!?]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|[^<]+/y;
const ATTRIBUTE = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

export function isElement(node: XmlNode): node is XmlElement {
  return typeof node !== 'string';
}

/** The whole document, as an element with no name. */
export function parseXml(source: string): XmlElement {
  const document: XmlElement = { name: '', attributes: [], children: [] };
  const open = [document];
  const token = new RegExp(TOKEN);
  while (token.lastIndex < source.length) {
    const at = token.lastIndex;
    const match = token.exec(source);
    if (!match) throw new Error(`bad XML at ${at}`);
    const [text, closing, name, attributes, selfClosing] = match;
    const parent = open[open.length - 1];
    if (closing !== undefined) {
      if (open.length < 2 || parent.name !== closing) throw new Error(`unexpected </${closing}>`);
      open.pop();
    } else if (name !== undefined) {
      const found: XmlElement = { name, attributes: [], children: [] };
      for (const [, key, double, single] of attributes.matchAll(ATTRIBUTE)) {
        found.attributes.push([key, double ?? single.replace(/"/g, '&quot;')]);
      }
      parent.children.push(found);
      if (!selfClosing) open.push(found);
    } else {
      parent.children.push(text);
    }
  }
  if (open.length > 1) throw new Error(`<${open[open.length - 1].name}> is not closed`);
  return document;
}

export function writeXml(node: XmlNode): string {
  const parts: string[] = [];
  const write = (item: XmlNode) => {
    if (typeof item === 'string') {
      parts.push(item);
      return;
    }
    if (!item.name) {
      item.children.forEach(write);
      return;
    }
    parts.push(`<${item.name}`);
    for (const [key, value] of item.attributes) parts.push(` ${key}="${value}"`);
    if (item.children.length === 0) {
      parts.push('/>');
      return;
    }
    parts.push('>');
    item.children.forEach(write);
    parts.push(`</${item.name}>`);
  };
  write(node);
  return parts.join('');
}

export function localName(node: XmlElement): string {
  return node.name.slice(node.name.indexOf(':') + 1);
}

export function childrenOf(node: XmlElement, local: string): XmlElement[] {
  return node.children.filter((c): c is XmlElement => isElement(c) && localName(c) === local);
}

export function childOf(node: XmlElement, local: string): XmlElement | undefined {
  return node.children.find((c): c is XmlElement => isElement(c) && localName(c) === local);
}

export function rootOf(document: XmlElement): XmlElement {
  const root = document.children.find(isElement);
  if (!root) throw new Error('the XML has no element');
  return root;
}

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;');
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function unescapeXml(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, code: string) => {
    if (code[0] !== '#') return NAMED[code];
    return String.fromCodePoint(
      code[1] === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1))
    );
  });
}

export function attribute(node: XmlElement, name: string): string | undefined {
  const found = node.attributes.find(([key]) => key === name);
  return found ? unescapeXml(found[1]) : undefined;
}

/** Set, replace or (with undefined) remove an attribute. */
export function setAttribute(node: XmlElement, name: string, value: string | number | undefined) {
  const at = node.attributes.findIndex(([key]) => key === name);
  if (value === undefined) {
    if (at >= 0) node.attributes.splice(at, 1);
  } else if (at >= 0) {
    node.attributes[at] = [name, escapeXml(String(value))];
  } else {
    node.attributes.push([name, escapeXml(String(value))]);
  }
}

export function element(
  name: string,
  attributes: Record<string, string | number> = {},
  children: XmlNode[] = []
): XmlElement {
  return {
    name,
    attributes: Object.entries(attributes).map(([key, v]) => [key, escapeXml(String(v))]),
    children,
  };
}

/** All the text inside an element. */
export function textOf(node: XmlElement): string {
  return node.children
    .map((child) => {
      if (isElement(child)) return textOf(child);
      if (child.startsWith('<![CDATA[')) return child.slice(9, -3);
      // Comments and processing instructions are not text.
      return child.startsWith('<') ? '' : unescapeXml(child);
    })
    .join('');
}
