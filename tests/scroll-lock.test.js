const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createInjectorWorld } = require('./helpers/injector-world.js');

const interceptorSource = fs.readFileSync(path.join(__dirname, '..', 'content', 'interceptor.js'), 'utf8');

function createScrollablePage() {
  const calls = [];
  const listeners = [];

  class FakeElement {
    constructor(name) {
      this.name = name;
      this._scrollTop = 0;
    }
    scrollIntoView(...args) { calls.push({ target: this.name, method: 'scrollIntoView', args }); }
    scrollTo(...args) { calls.push({ target: this.name, method: 'scrollTo', args }); }
    scroll(...args) { calls.push({ target: this.name, method: 'scroll', args }); }
    scrollBy(...args) { calls.push({ target: this.name, method: 'scrollBy', args }); }
    get scrollTop() { return this._scrollTop; }
    set scrollTop(v) {
      this._scrollTop = v;
      calls.push({ target: this.name, method: 'scrollTop', args: [v] });
    }
  }

  class FakeHTMLElement extends FakeElement {
    focus(opts) { calls.push({ target: this.name, method: 'focus', args: [opts] }); }
  }

  const documentElement = new FakeHTMLElement('html');
  const body = new FakeHTMLElement('body');
  const innerDiv = new FakeHTMLElement('div');

  class FakeXHR {
    open() {}
    send() {}
    addEventListener() {}
  }

  const page = {
    XMLHttpRequest: FakeXHR,
    Request: class Request { constructor(url) { this.url = url; } },
    URL,
    Element: FakeElement,
    HTMLElement: FakeHTMLElement,
    document: { documentElement, body, scrollingElement: documentElement },
    console: { log() {}, warn() {}, error() {} },
    fetch: async () => ({ status: 200, ok: true, clone: () => ({ json: async () => ({}) }) }),
    postMessage() {},
    addEventListener(type, fn) { if (type === 'message') listeners.push(fn); },
    scrollTo(...args) { calls.push({ target: 'window', method: 'scrollTo', args }); },
    scroll(...args) { calls.push({ target: 'window', method: 'scroll', args }); },
    scrollBy(...args) { calls.push({ target: 'window', method: 'scrollBy', args }); }
  };
  page.window = page;

  vm.createContext(page);
  vm.runInContext(interceptorSource, page, { filename: 'interceptor.js' });

  const win = vm.runInContext('window', page);
  const sendLock = (locked, { source = 'SHOPEE_SCRAPER_INJECTOR', fromWindow = true } = {}) => {
    const ev = {
      source: fromWindow ? win : {},
      data: { source, type: 'scroll_lock', locked }
    };
    listeners.forEach((fn) => fn(ev));
  };

  return { page, calls, documentElement, body, innerDiv, sendLock };
}

// ── interceptor.js: scroll lock di page context ──

test('interceptor scroll lock: saat tidak dikunci semua scroll berjalan normal', () => {
  const { page, calls, documentElement, innerDiv } = createScrollablePage();
  page.window.scrollTo(0, 500);
  innerDiv.scrollIntoView();
  documentElement.scrollTop = 300;
  innerDiv.focus();

  assert.equal(calls.length, 4);
  assert.equal(documentElement.scrollTop, 300);
  assert.equal(calls[3].args[0], undefined);
});

test('interceptor scroll lock: saat dikunci scroll programatik halaman ditahan, container dalam tetap bebas', () => {
  const { page, calls, documentElement, body, innerDiv, sendLock } = createScrollablePage();
  sendLock(true);

  page.window.scrollTo(0, 800);
  page.window.scroll(0, 900);
  page.window.scrollBy(0, 100);
  innerDiv.scrollIntoView({ block: 'center' });
  documentElement.scrollTo(0, 500);
  documentElement.scrollTop = 400;
  body.scrollTop = 400;

  assert.equal(calls.length, 0, 'semua scroll halaman harus ditahan');

  // Container internal (bukan html/body) tetap boleh di-scroll
  innerDiv.scrollTo(0, 50);
  innerDiv.scrollTop = 60;
  assert.equal(calls.length, 2);
  assert.equal(innerDiv.scrollTop, 60);

  // focus() dipaksa preventScroll: true
  innerDiv.focus();
  assert.equal(calls[2].args[0]?.preventScroll, true);
});

