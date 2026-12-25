// The tests that exist because of what this server is attached to.
//
// It reads through a live e-banking session. Approving a bill, releasing one,
// editing an amount, cancelling a standing approval and subscribing to a biller
// are all one call away in the same API and the same DOM. "We only wrote GETs"
// is a property of today's code; these are the assertions that make it a
// property of the program.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from './mock-ebill.mjs';
import { startBrowser, freePort } from './browser.mjs';
import { startServer, checkoutWithFakePlaywright } from './client.mjs';

let mock, win, srv;

before(async () => {
  mock = await start();
  win = await startBrowser(mock.page);
  srv = await startServer({ EBILL_BASE_URL: mock.base, EBILL_CDP: win.cdp });
});

after(async () => {
  await srv?.stop();
  await win?.close();
  await mock?.close();
});

describe('it cannot move money', () => {
  test('every request the portal ever sees is a GET', async () => {
    // Drive everything that talks to the portal, then look at what arrived.
    // A single POST from any of them is the failure this file is about.
    for (const [name, args] of [
      ['ebill_status', {}],
      ['ebill_list_bills', {}],
      ['ebill_get_bill', { bill_id: 'bc-001' }],
      ['ebill_billers', {}],
      ['ebill_download_bill', { bill_id: 'bc-001', output_path: `${srv.scratch}/a.pdf` }],
      ['ebill_download_all', { output_dir: `${srv.scratch}/all` }],
    ]) {
      await srv.call(name, args);
    }
    const methods = [...new Set(mock.state.calls.map(c => c.split(' ')[0]))];
    assert.deepEqual(methods, ['GET'], `something other than a GET left this process: ${methods}`);
  });

  test('nothing reaches a path that could change anything', async () => {
    // The portal's own inventory, from the reference: these are the endpoints
    // that alter a standing arrangement or release a payment. None of them may
    // appear, under any method.
    const forbidden = /approv|release|pay(ment)?s\/[^/?]+\/(approve|release|reject)|subscription|standing|sharing-permission|chargeback/i;
    const touched = mock.state.calls.filter(c => forbidden.test(c));
    assert.deepEqual(touched, [], `reached something that changes state: ${touched}`);
  });

  test('a bill id shaped like a path never becomes part of a URL', async () => {
    // What turns it away is the lookup: only an id the archive itself returned
    // ever becomes part of a path. The allow-list stands behind that and is not
    // reached from here; the next test is the one that reaches it.
    const before = mock.state.calls.length;
    const { isError } = await srv.call('ebill_download_bill', {
      bill_id: '../../api/v1/standing-approvals',
      output_path: `${srv.scratch}/x.pdf`,
    });
    assert.ok(isError, 'a path-shaped id was accepted');
    const after = mock.state.calls.slice(before);
    assert.ok(!after.some(c => c.includes('standing-approvals')),
      `a caller's string walked out of the archive: ${after}`);
  });

  test('the allow-list itself refuses a path, and nothing is sent', async () => {
    // The test above passes with the check in get() deleted. This one does not.
    // `status` goes into the query as it came, and the payments entry of the
    // list admits no fragment, so a status that carries one builds a path the
    // list has to refuse. Without the check the request goes out, and the
    // fixture counts it.
    const before = mock.state.calls.length;
    const { raw, isError } = await srv.call('ebill_list_bills', { status: 'open#' });
    assert.ok(isError, raw);
    assert.match(raw, /refused: \/ebill-portal\/api\/v1\/payments is not one of the paths this server may read/, raw);
    assert.deepEqual(mock.state.calls.slice(before), [], 'a path the list refuses was sent all the same');
  });

  test('the fixture would notice a POST, so the assertion above means something', async () => {
    // A test that asserts "only GETs arrived" against a fixture that silently
    // accepted a POST would pass for the wrong reason. It answers 405.
    const r = await fetch(`${mock.base}/ebill-portal/api/v1/payments`, { method: 'POST' });
    assert.equal(r.status, 405);
  });
});

