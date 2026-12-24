// On-demand mode (opt-in, ON_DEMAND=true): the browser stays warm, but
// screenshots and ffmpeg only run while somebody is requesting the stream.
// With ON_DEMAND unset, nothing in here runs.

const fs = require('fs');
const path = require('path');

const ENABLED = (process.env.ON_DEMAND || '').toLowerCase() === 'true';
const IDLE_MINUTES = parseFloat(process.env.ON_DEMAND_IDLE_MINUTES) > 0
  ? parseFloat(process.env.ON_DEMAND_IDLE_MINUTES)
  : 5;

const START_TIMEOUT_MS = 25000;
const CHECK_INTERVAL_MS = 5000;
// Let the page finish loading its data before pausing it.
const FREEZE_AFTER_IDLE_MS = 60000;
const BROWSER_PING_TIMEOUT_MS = 10000;
const BROWSER_FAILURES_UNHEALTHY = 2;

const waitFor = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = msg => console.log(`[${new Date().toISOString()}] On-demand: ${msg}`);

// Extra ffmpeg options that get the first HLS segment out sooner: don't probe
// the frame pipe, don't buffer frames in x264, and make a 1s first segment.
const inputOptions = ENABLED ? ['-probesize 32', '-analyzeduration 0'] : [];
const outputOptions = ENABLED ? ['-tune zerolatency', '-force_key_frames 1', '-hls_init_time 1'] : [];

let hooks = null;          // functions supplied by index.js
let state = 'idle';        // idle | starting | streaming
let starting = null;       // promise for the start in progress
let lastRequestAt = 0;
let startFailed = false;
let warm = false;          // the browser has loaded the page successfully
let warming = null;        // promise for the browser launch in progress
let browserFailures = 0;

let idleSince = 0;
let frozenPage = null;     // the page currently paused, if any
let session = null;        // DevTools session used to pause it

// Pause or resume the page. A paused page uses no CPU but stays loaded.
async function setFrozen(frozen) {
  const { page } = hooks.get();
  if (frozen === (frozenPage === page)) return;
  try {
    if (frozen) session = await page.target().createCDPSession();
    await session.send('Page.setWebLifecycleState', { state: frozen ? 'frozen' : 'active' });
    frozenPage = frozen ? page : null;
  } catch (err) {
    log(`could not ${frozen ? 'pause' : 'resume'} the page: ${err.message}`);
    frozenPage = null;
  }
}

const isHealthy = () => !startFailed && browserFailures < BROWSER_FAILURES_UNHEALTHY;

async function browserAlive() {
  const { browser, page } = hooks.get();
  if (!browser || !browser.isConnected() || !page || page.isClosed()) return false;
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(resolve, BROWSER_PING_TIMEOUT_MS, false); });
  // A paused page cannot run script, so only ask the browser itself.
  const ping = (frozenPage === page ? browser.version() : page.evaluate(() => true)).then(() => true, () => false);
  const alive = await Promise.race([ping, timeout]);
  clearTimeout(timer);
  return alive;
}

// Launch (or relaunch) the browser; concurrent callers share one attempt.
function warmBrowser(reason) {
  if (!warming) {
    warming = (async () => {
      try {
        while (hooks.get().isRestartingBrowser) await waitFor(100);
        // A browser that is connected but hung would hang close() too: kill it.
        const { browser } = hooks.get();
        if (browser && warm) {
          browser.process()?.kill('SIGKILL');
          await waitFor(500);
        }
        await hooks.startBrowser(reason);
        warm = true;
        idleSince = Date.now();
        browserFailures = 0;
      } catch (err) {
        warm = false;
        browserFailures++;
        log(`browser launch failed: ${err.message}`);
        throw err;
      } finally {
        warming = null;
      }
    })();
  }
  return warming;
}

// Stop screenshots and ffmpeg, leave the browser running, delete HLS files.
function halt() {
  const { ffmpegProc } = hooks.get();
  if (ffmpegProc) {
    // Killing ffmpeg emits 'error', whose upstream handler would restart it.
    ffmpegProc.removeAllListeners('start').removeAllListeners('end').removeAllListeners('error');
    ffmpegProc.on('error', () => {});
    // SIGKILL: on SIGINT ffmpeg hangs reading the frame pipe. Its output is deleted anyway.
    ffmpegProc.kill('SIGKILL');
  }
  hooks.stopTranscoding({ keepBrowser: true });
  removeHlsFiles();
  state = 'idle';
  idleSince = Date.now();
}

