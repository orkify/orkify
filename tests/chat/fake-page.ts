/**
 * Just enough of a browser page to run the built chat widget and look at what it
 * puts into the page. Real elements would not tell which URL they were given.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

export const BUNDLE = join(import.meta.dirname, '../../packages/chat/orkify-chat.js');

type Listener = (event: unknown) => unknown;

export class FakeElement {
  [property: string]: unknown;
  attributes: Record<string, string> = {};
  children: FakeElement[] = [];
  className = '';
  files: unknown[] = [];
  html = '';
  listeners: Record<string, Listener[]> = {};
  parentElement: FakeElement | null = null;
  style: Record<string, string> = {};
  value = '';
  private text = '';

  constructor(
    readonly tagName: string,
    private page: { clicks: FakeElement[]; elements: FakeElement[] }
  ) {
    page.elements.push(this);
  }

  get classList() {
    const change = (name: string, add: boolean) => {
      const names = new Set(this.className.split(' ').filter(Boolean));
      if (add) names.add(name);
      else names.delete(name);
      this.className = [...names].join(' ');
      return add;
    };
    const contains = (name: string) => this.className.split(' ').includes(name);
    return {
      add: (name: string) => change(name, true),
      contains,
      remove: (name: string) => change(name, false),
      toggle: (name: string, force = !contains(name)) => change(name, force),
    };
  }

  get innerHTML(): string {
    return this.html;
  }

  set innerHTML(html: string) {
    this.children = [];
    this.html = html;
  }

  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join('');
  }

  set textContent(text: string) {
    this.children = [];
    this.text = String(text);
  }

  addEventListener(type: string, listener: Listener): void {
    (this.listeners[type] ??= []).push(listener);
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  attachShadow(): FakeElement {
    return this.appendChild(new FakeElement('shadow', this.page));
  }

  click(): void {
    this.page.clicks.push(this);
  }

  contains(other: FakeElement): boolean {
    return this === other || this.children.some((child) => child.contains(other));
  }

  dispatchEvent(): void {}
  focus(): void {}

  getAttribute(name: string): null | string {
    return this.attributes[name] ?? null;
  }

  insertBefore(child: FakeElement): FakeElement {
    return this.appendChild(child);
  }

  /** `tag`, `.class` or nothing else */
  matches(selector: string): boolean {
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    return this.tagName === selector;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.children.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }

  remove(): void {
    const siblings = this.parentElement?.children;
    siblings?.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
  }

  /** Run the listeners the way a user's action would. */
  async fire(type: string, event: object = {}): Promise<void> {
    const full = { preventDefault() {}, stopPropagation() {}, target: this, ...event };
    for (const listener of this.listeners[type] ?? []) await listener(full);
  }
}

export interface FakeRequest {
  body?: unknown;
  headers?: Record<string, string>;
  method: string;
  url: string;
}

interface PageOptions {
  attributes?: Record<string, string>;
  config?: object;
  currentScript?: object;
  fetch?: (url: string) => Response | undefined;
  history?: object[];
  hostname?: string;
  storage?: Record<string, string>;
  window?: Record<string, unknown>;
}

const API = 'https://orkify.test';

/** Load the committed widget bundle into a page and open the chat. */
export async function openWidget(options: PageOptions = {}) {
  const page = { clicks: [] as FakeElement[], elements: [] as FakeElement[] };
  const element = (tag: string) => new FakeElement(tag, page);
  const requests: FakeRequest[] = [];
  const opened: unknown[][] = [];
  const storage = { orkify_chat_wk_x_thread: 'thread-1', ...options.storage };

  class HTMLScriptElement extends FakeElement {}
  const script = new HTMLScriptElement('script', page);
  script.src = `${API}/orkify-chat.js`;
  script.attributes = { 'data-widget-key': 'wk_x', ...options.attributes };

  const memory = (items: Record<string, string>) => ({
    getItem: (key: string) => items[key] ?? null,
    removeItem: (key: string) => void delete items[key],
    setItem: (key: string, value: string) => void (items[key] = value),
  });
  const documentElement = Object.assign(element('html'), { dataset: {} });
  const document = {
    body: element('body'),
    createElement: element,
    currentScript: options.currentScript ?? script,
    documentElement,
    head: element('head'),
    querySelector: () => script,
  };
  let blobs = 0;
  const window: Record<string, unknown> = {
    Blob,
    Event,
    EventSource: class {
      close() {}
    },
    File,
    FormData,
    HTMLScriptElement,
    MutationObserver: class {
      disconnect() {}
      observe() {}
    },
    URL: Object.assign(class extends URL {}, {
      createObjectURL: () => `blob:https://shop.test/${++blobs}`,
      revokeObjectURL: () => {},
    }),
    URLSearchParams,
    addEventListener: () => {},
    alert: () => {},
    atob,
    clearInterval: () => {},
    clearTimeout,
    console: { error: () => {}, warn: () => {} },
    document,
    fetch: async (
      url: string,
      init?: { body?: unknown; headers?: Record<string, string>; method?: string }
    ) => {
      requests.push({
        url,
        body: init?.body,
        headers: init?.headers,
        method: init?.method ?? 'GET',
      });
      const custom = options.fetch?.(url);
      if (custom) return custom;
      if (url.includes('/api/chat/config')) {
        return Response.json({
          title: 'Chat',
          color: '#112233',
          greeting: 'Hi',
          ...options.config,
        });
      }
      if (url.includes('/api/chat/history')) {
        return Response.json({ messages: options.history ?? [] });
      }
      return Response.json({ threadId: 'thread-1' });
    },
    localStorage: memory(storage),
    location: { hostname: options.hostname ?? 'shop.test' },
    matchMedia: () => ({ addEventListener: () => {}, matches: false }),
    open: (...args: unknown[]) => void opened.push(args),
    removeEventListener: () => {},
    requestAnimationFrame: () => {},
    sessionStorage: memory({}),
    setInterval: () => 0,
    setTimeout,
    ...options.window,
  };
  window.window = window;

  // The same rule as a page with a strict CSP: no eval, no new Function
  const context = vm.createContext(window, { codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(readFileSync(BUNDLE, 'utf8'), context);
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  await settle();

  const find = (selector: string) => document.body.querySelector(selector);
  await find('.orkify-launcher')?.fire('click');
  await settle();

  return {
    body: document.body,
    clicks: page.clicks,
    elements: page.elements,
    find,
    findAll: (selector: string) => document.body.querySelectorAll(selector),
    head: document.head,
    opened,
    requests,
    settle,
    window,
  };
}
