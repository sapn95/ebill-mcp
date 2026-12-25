#!/usr/bin/env node
// MCP server for the Swiss eBill portal (SIX), read-only.
//
// There is no API you can hold a credential for. The portal is reached only
// through an authenticated e-banking session, so a run cannot start without a
// human: you log in once in a visible browser window, and this server reads
// through that window afterwards. The split is not politeness. The login is
// second-factor-bound and the portal is analytics-instrumented, so everything
// the automation does is visible to the bank, and the only defensible thing for
// it to do is read.
//
// Read-only is enforced twice, because "we only wrote GETs" is a property of
// today's code and not of tomorrow's:
//
//   1. Every request goes through get(), which takes no method and no body.
//   2. Every API path is matched against ALLOWED before it is sent. Approving a
//      bill, releasing one, editing an amount, subscribing to a biller and
//      cancelling a standing approval are all one call away in the same API —
//      and none of those paths is on the list, so reaching one takes editing
//      this file rather than passing an argument.
//
// Environment:
//   EBILL_BASE_URL  https://ebill-portal.six-group.com  the portal origin
//   EBILL_CDP       http://localhost:9222               where the logged-in window listens
//   EBILL_PROFILE   ~/.ebill-mcp/profile                browser profile — holds a live banking session
//   EBILL_BANK_URL  (unset)                             e-banking entry page for ebill_open
//   EBILL_BROWSER   chrome                              channel or absolute path
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { readFileSync, mkdirSync, openSync, closeSync, writeSync, lstatSync, unlinkSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { join, isAbsolute, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';

const PKG = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));

// A variable that is set, even to the empty string, is authoritative — the same
// rule the sibling servers use. An empty EBILL_BASE_URL means "no portal", not
// "fall back to production": otherwise a test that thought it was pointed at a
// fixture could quietly open somebody's bank.
const envOr = (name, fallback) => (process.env[name] !== undefined ? process.env[name] : fallback);

const BASE = envOr('EBILL_BASE_URL', 'https://ebill-portal.six-group.com').replace(/\/+$/, '');
if (!BASE) throw new Error('EBILL_BASE_URL is set but empty — refusing to guess a portal origin');
const CDP = envOr('EBILL_CDP', 'http://localhost:9222').replace(/\/+$/, '');
if (!CDP) throw new Error('EBILL_CDP is set but empty — refusing to guess where the browser listens');
const PROFILE = envOr('EBILL_PROFILE', join(homedir(), '.ebill-mcp', 'profile'));
const BANK_URL = envOr('EBILL_BANK_URL', '');
const BROWSER = envOr('EBILL_BROWSER', 'chrome');

const API = '/ebill-portal/api/v1';
const PDFS = '/ebill-portal/ui/payment-pdfs';

