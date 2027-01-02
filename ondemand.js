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
// Let the page finish loading its data before resting it.
const REST_AFTER_IDLE_MS = 60000;
const BROWSER_PING_TIMEOUT_MS = 10000;
const START_PING_TIMEOUT_MS = 2000;
// Screenshot time limits. A healthy one takes well under a second.
const FIRST_SHOT_TIMEOUT_MS = 3000;
const SHOT_TIMEOUT_MS = 6000;
// How often to check, while idle, that the page can still be captured.
const PROBE_INTERVAL_MS = 60000;
const REPAIR_RETRY_MS = 60000;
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
let needsRepair = false;   // the last start failed and nothing has worked since
let repairFailed = false;  // and trying again ourselves failed too
let repairing = false;
let lastRepairAt = 0;
let warm = false;          // the browser has loaded the page successfully
let warming = null;        // promise for the browser launch in progress
let browserFailures = 0;

let idleSince = 0;
let lastProbeAt = 0;
let generation = 0;        // bumped to discard screenshots still in flight
let shotSinceStart = false;
let relaunchedAfterHang = false;

const withTimeout = (promise, ms) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => { timer = setTimeout(reject, ms, new Error('timed out')); }),
  ]).finally(() => clearTimeout(timer));
};

// Forget any screenshot in flight, so it can't block or disturb what comes next.
function resetCapture() {
  generation++;
  hooks.resetCapture();
}

// Give every screenshot on this page a time limit. A screenshot that is too late,
// or belongs to an earlier session, never settles, so upstream's capture loop
// never sees its frame or its error.
function guard(page) {
  if (!ENABLED) return;
  const screenshot = page.screenshot.bind(page);
  page.screenshot = options => new Promise((resolve, reject) => {
    if (warming) return; // being replaced: startBrowser resets the capture state
    const mine = generation;
    const limit = shotSinceStart || relaunchedAfterHang ? SHOT_TIMEOUT_MS : FIRST_SHOT_TIMEOUT_MS;
    const timer = setTimeout(() => {
      if (mine === generation) recover(`screenshot hung for ${limit}ms`);
    }, limit);
    screenshot(options).then(image => {
      clearTimeout(timer);
      if (mine !== generation) return;
      shotSinceStart = true;
      resolve(image);
    }, err => {
      clearTimeout(timer);
      if (mine === generation) reject(err);
    });
  });
}

// Replace a browser that can't be captured. ffmpeg, if running, stays up.
function recover(reason) {
  log(`${reason}, relaunching the browser`);
  relaunchedAfterHang = true;
  resetCapture();
  warmBrowser(reason).catch(() => { if (state === 'streaming') halt(); });
}

// Capture one pixel, to find a hung page before a viewer does.
async function probe() {
  const { page } = hooks.get();
  const mine = generation;
  lastProbeAt = Date.now();
  try {
    await withTimeout(page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: 1, height: 1 } }), SHOT_TIMEOUT_MS + 1000);
  } catch (err) {
    log(`idle screenshot failed: ${err.message}`);
    if (mine === generation && state === 'idle') await warmBrowser('idle screenshot failed');
  }
}

// Stop or restart ws4kp's slideshow with its own play button. The page keeps
// running, so its clock and weather data stay current, but it uses less CPU.
async function setResting(resting) {
  const { page } = hooks.get();
  try {
    await withTimeout(page.evaluate(rest => {
      const button = document.querySelector('#NavigatePlay');
      if (button && (button.title === 'Pause') === rest) button.click();
    }, resting), START_PING_TIMEOUT_MS);
  } catch (err) {
    log(`could not ${resting ? 'pause' : 'resume'} the slideshow: ${err.message}`);
  }
}

const isHealthy = () => !repairFailed && browserFailures < BROWSER_FAILURES_UNHEALTHY;

async function browserAlive(limit = BROWSER_PING_TIMEOUT_MS) {
  const { browser, page } = hooks.get();
  // newer Puppeteer versions replaced browser.isConnected() with the browser.connected property
  const connected = typeof browser?.isConnected === 'function' ? browser.isConnected() : browser?.connected;
  if (!browser || !connected || !page || page.isClosed()) return false;
  return withTimeout(page.evaluate(() => true), limit).then(() => true, () => false);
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
  resetCapture();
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
    if (!warm || !(await browserAlive(START_PING_TIMEOUT_MS))) await warmBrowser('stream requested');
    await setResting(false);
    resetCapture();
    shotSinceStart = false;
    relaunchedAfterHang = false;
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
    needsRepair = repairFailed = false;
    log(`stream playable after ${browserWait + Date.now() - began}ms`);
  } catch (err) {
    log(`stream failed to start: ${err.message}`);
    needsRepair = true;
    halt();
    if (!repairing) setImmediate(repair);
    throw err;
  }
}

// After a failed start, don't wait for a viewer to find out whether it works
// again: replace the browser and try a start. Only if that fails is /health 503.
async function repair() {
  if (repairing) return;
  repairing = true;
  const began = lastRepairAt = Date.now();
  try {
    await warmBrowser('repair after failed start');
    await ensureStreaming();
    log('repair worked');
    if (lastRequestAt < began) halt(); // nobody is waiting for it
  } catch (err) {
    repairFailed = true;
    log(`repair failed: ${err.message}`);
  } finally {
    repairing = false;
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
    if (checking || repairing || warming || state !== 'idle' || hooks.get().isRestartingBrowser) return;
    if (needsRepair) {
      if (Date.now() - lastRepairAt > REPAIR_RETRY_MS) await repair();
      return;
    }
    checking = true;
    try {
      if (!warm || !(await browserAlive())) await warmBrowser(warm ? 'idle browser not responding' : 'retry');
      else {
        browserFailures = 0;
        if (Date.now() - lastProbeAt > PROBE_INTERVAL_MS) await probe();
        if (state === 'idle' && Date.now() - idleSince > REST_AFTER_IDLE_MS) {
          await setResting(true);
          if (state !== 'idle') await setResting(false); // a viewer arrived meanwhile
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

module.exports = { enabled: ENABLED, inputOptions, outputOptions, install, start, guard };