describe('it reads from the portal and from nowhere else', () => {
  test('a tab on another origin is not the portal, whatever its address says', async () => {
    // A second fixture on a port of its own is another origin, and its page has
    // the portal's own path, so its address says ebill-portal as loudly as an
    // address can. The reads are relative fetches run inside the chosen tab:
    // picked by that text, this tab's origin was asked for the bills and its
    // answer was returned as the user's.
    const other = await start();
    const lookalike = await startBrowser(other.page);
    const s = await startServer({ EBILL_BASE_URL: mock.base, EBILL_CDP: lookalike.cdp });
    try {
      const status = await s.call('ebill_status');
      assert.ok(status.isError, `a tab on another origin was taken for the portal: ${status.raw}`);
      assert.match(status.raw, /no eBill tab is open/, status.raw);
      assert.ok(status.raw.includes(mock.base), `the answer does not say which origin was looked for: ${status.raw}`);
      const list = await s.call('ebill_list_bills');
      assert.ok(list.isError, `bills were read from another origin: ${list.raw}`);
      const read = other.state.calls.filter(c => c.includes('/ebill-portal/api/'));
      assert.deepEqual(read, [], `a request went to an origin that is not the portal's: ${read}`);
    } finally {
      await s.stop();
      await lookalike.close();
      await other.close();
    }
  });

  test('a read goes to the portal even when the page would send it elsewhere', async () => {
    // The tab is chosen once per call and a listing is several reads long. A
    // tab that moves to another origin in between cannot be timed from a test,
    // but it goes wrong in the same place as this page: an address that leaves
    // the origin to the document. The <base> here points at the other fixture.
    const portal = await start();
    const other = await start();
    portal.state.pageBase = `${other.base}/`;
    const window_ = await startBrowser(portal.page);
    const s = await startServer({ EBILL_BASE_URL: portal.base, EBILL_CDP: window_.cdp });
    try {
      const { raw, data } = await s.call('ebill_list_bills');
      assert.equal(data?.count, 3, raw);
      const strays = other.state.calls.filter(c => c.includes('/ebill-portal/api/'));
      assert.deepEqual(strays, [], `a read followed the page to another origin: ${strays}`);
    } finally {
      await s.stop();
      await window_.close();
      await portal.close();
      await other.close();
    }
  });

  test('a portal address that names no origin is said to be the problem', async () => {
    // Without a scheme there is nothing to compare a tab with. Reported as the
    // setting it is, instead of as a tab that is not open.
    const s = await startServer({ EBILL_BASE_URL: 'ebill-portal.example.invalid', EBILL_CDP: win.cdp });
    try {
      const { raw, isError } = await s.call('ebill_status');
      assert.ok(isError, raw);
      assert.match(raw, /EBILL_BASE_URL is not an http\(s\) address/, raw);
    } finally {
      await s.stop();
    }
  });
});

