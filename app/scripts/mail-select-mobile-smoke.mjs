#!/usr/bin/env node
/**
 * Headless-Chrome end-to-end test for Mail multi-select, Gmail/split layout,
 * pagination ("Load more") and the mobile master/detail shell (task-57).
 *
 * Starts a disposable server on the freshly built client (`pnpm build`, served
 * from dist/client), signs in through the real login endpoint, seeds 55 inbox
 * messages over real SMTP (including a thread that spans the page boundary, an
 * HTML mail with an attachment and a calendar invite), injects the session
 * cookie into Chrome and drives the real React UI:
 *
 *   gmail layout (default, 1440×900)
 *     single full-width list, no reading pane, Gmail-like flat rows: checkbox,
 *     star, sender + avatar, subject + preview, right-aligned time, paperclip /
 *     calendar icons, category chips, unread bold + tint. Toolbar select-all /
 *     count / refresh. "Showing 50 of 55 messages" footer + Load more appends
 *     page 2 (thread split across the boundary merges, no duplicate rows);
 *     reader opens in the content area (shell topbar/sidebar kept) with Back preserving list state; row
 *     star; multi-select (checkbox, Shift range on checkbox and row, header
 *     select-all/indeterminate, Mark read/unread, Star/Unstar, Move to, Delete,
 *     Clear, Esc, clears on folder/category/search change); category filter +
 *     search reset pagination; bulk actions refresh the loaded window.
 *     Screenshots: mail-gmail.png, mail-load-more.png, mail-gmail-reader.png,
 *     mail-multiselect.png.
 *
 *   split layout (Settings → Mail)
 *     two panes (list + reading pane), auto-opened reader, no Back, Load more
 *     and bulk actions work, row star absent, reader star works; live switch via
 *     the `dino-mail:mail-prefs-changed` event; PUT + reload persistence.
 *
 *   per-account layout
 *     second mailbox starts on default gmail; saving split for it leaves the
 *     owner on gmail; the topbar switcher brings each mailbox's own layout back.
 *
 *   mobile (390×844, touch, DPR 2) + tablet (768×1024)
 *     off-canvas drawer (hamburger, backdrop/Esc/navigation close), condensed
 *     topbar with full-width search, full-width Gmail rows, always-visible
 *     checkboxes/star, Load more, content-area reader (topbar kept) with prominent Back
 *     preserving selection/scroll/loaded pages, drawer, full-window compose that
 *     sends, search, dark theme readability, split layout still list + pane
 *     reader on mobile/tablet. Screenshots: mobile-mail-list.png,
 *     mobile-mail-loadmore.png, mobile-mail-select.png, mobile-mail-reader.png,
 *     mobile-drawer.png, mobile-compose.png, mobile-mail-dark.png,
 *     tablet-mail.png.
 *
 *   other screens at 390px
 *     /calendar, /admin, /admin/forms, /admin/accounts, /admin/domains,
 *     /settings, /booking: no document-level horizontal overflow.
 *
 * Run from the app directory after `pnpm build`:
 *
 *   node scripts/mail-select-mobile-smoke.mjs
 *
 * Env:
 *   CHROME_PATH       overrides the Chrome binary
 *   SCREENSHOT_DIR    overrides the screenshot directory (default ../docs/screens)
 */

import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import net from 'node:net';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import nodemailer from 'nodemailer';

const APP_DIR = process.cwd();
const RUN = randomBytes(4).toString('hex');
const DATA_DIR = path.join(APP_DIR, 'data', `mail-select-mobile-smoke-${RUN}`);
const DB_PATH = path.join(DATA_DIR, 'mail.db');
const SESSION_SECRET = randomBytes(24).toString('hex');
const SESSION_COOKIE = 'morrow_session';
const ACCOUNT_COOKIE = 'morrow_account';
const OWNER_EMAIL = 'adrian@mail.staticlabs.ro';
const OWNER_NAME = 'Adrian';
const OWNER_PASSWORD = 'owner-pass-123';
const CHROME =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR ?? path.resolve(APP_DIR, '..', 'docs', 'screens');
const SHOTS = {
  gmail: path.join(SCREENSHOT_DIR, 'mail-gmail.png'),
  loadMore: path.join(SCREENSHOT_DIR, 'mail-load-more.png'),
  gmailReader: path.join(SCREENSHOT_DIR, 'mail-gmail-reader.png'),
  multiselect: path.join(SCREENSHOT_DIR, 'mail-multiselect.png'),
  mobileList: path.join(SCREENSHOT_DIR, 'mobile-mail-list.png'),
  mobileLoadMore: path.join(SCREENSHOT_DIR, 'mobile-mail-loadmore.png'),
  mobileSelect: path.join(SCREENSHOT_DIR, 'mobile-mail-select.png'),
  mobileReader: path.join(SCREENSHOT_DIR, 'mobile-mail-reader.png'),
  mobileDrawer: path.join(SCREENSHOT_DIR, 'mobile-drawer.png'),
  mobileCompose: path.join(SCREENSHOT_DIR, 'mobile-compose.png'),
  composeResize: path.join(SCREENSHOT_DIR, 'compose-resize.png'),
  mailSplit: path.join(SCREENSHOT_DIR, 'mail-split.png'),
  trashEmpty: path.join(SCREENSHOT_DIR, 'trash-empty-list.png'),
  trashEmptyConfirm: path.join(SCREENSHOT_DIR, 'trash-empty-confirm.png'),
  mobileDark: path.join(SCREENSHOT_DIR, 'mobile-mail-dark.png'),
  tablet: path.join(SCREENSHOT_DIR, 'tablet-mail.png'),
};

const HTML_SUBJECT = 'Welcome to the new reader';
const INVITE_SUBJECT = 'Invite: Coffee chat';
const REPLY_SUBJECT = 'Re: Thread across pages';
const FILLERS = 44;
const TOTAL = 1 + 7 + 1 + 1 + FILLERS + 1; // root + 7 plain + HTML + invite + fillers + reply = 55

const failures = [];

function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
    return true;
  }
  const suffix =
    detail === undefined ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
  failures.push(`${name}${suffix}`);
  console.log(`  FAIL ${name}${suffix}`);
  return false;
}

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const {port} = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function freePorts(count) {
  const ports = new Set();
  while (ports.size < count) ports.add(await freePort());
  return [...ports];
}

async function waitForHttp(url, timeoutMs = 60000) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await sleep(200);
  }
  throw new Error(`server did not become ready: ${lastError}`);
}

async function waitForTcp(port, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const connected = await new Promise(resolve => {
      const socket = net.createConnection({host: '127.0.0.1', port});
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => {
        socket.destroy();
        resolve(false);
      });
    });
    if (connected) return;
    await sleep(150);
  }
  throw new Error(`port ${port} did not open`);
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await withTimeout(
      new Promise((resolve, reject) => {
        this.ws.addEventListener('open', () => resolve());
        this.ws.addEventListener('error', event =>
          reject(new Error(`CDP socket error: ${event.message ?? 'unknown'}`)),
        );
      }),
      15000,
      'CDP websocket open',
    );
    this.ws.addEventListener('message', event => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.id === undefined) {
        if (message.method === 'Runtime.exceptionThrown' || message.method === 'Runtime.consoleAPICalled') {
          this.events.push(message);
        }
        return;
      }
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
      else waiter.resolve(message.result);
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    const call = new Promise((resolve, reject) => {
      this.pending.set(id, {resolve, reject, method});
      this.ws.send(JSON.stringify({id, method, params}));
    });
    return withTimeout(call, 20000, `CDP ${method}`).catch(error => {
      this.pending.delete(id);
      throw error;
    });
  }

  async evaluate(expression, {awaitPromise = false} = {}) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(`page exception: ${result.exceptionDetails.text ?? 'unknown'}`);
    }
    return result.result?.value;
  }

  async waitForJs(label, expression, timeoutMs = 15000) {
    const started = Date.now();
    let last;
    while (Date.now() - started < timeoutMs) {
      try {
        last = await this.evaluate(expression);
        if (last) return last;
      } catch (error) {
        last = error.message;
      }
      await sleep(120);
    }
    throw new Error(`timed out waiting for ${label} (last=${JSON.stringify(last)})`);
  }

  async screenshot(file) {
    const shot = await this.send('Page.captureScreenshot', {format: 'png'});
    writeFileSync(file, Buffer.from(shot.data, 'base64'));
    return file;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

async function pageWebSocketUrl(port) {
  const started = Date.now();
  while (Date.now() - started < 20000) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (response.ok) {
        const targets = await response.json();
        const page = targets.find(target => target.type === 'page');
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {
      // Chrome not listening yet
    }
    await sleep(150);
  }
  throw new Error('Chrome devtools endpoint did not come up');
}

function responseSetCookies(response) {
  return typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') ?? ''];
}

function cookieFromResponse(response) {
  for (const value of responseSetCookies(response)) {
    const match = /morrow_session=([^;]+)/.exec(value);
    if (match) return match[1];
  }
  return '';
}

function accountCookiePair(response) {
  for (const value of responseSetCookies(response)) {
    const match = /(?:^|\s)(morrow_account=[^;]+)/.exec(value);
    if (match) return match[1];
  }
  return '';
}

function combineCookies(...pairs) {
  return pairs.filter(Boolean).join('; ');
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function sealCookie(token) {
  const signature = createHmac('sha256', SESSION_SECRET).update(token).digest('base64url');
  return `${token}.${signature}`;
}

function issueSession(db, accountId) {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare(
    `INSERT INTO sessions (id, account_id, token_hash, created_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), accountId, hashToken(token), now, now + 24 * 60 * 60 * 1000, '127.0.0.1', 'mail-select-mobile-smoke');
  return `${SESSION_COOKIE}=${sealCookie(token)}`;
}

async function waitForApi(label, fn, timeoutMs = 15000) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (error) {
      last = error.message;
    }
    await sleep(120);
  }
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

/**
 * Page-side helpers installed after every navigation. Everything is DOM-driven
 * so the test exercises the same handlers a user does (click / input / key).
 */
const PAGE_HELPERS = `
  window.__subjects = () => [...document.querySelectorAll('.mailcard .subj')].map(el => el.textContent.trim());
  window.__rows = () => [...document.querySelectorAll('.mailcard')];
  window.__row = subject => window.__rows().find(row => (row.querySelector('.subj')?.textContent ?? '').includes(subject)) ?? null;
  window.__rowCheck = subject => window.__row(subject)?.querySelector('input.selinput') ?? null;
  window.__clickRow = subject => { const row = window.__row(subject); if (!row) return false; row.click(); return true; };
  window.__toggleRow = subject => { const input = window.__rowCheck(subject); if (!input) return false; input.click(); return true; };
  window.__toggleIndex = index => { const input = window.__rows()[index]?.querySelector('input.selinput'); if (!input) return false; input.click(); return true; };
  window.__shiftRow = subject => { const row = window.__row(subject); if (!row) return false; row.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, shiftKey: true})); return true; };
  window.__shiftCheck = subject => { const input = window.__rowCheck(subject); if (!input) return false; input.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, shiftKey: true})); return true; };
  window.__shiftCheckIndex = index => { const input = window.__rows()[index]?.querySelector('input.selinput'); if (!input) return false; input.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, shiftKey: true})); return true; };
  window.__shiftRowIndex = index => { const row = window.__rows()[index]; if (!row) return false; row.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, shiftKey: true})); return true; };
  window.__headCheck = () => document.querySelector('.listhead input.selinput[data-sel="all"]');
  window.__clickHead = () => { const el = window.__headCheck(); if (!el) return false; el.click(); return true; };
  window.__clickClear = () => { const btn = document.querySelector('.selclear'); if (!btn) return false; btn.click(); return true; };
  window.__selCount = () => document.querySelector('.selcount')?.textContent?.trim() ?? '';
  window.__selbarVisible = () => !!document.querySelector('.selbar');
  window.__pickedSubjects = () => [...document.querySelectorAll('.mailcard.picked')].map(row => row.querySelector('.subj')?.textContent?.trim() ?? '');
  window.__unreadSubjects = () => [...document.querySelectorAll('.mailcard.unread')].map(row => row.querySelector('.subj')?.textContent?.trim() ?? '');
  window.__rowUnread = subject => window.__row(subject)?.classList.contains('unread') ?? false;
  window.__rowInfo = subject => {
    const row = window.__row(subject);
    if (!row) return null;
    const who = row.querySelector('.who');
    return {
      unread: row.classList.contains('unread'),
      picked: row.classList.contains('picked'),
      selected: row.classList.contains('sel'),
      gmailRow: row.classList.contains('gmail-row'),
      hasStar: !!row.querySelector('.rowstar'),
      starOn: !!row.querySelector('.rowstar.on'),
      starTitle: row.querySelector('.rowstar')?.getAttribute('title') ?? '',
      cal: !!row.querySelector('.rowicon.cal'),
      clip: !!row.querySelector('.rowicon.clip'),
      attachmentAttr: row.getAttribute('data-has-attachments'),
      calendarAttr: row.getAttribute('data-has-calendar'),
      tags: [...row.querySelectorAll('.tag')].map(tag => tag.textContent.replace(/\\s+/g, ' ').trim()),
      senderWeight: who ? getComputedStyle(who).fontWeight : null,
      subjectWeight: getComputedStyle(row.querySelector('.subj')).fontWeight,
      hasAvatar: !!row.querySelector('.av'),
    };
  };
  window.__clickRowStar = subject => { const btn = window.__row(subject)?.querySelector('.rowstar'); if (!btn) return false; btn.click(); return true; };
  window.__selButton = label => [...document.querySelectorAll('.selbar button')].find(btn => btn.textContent.replace(/\\s+/g, ' ').trim().toLowerCase() === label.toLowerCase()) ?? null;
  window.__clickSelButton = label => { const btn = window.__selButton(label); if (!btn) return false; btn.click(); return true; };
  window.__selButtonDisabled = label => { const btn = window.__selButton(label); return btn ? btn.disabled : null; };
  window.__bulkMove = target => { const sel = document.querySelector('.selbar select.selmove'); if (!sel) return false; sel.value = target; sel.dispatchEvent(new Event('change', {bubbles: true})); return true; };
  window.__bulkMoveOptions = () => [...document.querySelectorAll('.selbar select.selmove option')].map(opt => ({value: opt.value, label: opt.textContent.trim(), disabled: opt.disabled}));
  window.__footer = () => ({
    text: document.querySelector('.listfoot-info')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
    loadMore: !!document.querySelector('.listfoot .loadmore'),
    loadMoreDisabled: document.querySelector('.listfoot .loadmore')?.disabled ?? null,
    error: document.querySelector('.listfoot-error')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
    present: !!document.querySelector('.listfoot'),
  });
  window.__clickLoadMore = () => { const btn = document.querySelector('.listfoot .loadmore'); if (!btn || btn.disabled) return false; btn.click(); return true; };
  window.__footerInView = () => { const el = document.querySelector('.listfoot'); if (!el) return false; const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight + 1; };
  window.__scrollCards = top => { const cards = document.querySelector('.cards'); if (!cards) return null; cards.scrollTop = top; return cards.scrollTop; };
  window.__cardsScroll = () => document.querySelector('.cards')?.scrollTop ?? 0;
  window.__nav = label => [...document.querySelectorAll('.side .nav')].find(nav => nav.textContent.replace(/\\s+/g, ' ').trim().startsWith(label)) ?? null;
  window.__sideCount = label => { const nav = window.__nav(label); const cnt = nav?.querySelector('.cnt'); return cnt ? Number(cnt.textContent.trim()) : 0; };
  window.__clickNav = label => { const nav = window.__nav(label); if (!nav) return false; nav.click(); return true; };
  window.__navLabels = () => [...document.querySelectorAll('.side .nav')].map(nav => nav.textContent.replace(/\\s+/g, ' ').trim());
  window.__listTitle = () => document.querySelector('.listhead .ltitle')?.textContent?.trim() ?? '';
  window.__listheadCounts = () => [...document.querySelectorAll('.listhead .count')].map(el => el.textContent.trim());
  window.__categoryChip = () => document.querySelector('.listhead .cat-chip')?.textContent?.replace(/\\s+/g, ' ').trim() ?? null;
  window.__setValue = (el, value) => {
    if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (!setter) return false;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', {bubbles: true}));
    return true;
  };
  window.__setSearch = value => window.__setValue(document.querySelector('#mm-search'), value);
  window.__setComposeField = (index, value) => window.__setValue(document.querySelectorAll('.composer .f-row input')[index], value);
  window.__setComposeBody = value => window.__setValue(document.querySelector('.composer textarea'), value);
  window.__clickComposeSend = () => {
    const btn = [...document.querySelectorAll('.composer button')].find(b => b.textContent.trim() === 'Send');
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  };
  window.__switchAccount = () => { document.querySelector('.mb-switch')?.click(); return true; };
  window.__pickAccount = email => { const option = [...document.querySelectorAll('.mb-menu [role="option"]')].find(btn => btn.textContent.includes(email)); if (!option) return false; option.click(); return true; };
  window.__actingEmail = () => document.querySelector('.mb-switch b')?.textContent?.trim() ?? '';
  window.__dispatchLayout = layout => { window.dispatchEvent(new CustomEvent('dino-mail:mail-prefs-changed', {detail: {layout}})); return true; };
  window.__rect = el => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height};
  };
  window.__overflow = () => ({
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    docScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
    docClientWidth: document.documentElement.clientWidth,
  });
  window.__layoutInfo = () => {
    const list = document.querySelector('.list');
    const reader = document.querySelector('.reader');
    const side = document.querySelector('.side');
    const menu = document.querySelector('.menubtn');
    const search = document.querySelector('#mm-search');
    const cards = document.querySelector('.cards');
    const rowCheck = document.querySelector('.mailcard .rowcheck');
    const rowStar = document.querySelector('.mailcard .rowstar');
    const back = document.querySelector('.mback');
    const mback = document.querySelector('.mback');
    return {
      list: window.__rect(list),
      listGmail: list?.classList.contains('gmail') ?? false,
      rows: document.querySelectorAll('.mailcard').length,
      gmailRows: document.querySelectorAll('.mailcard.gmail-row').length,
      reader: reader
        ? {display: getComputedStyle(reader).display, position: getComputedStyle(reader).position, rect: window.__rect(reader), open: reader.classList.contains('open')}
        : null,
      readerTitle: document.querySelector('.reader .rsubj')?.textContent?.trim() ?? '',
      readerText: document.querySelector('.reader')?.innerText?.slice(0, 160) ?? '',
      side: window.__rect(side),
      menuDisplay: menu ? getComputedStyle(menu).display : null,
      menu: window.__rect(menu),
      searchDisplay: search ? getComputedStyle(search).display : null,
      search: window.__rect(search),
      topbar: window.__rect(document.querySelector('.topbar')),
      cardsScrollTop: cards?.scrollTop ?? 0,
      rowCheckOpacity: rowCheck ? getComputedStyle(rowCheck).opacity : null,
      rowCheck: window.__rect(rowCheck),
      rowStar: rowStar ? window.__rect(rowStar) : null,
      backDisplay: mback ? getComputedStyle(mback).display : null,
      overflow: window.__overflow(),
    };
  };
  window.__readerInfo = () => {
    const reader = document.querySelector('.reader');
    if (!reader) return null;
    const style = getComputedStyle(reader);
    const back = document.querySelector('.mback');
    const frame = reader.querySelector('.mv-html-frame');
    const R = window.__rect;
    return {
      open: reader.classList.contains('open'),
      display: style.display,
      position: style.position,
      background: style.backgroundColor,
      rect: R(reader),
      topbar: R(document.querySelector('.topbar')),
      side: R(document.querySelector('.side')),
      sideDisplay: (() => { const el = document.querySelector('.side'); return el ? getComputedStyle(el).display : null; })(),
      list: R(document.querySelector('.list')),
      listDisplay: (() => { const el = document.querySelector('.list'); return el ? getComputedStyle(el).display : null; })(),
      scrollWidth: reader.scrollWidth,
      clientWidth: reader.clientWidth,
      scrollTop: reader.scrollTop,
      subject: reader.querySelector('.rsubj')?.textContent?.trim() ?? '',
      countText: reader.querySelector('.rmeta')?.textContent?.replace(/\\s+/g, ' ').trim().slice(0, 80) ?? '',
      readerAvatars: [...reader.querySelectorAll('.mv-av')].map(av => ({cls: av.className, img: !!av.querySelector('img'), hasImg: av.classList.contains('has-img')})),
      back: back ? {display: getComputedStyle(back).display, rect: R(back), rects: back.getClientRects().length} : null,
      frame: frame ? {rect: R(frame), height: frame.getBoundingClientRect().height} : null,
      attachments: [...reader.querySelectorAll('a.attach')].map(a => ({text: a.textContent.replace(/\\s+/g, ' ').trim(), rect: R(a)})),
      tools: [...reader.querySelectorAll('.rtool button, .rtool select')].map(el => ({
        text: (el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().slice(0, 26),
        title: el.getAttribute('title') ?? '',
        disabled: el.disabled ?? false,
        rect: R(el),
      })),
    };
  };
  window.__iframeText = () => {
    const frame = document.querySelector('.reader .mv-html-frame');
    return frame?.contentDocument?.body?.innerText ?? '';
  };
  window.__drawerLayout = () => {
    const side = document.querySelector('.side');
    const backdrop = document.querySelector('.side-backdrop');
    const menu = document.querySelector('.menubtn');
    return {
      open: side?.classList.contains('open') ?? false,
      side: window.__rect(side),
      backdrop: window.__rect(backdrop),
      backdropDisplay: backdrop ? getComputedStyle(backdrop).display : null,
      menuExpanded: menu?.getAttribute('aria-expanded') ?? null,
      navLabels: window.__navLabels(),
      compose: window.__rect(document.querySelector('.side .compose')),
      overflow: window.__overflow(),
    };
  };
  window.__composeLayout = () => {
    const overlay = document.querySelector('.overlay.compose-overlay.on');
    if (!overlay) return null;
    const composer = overlay.querySelector('.composer');
    const wrapper = overlay.querySelector('.composer-wrap');
    const handle = overlay.querySelector('.composer-resize');
    const arc = overlay.querySelector('.composer-resize-arc');
    const R = window.__rect;
    const send = [...(composer?.querySelectorAll('button') ?? [])].find(b => b.textContent.trim() === 'Send');
    return {
      overlay: R(overlay),
      wrapper: R(wrapper),
      composer: R(composer),
      composerDisplay: composer ? getComputedStyle(composer).display : null,
      title: composer?.querySelector('.ch span')?.textContent?.trim() ?? '',
      fields: [...(composer?.querySelectorAll('.f-row input') ?? [])].map(el => R(el)),
      textarea: R(composer?.querySelector('textarea')),
      send: R(send),
      sendDisabled: send ? send.disabled : null,
      scrollWidth: composer?.scrollWidth ?? 0,
      clientWidth: composer?.clientWidth ?? 0,
      handle: handle
        ? {
            display: getComputedStyle(handle).display,
            cursor: getComputedStyle(handle).cursor,
            rect: R(handle),
          }
        : null,
      arc: arc
        ? {
            rect: R(arc),
            stroke: getComputedStyle(arc).stroke,
            strokeWidth: parseFloat(getComputedStyle(arc).strokeWidth),
            opacity: parseFloat(getComputedStyle(arc).opacity),
          }
        : null,
      accent: handle ? getComputedStyle(handle).color : null,
      storedSize: (() => {
        try {
          const raw = localStorage.getItem('dino-mail:compose-size:v1');
          return raw ? JSON.parse(raw) : null;
        } catch {
          return null;
        }
      })(),
      overflow: window.__overflow(),
      drawerOpen: document.querySelector('.side')?.classList.contains('open') ?? false,
    };
  };
  window.__checkCenterOffsets = (limit = 8) => {
    const centerY = el => {
      const r = el.getBoundingClientRect();
      return (r.top + r.bottom) / 2;
    };
    const rows = [...document.querySelectorAll('.mailcard')].slice(0, limit);
    return {
      rows: rows.length,
      offsets: rows.map(row => {
        const box = row.querySelector('.selbox');
        if (!box) return null;
        return Math.round((centerY(box) - centerY(row)) * 10) / 10;
      }),
      heights: rows.map(row => Math.round(row.getBoundingClientRect().height)),
      visible: rows.map(row => {
        const wrap = row.querySelector('.rowcheck');
        return wrap ? getComputedStyle(wrap).opacity : null;
      }),
    };
  };
  window.__trashLayout = () => {
    const bar = document.querySelector('[data-trash-bar]');
    const btn = document.querySelector('[data-trash-bar] [data-action="empty-trash"]');
    const modal = document.querySelector('[data-modal="empty-trash"]');
    const card = modal?.querySelector('.modal-card');
    const R = window.__rect;
    const modalBtn = action => {
      const b = modal?.querySelector('[data-action="' + action + '"]');
      return b
        ? {text: b.textContent.replace(/\\s+/g, ' ').trim(), rect: R(b), disabled: b.disabled ?? false, visible: !!b.offsetParent}
        : null;
    };
    return {
      bar: R(bar),
      barDisplay: bar ? getComputedStyle(bar).display : null,
      note: bar?.querySelector('.trashbar-note')?.textContent?.trim() ?? '',
      button: btn
        ? {text: btn.textContent.replace(/\\s+/g, ' ').trim(), rect: R(btn), disabled: btn.disabled ?? false, visible: !!btn.offsetParent}
        : null,
      modal: modal
        ? {
            rect: R(card),
            title: modal.querySelector('h2')?.textContent?.trim() ?? '',
            subtitle: modal.querySelector('.modal-head-sub')?.textContent?.trim() ?? '',
            body: modal.querySelector('.trash-confirm')?.innerText?.replace(/\\s+/g, ' ').trim().slice(0, 260) ?? '',
            confirm: modalBtn('confirm-empty-trash'),
            cancel: modalBtn('cancel-empty-trash'),
          }
        : null,
      readerOpen: !!document.querySelector('.reader.open'),
      rows: document.querySelectorAll('.mailcard').length,
      listTitle: document.querySelector('.ltitle')?.textContent?.trim() ?? '',
      error: document.querySelector('[role="alert"]')?.textContent?.trim() ?? null,
      overflow: window.__overflow(),
    };
  };
  window.__contrast = selector => {
    const el = document.querySelector(selector);
    if (!el) return null;
    const parse = value => {
      const m = /rgba?\\(([^)]+)\\)/.exec(value || '');
      if (!m) return null;
      const parts = m[1].split(',').map(Number);
      return {r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1};
    };
    const over = (top, bottom) => ({
      r: top.r * top.a + bottom.r * (1 - top.a),
      g: top.g * top.a + bottom.g * (1 - top.a),
      b: top.b * top.a + bottom.b * (1 - top.a),
      a: 1,
    });
    const bgOf = node => {
      const layers = [];
      let current = node;
      while (current && current !== document.documentElement) {
        const c = parse(getComputedStyle(current).backgroundColor);
        if (c && c.a > 0) {
          layers.push(c);
          if (c.a >= 0.99) break;
        }
        current = current.parentElement;
      }
      let bg = {r: 255, g: 255, b: 255, a: 1};
      for (let i = layers.length - 1; i >= 0; i -= 1) bg = over(layers[i], bg);
      return bg;
    };
    const lum = c => {
      const f = v => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
    };
    const bg = bgOf(el);
    const fg = over(parse(getComputedStyle(el).color) ?? {r: 0, g: 0, b: 0, a: 1}, bg);
    const l1 = lum(fg);
    const l2 = lum(bg);
    return {
      ratio: Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100,
      fg: getComputedStyle(el).color,
      bg: 'rgb(' + Math.round(bg.r) + ', ' + Math.round(bg.g) + ', ' + Math.round(bg.b) + ')',
      bgLum: Math.round(l2 * 1000) / 1000,
      theme: document.querySelector('.app')?.getAttribute('data-theme') ?? null,
    };
  };
