// A stand-in for playwright, for the two ways a launch can go that the suite
// cannot get out of the real one: opening a visible window needs a display, and
// a browser that dies with a long log has to be a browser. The channel, which is
// EBILL_BROWSER, says which of the two it is. See checkoutWithFakePlaywright().
import { createServer } from 'node:http';

export const chromium = {
  async launchPersistentContext(_profile, { channel, args }) {
    if (channel === 'dies-talking') {
      // The shape of the real message: the reason in the first line, then the
      // command line and the browser's own log, dimmed for a terminal.
      const log = Array.from({ length: 200 }, (_, i) => `\u001b[2m  - [pid=1][err] line ${i} of the browser's own log\u001b[22m`);
      throw new Error(['browserType.launchPersistentContext: the reason it died', 'Browser logs:', ...log].join('\n'));
    }

    // A window as far as the server can tell: something that answers on the
    // debugging port for as long as the launcher lives.
    const port = Number(args.find(a => a.startsWith('--remote-debugging-port=')).split('=')[1]);
    let pageGaveUp = false;
    const endpoint = createServer((req, res) => {
      if (req.url === '/quit') return res.end(() => process.exit(0));
      return res.end(JSON.stringify({ pageGaveUp }));
    });
    await new Promise(resolve => { endpoint.listen(port, '127.0.0.1', resolve); });
    // Nothing outlives the suite, not even when the test that started it fails.
    setTimeout(() => process.exit(0), 30000);

    // Late enough that the window has been reported as open by then, which is
    // the order a page that hangs does it in.
    const goto = async () => {
      await new Promise(resolve => { setTimeout(resolve, 1500); });
      pageGaveUp = true;
      throw new Error('page.goto: Timeout 30000ms exceeded.');
    };
    return { pages: () => [{ goto }] };
  },
};