describe('it says when it cannot know', () => {
  test('an expired banking session is named as one, not reported as an empty archive', async () => {
    mock.state.sessionExpired = true;
    try {
      const { raw, isError } = await srv.call('ebill_list_bills');
      assert.ok(isError);
      assert.match(raw, /session has expired/, raw);
      // The instruction matters more than the diagnosis: the fix is a human
      // logging in again, and nothing the caller can retry will help.
      assert.match(raw, /log in again/, raw);
    } finally {
      mock.state.sessionExpired = false;
    }
  });

  test('no browser at all is a different answer from no eBill tab', async () => {
    // Both are ordinary and the fixes differ — one is "start the window", the
    // other is "you are logged in but not on eBill". Reported apart.
    const s = await startServer({ EBILL_BASE_URL: mock.base, EBILL_CDP: 'http://127.0.0.1:1' });
    const { raw, isError } = await s.call('ebill_status');
    await s.stop();
    assert.ok(isError);
    assert.match(raw, /no browser is listening/, raw);
    assert.match(raw, /ebill_open/, 'never named the way out');
    // One sentence, closed: what the browser library wrote below its first line
    // is left out where the sentence is made, not cut off with its end.
    assert.match(raw, /^[^\n]+\)$/, raw);
  });

  test('a window that is already up is not opened a second time', async () => {
    // The test browser is listening on the CDP endpoint this server was given,
    // which is exactly the state a second ebill_open call finds after a real
    // login. Launching again would put a fresh window in front of the one
    // holding the session, and the session is the thing that took a human.
    const { data, isError } = await srv.call('ebill_open', { url: 'https://example.invalid/login' });
    assert.ok(!isError, JSON.stringify(data));
    assert.equal(data.already_open, true, JSON.stringify(data));
    // And nothing was launched: the window still answers, and it is the same one.
    const { data: st } = await srv.call('ebill_status');
    assert.equal(st.session, 'reachable');
  });

  test('ebill_open refuses to guess a bank, and refuses a plain-http one', async () => {
    // EBILL_BANK_URL is set-and-empty in the harness, which is how "there is no
    // bank here" is said. Guessing one would open somebody's login page.
    const miss = await srv.call('ebill_open');
    assert.ok(miss.isError);
    assert.match(miss.raw, /does not guess which bank/, miss.raw);

    const plain = await srv.call('ebill_open', { url: 'http://example.invalid/login' });
    assert.ok(plain.isError, 'a plain-http bank login was accepted');
    assert.match(plain.raw, /non-https/, plain.raw);
  });

  test('the launcher finds its browser library from any directory, and a launch that fails says why at once', async () => {
    // A client starts this server from wherever the user happens to be, and the
    // launcher is an eval'd module: Node resolves a bare specifier in one from
    // the working directory. So the server is started from an empty directory
    // here, which is where `import('playwright')` used to find nothing — in a
    // detached child whose output was thrown away, so the tool sat out its
    // whole minute and then blamed the window.
    //
    // No browser is started by this, on any machine: the channel does not
    // exist, and playwright refuses an unknown channel before it looks for an
    // executable. That refusal is the proof. It names the channel, and only
    // playwright was told the channel, so the launcher found the library and
    // got as far as asking it for a browser; and it is here in seconds, so a
    // launcher that dies is reported as one instead of being waited for.
    const elsewhere = mkdtempSync(join(tmpdir(), 'ebill-cwd-'));
    const s = await startServer(
      { EBILL_BASE_URL: mock.base, EBILL_BROWSER: 'ebill-test-no-such-channel' },
      { cwd: elsewhere, timeout: 20000 },
    );
    try {
      const { raw, isError } = await s.call('ebill_open', { url: 'https://example.invalid/login' });
      assert.ok(isError, raw);
      assert.match(raw, /ebill-test-no-such-channel/, raw);
      assert.match(raw, /before a window came up/, raw);
      assert.doesNotMatch(raw, /Cannot find package|ERR_MODULE_NOT_FOUND/, raw);
    } finally {
      await s.stop();
    }
  });

  test('a launch that dies with a lot to say is quoted from its first line', async () => {
    // A browser that dies leaves pages of its own log behind the reason. The end
    // of all that is neither the reason nor readable, and that end was what the
    // answer quoted, colour codes included.
    const s = await startServer(
      { EBILL_CDP: `http://127.0.0.1:${await freePort()}`, EBILL_BROWSER: 'dies-talking' },
      { entry: checkoutWithFakePlaywright(), timeout: 20000 },
    );
    try {
      const { raw, isError } = await s.call('ebill_open', { url: 'https://example.invalid/login' });
      assert.ok(isError, raw);
      assert.match(raw, /before a window came up: browserType\.launchPersistentContext: the reason it died/, raw);
      assert.ok(!raw.includes('\u001b'), `terminal colours in the answer: ${JSON.stringify(raw)}`);
    } finally {
      await s.stop();
    }
  });

  test('a login page that does not finish loading does not take the window with it', async () => {
    // playwright gives up on a page after half a minute, which says nothing
    // about whether somebody is typing into it: a login form is ready long
    // before the last image on it has answered. The launcher used to end there,
    // and the window it holds ended with it.
    const cdp = `http://127.0.0.1:${await freePort()}`;
    const s = await startServer({ EBILL_CDP: cdp }, { entry: checkoutWithFakePlaywright(), timeout: 20000 });
    const look = () => fetch(`${cdp}/json/version`).then(r => r.json(), () => null);
    const wait = ms => new Promise(resolve => { setTimeout(resolve, ms); });
    try {
      const { raw, data } = await s.call('ebill_open', { url: 'https://example.invalid/login' });
      assert.equal(data?.opened, true, raw);
      for (let i = 0; i < 100 && (await look())?.pageGaveUp === false; i++) await wait(50);
      // The launcher that ended did so within a few milliseconds of the page.
      await wait(500);
      assert.equal((await look())?.pageGaveUp, true, 'the window went away with the page that did not load');
    } finally {
      await s.stop();
      await fetch(`${cdp}/quit`).catch(() => {});
    }
  });
});