test('interceptor scroll lock: setelah dilepas scroll kembali normal', () => {
  const { page, calls, documentElement, sendLock } = createScrollablePage();
  sendLock(true);
  page.window.scrollTo(0, 500);
  assert.equal(calls.length, 0);

  sendLock(false);
  page.window.scrollTo(0, 500);
  documentElement.scrollTop = 250;
  assert.equal(calls.length, 2);
  assert.equal(documentElement.scrollTop, 250);
});

test('interceptor scroll lock: pesan dari sumber asing diabaikan', () => {
  const { page, calls, sendLock } = createScrollablePage();
  sendLock(true, { source: 'OTHER_SOURCE' });
  sendLock(true, { fromWindow: false });
  page.window.scrollTo(0, 100);
  assert.equal(calls.length, 1);
});

// ── injector.js: klik tab & pagination tanpa scroll layar ──

test('FETCH_REVIEWS tidak memanggil scrollTo/scrollIntoView dan mengunci/melepas scroll lock', async () => {
  const world = createInjectorWorld();
  let btnScrolled = 0;
  let seq = 0;

  const btn = {
    disabled: false,
    firstElementChild: null,
    classList: { contains: () => false },
    closest: () => null,
    getAttribute: () => null,
    getBoundingClientRect: () => ({ width: 20, height: 20 }),
    scrollIntoView() { btnScrolled++; },
    dispatchEvent() {},
    click() {
      world.clicks++;
      if (world.clicks <= 2) {
        world.postFromInterceptor('reviews', {
          data: { ratings: [{ rating_id: `r${++seq}`, rating_star: 5, comment: 'bagus' }] }
        });
      }
    }
  };
  world.selectors['button.shopee-icon-button--right'] = [btn];

  await world.flush();
  world.timerMode = 'immediate';
  assert.deepEqual(world.sendMessage({ action: 'FETCH_REVIEWS' }), { status: 'processing' });
  await world.flush(600);
  world.dispose();

  assert.equal(world.scrollCalls.length, 0, 'window.scrollTo tidak boleh dipanggil');
  assert.equal(btnScrolled, 0, 'targetBtn.scrollIntoView tidak boleh dipanggil');

  const lockMsgs = world.postedMessages.filter((m) => m && m.source === 'SHOPEE_SCRAPER_INJECTOR' && m.type === 'scroll_lock');
  assert.ok(lockMsgs.length >= 2, 'scroll_lock harus dikirim saat mulai dan selesai');
  assert.equal(lockMsgs[0].locked, true, 'scroll_lock diaktifkan saat mulai');
  assert.equal(lockMsgs[lockMsgs.length - 1].locked, false, 'scroll_lock dilepas saat selesai');
});

test('CLICK_REVIEW_TABS tidak memanggil scrollIntoView dan melepas scroll lock setelah selesai', async () => {
  const world = createInjectorWorld();
  let sectionScrolled = 0;
  let tabClicks = 0;

  world.context.document.querySelector = (sel) => {
    if (sel.includes('product-rating')) {
      return { scrollIntoView() { sectionScrolled++; } };
    }
    return null;
  };

  const makeTab = (label) => ({
    textContent: label,
    click() { tabClicks++; }
  });
  world.selectors['.product-ratings .product-rating-overview__filter--all'] = [
    makeTab('Semua'),
    makeTab('5 Bintang')
  ];

  await world.flush();
  world.timerMode = 'immediate';
  assert.deepEqual(world.sendMessage({ action: 'CLICK_REVIEW_TABS' }), { status: 'clicking' });
  await world.flush(200);
  world.dispose();

  assert.equal(sectionScrolled, 0, 'reviewSection.scrollIntoView tidak boleh dipanggil');
  assert.equal(world.scrollCalls.length, 0, 'window.scrollTo tidak boleh dipanggil');
  assert.ok(tabClicks >= 2, 'tab review tetap diklik');

  const lockMsgs = world.postedMessages.filter((m) => m && m.source === 'SHOPEE_SCRAPER_INJECTOR' && m.type === 'scroll_lock');
  assert.ok(lockMsgs.length >= 2);
  assert.equal(lockMsgs[0].locked, true);
  assert.equal(lockMsgs[lockMsgs.length - 1].locked, false);
});