// The whole surface this server is allowed to reach. Every entry is a read; the
// endpoints that move money or change a standing arrangement are deliberately
// absent, and adding one is an edit to this list rather than an argument.
const ALLOWED = [
  /^\/ebill-portal\/api\/v1\/user$/,
  /^\/ebill-portal\/api\/v1\/config$/,
  /^\/ebill-portal\/api\/v1\/payments\?[^#]*$/,
  /^\/ebill-portal\/api\/v1\/payments\/billers$/,
  /^\/ebill-portal\/ui\/payment-pdfs\/[^/]+\/[^/]+$/,
];
const allowed = path => ALLOWED.some(re => re.test(path));

// One page of the archive. The UI asks for 20; 100 is accepted and the
// difference is a dozen round trips against a bank session that expires.
const PAGE = 100;
// Two of them, and both are needed. The default view shows one, and an archive
// pulled from a single status is silently half an archive.
const STATUSES = ['done', 'open'];

const DEBUG = !!process.env.EBILL_DEBUG;
const trace = (...a) => { if (DEBUG) process.stderr.write(a.join(' ') + '\n'); };

// What an error says, as far as it may be shown: the first line of its message.
// The lines below it are the library's notes to a developer. Playwright ends
// the message of a failed call with a call log, and for a request that log is
// every header that went out and came back, the portal's session among them.
// And the text of an error ends up as the text of a tool's answer.
const firstLine = e => String(e?.message || e).trim().split(/\r?\n/)[0];
// The same as an error of our own, for where the library's error must not go
// on at all. It repeats the log in its stack and in a property beside the
// message, so a shorter message alone would not clean it, and passing it along
// as the `cause` would bring all of it back.
const quiet = e => new Error(firstLine(e));

// --- the browser the user logged in with ------------------------------------

// Resolved once and reused. Connecting over CDP is cheap, but each connection is
// a client the portal's window has to serve, and a tool that reconnects per call
// leaves a trail of them behind on an error path.
// The promise is memoised, not the value. Two tool calls arriving together both
// found null and both started an import, which is harmless here but is the same
// shape as every double-open bug — and the fix costs nothing.
let pwLib = null;
function playwright() {
  pwLib ??= import('playwright').then(mod => {
    // The default export shape differs between installs; the named one is
    // absent in some, which is a five-minute mystery every single time.
    const lib = mod.chromium ? mod : mod.default;
    if (!lib?.chromium) throw new Error('playwright resolved but has no chromium export');
    return lib;
  }).catch(e => { pwLib = null; throw e; });
  return pwLib;
}

// Which tab is the portal's. The reads below are fetches run inside the tab, and
// what they bring back is returned as the user's bills. The test used to be "the
// address contains ebill-portal", which a path or a query string on any site
// satisfies: a search page, a link somebody was sent. So it is the origin of
// EBILL_BASE_URL, compared as an origin and never as text. An address without
// one (a blank tab, a page of the browser's own) is nobody's.
const originOf = url => {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch { return null; }
};
const PORTAL_ORIGIN = originOf(BASE);

// Disconnecting a CDP client leaves the window standing, which is the whole
// point: one login, many calls. Closing the browser object here does NOT close
// the user's window — that distinction is what makes this usable at all.
async function withPortal(fn) {
  if (!PORTAL_ORIGIN) {
    throw new Error(`EBILL_BASE_URL is not an http(s) address (${BASE}) — without the portal's origin its tab cannot be told from any other`);
  }
  const pw = await playwright();
  let browser;
  try {
    browser = await pw.chromium.connectOverCDP(CDP, { timeout: 10000 });
  } catch (e) {
    throw new Error(`no browser is listening at ${CDP} — run ebill_open and log in first (${firstLine(e)})`, { cause: e });
  }
  try {
    const ctx = browser.contexts()[0];
    if (!ctx) throw new Error('the browser has no context — is it still starting?');
    const page = ctx.pages().find(p => originOf(p.url()) === PORTAL_ORIGIN);
    if (!page) {
      // The origin is named, because it is what was looked for: somebody whose
      // bank opens eBill on another address has the tab in front of them, and
      // only this sentence can tell them why it does not count.
      throw new Error(`no eBill tab is open in that window, meaning one on ${PORTAL_ORIGIN} (EBILL_BASE_URL) — log in to e-banking and open eBill, then try again`);
    }
    return await fn({ page, ctx, browser });
  } finally {
    // Disconnect, never close: closing would take the user's session with it.
    await browser.close().catch(() => {});
  }
}

// Every read goes through here. No method, no body — the shape of the function
// is the first half of "read-only", and the path check is the second.
async function get(page, path) {
  if (!allowed(path)) {
    throw new Error(`refused: ${path.split('?')[0]} is not one of the paths this server may read`);
  }
  trace('GET', path);
  // The whole address and not just the path. A path is resolved by the page, so
  // it goes wherever the tab is by then, and a listing is several reads long.
  // With the address written out, a tab that has moved to another origin ends
  // the call: the browser hands no answer over across origins.
  const r = await page.evaluate(async address => {
    // credentials: 'include' has the browser put its session cookie on the
    // request, so the cookie stays in the browser. fetchPdf is the exception.
    const res = await fetch(address, { credentials: 'include', headers: { Accept: 'application/json' } });
    const text = await res.text();
    return { status: res.status, type: res.headers.get('content-type') || '', text };
  }, PORTAL_ORIGIN + path);
  if (r.status === 401 || r.status === 403) {
    throw new Error(`the portal answered ${r.status} — the e-banking session has expired; log in again and retry`);
  }
  if (r.status >= 400) throw new Error(`GET ${path.split('?')[0]} → ${r.status}`);
  if (!r.type.includes('json')) {
    throw new Error(`GET ${path.split('?')[0]} answered ${r.type || 'no content type'} rather than JSON`);
  }
  try {
    return JSON.parse(r.text);
  } catch {
    // The Angular server answers unknown paths under its own prefix with the
    // app shell, and does it with a 200. A status code is not evidence here.
    throw new Error(`GET ${path.split('?')[0]} answered 200 with something that is not JSON — the path probably does not exist`);
  }
}

// --- reading the archive -----------------------------------------------------

// Only the fields anything downstream uses, and the one that is easy to read
// wrong is named: businessCaseDate is when eBill delivered the bill, which is
// days to weeks away from the date printed on the document.
const bill = (b, status) => ({
  id: b.id ?? b.businessCaseId,
  delivered: b.businessCaseDate,
  biller: b.billerName,
  amount: b.amount ? `${b.amount.currency} ${b.amount.value}` : null,
  due: b.dueDate ?? null,
  reference: b.referenceNumber ?? null,
  status: b.paymentStatus?.kind ?? status,
  // No filename means no document. Reported as such rather than guessed at: a
  // synthesised name fetches the app shell and looks like a broken download.
  document: b.receiptFileName ?? null,
  _status: status,
});

async function listBills(page, want, limit) {
  const out = [];
  for (const status of want) {
    let offset = 0;
    for (;;) {
      const d = await get(page, `${API}/payments?status=${status}&sortOrder=desc&offset=${offset}&pageSize=${PAGE}`);
      const content = d.content || [];
      out.push(...content.map(b => bill(b, status)));
      // `last` is the envelope's own answer to "is that everything"; the empty
      // page is the belt to its braces, because a server that forgets to set
      // `last` would otherwise be paged forever.
      if (d.last || !content.length) break;
      if (limit && out.length >= limit) break;
      // By what came back, not by what was asked for. page[limit] is a ceiling
      // and a server may answer short — advancing by PAGE then steps over every
      // record between the end of the short page and the next multiple of 100,
      // and the archive comes back missing rows without a word about it.
      offset += content.length;
    }
    if (limit && out.length >= limit) break;
  }
  return limit ? out.slice(0, limit) : out;
}

// The PDF is not under /api/. It is the query parameter the bundled pdf.js
// viewer is loaded with, and the filename out of the record is part of the path
// — not derivable, not optional, and it has to be URL-encoded.
//
// It is also the one request that does not run inside the tab. Playwright sends
// it from this process, with the session cookie it asks the browser for, and an
// error it throws quotes that request. So none of them leaves here as it came.
async function fetchPdf(ctx, id, fileName) {
  const url = `${BASE}${PDFS}/${encodeURIComponent(id)}/${encodeURIComponent(fileName)}`;
  let r, body;
  try {
    r = await ctx.request.get(url, { timeout: 60000 });
    body = await r.body();
  } catch (e) {
    throw quiet(e);
  }
  // Checked by its bytes, never by its status. Every wrong guess at this path
  // answers 200, so a probe that reads status codes reports success and is
  // wrong about all of them.
  if (!r.ok() || body.subarray(0, 1024).toString('latin1').indexOf('%PDF-') < 0) {
    throw new Error(`the portal did not answer with a PDF for ${id} (${r.status()}, ${body.length} bytes)`);
  }
  return body;
}

// 0600: a bill is somebody's payment history and has no business being
// world-readable in a downloads folder. An existing file is overwritten only
// when the caller named it (`replace`, which is ebill_download_bill). Where
// this server chose the name, the file is created or the call fails with
// EEXIST: ebill_download_all promises that it never overwrites, and O_EXCL is
// the one way to keep that against a file that appears while the PDF is on its
// way.
//
// A name that is taken counts as a bill that is there, so a file this server
// named and could not finish (a full disk, a share that went away) may not keep
// its name. Left behind, half a bill would be skipped as `exists` by every later
// run, and nobody opens a bill that is said to be there. Closing belongs to the
// attempt: some file systems only say then that the bytes did not fit.
function writeFile(path, bytes, { replace = false } = {}) {
  if (!isAbsolute(path)) throw new Error(`output path must be absolute: ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | (replace ? constants.O_TRUNC : constants.O_EXCL) | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      let off = 0;
      while (off < bytes.length) {
        const n = writeSync(fd, bytes, off, bytes.length - off);
        if (!n) throw new Error(`write stalled at ${off}/${bytes.length} bytes`);
        off += n;
      }
    } finally { closeSync(fd); }
  } catch (e) {
    if (replace) throw e;
    // O_EXCL made this file this call's own, so nobody else's goes with it.
    let left = null;
    try { unlinkSync(path); } catch (u) { left = u; }
    if (left && left.code !== 'ENOENT') {
      throw new Error(`${e.message}; the part of it that was written could not be removed either (${left.code}): delete ${path}, or the next run takes it for the whole bill`, { cause: e });
    }
    throw e;
  }
}

// Whether anything at all has that name: a file, a directory, a link that
// leads nowhere. Any of them means the name is taken.
function present(path) {
  try {
    lstatSync(path);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
}

// --- tools -------------------------------------------------------------------

const TOOLS = [
  { name: 'ebill_status', description: 'Whether a logged-in eBill window is reachable, and how long the session has left.', inputSchema: { type: 'object', properties: {} } },
  { name: 'ebill_open', description: 'Open a visible browser window at your e-banking so YOU can log in. Returns as soon as the window is reachable; it stays open for later calls.', inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'e-banking entry page (defaults to EBILL_BANK_URL)' } } } },
  { name: 'ebill_settings', description: 'Report the configuration in force — portal origin, CDP endpoint, profile path. Side-effect free.', inputSchema: { type: 'object', properties: {} } },
  { name: 'ebill_list_bills', description: 'List bills from the archive, newest first. Both open and settled unless you narrow it.', inputSchema: { type: 'object', properties: { status: { type: 'string', enum: ['open', 'done', 'all'], description: 'default all — one status alone is half an archive' }, limit: { type: 'number', description: 'stop after this many' } } } },
  { name: 'ebill_get_bill', description: 'One bill by id, with its biller, amount, due date and whether it has a document.', inputSchema: { type: 'object', properties: { bill_id: { type: 'string' } }, required: ['bill_id'] } },
  { name: 'ebill_billers', description: 'Billers that have ever sent something to this account.', inputSchema: { type: 'object', properties: {} } },
  { name: 'ebill_download_bill', description: 'Download one bill PDF to an absolute output_path.', inputSchema: { type: 'object', properties: { bill_id: { type: 'string' }, output_path: { type: 'string', description: 'absolute path to write to' } }, required: ['bill_id', 'output_path'] } },
  { name: 'ebill_download_all', description: 'Download every bill that has a document into output_dir, named <delivered>_<id>.pdf. Existing files are skipped, never overwritten.', inputSchema: { type: 'object', properties: { output_dir: { type: 'string', description: 'absolute directory to write into' }, status: { type: 'string', enum: ['open', 'done', 'all'] } }, required: ['output_dir'] } },
];

const text = s => ({ content: [{ type: 'text', text: typeof s === 'string' ? s : JSON.stringify(s, null, 2) }] });
const statuses = s => (!s || s === 'all' ? STATUSES : [s]);

const server = new Server({ name: PKG.name, version: PKG.version }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

const callTool = async req => {
  const { name, arguments: args = {} } = req.params;
  if (!TOOLS.some(t => t.name === name)) throw new Error(`unknown tool ${name}`);

  if (name === 'ebill_settings') {
    return text({
      portal: BASE,
      cdp: CDP,
      profile: PROFILE,
      bank_url: BANK_URL || 'not set — ebill_open needs a url argument',
      browser: BROWSER,
      readable_paths: ALLOWED.map(String),
      note: 'read-only: nothing here can approve, release, edit or pay a bill',
    });
  }

  if (name === 'ebill_open') {
    const url = args.url || BANK_URL;
    if (!url) throw new Error('no url given and EBILL_BANK_URL is not set — this server does not guess which bank you use');
    if (!/^https:\/\//.test(url)) throw new Error(`refusing a non-https entry page: ${url}`);
    return text(await openWindow(url));
  }

  return withPortal(async ({ page, ctx }) => {
    if (name === 'ebill_status') {
      const u = await get(page, `${API}/user`);
      return text({
        session: 'reachable',
        tab: page.url(),
        timeout_seconds: u.sessionTimeoutSeconds ?? null,
        notification_mode: u.notificationMode ?? null,
      });
    }

    if (name === 'ebill_billers') {
      const d = await get(page, `${API}/payments/billers`);
      const list = Array.isArray(d) ? d : (d.content || []);
      return text({ billers: list.map(b => b.name ?? b.billerName ?? b).filter(Boolean) });
    }

    if (name === 'ebill_list_bills') {
      const bills = await listBills(page, statuses(args.status), args.limit);
      const missing = bills.filter(b => !b.document).length;
      return text({
        bills,
        count: bills.length,
        // Said out loud rather than left to be noticed: a caller that plans a
        // download run off this list needs to know some of it has no document.
        ...(missing ? { without_document: missing } : {}),
      });
    }

    if (name === 'ebill_get_bill') {
      const id = String(args.bill_id ?? '');
      const found = (await listBills(page, STATUSES)).find(b => String(b.id) === id);
      if (!found) throw new Error(`no bill with id ${JSON.stringify(id).slice(0, 60)} in the archive`);
      return text(found);
    }

    if (name === 'ebill_download_bill') {
      const id = String(args.bill_id ?? '');
      const found = (await listBills(page, STATUSES)).find(b => String(b.id) === id);
      if (!found) throw new Error(`no bill with id ${JSON.stringify(id).slice(0, 60)} in the archive`);
      if (!found.document) throw new Error(`bill ${id} has no document — eBill delivered it without one`);
      const bytes = await fetchPdf(ctx, found.id, found.document);
      writeFile(String(args.output_path ?? ''), bytes, { replace: true });
      return text({ saved: args.output_path, bytes: bytes.length, biller: found.biller, delivered: found.delivered });
    }

    if (name === 'ebill_download_all') {
      const dir = String(args.output_dir ?? '');
      if (!isAbsolute(dir)) throw new Error(`output_dir must be absolute: ${dir}`);
      const bills = await listBills(page, statuses(args.status));
      const saved = [], skipped = [], failed = [];
      for (const b of bills) {
        if (!b.document) { skipped.push({ id: b.id, why: 'no document' }); continue; }
        const dest = join(dir, `${b.delivered}_${b.id}.pdf`);
        try {
          // What the description promises, and what makes a second run cheap:
          // a bill that is already there is not asked for again over the
          // banking session, and whatever the user did to that file stays.
          if (present(dest)) { skipped.push({ id: b.id, why: 'exists' }); continue; }
          writeFile(dest, await fetchPdf(ctx, b.id, b.document));
          saved.push(dest);
        } catch (e) {
          // It appeared while the PDF was being fetched — a second run going
          // at the same time, most likely. Left alone like any other.
          if (e?.code === 'EEXIST') { skipped.push({ id: b.id, why: 'exists' }); continue; }
          // One failure is not the end of the run: an archive is worth having
          // in part, and the ones that failed are named so they can be retried.
          failed.push({ id: b.id, biller: b.biller, why: e.message });
        }
      }
      return text({ saved: saved.length, skipped, failed, directory: dir });
    }

    throw new Error(`unknown tool ${name}`);
  });
};

// --- opening the window ------------------------------------------------------

// Detached and never awaited: the process holds the window open for the rest of
// the session, so waiting for it to exit would wait forever. Readiness is the
// CDP endpoint answering, not a line in a log — the log line arrives before the
// port is listening and a run that trusts it fails on the next call.
async function openWindow(url) {
  const port = Number(new URL(CDP).port || 9222);
  if (await cdpAlive()) return { already_open: true, cdp: CDP };
  // The launcher below is an eval'd module, and an eval'd module has no file of
  // its own: Node resolves a bare specifier in it from the directory the process
  // was started in. A client starts this server from wherever the user happens
  // to be, so `import('playwright')` found nothing anywhere but in this
  // package's own directory — or found whatever playwright that directory had,
  // and pointed a copy nobody locked at the profile holding the session. So the
  // library is resolved here, from this file, and handed over as a URL.
  let lib;
  try {
    lib = import.meta.resolve('playwright');
  } catch (e) {
    throw new Error(`playwright is not installed next to this server — run npm install in its directory (${e.message})`, { cause: e });
  }
  mkdirSync(PROFILE, { recursive: true, mode: 0o700 });
  // Written as a module, because this package is one: a `require` here fails
  // outright.
  //
  // The first line is for the time after the window is up. Nobody reads this
  // process's stderr from then on, and a write to a pipe without a reader is an
  // 'error' event that ends the process when nothing listens for it — and the
  // window holding the session goes with it.
  //
  // Only a launch that failed ends this process; a page that failed does not.
  // `goto` gives up after half a minute on a page that is still loading, and a
  // login form can be in use by then while one image on it never answers. Ending
  // here would close the window under the person typing into it. A page that
  // really did not load shows the browser's own error, in a window that stays.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    process.stderr.on('error', () => {});
    try {
      const { chromium } = await import(${JSON.stringify(lib)});
      const ctx = await chromium.launchPersistentContext(${JSON.stringify(PROFILE)}, {
        channel: ${JSON.stringify(BROWSER)}, headless: false, locale: 'de-CH',
        args: ['--remote-debugging-port=${port}'], viewport: null,
      });
      const page = ctx.pages()[0] ?? await ctx.newPage();
      await page.goto(${JSON.stringify(url)}).catch(() => {});
    } catch (e) {
      process.stderr.write(String(e?.message ?? e), () => process.exit(1));
    }
    await new Promise(() => {});   // holds the window open for the rest of the session
  `], { detached: true, stdio: ['ignore', 'ignore', 'pipe'], cwd: process.cwd() });
  // Its stderr is read until the window is up, and only until then. It used to
  // be thrown away, so a launcher that died at once — no such browser on this
  // machine, a library that would not load — cost the caller the whole minute
  // below and an answer that named no cause. What is kept is the start: the
  // reason is playwright's first line, and pages of the browser's own log can
  // follow it.
  let said = '';
  let ended = null;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', d => { said = (said + d).slice(0, 4000); });
  child.once('error', e => { ended ??= `could not be started (${e.message})`; });
  child.once('exit', (code, signal) => { ended ??= signal ? `was ended by ${signal}` : `exited with code ${code}`; });
  child.unref();

  try {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      if (await cdpAlive()) return { opened: true, cdp: CDP, next: 'log in to e-banking and open eBill, then call ebill_status' };
      if (ended) {
        // One more turn of the loop for what it wrote on its way out: the exit
        // can be reported before the last of its stderr has been read.
        await new Promise(r => { setTimeout(r, 100); });
        const why = stripVTControlCharacters(said).replace(/\s+/g, ' ').trim().slice(0, 400) || 'it gave no reason';
        throw new Error(`the browser launcher ${ended} before a window came up: ${why}`);
      }
      await new Promise(r => { setTimeout(r, 500); });
    }
    throw new Error(`the window did not come up on ${CDP} within a minute`);
  } finally {
    child.stderr.destroy();
  }
}

async function cdpAlive() {
  try {
    const r = await fetch(`${CDP}/json/version`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch { return false; }
}

server.setRequestHandler(CallToolRequestSchema, async req => {
  try {
    return await callTool(req);
  } catch (e) {
    // The one line, whatever failed: see firstLine.
    return { content: [{ type: 'text', text: 'ERROR: ' + firstLine(e) }], isError: true };
  }
});

await server.connect(new StdioServerTransport());