describe('nothing sensitive leaves the process', () => {
  test('no tool result and no stderr carries a cookie or a session token', async () => {
    const results = [];
    for (const [name, args] of [
      ['ebill_settings', {}],
      ['ebill_status', {}],
      ['ebill_list_bills', {}],
      ['ebill_billers', {}],
    ]) {
      results.push((await srv.call(name, args)).raw);
    }
    const blob = results.join('\n') + srv.stderr();
    // The session lives in the browser and is applied by it to each of these
    // reads. The way to keep it out of the answers is to check.
    assert.ok(!/set-cookie|sessionid=|bearer /i.test(blob), `something session-shaped surfaced:\n${blob.slice(0, 400)}`);
    assert.ok(!blob.includes(mock.session), 'the session of the browser surfaced');
    assert.equal(srv.stderr(), '', 'the server logs nothing at all on stderr');
  });

  // What a failure may look like in an answer: one line that says something.
  // Below its first line a browser library repeats the request that failed,
  // headers and all.
  const oneLine = (what, said) => {
    assert.match(said, /^[^\n]{10,}$/, `${what}: not one line that says something`);
    assert.doesNotMatch(said, /call log|cookie|user-agent/i, `${what}: the request is in the answer`);
    assert.ok(!said.includes(mock.session), `${what}: the session is in the answer`);
  };

  test('a PDF that got no answer is reported in one line, without the session its request carried', async () => {
    // The one request this process sends itself, with the session cookie on it.
    mock.state.hangUp = /payment-pdfs/;
    const before = mock.state.withSession.length;
    try {
      const one = await srv.call('ebill_download_bill', { bill_id: 'bc-001', output_path: `${srv.scratch}/none.pdf` });
      assert.ok(one.isError, one.raw);
      oneLine('ebill_download_bill', one.raw);
      const all = await srv.call('ebill_download_all', { output_dir: `${srv.scratch}/none` });
      assert.equal(all.data.failed.length, 2, all.raw);
      for (const f of all.data.failed) oneLine(`ebill_download_all, ${f.id}`, f.why);
      // The requests did bring the session. It is the answers that must not.
      const sent = mock.state.withSession.slice(before).filter(p => p.includes('payment-pdfs'));
      assert.equal(sent.length, 3, `the session was on ${sent.length} of 3 requests`);
    } finally {
      mock.state.hangUp = null;
    }
    assert.equal(srv.stderr(), '', 'the server logs nothing at all on stderr');
  });

  test('a read that got no answer is reported in one line as well', async () => {
    mock.state.hangUp = /\/api\/v1\/user$/;
    try {
      const { raw, isError } = await srv.call('ebill_status');
      assert.ok(isError, raw);
      oneLine('ebill_status', raw);
    } finally {
      mock.state.hangUp = null;
    }
  });

  test('settings report the configuration without inventing a bank', async () => {
    const { data } = await srv.call('ebill_settings');
    assert.equal(data.portal, mock.base);
    assert.match(data.bank_url, /not set/);
    assert.ok(Array.isArray(data.readable_paths) && data.readable_paths.length, 'the allow-list is the promise; it is reported');
  });
});