`;

/** Navigates and waits for a ready expression, then reinstalls page helpers. */
async function goto(cdp, url, ready, timeoutMs = 30000) {
  await cdp.send('Page.navigate', {url});
  await cdp.waitForJs('page ready', `document.readyState === 'complete' && (${ready})`, timeoutMs);
  await cdp.evaluate(PAGE_HELPERS);
}

async function pressEscape(cdp) {
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Escape',
    code: 'Escape',
    windowsVirtualKeyCode: 27,
    nativeVirtualKeyCode: 27,
  });
}

/** Real CDP mouse drag (pointer capture friendly): press, move in steps, release. */
async function mouseDrag(cdp, from, to, steps = 10) {
  await cdp.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: from.x, y: from.y, button: 'none'});
  await sleep(40);
  await cdp.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1});
  await sleep(40);
  for (let i = 1; i <= steps; i += 1) {
    const x = from.x + ((to.x - from.x) * i) / steps;
    const y = from.y + ((to.y - from.y) * i) / steps;
    await cdp.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y, button: 'left', buttons: 1});
    await sleep(18);
  }
  await sleep(60);
  await cdp.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1});
  await sleep(80);
}

/** Real double-click at a point (fires dblclick). */
async function mouseDoubleClick(cdp, point) {
  await cdp.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x: point.x, y: point.y, button: 'none'});
  await cdp.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1});
  await cdp.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1});
  await cdp.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 2});
  await cdp.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 2});
  await sleep(120);
}

async function setViewport(cdp, {width, height, mobile, scale = 1}) {
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: scale,
    mobile,
    screenWidth: width,
    screenHeight: height,
  });
  if (mobile) {
    await cdp.send('Emulation.setTouchEmulationEnabled', {enabled: true, maxTouchPoints: 1});
  } else {
    await cdp.send('Emulation.setTouchEmulationEnabled', {enabled: false});
  }
}

async function main() {
  mkdirSync(DATA_DIR, {recursive: true});
  requireCondition(existsSync(CHROME), `Chrome not found at ${CHROME} (set CHROME_PATH)`);
  requireCondition(
    existsSync(path.join(APP_DIR, 'dist/client/index.html')),
    'dist/client missing: run `pnpm build` first (the disposable server serves the built client)',
  );
  mkdirSync(SCREENSHOT_DIR, {recursive: true});

  const [httpPort, smtpPort, imapPort, submissionPort] = await freePorts(4);
  const appUrl = `http://127.0.0.1:${httpPort}`;
  console.log(`disposable server: http=${httpPort} smtp=${smtpPort} imap=${imapPort} submission=${submissionPort}`);

  const env = {...process.env};
  for (const key of [
    'AUTH_DISABLED',
    'IMAP_TLS_MODE',
    'IMAP_STARTTLS',
    'IMAP_TLS_KEY',
    'IMAP_TLS_CERT',
    'RESEND_API_KEY',
    'SMTP_URL',
    'MAIL_FROM',
    'MAIL_FROM_NAME',
    'MAIL_SIGNATURE_TEXT',
    'BOOKING_SLUG',
    'SENDER_AVATAR_GRAVATAR_BASE',
    'SENDER_AVATAR_FAVICON_BASE',
    'SENDER_AVATAR_TTL_MS',
    'SENDER_AVATAR_NEGATIVE_TTL_MS',
    'SENDER_AVATAR_TIMEOUT_MS',
    'SENDER_AVATAR_MAX_BYTES',
  ]) {
    delete env[key];
  }
  Object.assign(env, {
    PORT: String(httpPort),
    SMTP_IN_PORT: String(smtpPort),
    IMAP_PORT: String(imapPort),
    SUBMISSION_PORT: String(submissionPort),
    MAIL_DB_PATH: DB_PATH,
    ADMIN_EMAIL: OWNER_EMAIL,
    ADMIN_NAME: OWNER_NAME,
    SESSION_SECRET,
    APP_URL: appUrl,
    SEND_PROVIDER: 'local',
    // The smoke seeds 55+ inbound messages from 127.0.0.1 in seconds; the
    // production default SMTP budget (60/10 min per IP) is covered separately
    // in mail-security-smoke.mjs.
    SMTP_IN_RATE_LIMIT_MAX: '100000',
    // No external network in the test: avatar lookups fail fast and fall back to
    // initials, while the owner's uploaded identity image is served internally.
    SENDER_AVATAR_GRAVATAR_BASE: 'http://127.0.0.1:9/gravatar',
    SENDER_AVATAR_FAVICON_BASE: 'http://127.0.0.1:9/ip3',
    SENDER_AVATAR_TIMEOUT_MS: '400',
    SENDER_AVATAR_NEGATIVE_TTL_MS: '60000',
  });

  const server = spawn(process.execPath, ['--import', 'tsx', 'src/server/node.ts'], {
    cwd: APP_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  const collect = chunk => {
    serverLog += chunk.toString();
    if (serverLog.length > 200000) serverLog = serverLog.slice(-100000);
  };
  server.stdout.on('data', collect);
  server.stderr.on('data', collect);
  const serverExited = new Promise(resolve => server.once('exit', (code, signal) => resolve({code, signal})));

  const chromeProfile = mkdtempSync(path.join(tmpdir(), 'dino-mail-select-mobile-'));
  let chrome = null;
  let cdp = null;
  let db = null;
  let inbound = null;

  try {
    await waitForHttp(`${appUrl}/api/health`);
    await waitForTcp(smtpPort);

    db = new DatabaseSync(DB_PATH);
    db.exec('PRAGMA busy_timeout = 5000');

    const api = async (pathname, {method = 'GET', body, cookie, headers = {}} = {}) => {
      const requestHeaders = {...headers};
      if (cookie) requestHeaders.cookie = cookie;
      if (body !== undefined) requestHeaders['content-type'] = 'application/json';
      const response = await fetch(`${appUrl}${pathname}`, {
        method,
        headers: requestHeaders,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      let parsed = null;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      return {status: response.status, body: parsed, headers: response.headers, response};
    };
    const listOf = async (cookie, folder, extra = '') => {
      const result = await api(`/api/mail/list?folder=${folder}${extra}`, {cookie});
      return result.body?.items ?? [];
    };
    const putLayout = async (cookie, layout) => {
      const result = await api('/api/settings/mail', {method: 'PUT', cookie, body: {layout}});
      requireCondition(result.status === 200 && result.body?.layout === layout, `PUT layout ${layout}: ${JSON.stringify(result.body)}`);
      return result.body;
    };

    // ---- owner setup + login + identity avatar + extra mailbox ----------------
    const setup = await api('/api/setup', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    requireCondition(setup.status === 200, `setup failed: ${JSON.stringify(setup.body)}`);
    const login = await api('/api/auth/login', {
      method: 'POST',
      body: {email: OWNER_EMAIL, password: OWNER_PASSWORD},
    });
    requireCondition(login.status === 200, `login failed: ${JSON.stringify(login.body)}`);
    const sessionToken = cookieFromResponse(login.response);
    requireCondition(sessionToken.length > 0, 'login did not return a session cookie');
    const ownerCookie = `${SESSION_COOKIE}=${sessionToken}`;
    const owner = db.prepare('SELECT id, email FROM accounts WHERE email = ?').get(OWNER_EMAIL);
    requireCondition(owner, 'owner row missing');

    const teamCreate = await api('/api/admin/mailboxes', {
      method: 'POST',
      cookie: ownerCookie,
      body: {localPart: 'team', name: 'Team mailbox'},
    });
    requireCondition(teamCreate.status === 201, `team mailbox: ${JSON.stringify(teamCreate.body)}`);
    const teamId = teamCreate.body.item.id;
    const teamEmail = teamCreate.body.item.address;

    const avatarFile = process.env.MAIL_AVATAR_FILE ?? path.join(APP_DIR, 'public', 'apple-touch-icon.png');
    requireCondition(existsSync(avatarFile), `avatar fixture missing at ${avatarFile}`);
    const identity = await api('/api/settings/identity', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {
        displayName: 'Staticlabs',
        signatureText: 'Staticlabs — software that ships.\nhttps://staticlabs.ro',
        avatar: {mimeType: 'image/png', contentBase64: readFileSync(avatarFile).toString('base64')},
      },
    });
    requireCondition(
      identity.status === 200 && identity.body?.hasAvatar === true,
      `owner identity: ${JSON.stringify(identity.body)}`,
    );

    // ---- seed 55 inbox messages over real SMTP --------------------------------
    inbound = nodemailer.createTransport({
      host: '127.0.0.1',
      port: smtpPort,
      secure: false,
      ignoreTLS: true,
      tls: {rejectUnauthorized: false},
      name: 'localhost',
    });
    async function sendInbound({fromName, fromEmail, subject, text, html, attachments, messageId, references}) {
      await inbound.sendMail({
        from: `${fromName} <${fromEmail}>`,
        to: OWNER_EMAIL,
        subject,
        ...(text !== undefined ? {text} : {}),
        ...(html !== undefined ? {html} : {}),
        ...(attachments ? {attachments} : {}),
        ...(messageId ? {messageId} : {}),
        ...(references ? {references} : {}),
        envelope: {from: fromEmail, to: OWNER_EMAIL},
      });
      await sleep(80);
    }

    // Oldest first. The root of the across-pages thread is the oldest message;
    // its reply is the newest, so the two halves sit on opposite pages.
    await sendInbound({
      fromName: 'Thread Starter',
      fromEmail: 'thread@example.org',
      subject: 'Thread across pages',
      text: 'Thread root: this older message lands on page 2.',
      messageId: '<thread-root@dino.test>',
    });
    await sendInbound({
      fromName: 'Roxana Ionescu',
      fromEmail: 'roxana@no-avatar.example',
      subject: 'Invoice question',
      text: 'Hi Adrian,\n\nCould you send the invoice for November? No rush — thanks!\n\nRoxana',
    });
    await sendInbound({
      fromName: 'Acme Support',
      fromEmail: 'support@acme.example',
      subject: 'Your invoice is ready',
      text: 'Hi Adrian, your invoice for November is ready. Amount: RON 1,250.00.',
    });
    await sendInbound({
      fromName: 'Team',
      fromEmail: 'team@no-avatar.example',
      subject: 'Team sync notes',
      text: 'Standup moved to 10:00 tomorrow.\n\n— Team',
    });
    await sendInbound({
      fromName: 'Ana Popescu',
      fromEmail: 'ana@example.org',
      subject: 'Design review Thursday',
      text: 'Hi Adrian,\n\nCan we move the design review to Thursday at 14:00?\n\nThanks,\nAna',
    });
    await sendInbound({
      fromName: 'Mallory',
      fromEmail: 'mallory@example.org',
      subject: 'Password reset request',
      text: 'Please reset the password for the shared account.',
    });
    await sendInbound({
      fromName: 'Bogdan Ionescu',
      fromEmail: 'bogdan@example.org',
      subject: 'Contract draft',
      text: 'Attached is the draft contract for review.',
    });
    await sendInbound({
      fromName: 'Diana Marin',
      fromEmail: 'diana@example.org',
      subject: 'Lunch tomorrow?',
      text: 'Are you free for lunch tomorrow around 13:00?',
    });
    await sendInbound({
      fromName: 'Staticlabs',
      fromEmail: OWNER_EMAIL,
      subject: HTML_SUBJECT,
      text: 'HTML mail now renders in DinoMail. Select several conversations and use the action bar.',
      html:
        '<div style="font-family:Arial,sans-serif;color:#141414;">' +
        '<h2 style="margin:0 0 8px;font-size:17px;">Welcome to the new reader</h2>' +
        '<p style="margin:0 0 10px;">Select several conversations and use the action bar to mark them read, star them, move them or delete them.</p>' +
        '<p style="margin:0 0 10px;">This message is intentionally a little longer so the content-area reader has real content on a phone: the formatted body renders inside a sandboxed iframe, attachments stay below it, and Back returns you to the list with your selection and scroll position intact.</p>' +
        '<ul style="margin:0 0 10px;padding-left:20px;">' +
        '<li>Checkbox + Shift-click ranges, select-all</li>' +
        '<li>Mark read / unread, star, move, delete</li>' +
        '<li>Gmail-style list or split reading pane</li>' +
        '</ul>' +
        '<p style="margin:0 0 10px;"><a href="https://staticlabs.ro/notes" style="color:#0074E2;">Read the notes</a></p>' +
        '</div>',
      attachments: [
        {
          filename: 'bulk-actions-notes.txt',
          content: 'Notes about multi-select and mobile mail.\n',
          contentType: 'text/plain',
          contentDisposition: 'attachment',
        },
      ],
    });
    await sendInbound({
      fromName: 'Staticlabs',
      fromEmail: OWNER_EMAIL,
      subject: INVITE_SUBJECT,
      text: 'You are invited to a coffee chat.',
      attachments: [
        {
          filename: 'invite.ics',
          content:
            'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//DinoMail//Test//EN\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:coffee@dino.test\r\nDTSTART:20261220T100000Z\r\nDTEND:20261220T103000Z\r\nSUMMARY:Coffee chat\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n',
          contentType: 'text/calendar',
          contentDisposition: 'attachment',
        },
      ],
    });
    for (let index = 1; index <= FILLERS; index += 1) {
      const label = `Bulk message ${String(index).padStart(2, '0')}`;
      await sendInbound({
        fromName: 'Bulk Sender',
        fromEmail: 'bulk@example.org',
        subject: label,
        text: `Filler message ${index} for the Gmail-like list.`,
      });
    }
    await sendInbound({
      fromName: 'Thread Starter',
      fromEmail: 'thread@example.org',
      subject: REPLY_SUBJECT,
      text: 'Thread reply: the newest message of the thread, on page 1.',
      messageId: '<thread-reply@dino.test>',
      references: '<thread-root@dino.test>',
    });

    // Wait until all 55 messages are visible through the API, newest first.
    let inboxFirst = null;
    await waitForApi(
      '55 inbox fixtures with the thread reply newest',
      async () => {
        const result = await api('/api/mail/list?folder=inbox&limit=50&offset=0', {cookie: ownerCookie});
        inboxFirst = result.body;
        return (
          result.status === 200 &&
          result.body?.total === TOTAL &&
          result.body?.items?.[0]?.subject === REPLY_SUBJECT &&
          result.body?.items?.length === 50
        );
      },
      20000,
    );
    const allMessages = await listOf(ownerCookie, 'inbox', '&limit=200');
    requireCondition(allMessages.length === TOTAL, `expected ${TOTAL} messages, got ${allMessages.length}`);
    const rootMessage = allMessages.find(item => item.subject === 'Thread across pages');
    const replyMessage = allMessages.find(item => item.subject === REPLY_SUBJECT);
    requireCondition(
      rootMessage && replyMessage && rootMessage.threadId === replyMessage.threadId,
      `thread fixtures did not share a thread: ${JSON.stringify({root: rootMessage?.threadId, reply: replyMessage?.threadId})}`,
    );
    // Category fixture: tag two fillers so the sidebar + category pagination can be exercised.
    for (const subject of ['Bulk message 44', 'Bulk message 43']) {
      const target = allMessages.find(item => item.subject === subject);
      const tagged = await api(`/api/mail/messages/${target.id}/tags`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {tag: 'ops'},
      });
      requireCondition(tagged.status === 200, `tag ${subject}: ${JSON.stringify(tagged.body)}`);
    }
    check(`seeded ${TOTAL} inbox fixtures (thread spanning pages, HTML+attachment, calendar invite, 44 fillers)`, true);

    // ---- headless Chrome -----------------------------------------------------
    chrome = spawn(
      CHROME,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-crash-reporter',
        '--disable-breakpad',
        '--remote-debugging-port=0',
        `--user-data-dir=${chromeProfile}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--window-size=1440,900',
        'about:blank',
      ],
      {stdio: ['ignore', 'ignore', 'pipe']},
    );
    let chromeLog = '';
    chrome.stderr.on('data', chunk => {
      chromeLog += chunk.toString();
      if (chromeLog.length > 40000) chromeLog = chromeLog.slice(-20000);
    });
    const activePortFile = path.join(chromeProfile, 'DevToolsActivePort');
    let devtoolsPort = null;
    const portDeadline = Date.now() + 20000;
    while (Date.now() < portDeadline) {
      if (existsSync(activePortFile)) {
        const [portLine] = readFileSync(activePortFile, 'utf8').split('\n');
        if (portLine && /^\d+$/.test(portLine.trim())) {
          devtoolsPort = Number(portLine.trim());
          break;
        }
      }
      await sleep(100);
    }
    requireCondition(devtoolsPort !== null, `Chrome DevTools port did not appear\n${chromeLog}`);

    cdp = new Cdp(await pageWebSocketUrl(devtoolsPort));
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Network.enable');
    const cookieResult = await cdp.send('Network.setCookie', {
      name: SESSION_COOKIE,
      value: sessionToken,
      domain: '127.0.0.1',
      path: '/',
      httpOnly: true,
    });
    requireCondition(cookieResult.success !== false, 'Network.setCookie failed');

    // =========================================================================
    // 1. GMAIL LAYOUT (default) at 1440×900
    // =========================================================================
    console.log('\n[gmail layout 1440x900]');
    await setViewport(cdp, {width: 1440, height: 900, mobile: false, scale: 1});
    await goto(
      cdp,
      `${appUrl}/mail`,
      `!!document.querySelector('.list.gmail') && document.querySelectorAll('.mailcard').length === 50 && !!document.querySelector('.listfoot .loadmore')`,
    );
    await cdp.waitForJs('gmail rows rendered', `window.__rows().length === 50 && window.__subjects()[0] === ${JSON.stringify(REPLY_SUBJECT)}`, 15000);
    const gmailLayout = await cdp.evaluate('window.__layoutInfo()');
    const gmailFooter = await cdp.evaluate('window.__footer()');
    check(
      'default layout is Gmail: single full-width list (sidebar kept), no reading pane, 50 of 55 loaded',
      gmailLayout.listGmail === true &&
        Math.abs(gmailLayout.list?.width - (1440 - 216)) < 8 &&
        gmailLayout.list?.left >= 210 &&
        gmailLayout.reader?.display === 'none' &&
        gmailLayout.side?.width > 180 &&
        gmailLayout.rows === 50 &&
        gmailLayout.gmailRows === 50 &&
        gmailFooter.text === `Showing 50 of ${TOTAL} messages` &&
        gmailFooter.loadMore === true,
      JSON.stringify({list: gmailLayout.list, side: gmailLayout.side, reader: gmailLayout.reader, footer: gmailFooter}),
    );
    const rowFeatures = await cdp.evaluate(
      `(() => { const rows = window.__rows(); const first = window.__rowInfo(${JSON.stringify(REPLY_SUBJECT)}); const invite = window.__rowInfo(${JSON.stringify(INVITE_SUBJECT)}); const html = window.__rowInfo(${JSON.stringify(HTML_SUBJECT)}); return {first, invite, html, unreadRows: rows.filter(r => r.classList.contains('unread')).length}; })()`,
    );
    check(
      'gmail rows are Gmail-like: checkbox, star, sender/avatar, unread bold+tint, icons, right-aligned time',
      rowFeatures.first?.hasStar === true &&
        rowFeatures.first?.cal === false &&
        rowFeatures.first?.unread === true &&
        Number(rowFeatures.first?.senderWeight) >= 700 &&
        rowFeatures.invite?.cal === true &&
        rowFeatures.invite?.calendarAttr === 'true' &&
        rowFeatures.html?.clip === true &&
        rowFeatures.html?.attachmentAttr === 'true' &&
        rowFeatures.html?.hasAvatar === true &&
        rowFeatures.unreadRows === 50,
      JSON.stringify(rowFeatures),
    );
    await cdp.waitForJs(
      'owner avatar image loaded in the list row',
      `(() => {
        const row = window.__row(${JSON.stringify(HTML_SUBJECT)});
        const img = row?.querySelector('.av img.mv-av-img');
        return !!img && img.complete && img.naturalWidth > 0 && row.querySelector('.av')?.classList.contains('has-img');
      })()`,
      15000,
    );
    check('gmail list still shows the sender avatar image (internal identity image)', true);
    check(
      'gmail list row shows category chips (ops on the tagged fillers)',
      (await cdp.evaluate(`window.__rowInfo('Bulk message 44')?.tags ?? []`)).includes('ops') &&
        (await cdp.evaluate(`window.__rowInfo('Bulk message 43')?.tags ?? []`)).includes('ops') &&
        (await cdp.evaluate(`window.__row('Bulk message 44').querySelectorAll('.cat-chip').length`)) === 1,
      JSON.stringify(await cdp.evaluate(`window.__rowInfo('Bulk message 44')`)),
    );
    await sleep(300);
    await cdp.screenshot(SHOTS.gmail);
    check('screenshot mail-gmail.png written', existsSync(SHOTS.gmail), SHOTS.gmail);

    // Footer + Load more screenshot (bottom of page 1).
    await cdp.evaluate(`window.__scrollCards(999999)`);
    await cdp.waitForJs('list footer in view', `window.__footerInView()`, 5000);
    await sleep(200);
    await cdp.screenshot(SHOTS.loadMore);
    check('screenshot mail-load-more.png written (footer + Load more in view)', existsSync(SHOTS.loadMore), SHOTS.loadMore);
    await cdp.evaluate(`window.__scrollCards(0)`);

    // ---- Load more: append page 2, merge the split thread ---------------------
    await cdp.evaluate('window.__clickLoadMore()');
    await cdp.waitForJs(
      'Load more appends page 2 and the split thread merges into one row',
      `(() => { const f = window.__footer(); const rows = window.__rows(); const subj = window.__subjects(); const threadRows = subj.filter(s => s.includes('Thread across pages')); const top = window.__rowInfo(${JSON.stringify(REPLY_SUBJECT)}); return f.text === 'Showing 55 of 55 messages' && f.loadMore === false && rows.length === 54 && threadRows.length === 1 && subj[0] === ${JSON.stringify(REPLY_SUBJECT)} && top?.tags.some(t => t.includes('2 messages')); })()`,
      15000,
    );
    const afterLoadMore = await cdp.evaluate(
      `({footer: window.__footer(), rows: window.__rows().length, subjects: window.__subjects(), top: window.__rowInfo(${JSON.stringify(REPLY_SUBJECT)}), threadRootPresent: window.__subjects().includes('Thread across pages')})`,
    );
    check(
      'Load more: 55 messages loaded, 54 rows (thread merged across the boundary), no duplicate rows',
      afterLoadMore.footer.text === `Showing ${TOTAL} of ${TOTAL} messages` &&
        afterLoadMore.rows === 54 &&
        afterLoadMore.top?.tags.some(tag => tag.includes('2 messages')) &&
        afterLoadMore.threadRootPresent === false &&
        new Set(afterLoadMore.subjects).size === afterLoadMore.subjects.length,
      JSON.stringify({footer: afterLoadMore.footer, rows: afterLoadMore.rows, topTags: afterLoadMore.top?.tags}),
    );
    const firstPageIds = new Set((await listOf(ownerCookie, 'inbox', '&limit=50&offset=0')).map(item => item.id));
    const allLoadedIds = (await listOf(ownerCookie, 'inbox', '&limit=200')).map(item => item.id);
    check(
      'store agrees with the UI: page 1 + page 2 cover all 55 messages exactly once',
      firstPageIds.size === 50 && allLoadedIds.length === TOTAL && new Set(allLoadedIds).size === TOTAL,
    );

    // ---- Gmail row star (batch endpoint, never opens the reader) --------------
    await cdp.evaluate(`window.__clickRowStar('Bulk message 44')`);
    await cdp.waitForJs(
      'row star fills, row gains the Starred tag, sidebar Starred = 1, reader stays closed',
      `(() => { const info = window.__rowInfo('Bulk message 44'); return info?.starOn === true && info.tags.includes('Starred') && window.__sideCount('Starred') === 1 && window.__layoutInfo().reader?.display === 'none'; })()`,
      10000,
    );
    check('gmail row star works without opening the reader (starred sidebar count 1)', true);
    await cdp.evaluate(`window.__clickRowStar('Bulk message 44')`);
    await cdp.waitForJs(
      'row star clears and the Starred count returns to 0',
      `(() => { const info = window.__rowInfo('Bulk message 44'); return info?.starOn === false && !info.tags.includes('Starred') && window.__sideCount('Starred') === 0; })()`,
      10000,
    );

    // ---- Gmail content-area reader (shell kept) + Back preserving list state ---
    await cdp.evaluate(`window.__scrollCards(160)`);
    const readerScrollBefore = await cdp.evaluate('window.__cardsScroll()');
    await cdp.evaluate(`window.__toggleRow('Lunch tomorrow?')`);
    await cdp.waitForJs('row selected before opening the reader', `window.__pickedSubjects().length === 1`, 5000);
    await cdp.evaluate(`window.__clickRow(${JSON.stringify(HTML_SUBJECT)})`);
    await cdp.waitForJs(
      'gmail reader opens inside the content area with Back',
      `(() => { const r = document.querySelector('.reader'); const back = document.querySelector('.mback'); return !!r && r.classList.contains('open') && getComputedStyle(r).position !== 'fixed' && !!back && getComputedStyle(back).display !== 'none' && window.__iframeText().includes('Select several conversations'); })()`,
      20000,
    );
    const gmailReader = await cdp.evaluate('window.__readerInfo()');
    check(
      'gmail reader keeps the shell topbar + sidebar visible and fills the content area with Back',
      gmailReader.position !== 'fixed' &&
        gmailReader.rect.left >= gmailReader.side.right - 1 &&
        gmailReader.rect.top >= gmailReader.topbar.bottom - 1 &&
        Math.abs(gmailReader.rect.right - 1440) < 2 &&
        Math.abs(gmailReader.rect.bottom - 900) < 2 &&
        gmailReader.topbar.height > 30 &&
        gmailReader.side.width > 150 &&
        gmailReader.sideDisplay !== 'none' &&
        gmailReader.listDisplay === 'none' &&
        gmailReader.back?.display !== 'none' &&
        gmailReader.back?.rect.width >= 60 &&
        gmailReader.back?.rect.height >= 32 &&
        gmailReader.back?.rect.left <= gmailReader.tools[1]?.rect.left,
      JSON.stringify({rect: gmailReader.rect, topbar: gmailReader.topbar, side: gmailReader.side, listDisplay: gmailReader.listDisplay, back: gmailReader.back}),
    );
    check(
      'gmail reader keeps HTML iframe, attachment chip, sender avatar and readable width',
      gmailReader.subject.includes(HTML_SUBJECT) &&
        gmailReader.frame?.height >= 120 &&
        gmailReader.attachments.length === 1 &&
        gmailReader.attachments[0].text.includes('bulk-actions-notes.txt') &&
        gmailReader.readerAvatars.length > 0 &&
        gmailReader.scrollWidth <= gmailReader.clientWidth + 1,
      JSON.stringify({subject: gmailReader.subject, frame: gmailReader.frame, attachments: gmailReader.attachments, avatars: gmailReader.readerAvatars}),
    );
    await sleep(250);
    await cdp.screenshot(SHOTS.gmailReader);
    check('screenshot mail-gmail-reader.png written', existsSync(SHOTS.gmailReader), SHOTS.gmailReader);

    await cdp.evaluate(`document.querySelector('.mback')?.click()`);
    await cdp.waitForJs(
      'Back closes the gmail reader and restores the list',
      `(() => { const r = document.querySelector('.reader'); return !!r && !r.classList.contains('open') && getComputedStyle(r).display === 'none'; })()`,
      8000,
    );
    const afterBack = await cdp.evaluate(
      `({picked: window.__pickedSubjects(), bar: window.__selbarVisible(), footer: window.__footer(), scroll: window.__cardsScroll(), rows: window.__rows().length})`,
    );
    check(
      'gmail Back preserves list state: selection, loaded pages (55 of 55), scroll position',
      JSON.stringify(afterBack.picked) === JSON.stringify(['Lunch tomorrow?']) &&
        afterBack.bar === true &&
        afterBack.footer.text === `Showing ${TOTAL} of ${TOTAL} messages` &&
        afterBack.rows === 54 &&
        afterBack.scroll === readerScrollBefore,
      JSON.stringify({afterBack, readerScrollBefore}),
    );
    await cdp.evaluate(`window.__scrollCards(0)`);
    await cdp.evaluate(`window.__clickClear()`);
    await cdp.waitForJs('selection cleared after reader test', `window.__pickedSubjects().length === 0 && !window.__selbarVisible()`, 5000);

    // ---- range selection on the Gmail list ------------------------------------
    const loadedSubjects = await cdp.evaluate('window.__subjects()');
    await cdp.evaluate('window.__toggleIndex(1)');
    await cdp.waitForJs('checkbox click selects 1 row', `window.__pickedSubjects().length === 1`, 5000);
    await cdp.evaluate('window.__shiftCheckIndex(3)');
    const pickedRange = await cdp.waitForJs(
      'Shift-click on a checkbox selects rows 1..3',
      `window.__pickedSubjects().length === 3 ? window.__pickedSubjects() : null`,
      5000,
    );
    check(
      'gmail: checkbox click + Shift-click selects the contiguous range',
      JSON.stringify(pickedRange) === JSON.stringify(loadedSubjects.slice(1, 4)),
      JSON.stringify(pickedRange),
    );
    const headState = await cdp.evaluate(
      `(() => { const el = window.__headCheck(); return {checked: el?.checked, indeterminate: el?.indeterminate, aria: el?.getAttribute('aria-checked')}; })()`,
    );
    check(
      'gmail: header select-all is indeterminate (aria-checked=mixed) for a partial selection',
      headState.checked === false && headState.indeterminate === true && headState.aria === 'mixed',
      JSON.stringify(headState),
    );
    check(
      'gmail: selection bar shows "3 selected" and the action buttons are enabled',
      (await cdp.evaluate('window.__selCount()')) === '3 selected' &&
        (await cdp.evaluate('window.__selButtonDisabled("Mark read")')) === false &&
        (await cdp.evaluate('window.__selButtonDisabled("Delete")')) === false,
    );
    const readerTitleBeforeRange = await cdp.evaluate(`document.querySelector('.reader .rsubj')?.textContent?.trim() ?? ''`);
    await cdp.evaluate('window.__shiftRowIndex(5)');
    const pickedExtended = await cdp.waitForJs(
      'Shift-click on a row extends the range to 1..5',
      `window.__pickedSubjects().length === 5 ? window.__pickedSubjects() : null`,
      5000,
    );
    check(
      'gmail: Shift-click on a row extends the range and preserves earlier selection outside it',
      JSON.stringify(pickedExtended) === JSON.stringify(loadedSubjects.slice(1, 6)),
      JSON.stringify(pickedExtended),
    );
    check(
      'gmail: Shift-click on a row does not open the reader',
      (await cdp.evaluate(`document.querySelector('.reader')?.classList.contains('open') ?? false`)) === false &&
        (await cdp.evaluate(`document.querySelector('.reader .rsubj')?.textContent?.trim() ?? ''`)) === readerTitleBeforeRange,
    );
    await sleep(200);
    await cdp.screenshot(SHOTS.multiselect);
    check('screenshot mail-multiselect.png written (selection bar + picked rows)', existsSync(SHOTS.multiselect), SHOTS.multiselect);

    // Clear + select-all toggle.
    await cdp.evaluate(`window.__clickClear()`);
    await cdp.waitForJs('Clear empties the selection', `window.__pickedSubjects().length === 0 && !window.__selbarVisible()`, 5000);
    check('gmail: Clear button clears the selection and hides the action bar', true);
    await cdp.evaluate('window.__clickHead()');
    const allPicked = await cdp.waitForJs(
      'header select-all selects every loaded row (54 rows / 55 messages)',
      `(() => { const picked = window.__pickedSubjects().length; return picked === 54 ? {picked, label: window.__selCount(), counts: window.__listheadCounts(), checked: window.__headCheck()?.checked} : null; })()`,
      5000,
    );
    check(
      'gmail: select-all selects all loaded conversations + messages ("54 selected" / "55 messages")',
      allPicked.label === '54 selected' &&
        allPicked.counts.includes('55 messages') &&
        allPicked.checked === true &&
        (await cdp.evaluate(`window.__headCheck()?.indeterminate === false`)) === true,
      JSON.stringify(allPicked),
    );
    await cdp.evaluate('window.__clickHead()');
    await cdp.waitForJs('select-all toggles off', `window.__pickedSubjects().length === 0 && !window.__selbarVisible()`, 5000);

    // ---- bulk Mark read / Mark unread -----------------------------------------
    // Opening the HTML mail above marked its one message read, so the unread
    // count before the bulk action is 54, not 55: always compare against it.
    const unreadBeforeBulkRead = await cdp.evaluate(`window.__sideCount('Inbox')`);
    await cdp.evaluate('window.__toggleIndex(1)');
    await cdp.evaluate('window.__shiftCheckIndex(3)');
    await cdp.waitForJs('3 rows selected for Mark read', `window.__pickedSubjects().length === 3`, 5000);
    await cdp.evaluate(`window.__clickSelButton('Mark read')`);
    await cdp.waitForJs(
      'Mark read: selection cleared, 3 rows read, sidebar unread drops by 3',
      `window.__pickedSubjects().length === 0 && !window.__selbarVisible() && window.__sideCount('Inbox') === ${unreadBeforeBulkRead - 3} && ${JSON.stringify(loadedSubjects.slice(1, 4))}.every(subject => window.__rowUnread(subject) === false)`,
      12000,
    );
    const readInfo = await cdp.evaluate(`window.__rowInfo(${JSON.stringify(loadedSubjects[1])})`);
    check(
      'gmail: bulk Mark read persists, clears selection, updates unread count and read-row emphasis',
      Number(readInfo?.senderWeight) < 700 &&
        (await cdp.evaluate(`window.__sideCount('Inbox')`)) === unreadBeforeBulkRead - 3 &&
        (await listOf(ownerCookie, 'inbox', '&limit=200'))
          .filter(item => loadedSubjects.slice(1, 4).includes(item.subject))
          .every(item => item.unread === false),
      JSON.stringify({senderWeight: readInfo?.senderWeight, unreadBeforeBulkRead}),
    );
    await cdp.evaluate('window.__toggleIndex(1)');
    await cdp.evaluate('window.__shiftCheckIndex(3)');
    await cdp.waitForJs('3 rows selected for Mark unread', `window.__pickedSubjects().length === 3`, 5000);
    await cdp.evaluate(`window.__clickSelButton('Mark unread')`);
    await cdp.waitForJs(
      'Mark unread: selection cleared, 3 rows unread, sidebar unread restored',
      `window.__pickedSubjects().length === 0 && window.__sideCount('Inbox') === ${unreadBeforeBulkRead} && ${JSON.stringify(loadedSubjects.slice(1, 4))}.every(subject => window.__rowUnread(subject))`,
      12000,
    );
    check('gmail: bulk Mark unread persists and restores the unread count', true);

    // ---- bulk Star / Unstar, Move, Delete --------------------------------------
    await cdp.evaluate('window.__toggleIndex(1)');
    await cdp.evaluate('window.__shiftCheckIndex(2)');
    await cdp.waitForJs('2 rows selected for Star', `window.__pickedSubjects().length === 2`, 5000);
    await cdp.evaluate(`window.__clickSelButton('Star')`);
    await cdp.waitForJs(
      'bulk Star sets row stars + sidebar Starred = 2',
      `window.__pickedSubjects().length === 0 && ${JSON.stringify(loadedSubjects.slice(1, 3))}.every(subject => window.__rowInfo(subject)?.starOn === true) && window.__sideCount('Starred') === 2`,
      10000,
    );
    await cdp.evaluate('window.__toggleIndex(1)');
    await cdp.evaluate('window.__shiftCheckIndex(2)');
    await cdp.waitForJs('2 rows selected for Unstar', `window.__pickedSubjects().length === 2`, 5000);
    await cdp.evaluate(`window.__clickSelButton('Unstar')`);
    await cdp.waitForJs(
      'bulk Unstar clears row stars + sidebar Starred = 0',
      `window.__pickedSubjects().length === 0 && ${JSON.stringify(loadedSubjects.slice(1, 3))}.every(subject => window.__rowInfo(subject)?.starOn === false) && window.__sideCount('Starred') === 0`,
      10000,
    );
    check('gmail: bulk Star / Unstar work from the selection bar', true);

    const movePairs = ['Bulk message 42', 'Bulk message 41'];
    check(
      'gmail: Move to menu offers visible folders (Inbox disabled for an all-Inbox selection)',
      (await cdp.evaluate(`window.__toggleRow(${JSON.stringify(movePairs[0])})`)) === true &&
        (await cdp.evaluate(`window.__toggleRow(${JSON.stringify(movePairs[1])})`)) === true &&
        (await cdp.waitForJs('2 rows selected for Move', `window.__pickedSubjects().length === 2`, 5000)) === true &&
        (await cdp.evaluate(`(() => { const options = window.__bulkMoveOptions(); return options.some(o => o.value === 'archive' && !o.disabled) && options.some(o => o.value === 'inbox' && o.disabled) && options.some(o => o.value === 'trash' && !o.disabled); })()`)) === true,
    );
    await cdp.evaluate(`window.__bulkMove('archive')`);
    await cdp.waitForJs(
      'bulk Move to Archive: rows leave Inbox, loaded window refreshes (53 of 53), Archive = 2',
      `(() => { const f = window.__footer(); return window.__pickedSubjects().length === 0 && !window.__selbarVisible() && ${JSON.stringify(movePairs)}.every(subject => !window.__row(subject)) && window.__sideCount('Archive') === 2 && f.text === 'Showing 53 of 53 messages' && window.__rows().length === 52; })()`,
      15000,
    );
    check(
      'gmail: bulk Move refreshes the loaded window instead of dropping to page 1 (53 of 53)',
      (await listOf(ownerCookie, 'archive')).filter(item => movePairs.includes(item.subject)).length === 2 &&
        (await cdp.evaluate('window.__sideCount("Archive")')) === 2 &&
        (await cdp.evaluate('window.__footer()')).text === 'Showing 53 of 53 messages',
      JSON.stringify({archive: (await listOf(ownerCookie, 'archive')).map(item => item.subject)}),
    );
    await cdp.evaluate(`window.__clickNav('Archive')`);
    await cdp.waitForJs(
      'Archive folder loads with its own pagination footer (2 of 2)',
      `window.__listTitle() === 'Archive' && window.__subjects().length === 2 && window.__footer().text === 'Showing 2 of 2 messages' && window.__footer().loadMore === false`,
      10000,
    );
    check('gmail: folder change resets pagination (Archive 2 of 2, no Load more)', true);
    await cdp.evaluate(`window.__clickNav('Inbox')`);
    await cdp.waitForJs(
      'back to Inbox: first page 50 of 53',
      `window.__listTitle() === 'Inbox' && window.__rows().length === 50 && window.__footer().text === 'Showing 50 of 53 messages' && window.__footer().loadMore === true`,
      10000,
    );

    const deletePairs = ['Bulk message 40', 'Bulk message 39'];
    await cdp.evaluate(`window.__toggleRow(${JSON.stringify(deletePairs[0])})`);
    await cdp.evaluate(`window.__toggleRow(${JSON.stringify(deletePairs[1])})`);
    await cdp.waitForJs('2 rows selected for Delete', `window.__pickedSubjects().length === 2`, 5000);
    await cdp.evaluate(`window.__clickSelButton('Delete')`);
    await cdp.waitForJs(
      'bulk Delete: rows leave Inbox, Trash = 2, loaded window 50 of 51',
      `(() => { const f = window.__footer(); return window.__pickedSubjects().length === 0 && !window.__selbarVisible() && ${JSON.stringify(deletePairs)}.every(subject => !window.__row(subject)) && window.__sideCount('Trash') === 2 && f.text === 'Showing 50 of 51 messages' && f.loadMore === true; })()`,
      15000,
    );
    check(
      'gmail: bulk Delete moves to Trash and keeps the loaded window (50 of 51, Load more available)',
      (await listOf(ownerCookie, 'trash')).filter(item => deletePairs.includes(item.subject)).length === 2,
    );

    // ---- Clear, Esc, category, search -----------------------------------------
    await cdp.evaluate(`window.__toggleRow('Lunch tomorrow?')`);
    await cdp.waitForJs('1 row selected before Clear', `window.__pickedSubjects().length === 1`, 5000);
    await cdp.evaluate(`window.__clickClear()`);
    await cdp.waitForJs('Clear clears one selection', `window.__pickedSubjects().length === 0`, 5000);
    await cdp.evaluate(`window.__toggleRow('Lunch tomorrow?')`);
    await cdp.waitForJs('1 row selected before Esc', `window.__pickedSubjects().length === 1`, 5000);
    await pressEscape(cdp);
    await cdp.waitForJs(
      'Escape clears the selection (reader closed)',
      `window.__pickedSubjects().length === 0 && !window.__selbarVisible() && (document.querySelector('.reader')?.classList.contains('open') ?? false) === false`,
      5000,
    );
    check('gmail: Clear button and Escape clear the selection', true);

    // Category filter resets pagination and selection.
    check(
      'sidebar lists the ops category with count 2',
      (await cdp.evaluate(`window.__sideCount('ops')`)) === 2,
      JSON.stringify(await cdp.evaluate('window.__navLabels()')),
    );
    await cdp.evaluate(`window.__toggleRow('Lunch tomorrow?')`);
    await cdp.waitForJs('1 row selected before category change', `window.__pickedSubjects().length === 1`, 5000);
    await cdp.evaluate(`window.__clickNav('ops')`);
    await cdp.waitForJs(
      'category filter: 2 tagged rows, selection cleared, 2 of 2, no Load more',
      `window.__categoryChip()?.includes('ops') === true && window.__subjects().length === 2 && window.__pickedSubjects().length === 0 && !window.__selbarVisible() && window.__footer().text === 'Showing 2 of 2 messages' && window.__footer().loadMore === false`,
      10000,
    );
    check('gmail: category filter resets pagination/selection (2 of 2)', true);
    await cdp.evaluate(`window.__clickNav('All mail')`);
    await cdp.waitForJs(
      'All mail clears the category and restarts at page 1 (50 of 51)',
      `window.__categoryChip() === null && window.__listTitle() === 'Inbox' && window.__rows().length === 50 && window.__footer().text === 'Showing 50 of 51 messages' && window.__footer().loadMore === true`,
      10000,
    );
    await cdp.evaluate('window.__clickLoadMore()');
    await cdp.waitForJs(
      'Load more on Inbox: 51 of 51, thread merged (50 rows)',
      `(() => { const f = window.__footer(); const top = window.__rowInfo(${JSON.stringify(REPLY_SUBJECT)}); return f.text === 'Showing 51 of 51 messages' && f.loadMore === false && window.__rows().length === 50 && top?.tags.some(t => t.includes('2 messages')); })()`,
      12000,
    );
    check('gmail: Load more after a filter change merges the split thread (50 rows, 51 messages)', true);

    await cdp.evaluate(`window.__toggleRow('Lunch tomorrow?')`);
    await cdp.waitForJs('1 row selected before search', `window.__pickedSubjects().length === 1`, 5000);
    await cdp.evaluate(`window.__setSearch('invoice')`);
    await cdp.waitForJs(
      'search: 2 matches, selection cleared, footer shows match count',
      `window.__listTitle() === 'Search' && window.__subjects().length === 2 && window.__pickedSubjects().length === 0 && window.__footer().text === '2 matches' && window.__footer().loadMore === false`,
      10000,
    );
    check(
      'gmail: search filters across folders, clears selection and reports "2 matches"',
      (await cdp.evaluate(`window.__subjects()`)).includes('Your invoice is ready') &&
        (await cdp.evaluate(`window.__subjects()`)).includes('Invoice question'),
      JSON.stringify(await cdp.evaluate('window.__subjects()')),
    );
    await cdp.evaluate(`window.__setSearch('')`);
    await cdp.waitForJs(
      'clearing search restarts the Inbox at page 1 (50 of 51)',
      `window.__listTitle() === 'Inbox' && window.__rows().length === 50 && window.__footer().text === 'Showing 50 of 51 messages' && window.__footer().loadMore === true`,
      10000,
    );
    check('gmail: clearing search resets pagination to the first page', true);

    // =========================================================================
    // 2. SPLIT LAYOUT: live event switch, two panes, pagination + bulk actions
    // =========================================================================
    console.log('\n[split layout via dino-mail:mail-prefs-changed]');
    await cdp.evaluate(`window.__dispatchLayout('split')`);
    await cdp.waitForJs(
      'event switches to split: two panes, reader auto-opened, no Back, no Gmail rows',
      `(() => { const info = window.__layoutInfo(); return info.listGmail === false && info.gmailRows === 0 && info.reader?.display === 'flex' && info.reader?.position === 'static' && info.reader?.rect.width > 500 && info.list?.width > 300 && info.list?.width < 380 && info.backDisplay === 'none' && info.readerTitle.includes('Thread across pages'); })()`,
      12000,
    );
    const splitInfo = await cdp.evaluate(
      `({layout: window.__layoutInfo(), footer: window.__footer(), reader: window.__readerInfo(), threadSummary: document.querySelector('.reader .rmeta')?.textContent?.replace(/\\s+/g, ' ').trim().slice(0, 90) ?? ''})`,
    );
    check(
      'split: list + reading pane side by side; reader auto-opens the newest thread in the pane (no Back)',
      splitInfo.layout.listGmail === false &&
        splitInfo.layout.list?.width >= 300 &&
        splitInfo.layout.list?.width <= 380 &&
        splitInfo.layout.reader?.display === 'flex' &&
        splitInfo.layout.reader?.position === 'static' &&
        splitInfo.reader?.subject.includes('Thread across pages') &&
        splitInfo.reader?.back?.display === 'none' &&
        splitInfo.footer.text === 'Showing 50 of 51 messages' &&
        splitInfo.footer.loadMore === true &&
        splitInfo.threadSummary.includes('2 messages'),
      JSON.stringify({list: splitInfo.layout.list, reader: splitInfo.layout.reader, readerSubject: splitInfo.reader?.subject, footer: splitInfo.footer, summary: splitInfo.threadSummary}),
    );
    await cdp.evaluate('window.__clickLoadMore()');
    await cdp.waitForJs(
      'split: Load more appends page 2 and merges the thread (50 rows, 51 of 51)',
      `(() => { const f = window.__footer(); const top = window.__rowInfo(${JSON.stringify(REPLY_SUBJECT)}); return f.text === 'Showing 51 of 51 messages' && f.loadMore === false && window.__rows().length === 50 && top?.tags.some(t => t.includes('2 messages')) && window.__layoutInfo().reader?.display === 'flex' && window.__layoutInfo().reader?.position === 'static'; })()`,
      15000,
    );
    check('split: pagination works in the list pane and the reader stays open', true);

    // Bulk action in split.
    const splitBulkRows = ['Bulk message 38', 'Bulk message 37'];
    await cdp.evaluate(`window.__toggleRow(${JSON.stringify(splitBulkRows[0])})`);
    await cdp.evaluate(`window.__toggleRow(${JSON.stringify(splitBulkRows[1])})`);
    await cdp.waitForJs('split: 2 rows selected', `window.__pickedSubjects().length === 2`, 5000);
    // Let the 0.12s hover/selection fade-in finish before reading opacity.
    await sleep(260);
    const splitCheckCenter = await cdp.evaluate('window.__checkCenterOffsets(10)');
    await sleep(200);
    await cdp.screenshot(SHOTS.mailSplit);
    check('screenshot mail-split.png written (classic layout with centred row select boxes)', existsSync(SHOTS.mailSplit), SHOTS.mailSplit);
    check(
      'split: row select boxes are vertically centred in their cards (header select-all stays centred too)',
      splitCheckCenter.rows >= 5 &&
        splitCheckCenter.offsets.every(offset => offset !== null && Math.abs(offset) <= 2) &&
        splitCheckCenter.visible.length > 0 &&
        splitCheckCenter.visible.every(opacity => opacity === '1'),
      JSON.stringify(splitCheckCenter),
    );
    await cdp.evaluate(`window.__clickSelButton('Mark read')`);
    await cdp.waitForJs(
      'split: bulk Mark read clears selection and marks the rows read',
      `window.__pickedSubjects().length === 0 && !window.__selbarVisible() && ${JSON.stringify(splitBulkRows)}.every(subject => window.__rowUnread(subject) === false) && window.__layoutInfo().reader?.display === 'flex' && window.__layoutInfo().reader?.position === 'static'`,
      12000,
    );
    check('split: bulk actions work in the list pane without disturbing the reading pane', true);

    // Reader opens in the pane (split desktop) + reader star works.
    await cdp.evaluate(`window.__clickRow('Lunch tomorrow?')`);
    await cdp.waitForJs(
      'split: clicking a row opens it in the reading pane (list still visible)',
      `(() => { const info = window.__layoutInfo(); return document.querySelector('.reader .rsubj')?.textContent?.includes('Lunch tomorrow?') === true && info.reader?.position === 'static' && info.reader?.display === 'flex' && info.list?.width > 300 && info.list?.width < 380 && info.backDisplay === 'none'; })()`,
      12000,
    );
    await cdp.evaluate(`document.querySelector('.reader .rtool button[title="Star this conversation"]')?.click()`);
    await cdp.waitForJs(
      'split: reader star marks the row + sidebar',
      `(() => { const info = window.__rowInfo('Lunch tomorrow?'); return !!info && info.tags.includes('Starred') && window.__sideCount('Starred') === 1; })()`,
      10000,
    );
    await cdp.evaluate(`document.querySelector('.reader .rtool button[title="Remove star"]')?.click()`);
    await cdp.waitForJs(
      'split: reader unstar clears the row + sidebar',
      `(() => { const info = window.__rowInfo('Lunch tomorrow?'); return !!info && !info.tags.includes('Starred') && window.__sideCount('Starred') === 0; })()`,
      10000,
    );
    check('split: row click opens in the pane, reader star/unstar still works (no row star in split)', true);

    // Switch back to Gmail through the event.
    await cdp.evaluate(`window.__dispatchLayout('gmail')`);
    await cdp.waitForJs(
      'event switches back to Gmail: single column, reader hidden, no Back',
      `(() => { const info = window.__layoutInfo(); return info.listGmail === true && info.gmailRows > 0 && info.reader?.display === 'none' && info.rows === 50 && window.__footer().text === 'Showing 50 of 51 messages'; })()`,
      12000,
    );
    check('layout event: gmail ⇄ split switches live without a reload (reader closed, list reset to page 1)', true);

    // Persistence through the API + reload.
    await putLayout(ownerCookie, 'split');
    await goto(cdp, `${appUrl}/mail`, `!!document.querySelector('.list') && !document.querySelector('.list.gmail') && document.querySelectorAll('.mailcard').length > 0 && !!document.querySelector('.reader')`);
    await cdp.waitForJs(
      'split persisted across reload',
      `(() => { const info = window.__layoutInfo(); return info.listGmail === false && info.reader?.display === 'flex' && info.reader?.position === 'static' && info.list?.width > 300 && info.list?.width < 380; })()`,
      15000,
    );
    check('split layout persists across a reload (GET /api/settings/mail)', true);
    await putLayout(ownerCookie, 'gmail');
    await goto(cdp, `${appUrl}/mail`, `!!document.querySelector('.list.gmail') && document.querySelectorAll('.mailcard').length === 50`);
    await cdp.waitForJs(
      'gmail persisted across reload',
      `(() => { const info = window.__layoutInfo(); return info.listGmail === true && info.reader?.display === 'none' && window.__footer().text === 'Showing 50 of 51 messages'; })()`,
      15000,
    );
    check('gmail layout persists across a reload (default restored for the next sections)', true);

    // =========================================================================
    // 3. PER-ACCOUNT LAYOUT: topbar switcher, independent prefs
    // =========================================================================
    console.log('\n[per-account layout]');
    await cdp.evaluate('window.__switchAccount()');
    await cdp.waitForJs('mailbox switcher open', `!!document.querySelector('.mb-menu [role="option"]')`, 8000);
    await cdp.evaluate(`window.__pickAccount(${JSON.stringify(teamEmail)})`);
    await cdp.waitForJs(
      'acting account switched to Team, Team starts on the default Gmail layout (empty inbox)',
      `window.__actingEmail() === ${JSON.stringify(teamEmail)} && !!document.querySelector('.list.gmail') && window.__rows().length === 0 && (document.querySelector('.reader')?.classList.contains('open') ?? false) === false`,
      15000,
    );
    const teamLayout = await cdp.evaluate('window.__layoutInfo()');
    check(
      'per-account: Team mailbox opens on default Gmail (single column, no reader, empty list)',
      teamLayout.listGmail === true &&
        teamLayout.rows === 0 &&
        teamLayout.gmailRows === 0 &&
        teamLayout.reader?.display === 'none' &&
        Math.abs(teamLayout.list?.width - (1440 - 216)) < 8,
      JSON.stringify({list: teamLayout.list, reader: teamLayout.reader, acting: await cdp.evaluate('window.__actingEmail()')}),
    );

    // Save split for Team through the signed acting-account cookie; Owner stays gmail.
    const ownerAsTeam = await api('/api/mail/account', {method: 'POST', cookie: ownerCookie, body: {id: teamId}});
    requireCondition(ownerAsTeam.status === 200, `switch owner->team: ${JSON.stringify(ownerAsTeam.body)}`);
    const ownerTeamCookie = combineCookies(ownerCookie, accountCookiePair(ownerAsTeam.response));
    await putLayout(ownerTeamCookie, 'split');
    const ownerPrefsAfterTeam = await api('/api/settings/mail', {cookie: ownerCookie});
    check(
      'per-account: saving split for Team leaves the Owner mailbox on gmail',
      ownerPrefsAfterTeam.body?.layout === 'gmail',
      JSON.stringify(ownerPrefsAfterTeam.body),
    );
    await goto(
      cdp,
      `${appUrl}/mail`,
      `document.querySelector('.mb-switch b')?.textContent?.trim() === ${JSON.stringify(teamEmail)} && !!document.querySelector('.list') && !document.querySelector('.list.gmail') && !!document.querySelector('.reader')`,
    );
    await cdp.waitForJs(
      'Team reloads into its own split layout (narrow list + empty reading pane)',
      `(() => { const info = window.__layoutInfo(); return info.listGmail === false && info.reader?.display === 'flex' && info.reader?.position === 'static' && info.reader?.rect.width > 500 && info.list?.width > 300 && info.list?.width < 380 && info.readerText.includes('Select a conversation'); })()`,
      15000,
    );
    check('per-account: reload while acting as Team restores Team split (per-mailbox preference + reload persistence)', true);
    await cdp.evaluate('window.__switchAccount()');
    await cdp.waitForJs('mailbox switcher open for switch back', `!!document.querySelector('.mb-menu [role="option"]')`, 8000);
    await cdp.evaluate(`window.__pickAccount(${JSON.stringify(OWNER_EMAIL)})`);
    await cdp.waitForJs(
      'switching back to Owner restores Owner Gmail layout (rows + single column)',
      `window.__actingEmail() === ${JSON.stringify(OWNER_EMAIL)} && !!document.querySelector('.list.gmail') && window.__rows().length === 50 && (document.querySelector('.reader')?.classList.contains('open') ?? false) === false && window.__footer().text === 'Showing 50 of 51 messages'`,
      15000,
    );
    check(
      'per-account: the acting account switch brings back each mailbox\'s own layout (Owner gmail, Team split)',
      (await api('/api/settings/mail', {cookie: ownerCookie})).body?.layout === 'gmail' &&
        (await api('/api/settings/mail', {cookie: ownerTeamCookie})).body?.layout === 'split',
    );

    // =========================================================================
    // 3b. DESKTOP COMPOSE (1440×900): resizable from the top-left accent arc
    // =========================================================================
    console.log('\n[desktop compose 1440x900 — resize from the top-left outer curve]');
    await cdp.evaluate(`document.querySelector('.side .compose')?.click()`);
    await cdp.waitForJs(
      'desktop compose open with resize handle',
      `!!document.querySelector('.overlay.compose-overlay.on .composer-resize') && !!document.querySelector('.overlay.compose-overlay.on .composer')`,
      8000,
    );
    await sleep(250);
    const composeBefore = await cdp.evaluate('window.__composeLayout()');
    const handleCenter = info => ({
      x: info.handle.rect.left + info.handle.rect.width / 2,
      y: info.handle.rect.top + info.handle.rect.height / 2,
    });
    check(
      'compose opens bottom-right (520px) with a visible top-left accent outer-curve handle',
      Math.abs(composeBefore.composer.width - 520) < 2 &&
        Math.abs(composeBefore.composer.right - 1416) < 2 &&
        Math.abs(composeBefore.composer.bottom - 876) < 2 &&
        composeBefore.handle?.display !== 'none' &&
        composeBefore.handle?.cursor === 'nwse-resize' &&
        composeBefore.arc?.stroke === composeBefore.accent &&
        composeBefore.arc?.strokeWidth >= 1.4 &&
        composeBefore.arc?.strokeWidth <= 1.6 &&
        composeBefore.arc?.rect.left < composeBefore.composer.left &&
        composeBefore.arc?.rect.top < composeBefore.composer.top,
      JSON.stringify({composer: composeBefore.composer, handle: composeBefore.handle, arc: composeBefore.arc, accent: composeBefore.accent}),
    );

    // Drag the top-left curve 140px left and 90px up: the window grows, bottom-right stays anchored.
    const dragStart = handleCenter(composeBefore);
    await mouseDrag(cdp, dragStart, {x: dragStart.x - 140, y: dragStart.y - 90});
    await cdp.waitForJs(
      'compose grew from the top-left handle',
      `(() => { const c = window.__composeLayout(); return !!c && Math.abs(c.composer.width - ${composeBefore.composer.width + 140}) < 4 && Math.abs(c.composer.height - ${composeBefore.composer.height + 90}) < 4; })()`,
      6000,
    );
    const composeGrown = await cdp.evaluate('window.__composeLayout()');
    check(
      'dragging the top-left outer curve resizes the compose/reply window up-left; bottom-right corner stays anchored',
      Math.abs(composeGrown.composer.width - (composeBefore.composer.width + 140)) < 4 &&
        Math.abs(composeGrown.composer.height - (composeBefore.composer.height + 90)) < 4 &&
        Math.abs(composeGrown.composer.right - composeBefore.composer.right) < 2 &&
        Math.abs(composeGrown.composer.bottom - composeBefore.composer.bottom) < 2 &&
        Math.abs(composeGrown.composer.left - (composeBefore.composer.left - 140)) < 4 &&
        Math.abs(composeGrown.composer.top - (composeBefore.composer.top - 90)) < 4 &&
        Math.abs(composeGrown.handle.rect.left - (composeGrown.composer.left - 12)) < 2 &&
        Math.abs(composeGrown.handle.rect.top - (composeGrown.composer.top - 12)) < 2 &&
        composeGrown.overflow.docScrollWidth <= 1441,
      JSON.stringify({before: composeBefore.composer, after: composeGrown.composer, handle: composeGrown.handle.rect}),
    );
    await sleep(250);
    await cdp.screenshot(SHOTS.composeResize);
    check(
      'screenshot compose-resize.png written (resized compose with accent corner curve)',
      existsSync(SHOTS.composeResize),
      SHOTS.composeResize,
    );

    // Shrink far right/down: clamps to the 380×360 minimum, still anchored bottom-right.
    const grownCenter = handleCenter(composeGrown);
    await mouseDrag(cdp, grownCenter, {x: grownCenter.x + 900, y: grownCenter.y + 900});
    await sleep(250);
    const composeMin = await cdp.evaluate('window.__composeLayout()');
    check(
      'shrinking clamps the compose window to its 380×360 minimum (anchored bottom-right)',
      Math.abs(composeMin.composer.width - 380) < 2 &&
        Math.abs(composeMin.composer.height - 360) < 2 &&
        Math.abs(composeMin.composer.right - 1416) < 2 &&
        Math.abs(composeMin.composer.bottom - 876) < 2 &&
        composeMin.overflow.docScrollWidth <= 1441,
      JSON.stringify(composeMin.composer),
    );

    // Grow far left/up: clamps inside the 24px overlay gutter (1440-48 × 900-48).
    const minCenter = handleCenter(composeMin);
    await mouseDrag(cdp, minCenter, {x: 4, y: 4});
    await sleep(250);
    const composeMax = await cdp.evaluate('window.__composeLayout()');
    check(
      'growing clamps the compose window inside the viewport gutter (1392×852 at 1440×900)',
      Math.abs(composeMax.composer.width - 1392) < 2 &&
        Math.abs(composeMax.composer.height - 852) < 2 &&
        Math.abs(composeMax.composer.left - 24) < 2 &&
        Math.abs(composeMax.composer.top - 24) < 2 &&
        Math.abs(composeMax.composer.right - 1416) < 2 &&
        Math.abs(composeMax.composer.bottom - 876) < 2 &&
        composeMax.overflow.docScrollWidth <= 1441,
      JSON.stringify(composeMax.composer),
    );

    // Close + reopen: the chosen size persists (localStorage) and reopens at 1392×852.
    await pressEscape(cdp);
    await cdp.waitForJs('compose closed after resize checks', `!document.querySelector('.overlay.compose-overlay.on')`, 8000);
    await cdp.evaluate(`document.querySelector('.side .compose')?.click()`);
    await cdp.waitForJs('compose reopened', `!!document.querySelector('.overlay.compose-overlay.on .composer-resize')`, 8000);
    await sleep(250);
    const composeReopened = await cdp.evaluate('window.__composeLayout()');
    check(
      'compose reopens at the last resized dimensions (persisted in localStorage)',
      Math.abs(composeReopened.composer.width - 1392) < 2 &&
        Math.abs(composeReopened.composer.height - 852) < 2 &&
        composeReopened.storedSize?.width === 1392 &&
        composeReopened.storedSize?.height === 852,
      JSON.stringify({composer: composeReopened.composer, stored: composeReopened.storedSize}),
    );

    // Double-click the accent curve: resets to the default 520px card.
    await mouseDoubleClick(cdp, handleCenter(composeReopened));
    await cdp.waitForJs(
      'double-click resets compose size',
      `(() => { const c = window.__composeLayout(); return !!c && Math.abs(c.composer.width - 520) < 2 && c.storedSize === null; })()`,
      6000,
    );
    const composeReset = await cdp.evaluate('window.__composeLayout()');
    check(
      'double-clicking the outer curve resets the compose window to its default size',
      Math.abs(composeReset.composer.width - 520) < 2 &&
        Math.abs(composeReset.composer.right - 1416) < 2 &&
        composeReset.storedSize === null,
      JSON.stringify({composer: composeReset.composer, stored: composeReset.storedSize}),
    );

    // Keyboard: ArrowLeft grows 16px, Home resets.
    await cdp.evaluate(`document.querySelector('.composer-resize')?.focus()`);
    await cdp.evaluate(`document.querySelector('.composer-resize')?.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowLeft', bubbles: true}))`);
    await cdp.waitForJs(
      'keyboard ArrowLeft grows the compose window',
      `(() => { const c = window.__composeLayout(); return !!c && Math.abs(c.composer.width - 536) < 2; })()`,
      5000,
    );
    await cdp.evaluate(`document.querySelector('.composer-resize')?.dispatchEvent(new KeyboardEvent('keydown', {key: 'Home', bubbles: true}))`);
    await cdp.waitForJs(
      'Home resets the compose window size',
      `(() => { const c = window.__composeLayout(); return !!c && Math.abs(c.composer.width - 520) < 2 && c.storedSize === null; })()`,
      5000,
    );
    check(
      'the resize curve is keyboard-operable (ArrowLeft grows, Home resets) and announced with an aria-label',
      (await cdp.evaluate(`document.querySelector('.composer-resize')?.getAttribute('aria-label')`)) === 'Resize message window',
    );
    await pressEscape(cdp);
    await cdp.waitForJs('compose closed after keyboard checks', `!document.querySelector('.overlay.compose-overlay.on')`, 8000);

    // Reply uses the same resizable window: open a mail, Reply, check title + handle.
    await cdp.evaluate(`document.querySelector('.mailcard')?.click()`);
    await cdp.waitForJs('reader open for Reply compose', `!!document.querySelector('.reader.open .rsubj')`, 12000);
    await cdp.evaluate(`([...document.querySelectorAll('.reader button')].find(b => b.textContent.trim() === 'Reply'))?.click()`);
    await cdp.waitForJs(
      'Reply opens the resizable composer',
      `(() => { const c = document.querySelector('.overlay.compose-overlay.on'); return !!c && c.querySelector('.composer .ch span')?.textContent?.trim() === 'Reply' && !!c.querySelector('.composer-resize'); })()`,
      8000,
    );
    await sleep(200);
    const replyCompose = await cdp.evaluate('window.__composeLayout()');
    check(
      'Reply opens in the same resizable compose window (accent curve handle present, title Reply)',
      replyCompose.title === 'Reply' &&
        replyCompose.handle?.display !== 'none' &&
        replyCompose.handle?.cursor === 'nwse-resize' &&
        replyCompose.arc?.strokeWidth >= 1.4,
      JSON.stringify({title: replyCompose.title, handle: replyCompose.handle, arc: replyCompose.arc}),
    );
    await pressEscape(cdp);
    await cdp.waitForJs('reply composer closed', `!document.querySelector('.overlay.compose-overlay.on')`, 8000);
    await cdp.evaluate(`document.querySelector('.mback')?.click()`);
    await cdp.waitForJs('back to list after reply compose', `!document.querySelector('.reader.open')`, 8000);
    await cdp.evaluate(`localStorage.removeItem('dino-mail:compose-size:v1')`);

    // =========================================================================
    // 4. MOBILE (390×844, touch, DPR 2) in Gmail layout
    // =========================================================================
    console.log('\n[mobile 390x844 — gmail layout]');
    await setViewport(cdp, {width: 390, height: 844, mobile: true, scale: 2});
    await goto(
      cdp,
      `${appUrl}/mail`,
      `!!document.querySelector('.list.gmail') && document.querySelectorAll('.mailcard').length === 50 && !!document.querySelector('.listfoot')`,
    );
    await cdp.waitForJs(
      'owner rows + footer after switching back',
      `window.__actingEmail() === ${JSON.stringify(OWNER_EMAIL)} && window.__footer().text === 'Showing 50 of 51 messages'`,
      10000,
    );
    await cdp.waitForJs('mobile rows rendered', `window.__rows().length === 50`, 15000);
    await sleep(300);
    const mobileLayout = await cdp.evaluate('window.__layoutInfo()');
    check(
      'mobile: full-width Gmail list (390px, no reading pane), hamburger + full-width search, off-canvas sidebar',
      mobileLayout.listGmail === true &&
        mobileLayout.list?.left === 0 &&
        Math.abs(mobileLayout.list?.width - 390) < 2 &&
        mobileLayout.side?.right <= 0 &&
        mobileLayout.menuDisplay !== 'none' &&
        mobileLayout.menu?.left >= 0 &&
        mobileLayout.menu?.right <= 390 &&
        mobileLayout.searchDisplay !== 'none' &&
        mobileLayout.search?.width > 280 &&
        mobileLayout.search?.right <= 390 &&
        mobileLayout.topbar?.height < 130 &&
        mobileLayout.reader?.display === 'none',
      JSON.stringify({list: mobileLayout.list, side: mobileLayout.side, menu: mobileLayout.menu, search: mobileLayout.search, overflow: mobileLayout.overflow}),
    );
    check(
      'mobile: no horizontal overflow; Gmail row checkbox + star are touch-sized and visible',
      mobileLayout.overflow.docScrollWidth <= 391 &&
        mobileLayout.overflow.bodyScrollWidth <= 391 &&
        mobileLayout.rowCheckOpacity === '1' &&
        mobileLayout.rowCheck?.width >= 24 &&
        mobileLayout.rowStar?.width >= 28,
      JSON.stringify({overflow: mobileLayout.overflow, rowCheck: mobileLayout.rowCheck, rowStar: mobileLayout.rowStar, opacity: mobileLayout.rowCheckOpacity}),
    );
    check(
      'mobile: Gmail rows keep the calendar/attachment icons in the list',
      (await cdp.evaluate(`window.__rowInfo(${JSON.stringify(INVITE_SUBJECT)})?.cal === true && window.__rowInfo(${JSON.stringify(HTML_SUBJECT)})?.clip === true`)) === true,
    );
    await cdp.screenshot(SHOTS.mobileList);
    check('screenshot mobile-mail-list.png written', existsSync(SHOTS.mobileList), SHOTS.mobileList);

    // Mobile Load more: footer at the bottom, append, thread merge.
    await cdp.evaluate('window.__scrollCards(999999)');
    await cdp.waitForJs('mobile list footer in view', `window.__footerInView()`, 5000);
    await sleep(200);
    const mobileFooterBefore = await cdp.evaluate('window.__footer()');
    await cdp.screenshot(SHOTS.mobileLoadMore);
    check(
      'mobile: footer "Showing 50 of 51 messages" + Load more visible; screenshot mobile-mail-loadmore.png written',
      mobileFooterBefore.text === 'Showing 50 of 51 messages' && mobileFooterBefore.loadMore === true && existsSync(SHOTS.mobileLoadMore),
      JSON.stringify(mobileFooterBefore),
    );
    await cdp.evaluate('window.__clickLoadMore()');
    await cdp.waitForJs(
      'mobile Load more: 51 of 51, thread merged, rows stay 50, no duplicates',
      `(() => { const f = window.__footer(); const top = window.__rowInfo(${JSON.stringify(REPLY_SUBJECT)}); const subj = window.__subjects(); return f.text === 'Showing 51 of 51 messages' && f.loadMore === false && window.__rows().length === 50 && top?.tags.some(t => t.includes('2 messages')) && new Set(subj).size === subj.length; })()`,
      15000,
    );
    check('mobile: Load more appends page 2 and merges the boundary thread', true);
    await cdp.evaluate('window.__scrollCards(0)');

    // Mobile reader with Back, preserving selection + scroll + loaded pages.
    await cdp.evaluate('window.__scrollCards(72)');
    const mobileScrollBefore = await cdp.evaluate('window.__cardsScroll()');
    await cdp.evaluate(`window.__toggleRow('Lunch tomorrow?')`);
    await cdp.waitForJs('mobile: checkbox selects a row + shows the action bar', `window.__pickedSubjects().length === 1 && window.__selbarVisible()`, 5000);
    const mobileSelbar = await cdp.evaluate(
      `(() => { const bar = window.__rect(document.querySelector('.selbar')); return {bar, label: window.__selCount(), overflow: window.__overflow()}; })()`,
    );
    check(
      'mobile: action bar fits ("1 selected", no horizontal overflow)',
      mobileSelbar.label === '1 selected' && mobileSelbar.bar?.left >= 0 && mobileSelbar.bar?.right <= 390 && mobileSelbar.overflow.docScrollWidth <= 391,
      JSON.stringify(mobileSelbar),
    );
    await sleep(150);
    await cdp.screenshot(SHOTS.mobileSelect);
    check('screenshot mobile-mail-select.png written', existsSync(SHOTS.mobileSelect), SHOTS.mobileSelect);

    await cdp.evaluate(`window.__clickRow(${JSON.stringify(HTML_SUBJECT)})`);
    await cdp.waitForJs(
      'mobile: tapping a row opens the content-area reader with HTML',
      `(() => { const r = document.querySelector('.reader'); return !!r && r.classList.contains('open') && getComputedStyle(r).position !== 'fixed' && window.__iframeText().includes('Select several conversations'); })()`,
      20000,
    );
    const mobileReader = await cdp.evaluate(
      `(() => { const r = document.querySelector('.reader'); if (r) r.scrollTop = 0; return window.__readerInfo(); })()`,
    );
    check(
      'mobile: reader fills the content area below the topbar (topbar kept, list hidden) with Back first in the toolbar',
      mobileReader.position !== 'fixed' &&
        mobileReader.rect.left === 0 &&
        mobileReader.rect.top >= mobileReader.topbar.bottom - 1 &&
        Math.abs(mobileReader.rect.width - 390) < 2 &&
        Math.abs(mobileReader.rect.bottom - 844) < 2 &&
        mobileReader.topbar.height > 30 &&
        mobileReader.listDisplay === 'none' &&
        (mobileReader.sideDisplay === 'none' || mobileReader.side.left < 0) &&
        mobileReader.back?.display !== 'none' &&
        mobileReader.back?.rects > 0 &&
        mobileReader.back?.rect.width >= 60 &&
        mobileReader.back?.rect.height >= 32 &&
        mobileReader.back?.rect.left >= 0 &&
        mobileReader.back?.rect.top >= 0 &&
        mobileReader.back?.rect.right <= 390 &&
        mobileReader.back?.rect.bottom <= 844 &&
        mobileReader.tools.length > 2 &&
        mobileReader.back.rect.left <= mobileReader.tools[1]?.rect.left,
      JSON.stringify({rect: mobileReader.rect, back: mobileReader.back, tools: mobileReader.tools.map(tool => tool.text)}),
    );
    check(
      'mobile: reader actions, HTML iframe and attachment chip fit the 390px viewport',
      mobileReader.scrollWidth <= mobileReader.clientWidth + 1 &&
        mobileReader.frame?.rect.left >= 0 &&
        mobileReader.frame?.rect.right <= 390 &&
        mobileReader.frame?.height >= 120 &&
        mobileReader.attachments.length === 1 &&
        mobileReader.attachments[0].rect.right <= 390 &&
        mobileReader.attachments[0].rect.left >= 0 &&
        mobileReader.tools.every(tool => tool.rect.left >= -1 && tool.rect.right <= 391 && tool.rect.width > 0),
      JSON.stringify({frame: mobileReader.frame, attachments: mobileReader.attachments, scrollWidth: mobileReader.scrollWidth, clientWidth: mobileReader.clientWidth}),
    );
    await sleep(300);
    await cdp.screenshot(SHOTS.mobileReader);
    check('screenshot mobile-mail-reader.png written', existsSync(SHOTS.mobileReader), SHOTS.mobileReader);

    await cdp.evaluate(`document.querySelector('.mback')?.click()`);
    await cdp.waitForJs(
      'mobile: Back returns to the list (reader hidden)',
      `(() => { const r = document.querySelector('.reader'); return !!r && !r.classList.contains('open') && getComputedStyle(r).display === 'none'; })()`,
      8000,
    );
    const mobileAfterBack = await cdp.evaluate(
      `({picked: window.__pickedSubjects(), bar: window.__selbarVisible(), footer: window.__footer(), scroll: window.__cardsScroll(), rows: window.__rows().length})`,
    );
    check(
      'mobile: Back preserves selection, action bar, loaded pages (51 of 51) and scroll position',
      JSON.stringify(mobileAfterBack.picked) === JSON.stringify(['Lunch tomorrow?']) &&
        mobileAfterBack.bar === true &&
        mobileAfterBack.footer.text === 'Showing 51 of 51 messages' &&
        mobileAfterBack.rows === 50 &&
        mobileAfterBack.scroll === mobileScrollBefore,
      JSON.stringify({mobileAfterBack, mobileScrollBefore}),
    );
    await cdp.evaluate('window.__scrollCards(0)');
    await cdp.evaluate(`window.__clickClear()`);
    await cdp.waitForJs('mobile selection cleared', `window.__pickedSubjects().length === 0 && !window.__selbarVisible()`, 5000);

    // Mobile multi-select + Mark read/unread.
    const mobileUnreadBefore = await cdp.evaluate(`window.__unreadSubjects().length`);
    // All three are unread at this point (Lunch tomorrow? was opened in the split
    // reader above, so it is read and not a good fixture for the read delta).
    const mobileReadRows = ['Bulk message 44', 'Bulk message 43', 'Your invoice is ready'];
    await cdp.evaluate(`window.__toggleRow(${JSON.stringify(mobileReadRows[0])})`);
    await cdp.evaluate(`window.__toggleRow(${JSON.stringify(mobileReadRows[1])})`);
    await cdp.evaluate(`window.__toggleRow(${JSON.stringify(mobileReadRows[2])})`);
    await cdp.waitForJs('mobile: 3 rows selected via checkboxes', `window.__pickedSubjects().length === 3 && window.__selbarVisible()`, 5000);
    const mobileBar3 = await cdp.evaluate(
      `(() => { const bar = window.__rect(document.querySelector('.selbar')); const checks = [...document.querySelectorAll('.mailcard .rowcheck')].map(el => window.__rect(el)); return {bar, checks, overflow: window.__overflow()}; })()`,
    );
    check(
      'mobile: 3-row action bar and all row checkboxes fit the 390px viewport',
      mobileBar3.bar?.left >= 0 &&
        mobileBar3.bar?.right <= 390 &&
        mobileBar3.checks.every(rect => rect.left >= 0 && rect.right <= 390 && rect.width >= 24) &&
        mobileBar3.overflow.docScrollWidth <= 391,
      JSON.stringify(mobileBar3.bar),
    );
    await cdp.evaluate(`window.__clickSelButton('Mark read')`);
    await cdp.waitForJs(
      'mobile: bulk Mark read clears selection and marks 3 rows read',
      `window.__pickedSubjects().length === 0 && ${JSON.stringify(mobileReadRows)}.every(subject => window.__rowUnread(subject) === false) && window.__unreadSubjects().length === ${mobileUnreadBefore - 3} && window.__sideCount('Inbox') === ${mobileUnreadBefore - 3}`,
      12000,
    );
    check('mobile: bulk Mark read works from the touch action bar', true);
    await cdp.evaluate(`window.__toggleRow(${JSON.stringify(mobileReadRows[0])})`);
    await cdp.evaluate(`window.__toggleRow(${JSON.stringify(mobileReadRows[1])})`);
    await cdp.waitForJs('mobile: 2 rows selected for Mark unread', `window.__pickedSubjects().length === 2`, 5000);
    await cdp.evaluate(`window.__clickSelButton('Mark unread')`);
    await cdp.waitForJs(
      'mobile: bulk Mark unread restores 2 unread rows',
      `window.__pickedSubjects().length === 0 && ${JSON.stringify(mobileReadRows.slice(0, 2))}.every(subject => window.__rowUnread(subject)) && window.__unreadSubjects().length === ${mobileUnreadBefore - 1}`,
      12000,
    );
    check('mobile: bulk Mark unread works from the touch action bar', true);

    // Mobile search.
    await cdp.evaluate(`window.__setSearch('invoice')`);
    await cdp.waitForJs(
      'mobile: search filters the list (2 matches)',
      `window.__listTitle() === 'Search' && window.__subjects().length === 2 && window.__footer().text === '2 matches'`,
      10000,
    );
    check(
      'mobile: search is usable and filters across folders',
      (await cdp.evaluate(`window.__subjects()`)).includes('Your invoice is ready') &&
        (await cdp.evaluate(`window.__subjects()`)).includes('Invoice question') &&
        (await cdp.evaluate(`window.__overflow().docScrollWidth <= 391`)) === true,
    );
    await cdp.evaluate(`window.__setSearch('')`);
    await cdp.waitForJs(
      'mobile: clearing search resets to Inbox page 1 (50 of 51)',
      `window.__listTitle() === 'Inbox' && window.__rows().length === 50 && window.__footer().text === 'Showing 50 of 51 messages' && window.__footer().loadMore === true`,
      10000,
    );

    // ---- drawer ---------------------------------------------------------------
    await cdp.evaluate(`document.querySelector('.menubtn')?.click()`);
    await cdp.waitForJs(
      'mobile: hamburger opens the sidebar drawer',
      `document.querySelector('.side')?.classList.contains('open') === true && !!document.querySelector('.side-backdrop')`,
      5000,
   );
    // Wait for the 0.2s slide-in transform to settle before measuring the drawer rect.
    await cdp.waitForJs(
      'mobile: drawer slide-in settled',
      `(() => { const d = window.__drawerLayout(); return !!d.side && d.side.left >= -1 && d.side.left <= 2; })()`,
      4000,
    );
    await sleep(80);
    const drawer = await cdp.evaluate('window.__drawerLayout()');
    check(
      'mobile: drawer slides in from the left over a backdrop; nav + Compose + categories visible',
      drawer.side?.left >= -1 &&
        drawer.side?.left <= 2 &&
        drawer.side?.width >= 250 &&
        drawer.side?.width <= 320 &&
        drawer.backdrop?.width >= 389 &&
        drawer.backdrop?.height >= 843 &&
        drawer.backdropDisplay !== 'none' &&
        drawer.menuExpanded === 'true' &&
        drawer.navLabels.some(label => label.startsWith('Inbox')) &&
        drawer.navLabels.some(label => label.startsWith('Archive')) &&
        drawer.navLabels.some(label => label.startsWith('ops')) &&
        drawer.compose?.width >= 100,
      JSON.stringify({side: drawer.side, backdrop: drawer.backdrop, labels: drawer.navLabels}),
    );
    await sleep(250);
    await cdp.screenshot(SHOTS.mobileDrawer);
    check('screenshot mobile-drawer.png written', existsSync(SHOTS.mobileDrawer), SHOTS.mobileDrawer);

    await cdp.evaluate(`document.querySelector('.side-backdrop')?.click()`);
    await cdp.waitForJs(
      'mobile: backdrop click closes the drawer',
      `document.querySelector('.side')?.classList.contains('open') === false && !document.querySelector('.side-backdrop')`,
      5000,
    );
    await cdp.evaluate(`document.querySelector('.menubtn')?.click()`);
    await cdp.waitForJs('drawer reopened for Escape', `document.querySelector('.side')?.classList.contains('open') === true`, 5000);
    await pressEscape(cdp);
    await cdp.waitForJs(
      'mobile: Escape closes the drawer',
      `document.querySelector('.side')?.classList.contains('open') === false`,
      5000,
    );
    await cdp.evaluate(`document.querySelector('.menubtn')?.click()`);
    await cdp.waitForJs('drawer reopened for navigation', `document.querySelector('.side')?.classList.contains('open') === true`, 5000);
    await cdp.evaluate(`window.__clickNav('Archive')`);
    await cdp.waitForJs(
      'mobile: choosing a folder closes the drawer and loads it (Archive 2 of 2)',
      `document.querySelector('.side')?.classList.contains('open') === false && window.__listTitle() === 'Archive' && window.__subjects().length === 2 && window.__footer().text === 'Showing 2 of 2 messages'`,
      10000,
    );
    check('mobile: drawer closes on backdrop, Escape and navigation', true);
    await cdp.evaluate(`document.querySelector('.menubtn')?.click()`);
    await cdp.waitForJs('drawer reopened for Inbox', `document.querySelector('.side')?.classList.contains('open') === true`, 5000);
    await cdp.evaluate(`window.__clickNav('Inbox')`);
    await cdp.waitForJs(
      'mobile: back in Inbox (page 1)',
      `window.__listTitle() === 'Inbox' && window.__rows().length === 50 && window.__footer().text === 'Showing 50 of 51 messages'`,
      10000,
    );

    // ---- compose: full-window sheet, usable fields, sends ----------------------
    await cdp.evaluate(`document.querySelector('.menubtn')?.click()`);
    await cdp.waitForJs('drawer open for Compose', `document.querySelector('.side')?.classList.contains('open') === true`, 5000);
    const sentBefore = await cdp.evaluate(`window.__sideCount('Sent')`);
    await cdp.evaluate(`document.querySelector('.side .compose')?.click()`);
    await cdp.waitForJs(
      'mobile: Compose opens a full-window dialog and closes the drawer',
      `!!document.querySelector('.overlay.compose-overlay.on .composer') && document.querySelector('.side')?.classList.contains('open') === false`,
      8000,
    );
    await sleep(250);
    const compose = await cdp.evaluate('window.__composeLayout()');
    check(
      'mobile: compose is full-window with usable To/Cc/Bcc/Subject/body and a visible Send button',
      compose.composer?.left >= 0 &&
        compose.composer?.top >= 0 &&
        Math.abs(compose.composer?.width - 390) < 2 &&
        Math.abs(compose.composer?.height - 844) < 2 &&
        compose.fields.length === 4 &&
        compose.fields.every(rect => rect.left >= 0 && rect.right <= 390 && rect.width >= 150 && rect.height >= 18) &&
        compose.textarea?.left >= 0 &&
        compose.textarea?.right <= 390 &&
        compose.textarea?.height >= 100 &&
        compose.send?.left >= 0 &&
        compose.send?.right <= 390 &&
        compose.send?.bottom <= 844 &&
        compose.send?.width >= 50 &&
        compose.sendDisabled === true &&
        compose.handle?.display === 'none' &&
        compose.overflow.docScrollWidth <= 391 &&
        compose.overflow.bodyScrollWidth <= 391,
      JSON.stringify(compose),
    );
    await cdp.screenshot(SHOTS.mobileCompose);
    check('screenshot mobile-compose.png written', existsSync(SHOTS.mobileCompose), SHOTS.mobileCompose);

    await cdp.evaluate(`window.__setComposeField(0, 'mobile@example.org')`);
    await cdp.evaluate(`window.__setComposeField(3, 'Mobile compose check')`);
    await cdp.evaluate(`window.__setComposeBody('Sent from a phone-sized window.')`);
    await cdp.waitForJs(
      'mobile: Send enables once To is filled',
      `(() => { const send = [...document.querySelectorAll('.composer button')].find(b => b.textContent.trim() === 'Send'); return !!send && !send.disabled; })()`,
      5000,
    );
    await cdp.evaluate(`window.__clickComposeSend()`);
    await cdp.waitForJs(
      'mobile: sending shows the Sent confirmation',
      `document.querySelector('.composer')?.textContent?.includes('Sent') === true`,
      10000,
    );
    await cdp.waitForJs('mobile: composer closes after the sent state', `!document.querySelector('.overlay.compose-overlay.on')`, 8000);
    const sentCopy = await waitForApi(
      'Sent folder has the mobile compose message',
      async () => {
        const sent = await listOf(ownerCookie, 'sent');
        return sent.find(item => item.subject === 'Mobile compose check') ?? null;
      },
      10000,
    );
    await cdp.waitForJs(
      'mobile: Sent sidebar count incremented after the send',
      `window.__sideCount('Sent') === ${sentBefore + 1}`,
      10000,
    );
    check(
      'mobile: compose Send works end-to-end (Sent copy stored, sidebar refresh)',
      sentCopy?.subject === 'Mobile compose check' && sentCopy?.folder === 'sent',
      JSON.stringify({sentCopy: sentCopy?.subject ?? null, sentBefore}),
    );
    await cdp.waitForJs(
      'mobile: back on the Inbox list after compose closes',
      `!!document.querySelector('.list') && window.__listTitle() === 'Inbox' && window.__rows().length === 50`,
      10000,
    );

    // ---- other screens: no horizontal overflow at 390px ----------------------
    const screens = [
      {path: '/calendar', ready: `!!document.querySelector('.calwrap')`, label: 'calendar'},
      {path: '/admin', ready: `!!document.querySelector('.admin')`, label: 'admin'},
      {path: '/admin/forms', ready: `!!document.querySelector('.admin') && !!document.querySelector('.forms-roster')`, label: 'admin/forms'},
      {path: '/admin/accounts', ready: `!!document.querySelector('.admin')`, label: 'admin/accounts'},
      {path: '/admin/domains', ready: `!!document.querySelector('.admin')`, label: 'admin/domains'},
      {path: '/settings', ready: `!!document.querySelector('.admin')`, label: 'settings'},
      {path: '/booking', ready: `!!document.querySelector('.booking')`, label: 'booking'},
    ];
    for (const screen of screens) {
      await goto(cdp, `${appUrl}${screen.path}`, screen.ready, 25000);
      await sleep(700);
      const overflow = await cdp.evaluate('window.__overflow()');
      const hasContent = await cdp.evaluate(
        `(document.querySelector('.admin, .calwrap, .booking')?.innerText ?? '').trim().length > 30`,
      );
      check(
        `mobile 390px: ${screen.label} renders without document-level horizontal overflow`,
        hasContent && overflow.docScrollWidth <= 391 && overflow.bodyScrollWidth <= 391,
        JSON.stringify(overflow),
      );
    }

    // ---- dark theme on mobile: Gmail selection + reader stay readable --------
    console.log('\n[mobile dark theme]');
    const darkApplied = await api('/api/settings/appearance', {method: 'PUT', cookie: ownerCookie, body: {theme: 'dark'}});
    requireCondition(darkApplied.status === 200, `dark theme: ${JSON.stringify(darkApplied.body)}`);
    await goto(cdp, `${appUrl}/mail`, `!!document.querySelector('.list.gmail') && document.querySelectorAll('.mailcard').length === 50`);
    await cdp.waitForJs('mobile dark applied', `window.__contrast('.listhead')?.theme === 'dark'`, 10000);
    await cdp.waitForJs('mobile dark rows', `window.__rows().length === 50`, 10000);
    await cdp.evaluate(`window.__toggleRow('Lunch tomorrow?')`);
    await cdp.evaluate(`window.__toggleRow('Design review Thursday')`);
    await cdp.waitForJs('mobile dark: 2 picked', `window.__pickedSubjects().length === 2`, 5000);
    // Open a plain-text mail for the dark readability check: HTML emails that
    // hard-code dark inline colours remain dark-on-dark by design (see
    // docs/mail-view.md), while the plain body is fully themed.
    await cdp.evaluate(`window.__clickRow('Lunch tomorrow?')`);
    await cdp.waitForJs(
      'mobile dark: reader open with the plain-text body',
      `document.querySelector('.reader')?.classList.contains('open') === true && document.querySelector('.reader .rbody')?.textContent?.includes('lunch tomorrow') === true`,
      15000,
    );
    const darkMobile = await cdp.evaluate(
      `({count: window.__contrast('.selcount'), button: window.__contrast('.selbar .btn'), picked: window.__contrast('.mailcard.picked .who'), box: window.__contrast('.selbox.on'), back: window.__contrast('.mback'), reader: window.__contrast('.reader .rsubj'), body: window.__contrast('.reader .rbody'), theme: window.__contrast('.listhead')?.theme, pickedBg: window.__contrast('.mailcard.picked')?.bgLum, readerBg: window.__contrast('.reader .rsubj')?.bgLum})`,
    );
    check(
      'mobile dark: selection count/action bar/picked row/checkbox/Back/reader title+body readable (>= 4.5:1, dark surfaces)',
      darkMobile.theme === 'dark' &&
        darkMobile.count?.ratio >= 4.5 &&
        darkMobile.button?.ratio >= 4.5 &&
        darkMobile.picked?.ratio >= 4.5 &&
        darkMobile.box?.ratio >= 4.5 &&
        darkMobile.back?.ratio >= 4.5 &&
        darkMobile.reader?.ratio >= 4.5 &&
        darkMobile.body?.ratio >= 4.5 &&
        darkMobile.pickedBg < 0.25 &&
        darkMobile.readerBg < 0.25,
      JSON.stringify(darkMobile),
    );
    await cdp.evaluate(`(() => { const r = document.querySelector('.reader'); if (r) r.scrollTop = 0; return true; })()`);
    await sleep(250);
    await cdp.screenshot(SHOTS.mobileDark);
    check('screenshot mobile-mail-dark.png written', existsSync(SHOTS.mobileDark), SHOTS.mobileDark);
    await cdp.evaluate(`document.querySelector('.mback')?.click()`);
    await cdp.waitForJs(
      'mobile dark shell: reader closed, selection preserved',
      `document.querySelector('.reader')?.classList.contains('open') === false && window.__pickedSubjects().length === 2`,
      8000,
    );
    await api('/api/settings/appearance', {method: 'PUT', cookie: ownerCookie, body: {theme: 'light'}});

    // ---- mobile in SPLIT layout: still content-area reader with Back ----------
    await putLayout(ownerCookie, 'split');
    await goto(
      cdp,
      `${appUrl}/mail`,
      `!!document.querySelector('.list') && !document.querySelector('.list.gmail') && document.querySelectorAll('.mailcard').length === 50`,
    );
    await cdp.waitForJs(
      'mobile split: full-width list, reader hidden until opened, no Gmail rows',
      `(() => { const info = window.__layoutInfo(); return info.listGmail === false && info.gmailRows === 0 && info.list?.left === 0 && Math.abs(info.list?.width - 390) < 2 && info.reader?.display === 'none' && info.backDisplay === 'none'; })()`,
      12000,
    );
    const mobileSplitCenter = await cdp.evaluate('window.__checkCenterOffsets(6)');
    check(
      'mobile split: row select boxes are vertically centred in their cards too',
      mobileSplitCenter.rows >= 4 &&
        mobileSplitCenter.offsets.every(offset => offset !== null && Math.abs(offset) <= 2) &&
        mobileSplitCenter.visible.every(opacity => opacity === '1'),
      JSON.stringify(mobileSplitCenter),
    );
    await cdp.evaluate(`window.__clickRow(${JSON.stringify(HTML_SUBJECT)})`);
    await cdp.waitForJs(
      'mobile split: tapping a row opens the content-area reader with Back',
      `(() => { const r = document.querySelector('.reader'); const back = document.querySelector('.mback'); return !!r && r.classList.contains('open') && getComputedStyle(r).position !== 'fixed' && !!back && getComputedStyle(back).display !== 'none' && window.__iframeText().includes('Select several conversations'); })()`,
      20000,
    );
    const mobileSplitReader = await cdp.evaluate('window.__readerInfo()');
    check(
      'mobile split: reader fills the content area below the topbar (topbar kept, list hidden) with Back',
      mobileSplitReader.position !== 'fixed' &&
        Math.abs(mobileSplitReader.rect.width - 390) < 2 &&
        Math.abs(mobileSplitReader.rect.bottom - 844) < 2 &&
        mobileSplitReader.topbar.height > 30 &&
        mobileSplitReader.listDisplay === 'none' &&
        mobileSplitReader.back?.display !== 'none' &&
        mobileSplitReader.back?.rect.width >= 60 &&
        mobileSplitReader.scrollWidth <= mobileSplitReader.clientWidth + 1,
      JSON.stringify({rect: mobileSplitReader.rect, topbar: mobileSplitReader.topbar, listDisplay: mobileSplitReader.listDisplay, back: mobileSplitReader.back}),
    );
    await cdp.evaluate(`document.querySelector('.mback')?.click()`);
    await cdp.waitForJs(
      'mobile split: Back returns to the full-width list',
      `(() => { const r = document.querySelector('.reader'); return !!r && !r.classList.contains('open') && getComputedStyle(r).display === 'none' && Math.abs(window.__layoutInfo().list?.width - 390) < 2; })()`,
      8000,
    );
    check('mobile split: Back returns to the list (layout still split)', true);
    await putLayout(ownerCookie, 'gmail');

    // =========================================================================
    // 5. TABLET (768×1024): Gmail and split both use the content-area reader
    // =========================================================================
    console.log('\n[tablet 768x1024]');
    await setViewport(cdp, {width: 768, height: 1024, mobile: true, scale: 2});
    await goto(
      cdp,
      `${appUrl}/mail`,
      `!!document.querySelector('.list.gmail') && document.querySelectorAll('.mailcard').length === 50`,
    );
    await cdp.waitForJs('tablet rows rendered', `window.__rows().length === 50`, 15000);
    await sleep(300);
    const tabletLayout = await cdp.evaluate('window.__layoutInfo()');
    check(
      'tablet: Gmail single-pane — 768px full-width list, off-canvas sidebar, hamburger, no overflow',
      tabletLayout.listGmail === true &&
        tabletLayout.list?.left === 0 &&
        Math.abs(tabletLayout.list?.width - 768) < 2 &&
        tabletLayout.side?.right <= 0 &&
        tabletLayout.menuDisplay !== 'none' &&
        tabletLayout.overflow.docScrollWidth <= 769 &&
        tabletLayout.reader?.display === 'none',
      JSON.stringify({list: tabletLayout.list, menu: tabletLayout.menu, overflow: tabletLayout.overflow}),
    );
    await cdp.screenshot(SHOTS.tablet);
    check('screenshot tablet-mail.png written', existsSync(SHOTS.tablet), SHOTS.tablet);
    await cdp.evaluate(`window.__clickRow(${JSON.stringify(HTML_SUBJECT)})`);
    await cdp.waitForJs(
      'tablet: row opens the content-area reader with Back',
      `(() => { const r = document.querySelector('.reader'); const back = document.querySelector('.mback'); return !!r && r.classList.contains('open') && getComputedStyle(r).position !== 'fixed' && !!back && getComputedStyle(back).display !== 'none' && window.__iframeText().includes('Select several conversations'); })()`,
      20000,
    );
    const tabletReader = await cdp.evaluate('window.__readerInfo()');
    check(
      'tablet: reader fills the 768×1024 content area below the topbar with Back',
      tabletReader.position !== 'fixed' &&
        Math.abs(tabletReader.rect.width - 768) < 2 &&
        Math.abs(tabletReader.rect.bottom - 1024) < 2 &&
        tabletReader.topbar.height > 30 &&
        tabletReader.listDisplay === 'none' &&
        tabletReader.back?.rect.right <= 768 &&
        tabletReader.back?.rect.width >= 60 &&
        tabletReader.scrollWidth <= tabletReader.clientWidth + 1,
      JSON.stringify({rect: tabletReader.rect, topbar: tabletReader.topbar, back: tabletReader.back}),
    );
    await cdp.evaluate(`document.querySelector('.mback')?.click()`);
    await cdp.waitForJs(
      'tablet: Back returns to the list',
      `document.querySelector('.reader')?.classList.contains('open') === false && window.__rows().length === 50`,
      8000,
    );
    await putLayout(ownerCookie, 'split');
    await goto(
      cdp,
      `${appUrl}/mail`,
      `!!document.querySelector('.list') && !document.querySelector('.list.gmail') && document.querySelectorAll('.mailcard').length === 50`,
    );
    await cdp.waitForJs(
      'tablet split: full-width list, reader hidden until opened',
      `(() => { const info = window.__layoutInfo(); return info.listGmail === false && info.list?.left === 0 && Math.abs(info.list?.width - 768) < 2 && info.reader?.display === 'none' && info.backDisplay === 'none'; })()`,
      12000,
    );
    await cdp.evaluate(`window.__clickRow(${JSON.stringify(HTML_SUBJECT)})`);
    await cdp.waitForJs(
      'tablet split: row still opens the content-area reader with Back',
      `(() => { const r = document.querySelector('.reader'); const back = document.querySelector('.mback'); return !!r && r.classList.contains('open') && getComputedStyle(r).position !== 'fixed' && Math.abs(r.getBoundingClientRect().width - 768) < 2 && !!back && getComputedStyle(back).display !== 'none'; })()`,
      20000,
    );
    check('tablet split: still single-pane with the content-area reader + Back', true);
    await cdp.evaluate(`document.querySelector('.mback')?.click()`);
    await cdp.waitForJs('tablet split: Back returns to the list', `document.querySelector('.reader')?.classList.contains('open') === false`, 8000);
    await putLayout(ownerCookie, 'gmail');

    // =========================================================================
    // 6. EMPTY TRASH: visible from the Trash list + in-app confirmation
    // =========================================================================
    console.log('\n[empty trash from the Trash list]');
    await setViewport(cdp, {width: 1440, height: 900, mobile: false, scale: 1});
    await goto(
      cdp,
      `${appUrl}/mail`,
      `!!document.querySelector('.list.gmail') && document.querySelectorAll('.mailcard').length === 50`,
    );
    const inboxForTrash = await listOf(ownerCookie, 'inbox');
    const trashSeed = inboxForTrash.slice(0, 2);
    for (const item of trashSeed) {
      const moved = await api(`/api/mail/message/${item.id}/move`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {folder: 'trash'},
      });
      requireCondition(moved.status === 200, `seed move to trash failed: ${JSON.stringify(moved.body)}`);
    }
    const trashTotalBefore = (await api('/api/mail/list?folder=trash&limit=200', {cookie: ownerCookie})).body?.total ?? 0;
    requireCondition(trashTotalBefore >= 2, `expected >=2 messages in Trash, got ${trashTotalBefore}`);
    await cdp.evaluate(`(() => { const el = [...document.querySelectorAll('.side .nav')].find(e => e.innerText.trim().startsWith('Trash')); el?.click(); return true; })()`);
    await cdp.waitForJs(
      'Trash list with Empty Trash bar',
      `window.__listTitle() === 'Trash' && window.__rows().length >= 2 && !!document.querySelector('[data-trash-bar] [data-action="empty-trash"]')`,
      12000,
    );
    // Move came through the API behind the page's back: refresh so folder counts
    // (sidebar Trash badge) catch up, exactly like an in-app move would.
    await cdp.evaluate(`document.querySelector('.filter')?.click()`);
    await cdp.waitForJs(
      'Trash list + sidebar count refreshed after the moves',
      `window.__rows().length === ${trashTotalBefore} && window.__sideCount('Trash') === ${trashTotalBefore}`,
      10000,
    );
    const trashList = await cdp.evaluate('window.__trashLayout()');
    check(
      'Trash list (Gmail layout) shows an Empty Trash bar + visible button without opening a message',
      trashList.barDisplay !== 'none' &&
        trashList.note.includes('deleted forever') &&
        trashList.button?.visible === true &&
        trashList.button?.disabled === false &&
        trashList.button?.text.includes('Empty Trash') &&
        trashList.readerOpen === false &&
        trashList.button.rect.left >= 0 &&
        trashList.button.rect.right <= 1440 &&
        trashList.overflow.docScrollWidth <= 1441,
      JSON.stringify({bar: trashList.bar, note: trashList.note, button: trashList.button, readerOpen: trashList.readerOpen}),
    );
    await cdp.screenshot(SHOTS.trashEmpty);
    check('screenshot trash-empty-list.png written', existsSync(SHOTS.trashEmpty), SHOTS.trashEmpty);

    // Clicking it opens an in-app centered confirmation (not window.confirm).
    await cdp.evaluate(`document.querySelector('[data-trash-bar] [data-action="empty-trash"]')?.click()`);
    await cdp.waitForJs('Empty Trash confirmation modal opens', `!!document.querySelector('[data-modal="empty-trash"] .modal-card')`, 8000);
    await sleep(200);
    const trashModal = await cdp.evaluate('window.__trashLayout()');
    const modalCentered = info => {
      if (!info.modal) return false;
      const r = info.modal.rect;
      return Math.abs(r.left + r.width / 2 - 720) < 3 && r.top >= 0 && r.bottom <= 900 && r.width <= 500;
    };
    check(
      'Empty Trash opens an in-app centered confirmation naming the count/mailbox + Cancel and a danger confirm',
      modalCentered(trashModal) &&
        trashModal.modal.title === 'Empty Trash?' &&
        trashModal.modal.body.includes(`${trashTotalBefore} messages`) &&
        trashModal.modal.body.includes(OWNER_EMAIL) &&
        trashModal.modal.body.includes('cannot be undone') &&
        trashModal.modal.cancel?.text === 'Cancel' &&
        trashModal.modal.confirm?.text.includes('Empty Trash') &&
        trashModal.modal.confirm?.visible === true &&
        trashModal.modal.confirm?.disabled === false,
      JSON.stringify({modal: trashModal.modal}),
    );
    await cdp.screenshot(SHOTS.trashEmptyConfirm);
    check('screenshot trash-empty-confirm.png written', existsSync(SHOTS.trashEmptyConfirm), SHOTS.trashEmptyConfirm);

    // Cancel keeps everything.
    await cdp.evaluate(`document.querySelector('[data-modal="empty-trash"] [data-action="cancel-empty-trash"]')?.click()`);
    await cdp.waitForJs('Empty Trash modal closes on Cancel', `!document.querySelector('[data-modal="empty-trash"]')`, 6000);
    await sleep(250);
    const trashAfterCancel = await cdp.evaluate('window.__trashLayout()');
    const trashTotalAfterCancel = (await api('/api/mail/list?folder=trash&limit=200', {cookie: ownerCookie})).body?.total ?? -1;
    check(
      'Cancel closes the confirmation and keeps every Trash message',
      trashAfterCancel.modal === null && trashAfterCancel.rows === trashTotalBefore && trashTotalAfterCancel === trashTotalBefore,
      JSON.stringify({rows: trashAfterCancel.rows, total: trashTotalAfterCancel, expected: trashTotalBefore}),
    );

    // Confirm permanently empties Trash, updates counts and hides the bar.
    await cdp.evaluate(`document.querySelector('[data-trash-bar] [data-action="empty-trash"]')?.click()`);
    await cdp.waitForJs('Empty Trash confirmation reopens', `!!document.querySelector('[data-modal="empty-trash"] [data-action="confirm-empty-trash"]')`, 8000);
    await cdp.evaluate(`document.querySelector('[data-modal="empty-trash"] [data-action="confirm-empty-trash"]')?.click()`);
    await cdp.waitForJs(
      'Trash is empty after confirming',
      `!document.querySelector('[data-modal="empty-trash"]') && !!document.querySelector('.list') && !document.querySelector('[data-trash-bar]') && document.querySelectorAll('.mailcard').length === 0`,
      15000,
    );
    const trashAfterEmpty = await cdp.evaluate('window.__trashLayout()');
    const trashTotalAfterEmpty = (await api('/api/mail/list?folder=trash&limit=200', {cookie: ownerCookie})).body?.total ?? -1;
    const trashCountInSidebar = await cdp.evaluate(`window.__sideCount('Trash')`);
    check(
      'confirming Empty Trash permanently deletes all Trash messages, hides the bar and resets the sidebar count to 0',
      trashAfterEmpty.rows === 0 && trashAfterEmpty.barDisplay === null && trashTotalAfterEmpty === 0 && trashCountInSidebar === 0,
      JSON.stringify({rows: trashAfterEmpty.rows, bar: trashAfterEmpty.barDisplay, total: trashTotalAfterEmpty, sidebar: trashCountInSidebar}),
    );

    // Reader entry point still works and uses the same in-app modal.
    const extraSeed = (await listOf(ownerCookie, 'inbox')).find(item => !trashSeed.some(seed => seed.id === item.id));
    requireCondition(extraSeed, 'could not find an inbox message for the reader Empty Trash check');
    await api(`/api/mail/message/${extraSeed.id}/move`, {method: 'POST', cookie: ownerCookie, body: {folder: 'trash'}});
    await cdp.evaluate(`document.querySelector('.filter')?.click()`);
    await cdp.waitForJs('Trash list refreshes with the new message', `window.__rows().length === 1 && !!document.querySelector('[data-trash-bar]')`, 10000);
    await cdp.evaluate(`document.querySelector('.mailcard')?.click()`);
    await cdp.waitForJs(
      'reader open in Trash with its Empty Trash button',
      `!!document.querySelector('.reader.open [data-action="empty-trash-reader"]')`,
      12000,
    );
    await cdp.evaluate(`document.querySelector('.reader [data-action="empty-trash-reader"]')?.click()`);
    await cdp.waitForJs('reader Empty Trash opens the same in-app modal', `!!document.querySelector('[data-modal="empty-trash"] [data-action="confirm-empty-trash"]')`, 8000);
    const readerTrashModal = await cdp.evaluate('window.__trashLayout()');
    check(
      'the reader toolbar Empty Trash opens the same confirmation and states the Trash count',
      readerTrashModal.modal?.title === 'Empty Trash?' && readerTrashModal.modal?.body.includes('1 message'),
      JSON.stringify(readerTrashModal.modal),
    );
    await cdp.evaluate(`document.querySelector('[data-modal="empty-trash"] [data-action="confirm-empty-trash"]')?.click()`);
    await cdp.waitForJs(
      'reader Empty Trash empties Trash, closes modal and returns to the list',
      `!document.querySelector('[data-modal="empty-trash"]') && !document.querySelector('.reader.open') && document.querySelectorAll('.mailcard').length === 0`,
      15000,
    );
    check(
      'reader Empty Trash confirms, empties Trash and closes the reader',
      ((await api('/api/mail/list?folder=trash&limit=200', {cookie: ownerCookie})).body?.total ?? -1) === 0,
    );

    // Mobile: the Trash bar + confirmation fit 390px and empty Trash from the list.
    const mobileTrashSeed = (await listOf(ownerCookie, 'inbox')).find(item => item.id !== extraSeed.id);
    await api(`/api/mail/message/${mobileTrashSeed.id}/move`, {method: 'POST', cookie: ownerCookie, body: {folder: 'trash'}});
    await setViewport(cdp, {width: 390, height: 844, mobile: true, scale: 2});
    await goto(cdp, `${appUrl}/mail`, `!!document.querySelector('.list.gmail') && document.querySelectorAll('.mailcard').length >= 1`);
    await cdp.evaluate(`document.querySelector('.menubtn')?.click()`);
    await cdp.waitForJs('mobile drawer open for Trash', `document.querySelector('.side')?.classList.contains('open') === true`, 5000);
    await cdp.evaluate(`(() => { const el = [...document.querySelectorAll('.side .nav')].find(e => e.innerText.trim().startsWith('Trash')); el?.click(); return true; })()`);
    await cdp.waitForJs(
      'mobile Trash list shows the Empty Trash bar',
      `window.__listTitle() === 'Trash' && !!document.querySelector('[data-trash-bar] [data-action="empty-trash"]')`,
      12000,
    );
    await sleep(200);
    const mobileTrash = await cdp.evaluate('window.__trashLayout()');
    check(
      'mobile: Trash bar + Empty Trash button fit 390px with no overflow',
      mobileTrash.button?.visible === true &&
        mobileTrash.button.rect.left >= 0 &&
        mobileTrash.button.rect.right <= 390 &&
        mobileTrash.button.rect.height >= 30 &&
        mobileTrash.bar.left >= 0 &&
        mobileTrash.bar.right <= 390 &&
        mobileTrash.overflow.docScrollWidth <= 391,
      JSON.stringify({bar: mobileTrash.bar, button: mobileTrash.button, overflow: mobileTrash.overflow}),
    );
    await cdp.evaluate(`document.querySelector('[data-trash-bar] [data-action="empty-trash"]')?.click()`);
    await cdp.waitForJs('mobile Empty Trash modal opens', `!!document.querySelector('[data-modal="empty-trash"] .modal-card')`, 8000);
    await sleep(200);
    const mobileTrashModal = await cdp.evaluate('window.__trashLayout()');
    check(
      'mobile: the in-app Empty Trash confirmation fits the viewport with tappable Cancel/Confirm',
      mobileTrashModal.modal.rect.left >= 0 &&
        mobileTrashModal.modal.rect.right <= 390 &&
        mobileTrashModal.modal.rect.top >= 0 &&
        mobileTrashModal.modal.rect.bottom <= 844 &&
        mobileTrashModal.modal.cancel?.rect.left >= 0 &&
        mobileTrashModal.modal.cancel?.rect.right <= 390 &&
        mobileTrashModal.modal.confirm?.rect.right <= 390 &&
        mobileTrashModal.modal.confirm?.rect.height >= 28,
      JSON.stringify({modal: mobileTrashModal.modal, overflow: mobileTrashModal.overflow}),
    );
    await cdp.evaluate(`document.querySelector('[data-modal="empty-trash"] [data-action="confirm-empty-trash"]')?.click()`);
    await cdp.waitForJs(
      'mobile: Empty Trash empties Trash and closes the modal',
      `!document.querySelector('[data-modal="empty-trash"]') && document.querySelectorAll('.mailcard').length === 0 && !document.querySelector('[data-trash-bar]')`,
      15000,
    );
    check(
      'mobile: confirming Empty Trash from the list permanently empties Trash',
      ((await api('/api/mail/list?folder=trash&limit=200', {cookie: ownerCookie})).body?.total ?? -1) === 0,
    );

    // ---- page health -----------------------------------------------------------
    const exceptions = cdp.events.filter(event => event.method === 'Runtime.exceptionThrown');
    const consoleErrors = cdp.events.filter(
      event => event.method === 'Runtime.consoleAPICalled' && event.params?.type === 'error',
    );
    check(
      'no uncaught page exceptions while driving Gmail/split layouts, pagination and mobile',
      exceptions.length === 0,
      JSON.stringify(exceptions.slice(0, 2)),
    );
    check(
      'no error-level console output from the app',
      consoleErrors.length === 0,
      JSON.stringify(consoleErrors.slice(0, 2)),
    );
  } finally {
    try {
      cdp?.close();
    } catch {
      // best effort
    }
    if (chrome && chrome.exitCode === null) {
      chrome.kill('SIGTERM');
      await sleep(500);
      if (chrome.exitCode === null) chrome.kill('SIGKILL');
    }
    try {
      inbound?.close();
    } catch {
      // best effort
    }
    try {
      db?.close();
    } catch {
      // best effort
    }
    if (server.exitCode === null) {
      server.kill('SIGTERM');
      await Promise.race([serverExited, sleep(5000)]);
      if (server.exitCode === null) server.kill('SIGKILL');
    }
    try {
      rmSync(DATA_DIR, {recursive: true, force: true});
    } catch {
      // best effort
    }
    try {
      rmSync(chromeProfile, {recursive: true, force: true});
    } catch {
      // best effort
    }
  }

  if (failures.length === 0) {
    console.log(`\nPASS: all mail Gmail/split + multi-select + mobile checks succeeded (${RUN})`);
    process.exit(0);
  }
  console.log(`\nFAILED ${failures.length}:`);
  for (const failure of failures) console.log(`  - ${failure}`);
  if (serverLog) console.log(`\nserver log tail:\n${serverLog.slice(-3000)}`);
  process.exit(1);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