function removeHlsFiles() {
  for (const file of fs.readdirSync(hooks.outputDir)) {
    if (/\.(ts|m3u8|tmp)$/.test(file)) fs.rmSync(path.join(hooks.outputDir, file), { force: true });
  }
}

const playlistReady = () => {
  try { return fs.readFileSync(hooks.hlsFile, 'utf8').includes('.ts'); } catch { return false; }
};

async function startStream() {
  let began = Date.now();
  state = 'starting';
  try {
    if (warming) await warming;
    if (!warm || !(await browserAlive())) await warmBrowser('stream requested');
    await setFrozen(false);
    removeHlsFiles();
    const browserWait = Date.now() - began;
    await hooks.startTranscoding();
    began = Date.now(); // time only the encoder, not a browser relaunch

    // Replace upstream's restart-everything error handler: just stop the
    // encoder; the viewer's next request starts it again.
    const proc = hooks.get().ffmpegProc;
    proc.removeAllListeners('error');
    proc.on('error', err => {
      log(`FFmpeg error: ${err.message}`);
      if (proc === hooks.get().ffmpegProc) halt();
    });

    while (!playlistReady()) {
      if (Date.now() - began > START_TIMEOUT_MS) throw new Error('no HLS segment in time');
      if (state !== 'starting') throw new Error('encoder stopped during start');
      await waitFor(100);
    }
    state = 'streaming';
    startFailed = false;
    log(`stream playable after ${browserWait + Date.now() - began}ms`);
  } catch (err) {
    log(`stream failed to start: ${err.message}`);
    startFailed = true;
    halt();
    throw err;
  }
}

function ensureStreaming() {
  if (state === 'streaming') return Promise.resolve();
  if (!starting) starting = startStream().finally(() => { starting = null; });
  return starting;
}

async function handleStreamRequest(req, res, next) {
  if (!/\.(m3u8|ts)$/.test(req.path)) return next();
  // A HEAD request is a probe, not a viewer: answer it without starting.
  if (req.method === 'HEAD' && state !== 'streaming') {
    return res.type(req.path.endsWith('.ts') ? 'video/mp2t' : 'application/vnd.apple.mpegurl').end();
  }
  if (req.method !== 'GET') return next();

  lastRequestAt = Date.now();
  try {
    await ensureStreaming();
  } catch {
    return res.status(503).set('Retry-After', '5').end();
  }
  lastRequestAt = Date.now();
  next();
}

function addHealthFields(req, res, next) {
  const json = res.json.bind(res);
  res.json = body => {
    res.status(isHealthy() ? 200 : 503);
    return json({ mode: 'on-demand', state, ...body });
  };
  next();
}

// Must be called before the /stream and /health routes are registered.
function install(app) {
  if (!ENABLED) return;
  app.use('/stream', handleStreamRequest);
  app.use('/health', addHealthFields);
}

async function start(indexHooks) {
  hooks = indexHooks;
  log(`enabled, stopping after ${IDLE_MINUTES} idle minute(s)`);
  removeHlsFiles();

  let checking = false;
  setInterval(async () => {
    if (state === 'streaming' && Date.now() - lastRequestAt > IDLE_MINUTES * 60 * 1000) {
      log('no viewers, stopping the encoder (browser stays warm)');
      halt();
    }
    // While idle nothing else would notice a dead browser.
    if (checking || warming || state !== 'idle' || hooks.get().isRestartingBrowser) return;
    checking = true;
    try {
      if (!warm || !(await browserAlive())) await warmBrowser(warm ? 'idle browser not responding' : 'retry');
      else {
        browserFailures = 0;
        if (state === 'idle' && Date.now() - idleSince > FREEZE_AFTER_IDLE_MS) {
          await setFrozen(true);
          if (state !== 'idle') await setFrozen(false); // a viewer arrived meanwhile
        }
      }
    } catch {} finally {
      checking = false;
    }
  }, CHECK_INTERVAL_MS);

  try {
    await warmBrowser('initial startup');
    hooks.scheduleBrowserRefresh();
    log('browser warm, waiting for viewers');
  } catch {} // retried by the interval above
}

module.exports = { enabled: ENABLED, inputOptions, outputOptions, install, start };
