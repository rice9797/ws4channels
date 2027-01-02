const express = require('express');
const puppeteer = require('puppeteer');
const ffmpeg = require('fluent-ffmpeg');
const path = require('path');
const fs = require('fs');
const { PassThrough } = require('stream');
const os = require('os');
const onDemand = require('./ondemand'); // optional ON_DEMAND=true mode (does nothing unless enabled)

// Increase the process listener limit. Puppeteer registers process-level
// exit/SIGINT/SIGTERM/SIGHUP listeners on every browser launch and does not
// always clean them up on close. This silences the noisy
// MaxListenersExceededWarning so real problems are easier to see in the logs.
process.setMaxListeners(50);

const app = express();

const VERSION = '2.7.0'; // version 2.7.0 - ON_DEMAND mode merged, CHANNEL_NUMBER works, FRAME_RATE validated + high frame rates (screencast capture), shuffle music fix, recursive music scan, daily restart, HLS master playlist, VIDEO_OPTIONS=hardware|software
const ZIP_CODE = process.env.ZIP_CODE || '90210';
const WS4KP_HOST = process.env.WS4KP_HOST || 'localhost';
const WS4KP_PORT = process.env.WS4KP_PORT || '8080';
const STREAM_PORT = process.env.STREAM_PORT || '9798';
const WS4KP_URL = `http://${WS4KP_HOST}:${WS4KP_PORT}`;
const PERMALINK_URL = process.env.PERMALINK_URL || null;
const HLS_SETUP_DELAY = 2000;

// Reads an environment variable as text and removes stray spaces and quote marks
// (Portainer and docker -e keep quotes literally, so FRAME_RATE="5" would otherwise break things).
const cleanEnv = (name) => String(process.env[name] === undefined ? '' : process.env[name]).trim().replace(/^["']+|["']+$/g, '').trim();

// --- Frame rate ------------------------------------------------------------
// FRAME_RATE = frames per second (default 10, allowed 1 to 60). Anything unusable falls back to 10.
const DEFAULT_FRAME_RATE = 10;
const MAX_FRAME_RATE = 60;
const FRAME_RATE_SETTING = cleanEnv('FRAME_RATE');
let FRAME_RATE_WARNING = null;
const FRAME_RATE = (() => {
  if (FRAME_RATE_SETTING === '') return DEFAULT_FRAME_RATE;
  const n = Number(FRAME_RATE_SETTING);
  if (!Number.isFinite(n) || n < 1) {
    FRAME_RATE_WARNING = `FRAME_RATE="${FRAME_RATE_SETTING}" is not a number between 1 and ${MAX_FRAME_RATE}. Using ${DEFAULT_FRAME_RATE}.`;
    return DEFAULT_FRAME_RATE;
  }
  if (n > MAX_FRAME_RATE) {
    FRAME_RATE_WARNING = `FRAME_RATE=${FRAME_RATE_SETTING} is above the maximum of ${MAX_FRAME_RATE}. Using ${MAX_FRAME_RATE}.`;
    return MAX_FRAME_RATE;
  }
  return n;
})();

// --- Channel number --------------------------------------------------------
// CHANNEL_NUMBER = the channel number Channels DVR shows for this channel (default 275).
// Numbers like 275 or 275.1 are accepted.
const DEFAULT_CHANNEL_NUMBER = '275';
const CHANNEL_NUMBER_SETTING = cleanEnv('CHANNEL_NUMBER');
let CHANNEL_NUMBER_WARNING = null;
const CHANNEL_NUMBER = (() => {
  if (CHANNEL_NUMBER_SETTING === '') return DEFAULT_CHANNEL_NUMBER;
  if (/^\d{1,5}(\.\d{1,3})?$/.test(CHANNEL_NUMBER_SETTING)) return CHANNEL_NUMBER_SETTING;
  CHANNEL_NUMBER_WARNING = `CHANNEL_NUMBER="${CHANNEL_NUMBER_SETTING}" is not a valid channel number (use digits like 275 or 275.1). Using ${DEFAULT_CHANNEL_NUMBER}.`;
  return DEFAULT_CHANNEL_NUMBER;
})();

// --- Capture method ----------------------------------------------------------
// Taking a screenshot of the page costs roughly 60 ms or more no matter how fast the computer is,
// which limits screenshots to about 10-15 frames per second at best. For higher frame rates the
// app instead asks Chrome to push frames out as the page repaints ("screencast"), and a timer
// hands the newest frame to ffmpeg at exactly FRAME_RATE times per second.
//   CAPTURE_MODE=auto       (default) screenshots up to 10 fps, screencast above 10 fps
//   CAPTURE_MODE=screenshot always use screenshots
//   CAPTURE_MODE=screencast always use screencast
const CAPTURE_SETTING = cleanEnv('CAPTURE_MODE').toLowerCase() || 'auto';
const CAPTURE_SETTING_VALID = ['auto', 'screenshot', 'screencast'].includes(CAPTURE_SETTING);
const CAPTURE_MODE = (() => {
  if (CAPTURE_SETTING === 'screenshot' || CAPTURE_SETTING === 'screencast') return CAPTURE_SETTING;
  return FRAME_RATE > 10 ? 'screencast' : 'screenshot';
})();
const HLS_SEGMENT_SECONDS = 2;

// Optional proactive browser refresh. If set to a number > 0, the browser
// will be relaunched on this interval (minutes) regardless of whether
// anything has gone wrong. 0 = disabled (default).
const BROWSER_REFRESH_MINUTES = parseInt(process.env.BROWSER_REFRESH_MINUTES || '0', 10);

// --- Daily restart -------------------------------------------------------
// Once a day the browser AND ffmpeg are fully stopped and started again, which
// clears out anything that has slowly built up over many hours of running.
// DAILY_RESTART_TIME is a 24-hour HH:MM time (default 03:00) in the container's
// timezone. Set it to "off" to disable. The container's timezone is UTC unless
// you set the TZ env var (for example TZ=America/Chicago) or mount the host's
// /etc/localtime into the container.
const pad2 = n => String(n).padStart(2, '0');
const DAILY_RESTART = (() => {
  const setting = (process.env.DAILY_RESTART_TIME || '03:00').trim().toLowerCase();
  if (['off', 'false', 'no', 'none', 'disabled', '0'].includes(setting)) {
    return { enabled: false, label: 'disabled' };
  }
  const m = /^(\d{1,2}):(\d{2})$/.exec(setting);
  if (m && Number(m[1]) <= 23 && Number(m[2]) <= 59) {
    return { enabled: true, hour: Number(m[1]), minute: Number(m[2]), label: `${pad2(Number(m[1]))}:${m[2]}` };
  }
  return { enabled: true, hour: 3, minute: 0, label: '03:00', invalid: setting };
})();

// --- HLS master playlist -------------------------------------------------
// A master playlist is always available at /stream/master.m3u8. By default
// /playlist.m3u still points at /stream/stream.m3u8 exactly as before. Set
// HLS_MASTER_PLAYLIST=true to make /playlist.m3u point at the master playlist.
const MASTER_PLAYLIST_ENABLED = (process.env.HLS_MASTER_PLAYLIST || 'false').trim().toLowerCase() === 'true';

// --- Video encoder: software or hardware ---------------------------------
// VIDEO_OPTIONS=software (default) -> libx264 on the CPU.
// VIDEO_OPTIONS=hardware           -> Intel QuickSync (h264_qsv). The container
//                                     needs the Intel GPU passed in (--device /dev/dri).
// If hardware encoding fails to start, the app logs it and falls back to software.
const VIDEO_SETTING = (process.env.VIDEO_OPTIONS || 'software').trim().toLowerCase();
const VIDEO_SETTING_VALID = ['software', 'hardware'].includes(VIDEO_SETTING);
const VIDEO_MODE_REQUESTED = VIDEO_SETTING === 'hardware' ? 'hardware' : 'software';
let activeVideoMode = VIDEO_MODE_REQUESTED;
const VIDEO_ENCODER_ARGS = {
  // yuv420p is the pixel format virtually every player and TV can decode.
  software: ['-c:v libx264', '-preset ultrafast', '-pix_fmt yuv420p', '-b:v 1000k'],
  // QuickSync does not accept -preset ultrafast, so it is left out on purpose.
  hardware: ['-c:v h264_qsv', '-b:v 1000k']
};

// Segment freshness watchdog: HLS segments should land roughly every
// HLS_SEGMENT_SECONDS. If we go this long without any output file's mtime
// advancing, ffmpeg is stalled on the encode/write/mux side.
const SEGMENT_STALL_WARN_MS = 8000;
const SEGMENT_CHECK_INTERVAL_MS = 2000;
const STDERR_BUFFER_LINES = 40;

const OUTPUT_DIR = path.join(__dirname, 'output');
const AUDIO_DIR = path.join(__dirname, 'music');
const LOGO_DIR = path.join(__dirname, 'logo');
const HLS_FILE = path.join(OUTPUT_DIR, 'stream.m3u8');
const MUSIC_MAX_DEPTH = 10; // how many folder levels deep the music scan will go

// ws4kp 7.x supports 4 view modes: standard, wide, wide-enhanced, portrait-enhanced
// sort out the user's preferences and set up appropriate constants
const validViewModes = ['standard', 'wide', 'wide-enhanced', 'portrait-enhanced'];
// get the view mode (or default) and make it lower case
const desiredViewMode = (process.env.VIEW_MODE || 'wide').toLowerCase();
// test against the valid modes and set up the constant
const VIEW_MODE = validViewModes.includes(desiredViewMode) ? desiredViewMode : 'wide';

// set up the width and height constants via immediately invoked function
const VIEW_DIMENSIONS = (()=>{
	switch(VIEW_MODE) {
		case 'standard':
			return {
				width: 640,
				height: 480,
			}
		case 'portrait-enhanced':
			return {
				width: 720,
				height: 1280,
			}
		case 'wide':
		case 'wide-enhanced':
		default:
			return {
				width: 1280,
				height: 720,
			}
	}
})();

[OUTPUT_DIR, AUDIO_DIR, LOGO_DIR].forEach(dir => { if (!fs.existsSync(dir)) fs.mkdirSync(dir); });

// On-demand mode (only active with ON_DEMAND=true). Must be registered before the /stream routes below.
onDemand.install(app);

// The master playlist is generated on request (it is not a file on disk). It is
// registered before the static handler so nothing in the output folder can shadow it.
app.get('/stream/master.m3u8', (req, res) => {
  const fps = FRAME_RATE.toFixed(3);
  const masterContent = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=1500000,AVERAGE-BANDWIDTH=1128000,RESOLUTION=${VIEW_DIMENSIONS.width}x${VIEW_DIMENSIONS.height},FRAME-RATE=${fps}
stream.m3u8
`;
  res.set('Content-Type', 'application/vnd.apple.mpegurl');
  res.set('Cache-Control', 'no-cache');
  res.send(masterContent);
});

app.use('/stream', express.static(OUTPUT_DIR));
app.use('/logo', express.static(LOGO_DIR));

let ffmpegProc = null;
let ffmpegStream = null;
let browser = null;
let page = null;
let captureInterval = null;
let latestFrame = null;          // screencast mode: newest frame received from Chrome
let screencastFramesReceived = 0; // screencast mode: how many frames Chrome has actually produced
let framesRepeated = 0;          // screencast mode: ticks where the page had not changed so the last frame was sent again
let lastFrameWritten = null;
let pipelineStartedAt = null;
let framesAtPipelineStart = 0;
let screencastWanted = false;    // true while a pipeline is running and wants screencast frames
let screencastCdp = null;        // the Chrome DevTools session delivering screencast frames
let screencastPage = null;       // the page that session belongs to
let activeCaptureMode = CAPTURE_MODE; // drops to 'screenshot' if the screencast cannot be started
let slowCaptureWarned = false;
// A screencast run feeds ffmpeg JPEG frames, a screenshot run feeds it PNG frames. Every frame
// of one run must be the same kind, so screenshots taken as a fallback use the same kind too.
const FRAME_FORMAT = CAPTURE_MODE === 'screencast' ? 'jpeg' : 'png';
const screenshotOptions = () => ({
  type: FRAME_FORMAT,
  ...(FRAME_FORMAT === 'jpeg' ? { quality: 90 } : {}),
  clip: { x: 0, y: 0, ...VIEW_DIMENSIONS }
});
let refreshTimer = null;
let segmentWatchdogInterval = null;
let isStreamReady = false;

// --- Pipeline generation + restart state ---
// Every time the pipeline is started or stopped this number goes up. Callbacks from
// an older run (a killed ffmpeg, a screenshot that was in flight when the browser
// was closed) compare their number to the current one and quietly do nothing if
// they are out of date, so a deliberate restart can never cause a second pipeline.
let transcodeGeneration = 0;
let transcodingStarting = false; // true while startTranscoding() is still launching things
let dailyRestartTimer = null;
let nextDailyRestartAt = null;
let lastDailyRestartAt = null;
let dailyRestartCount = 0;

// --- State for backpressure + overlap protection + restart diagnostics ---
let isCapturing = false;         // prevents overlapping screenshot calls
let isRestartingBrowser = false; // prevents overlapping/concurrent browser launches
let canWrite = true;             // false when ffmpegStream's internal buffer is full
let browserRestartCount = 0;     // how many times we've had to relaunch the browser
let framesWritten = 0;
let framesSkippedBackpressure = 0;
let framesSkippedOverlap = 0;
let framesSkippedRestarting = 0;

// --- Screenshot timing (kept — cheap, and useful as a "capture side is
// healthy" baseline now that we've ruled it out as the freeze cause) ---
let totalScreenshotMs = 0;
let maxScreenshotMs = 0;
let captureStartedAt = null; // timestamp of the currently in-flight screenshot, or null

// --- ffmpeg-side instrumentation ---
let stderrBuffer = [];              // rolling buffer of the last N ffmpeg stderr lines
let lastProgress = null;            // most recent fluent-ffmpeg 'progress' payload
let lastProgressAt = null;          // when we last received a progress event
let lastSegmentMtimeMs = null;      // newest mtime seen among output files
let lastSegmentChangeAt = null;     // wall-clock time that mtime last advanced
let segmentStallActive = false;     // whether we're currently in a detected stall
let segmentStallWarningsIssued = 0; // how many distinct stall episodes we've logged
let lastStallDumpAt = 0;            // throttles repeated stderr dumps during one long stall

const waitFor = ms => new Promise(resolve => setTimeout(resolve, ms));

function logTS(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

// Helper: Fisher–Yates shuffle
function shuffleArray(array) {
  const arr = array.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function getContainerLimits() {
  let cpuQuotaPath = '/sys/fs/cgroup/cpu.max';
  let memLimitPath = '/sys/fs/cgroup/memory.max';
  let cpus = os.cpus().length;
  let memory = os.totalmem();
  try { const [quota, period] = fs.readFileSync(cpuQuotaPath,'utf8').trim().split(' '); if(quota!=='max') cpus=parseFloat((parseInt(quota)/parseInt(period)).toFixed(2)); } catch {}
  try { const raw = fs.readFileSync(memLimitPath,'utf8').trim(); if(raw!=='max') memory=parseInt(raw); } catch {}
  return { cpus, memoryMB: Math.round(memory/(1024*1024)) };
}

// Finds every .mp3 under rootDir, including inside sub-folders (artist/album/song
// style libraries). Returns full paths in a stable, natural-sorted order.
// Skips hidden entries (names starting with "." such as macOS "._song.mp3" files)
// and Synology "@eaDir" folders, and protects against symlink loops.
function findMp3Files(rootDir) {
  const found = [];
  const visited = new Set();

  const walk = (dir, depth) => {
    if (depth > MUSIC_MAX_DEPTH) return;
    let realDir;
    try { realDir = fs.realpathSync(dir); } catch { return; }
    if (visited.has(realDir)) return; // already scanned (symlink loop)
    visited.add(realDir);

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      console.warn(`Could not read music folder ${dir}: ${err.message}`);
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.startsWith('@')) continue;
      const fullPath = path.join(dir, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const st = fs.statSync(fullPath);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch { continue; } // broken link
      }
      if (isDir) walk(fullPath, depth + 1);
      else if (isFile && entry.name.toLowerCase().endsWith('.mp3')) found.push(fullPath);
    }
  };

  walk(rootDir, 0);
  return found;
}

// ffmpeg's concat list wraps each path in single quotes, so a quote inside a file
// name (Don't Stop.mp3) must be written as '\'' or the whole list breaks.
function escapeConcatPath(p) {
  return p.replace(/'/g, "'\\''");
}

function createAudioInputFile() {
  const defaultMp3s = [
    '01 Weatherscan Track 26.mp3','02 Weatherscan Track 3.mp3','03 Tropical Breeze.mp3',
    '04 Late Nite Cafe.mp3','05 Care Free.mp3','06 Weatherscan Track 14.mp3','07 Weatherscan Track 18.mp3'
  ].map(file => path.join(AUDIO_DIR, file));

  let files = [];
  try {
    // Find MP3 files in AUDIO_DIR and every folder inside it
    files = findMp3Files(AUDIO_DIR);
    if (files.length === 0) {
      console.warn('No MP3 files found in music directory (including sub-folders); using default music list');
      files = defaultMp3s;
    }
  } catch (err) {
    console.error(`Failed to read music directory: ${err.message}`);
    console.warn('Using default music list due to error');
    files = defaultMp3s;
  }

  // Shuffle if requested (SHUFFLE_MUSIC=true).
  // ffmpeg plays the list from top to bottom and then starts over from the top, so a list that
  // is shuffled only once would repeat the exact same order forever. Instead the list is written
  // out as many separately shuffled rounds, so the order keeps changing for a very long time.
  const shuffleOn = cleanEnv('SHUFFLE_MUSIC').toLowerCase() === 'true';
  let playlist = files;
  if (shuffleOn) {
    const rounds = files.length > 1 ? Math.min(100, Math.max(2, Math.ceil(5000 / files.length))) : 1;
    playlist = [];
    for (let r = 0; r < rounds; r++) {
      const round = shuffleArray(files);
      // avoid the same song playing twice in a row where one round ends and the next begins
      if (playlist.length > 0 && round.length > 1 && round[0] === playlist[playlist.length - 1]) {
        [round[0], round[1]] = [round[1], round[0]];
      }
      playlist.push(...round);
    }
    console.log(`Shuffled music list based on SHUFFLE_MUSIC=true (${rounds} different play orders prepared)`);
  }

  console.log(`Loaded ${files.length} music files`);
  const audioList = playlist.map(file => `file '${escapeConcatPath(file)}'`).join('\n');
  fs.writeFileSync(path.join(__dirname, 'audio_list.txt'), audioList);


  // Note: Update README to inform users they can add MP3 files to the 'music' folder
  // (sub-folders are scanned too) and that the default files (listed above) are used
  // if no MP3s are found.
}

function generateXMLTV(host) {
  const now = new Date();
  const baseUrl = `http://${host}`;
  let xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE tv SYSTEM "xmltv.dtd">
<tv>
<channel id="WS4000">
<display-name>WeatherStar 4000</display-name>
<icon src="${baseUrl}/logo/ws4000.png" />
</channel>`;
  for(let i=0;i<24;i++){
    const startTime = new Date(now.getTime()+i*3600*1000);
    const endTime = new Date(startTime.getTime()+3600*1000);
    const start = startTime.toISOString().replace(/[-:T]/g,'').split('.')[0]+' +0000';
    const end = endTime.toISOString().replace(/[-:T]/g,'').split('.')[0]+' +0000';
    xml += `
<programme start="${start}" stop="${end}" channel="WS4000">
<title lang="en">Local Weather</title>
<desc lang="en">Enjoy your local weather with a touch of nostalgia.</desc>
<icon src="${baseUrl}/logo/ws4000.png" />
</programme>`;
  }
  xml += `</tv>`;
  return xml;
}

// Gives up waiting for something that may never answer (a hung browser).
const withTimeout = (promise, ms) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => { timer = setTimeout(reject, ms, new Error('timed out')); })
  ]).finally(() => clearTimeout(timer));
};

// Puppeteer versions differ: older ones have browser.isConnected(), newer ones browser.connected.
const isBrowserConnected = (b) => !!b && (typeof b.isConnected === 'function' ? b.isConnected() : b.connected);
let livenessTicks = 0;
let livenessRunning = false;

async function stopScreencast() {
  const cdp = screencastCdp;
  screencastCdp = null;
  screencastPage = null;
  latestFrame = null;
  if (cdp) {
    try { await withTimeout(cdp.send('Page.stopScreencast'), 2000); } catch {}
    try { await withTimeout(cdp.detach(), 2000); } catch {}
  }
}

// Screencast mode: make sure Chrome is pushing frames out for the current page.
// Called after every browser launch and when a pipeline starts. Never throws.
async function ensureScreencast() {
  if (CAPTURE_MODE !== 'screencast' || !screencastWanted) return;
  if (!page || page.isClosed()) return;
  if (screencastPage === page && screencastCdp) return;
  await stopScreencast();
  const cdp = await page.createCDPSession().catch(err => { logTS(`Screencast: could not open a browser session (${err.message})`); return null; });
  if (!cdp) { activeCaptureMode = 'screenshot'; return; }
  screencastCdp = cdp;
  screencastPage = page;
  cdp.on('Page.screencastFrame', (frame) => {
    if (cdp === screencastCdp) {
      latestFrame = Buffer.from(frame.data, 'base64');
      screencastFramesReceived++;
    }
    // Chrome only sends the next frame after the previous one has been acknowledged.
    cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
  });
  try {
    await withTimeout(cdp.send('Page.startScreencast', {
      format: 'jpeg', quality: 90,
      maxWidth: VIEW_DIMENSIONS.width, maxHeight: VIEW_DIMENSIONS.height,
      // Chrome repaints about 60 times a second; only take as many frames as are needed
      everyNthFrame: Math.max(1, Math.floor(60 / FRAME_RATE))
    }), 10000);
    activeCaptureMode = 'screencast';
    logTS('Screencast capture started');
  } catch (err) {
    screencastCdp = null;
    screencastPage = null;
    activeCaptureMode = 'screenshot';
    logTS(`Screencast could not be started (${err.message}) - using screenshots instead (frame rate will be limited)`);
  }
}

async function startBrowser(reason = 'initial startup') {
  // Hard lock: only one browser launch can be in progress at a time.
  if (isRestartingBrowser) {
    logTS('startBrowser() called while a restart was already in progress — ignoring duplicate call');
    return;
  }
  isRestartingBrowser = true;

  try {
    browserRestartCount++;
    latestFrame = null; // a frame from the old browser must never be sent
    logTS(`Launching browser (launch #${browserRestartCount}, reason: ${reason})`);
    // on-demand: close() on an already dead browser hangs for minutes, so skip it
    if(browser && !(onDemand.enabled && !isBrowserConnected(browser))) await browser.close().catch(()=>{});
    browser = await puppeteer.launch({
      headless: true,
      args:[
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-infobars',
        '--ignore-certificate-errors',
        '--window-size=1280,720',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-software-rasterizer',
        '--disable-extensions',
		'--force-prefers-reduced-motion',
      ],
      defaultViewport: null
    });
    page = await browser.newPage();
    onDemand.guard(page);
    if (PERMALINK_URL) {
      console.log(`Using custom permalink URL: ${PERMALINK_URL}`);
      await page.goto(PERMALINK_URL, { waitUntil: 'networkidle2', timeout: 30000 });
    } else {
      await page.goto(WS4KP_URL, { waitUntil: 'networkidle2', timeout: 30000 });
      try {
        const zipInput = await page.waitForSelector('input[placeholder="Zip or City, State"], input', { timeout: 5000 });
        if (zipInput) {
          // type the zip code
          await zipInput.type(ZIP_CODE, { delay: 100 });
          // wit for suggestions box
          await page.waitForSelector('#divQuery .autocomplete-suggestions .suggestion');
          // select the first suggestion
          await page.keyboard.press('ArrowDown');
          // wait for the selection to be highlighted
          await page.waitForSelector('#divQuery .autocomplete-suggestions .suggestion.selected');
          // find and press the submit button
          const goButton = await page.$('button[type="submit"]');
          if (goButton) await goButton.click(); else await zipInput.press('Enter');
          // wait for weather content to update
          await page.waitForSelector('div.weather-display, #weather-content', { timeout: 30000 });
        }
      } catch {}

      // force ws4kp app to wide screen and kiosk (full screen), this removes the need to specify exactly where to crop for the screenshot

      try {
        // get the widescreen checkbox from the settings section
        // will throw if the element is not present on ws4kp 7.x and a different path is taken in the catch statement
        // which is the reason for the short timeout
        const widescreenCheckbox = await page.waitForSelector('#settings-wide-checkbox', {timeout: 100});


        // 6.x (classic) behavior
        // only supports standard and wide, check and exit with an error if not doable
        if (VIEW_MODE === 'wide-enhanced' || VIEW_MODE === 'portrait-enhanced') {
          console.error(`This version of ws4kp only supports VIEW_MODE 'standard' or 'enhanced'`);
          await browser.close();
          process.exit();
        }
        // get the checkbox's current state and click it to turn it on if necessary
        const widescreenChecked = await widescreenCheckbox.evaluate((el) => el.checked);
        // click the checkbox on a mismatch
        if (widescreenChecked && VIEW_MODE === 'standard' || !widescreenChecked && VIEW_MODE === 'wide') await widescreenCheckbox.click();
      } catch {
              try {
              // 7.x (wide/portrait/enhanced behavior)
              // get the selector box and select widescreen
              const viewSelector = await page.waitForSelector('#settings-viewMode-select');
              // set the desired mode
              await viewSelector.evaluate((el, VIEW_MODE) => {
                el.value = VIEW_MODE;
                el.dispatchEvent(new Event('change'));
              }, VIEW_MODE);
            } catch {}

      }
      finally {
		// 6.x, 7.x and 8.x support kiosk as a checkbox
		// and now for kiosk
		try {
		  const kioskCheckbox = await page.waitForSelector('#settings-kiosk-checkbox', { timeout: 10000 }); // set the checkbox
		  // click via the DOM rather than ElementHandle.click(), which dispatches a mouse event at the
		  // element's screen coordinates and silently misses if the layout shifts or something overlays it
		  await kioskCheckbox.evaluate((el) => { if (!el.checked) el.click(); });
		} catch (err) {
		  logTS(`Could not set kiosk mode (continuing anyway): ${err.message}`);
		}
      }
    }
    await page.setViewport({ ...VIEW_DIMENSIONS });

    // Reset capture guards after a fresh browser/page is ready.
    isCapturing = false;
    canWrite = true;
    captureStartedAt = null;
    await ensureScreencast();
    logTS(`Browser ready (launch #${browserRestartCount})`);
  } finally {
    isRestartingBrowser = false;
  }
}

function scheduleBrowserRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  if (!BROWSER_REFRESH_MINUTES || BROWSER_REFRESH_MINUTES <= 0) {
    logTS('Scheduled browser refresh disabled (BROWSER_REFRESH_MINUTES not set)');
    return;
  }
  logTS(`Scheduled browser refresh enabled: every ${BROWSER_REFRESH_MINUTES} minute(s)`);
  refreshTimer = setInterval(() => {
    startBrowser(`scheduled refresh (${BROWSER_REFRESH_MINUTES}m interval)`);
  }, BROWSER_REFRESH_MINUTES * 60 * 1000);
}

// Milliseconds from now until the next hh:mm on the container's clock. If that time
// is less than minLeadMs away it moves to tomorrow, so a restart can never fire
// twice in a row or right after the container starts up.
function msUntilNextDailyRestart(hour, minute, minLeadMs = 60000) {
  const now = new Date();
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0);
  if (target.getTime() - now.getTime() < minLeadMs) target.setDate(target.getDate() + 1);
  return target.getTime() - now.getTime();
}

function scheduleDailyRestart() {
  if (dailyRestartTimer) clearTimeout(dailyRestartTimer);
  dailyRestartTimer = null;
  nextDailyRestartAt = null;
  if (!DAILY_RESTART.enabled) {
    logTS('Daily restart disabled (DAILY_RESTART_TIME=off)');
    return;
  }
  const delay = msUntilNextDailyRestart(DAILY_RESTART.hour, DAILY_RESTART.minute);
  nextDailyRestartAt = Date.now() + delay;
  const hoursAway = (delay / 3600000).toFixed(1);
  logTS(`Daily restart scheduled for ${new Date(nextDailyRestartAt).toString()} (in ${hoursAway} hours)`);
  dailyRestartTimer = setTimeout(runDailyRestart, delay);
}

async function runDailyRestart() {
  dailyRestartTimer = null;
  nextDailyRestartAt = null;

  // If a start-up or browser launch is still in progress, let it finish first.
  let waitedMs = 0;
  while ((transcodingStarting || isRestartingBrowser) && waitedMs < 120000) {
    await waitFor(1000);
    waitedMs += 1000;
  }

  logTS(`DAILY RESTART: restarting browser and ffmpeg now (DAILY_RESTART_TIME=${DAILY_RESTART.label})`);
  let restarted = false;
  for (let attempt = 1; attempt <= 3 && !restarted; attempt++) {
    try {
      await stopTranscoding();
      await startTranscoding();
      restarted = true;
    } catch (err) {
      logTS(`DAILY RESTART attempt ${attempt} of 3 failed: ${err.message}`);
      if (attempt < 3) await waitFor(15000);
    }
  }

  if (!restarted) {
    // Nothing is streaming now. Exit so a Docker restart policy can bring the container back.
    logTS('DAILY RESTART failed 3 times — exiting so Docker can restart the container');
    process.exit(1);
  }

  dailyRestartCount++;
  lastDailyRestartAt = Date.now();
  logTS('DAILY RESTART: complete');
  scheduleDailyRestart();
}

function dumpFfmpegDiagnostics(gapMs) {
  logTS(`FFMPEG STALL WARNING: no new HLS segment/file activity in ${gapMs}ms (segments should land roughly every ${HLS_SEGMENT_SECONDS * 1000}ms)`);

  if (lastProgress) {
    const sinceProgress = lastProgressAt ? (Date.now() - lastProgressAt) : null;
    logTS(`Last ffmpeg progress event (${sinceProgress}ms ago): frames=${lastProgress.frames}, currentFps=${lastProgress.currentFps}, currentKbps=${lastProgress.currentKbps}, timemark=${lastProgress.timemark}`);
  } else {
    logTS('No ffmpeg progress events received yet this session');
  }

  if (stderrBuffer.length === 0) {
    logTS('(no ffmpeg stderr output captured yet)');
  } else {
    logTS(`Last ${stderrBuffer.length} ffmpeg stderr line(s):`);
    stderrBuffer.forEach(line => console.log(`  ffmpeg: ${line}`));
  }
}

function startSegmentWatchdog() {
  if (segmentWatchdogInterval) clearInterval(segmentWatchdogInterval);
  lastSegmentMtimeMs = null;
  lastSegmentChangeAt = Date.now();
  segmentStallActive = false;

  segmentWatchdogInterval = setInterval(() => {
    let files;
    try {
      files = fs.readdirSync(OUTPUT_DIR);
    } catch {
      return; // output dir momentarily unavailable, e.g. during a restart
    }

    let newestMtime = 0;
    for (const f of files) {
      if (!f.endsWith('.ts') && !f.endsWith('.m3u8')) continue;
      try {
        const stat = fs.statSync(path.join(OUTPUT_DIR, f));
        if (stat.mtimeMs > newestMtime) newestMtime = stat.mtimeMs;
      } catch {}
    }

    if (newestMtime > 0 && (lastSegmentMtimeMs === null || newestMtime > lastSegmentMtimeMs)) {
      lastSegmentMtimeMs = newestMtime;
      lastSegmentChangeAt = Date.now();
      if (segmentStallActive) {
        logTS('FFMPEG STALL RECOVERED: new segment activity detected, output is flowing again');
        segmentStallActive = false;
      }
      return;
    }

    const gapMs = Date.now() - lastSegmentChangeAt;
    if (gapMs > SEGMENT_STALL_WARN_MS) {
      // Log the initial detection immediately, then only re-dump every 5s
      // while the same stall continues, so a long stall doesn't spam the log.
      if (!segmentStallActive || Date.now() - lastStallDumpAt > 5000) {
        segmentStallActive = true;
        lastStallDumpAt = Date.now();
        segmentStallWarningsIssued++;
        dumpFfmpegDiagnostics(gapMs);
      }
    }
  }, SEGMENT_CHECK_INTERVAL_MS);
}

// Frames per second actually handed to ffmpeg since this pipeline started (null until it has run 10 s).
function currentEffectiveFps() {
  if (!pipelineStartedAt) return null;
  const seconds = (Date.now() - pipelineStartedAt) / 1000;
  if (seconds < 10) return null;
  return Math.round(((framesWritten - framesAtPipelineStart) / seconds) * 10) / 10;
}

async function startTranscoding() {
  const myGen = ++transcodeGeneration;
  transcodingStarting = true;
  try {
    screencastWanted = true;
    // In on-demand mode the browser is normally already running and is reused.
    if (!(onDemand.enabled && browser)) await startBrowser('initial startup');
    else await ensureScreencast();
    createAudioInputFile();
    scheduleBrowserRefresh();

    // Give the PassThrough a modest, explicit buffer size. This is what makes
    // backpressure kick in quickly rather than silently buffering an
    // ever-growing backlog of frames in memory.
    ffmpegStream = new PassThrough({ highWaterMark: 1024 * 1024 * 4 }); // ~4MB
    ffmpegStream.on('drain', () => {
      canWrite = true;
    });

    stderrBuffer = [];
    lastProgress = null;
    lastProgressAt = null;
    pipelineStartedAt = Date.now();
    framesAtPipelineStart = framesWritten;
    lastFrameWritten = null;
    slowCaptureWarned = false;

    logTS(`Video encoding mode: ${activeVideoMode === 'hardware' ? 'hardware (Intel QuickSync, h264_qsv)' : 'software (libx264)'} | ${FRAME_RATE} fps | capture: ${activeCaptureMode}`);

    ffmpegProc = ffmpeg()
      .input(ffmpegStream)
      .inputFormat('image2pipe')
      .inputOptions([`-framerate ${FRAME_RATE}`,'-use_wallclock_as_timestamps 1', ...onDemand.inputOptions])
      .input(path.join(__dirname,'audio_list.txt'))
      .inputOptions(['-f concat','-safe 0','-stream_loop -1','-vcodec png'])
      .complexFilter([`[0:v]scale=${VIEW_DIMENSIONS.width}:${VIEW_DIMENSIONS.height}[v]`,'[1:a]volume=0.5[a]'])
      .outputOptions([
        '-map [v]','-map [a]','-fps_mode cfr',`-r ${FRAME_RATE}`,
        ...VIDEO_ENCODER_ARGS[activeVideoMode],
        '-c:a aac','-b:a 128k',
        `-g ${Math.max(1, Math.round(FRAME_RATE * HLS_SEGMENT_SECONDS))}`,
        '-f hls',`-hls_time ${HLS_SEGMENT_SECONDS}`,'-hls_list_size 2','-hls_flags delete_segments',
        ...onDemand.outputOptions
      ])
      .output(HLS_FILE)
      .on('start',(cmd)=>{
        logTS(`Started FFmpeg - Version ${VERSION}`);
        setTimeout(()=>{ if (myGen === transcodeGeneration) isStreamReady = true; }, HLS_SETUP_DELAY);
      })
      .on('stderr', line => {
        if (myGen !== transcodeGeneration) return;
        stderrBuffer.push(line);
        if (stderrBuffer.length > STDERR_BUFFER_LINES) stderrBuffer.shift();
      })
      .on('progress', p => {
        if (myGen !== transcodeGeneration) return;
        lastProgress = p;
        lastProgressAt = Date.now();
      })
      .on('error', async err=>{
        // This run was stopped on purpose (daily restart etc.) - nothing to recover from.
        if (myGen !== transcodeGeneration) return;
        logTS(`FFmpeg error: ${err.message}`);

        // Hardware encoding that dies before producing a single frame almost always means
        // the Intel GPU is not available inside the container. Switch to software encoding
        // instead of retrying the same failing command forever. (ffmpeg's final "frame=0"
        // line also counts as a progress event, so the frame count is what is checked.)
        const producedFrames = lastProgress !== null && Number(lastProgress.frames) > 0;
        if (activeVideoMode === 'hardware' && !producedFrames) {
          activeVideoMode = 'software';
          logTS('HARDWARE ENCODING FAILED TO START - falling back to software encoding (libx264) until the container is restarted.');
          logTS('Check that the Intel GPU is passed into the container (--device /dev/dri:/dev/dri) and that this host supports Intel QuickSync.');
          if (stderrBuffer.length > 0) {
            logTS(`Last ${stderrBuffer.length} ffmpeg stderr line(s):`);
            stderrBuffer.forEach(line => console.log(`  ffmpeg: ${line}`));
          }
        }

        await stopTranscoding();
        startTranscoding();
      })
      .on('end',()=>{
        if (myGen !== transcodeGeneration) return;
        ffmpegProc=null; ffmpegStream=null; isStreamReady=false;
      });

    startSegmentWatchdog();

    // Every tick (FRAME_RATE times per second) one frame is handed to ffmpeg.
    //  - screenshot mode: a screenshot is taken now (slow: about 60 ms or more each).
    //  - screencast mode: the newest frame Chrome has pushed out is sent. If the page has not
    //    changed since the last tick, the same frame is sent again, so ffmpeg always gets a
    //    steady FRAME_RATE frames per second.
    const logHealth = () => {
      // Every 5 minutes, log a quick health summary.
      if (framesWritten % Math.max(1, Math.round(FRAME_RATE * 60 * 5)) !== 0) return;
      const avgMs = Math.round(totalScreenshotMs / framesWritten);
      const sinceProgress = lastProgressAt ? (Date.now() - lastProgressAt) : null;
      logTS(`Health check: capture=${activeCaptureMode}, requestedFps=${FRAME_RATE}, effectiveFps=${currentEffectiveFps()}, framesWritten=${framesWritten}, avgScreenshotMs=${avgMs}, maxScreenshotMs=${maxScreenshotMs}, skippedBackpressure=${framesSkippedBackpressure}, skippedOverlap=${framesSkippedOverlap}, skippedRestarting=${framesSkippedRestarting}, repeatedFrames=${framesRepeated}, browserRestarts=${browserRestartCount}, segmentStallWarnings=${segmentStallWarningsIssued}, msSinceLastFfmpegProgress=${sinceProgress}`);
    };

    captureInterval = setInterval(async ()=>{
      if (myGen !== transcodeGeneration) return; // belongs to an old pipeline
      if(!ffmpegProc || !ffmpegStream || !page) return;

      // A browser relaunch is already in progress — don't touch the page or
      // trigger another one.
      if (isRestartingBrowser) {
        framesSkippedRestarting++;
        return;
      }

      if (activeCaptureMode === 'screencast') {
        // Screencast frames stop arriving if the browser dies, and the last frame would just keep
        // being repeated, so check that the browser is alive (every tick: free; every 30 s: a quick ping).
        if (page.isClosed() || !isBrowserConnected(browser)) {
          await startBrowser('page was closed');
          return;
        }
        if (++livenessTicks >= Math.round(FRAME_RATE * 30) && !livenessRunning) {
          livenessTicks = 0;
          livenessRunning = true;
          const checkedPage = page;
          withTimeout(checkedPage.evaluate(() => true), 8000)
            .catch(async () => {
              if (myGen === transcodeGeneration && checkedPage === page && !isRestartingBrowser) {
                logTS('The browser page is not responding - relaunching the browser');
                try { await startBrowser('page not responding'); } catch (err) { logTS(`Browser relaunch failed: ${err.message}`); }
              }
            })
            .finally(() => { livenessRunning = false; });
        }
        if (!latestFrame) {
          // Chrome has not delivered a first frame yet (it only sends frames when the page
          // changes). Take one screenshot to get things started.
          if (!isCapturing && !page.isClosed()) {
            isCapturing = true;
            page.screenshot(screenshotOptions())
              .then(buf => { if (myGen === transcodeGeneration && !latestFrame) latestFrame = buf; })
              .catch(() => {})
              .finally(() => { isCapturing = false; });
          }
          return;
        }
        if (!canWrite) {
          framesSkippedBackpressure++;
          return;
        }
        if (latestFrame === lastFrameWritten) framesRepeated++;
        lastFrameWritten = latestFrame;
        const okFrame = ffmpegStream.write(latestFrame);
        framesWritten++;
        if (!okFrame) canWrite = false; // wait for 'drain' before writing again
        logHealth();
        return;
      }

      // Don't start a new screenshot if the previous one hasn't finished yet.
      if (isCapturing) {
        framesSkippedOverlap++;
        return;
      }

      // Don't capture new frames if ffmpeg can't keep up.
      if (!canWrite) {
        framesSkippedBackpressure++;
        return;
      }

      isCapturing = true;
      captureStartedAt = Date.now();
      try{
        if(page.isClosed()){ isCapturing = false; captureStartedAt = null; await startBrowser('page was closed'); return; }
        // Updated 16:9 capture for version 1.6
        const screenshot = await page.screenshot(screenshotOptions());

        // The pipeline was restarted while this screenshot was being taken - throw it away.
        if (myGen !== transcodeGeneration) return;

        const elapsedMs = Date.now() - captureStartedAt;
        totalScreenshotMs += elapsedMs;
        if (elapsedMs > maxScreenshotMs) maxScreenshotMs = elapsedMs;

        const ok = ffmpegStream.write(screenshot);
        framesWritten++;
        if (!ok) canWrite = false; // wait for 'drain' before writing again

        // A screenshot takes a fixed amount of time, which caps the frame rate. Check once, after the
        // pipeline has been running for a little while, and tell the user if the rate can't be reached.
        if (!slowCaptureWarned && Date.now() - pipelineStartedAt > 15000 && framesWritten - framesAtPipelineStart >= 20) {
          slowCaptureWarned = true; // only check once per pipeline start
          const avg = totalScreenshotMs / framesWritten;
          const maxFps = Math.max(1, Math.floor(1000 / Math.max(1, avg)));
          const effective = currentEffectiveFps();
          if (avg * FRAME_RATE > 1000 && effective !== null && effective < FRAME_RATE * 0.85) {
            logTS(`WARNING: screenshots take about ${Math.round(avg)} ms each on this machine, so only about ${effective} frames per second are reaching the stream (FRAME_RATE=${FRAME_RATE}). ${CAPTURE_MODE === 'screenshot' ? 'Use CAPTURE_MODE=screencast (or remove CAPTURE_MODE) to allow higher frame rates, or lower FRAME_RATE to about ' + maxFps + '.' : 'Lower FRAME_RATE to about ' + maxFps + ' or less.'}`);
          }
        }
        logHealth();
      } catch(err){
        // The browser was closed on purpose (daily restart etc.) - not an error.
        if (myGen !== transcodeGeneration) return;
        console.warn('Capture error, retrying...', err.message);
        isCapturing = false;
        captureStartedAt = null;
        await startBrowser(`capture error: ${err.message}`);
        return;
      }
      isCapturing = false;
      captureStartedAt = null;
    },1000/FRAME_RATE);

    ffmpegProc.run();
  } finally {
    transcodingStarting = false;
  }
}

async function stopTranscoding({ keepBrowser = false } = {}){
  // Hardware encoding that never produced a frame before being stopped (on-demand mode replaces
  // the normal error handling) means the GPU is not usable: use software from now on.
  if (activeVideoMode === 'hardware' && ffmpegProc && !(lastProgress !== null && Number(lastProgress.frames) > 0)) {
    activeVideoMode = 'software';
    logTS('HARDWARE ENCODING DID NOT PRODUCE ANY VIDEO - switching to software encoding (libx264) until the container is restarted.');
    logTS('Check that the Intel GPU is passed into the container (--device /dev/dri:/dev/dri) and that this host supports Intel QuickSync.');
  }
  transcodeGeneration++; // anything still running from the old pipeline is now out of date
  screencastWanted = false;
  if(captureInterval) clearInterval(captureInterval);
  captureInterval=null; isStreamReady=false;
  if(refreshTimer && !keepBrowser) { clearInterval(refreshTimer); refreshTimer=null; }
  if(segmentWatchdogInterval) clearInterval(segmentWatchdogInterval);
  segmentWatchdogInterval=null;
  if(ffmpegProc) {
    const oldProc = ffmpegProc;
    oldProc.kill('SIGINT');
    // ffmpeg ignores a polite stop while it is still waiting on its input pipe, so close
    // the pipe (it then sees end-of-input and exits) and force-kill it if it is still
    // running 5 seconds later. Without this the old ffmpeg can be left running forever.
    try { if (ffmpegStream) ffmpegStream.end(); } catch {}
    setTimeout(() => { try { oldProc.kill('SIGKILL'); } catch {} }, 5000).unref();
  }
  ffmpegProc=null;
  canWrite=true;
  if (keepBrowser) { await stopScreencast(); return; }
  screencastCdp=null; screencastPage=null; latestFrame=null;
  if(browser) await browser.close().catch(()=>{}); browser=null;
  page=null;
}

app.get('/playlist.m3u',(req,res)=>{
  const host = req.headers.host || `localhost:${STREAM_PORT}`;
  const baseUrl = `http://${host}`;
  const streamPath = MASTER_PLAYLIST_ENABLED ? '/stream/master.m3u8' : '/stream/stream.m3u8';
  const m3uContent = `#EXTM3U
#EXTINF:-1 channel-id="weatherStar4000" tvg-id="weatherStar4000" tvg-channel-no="${CHANNEL_NUMBER}" tvc-guide-placeholders="3600" tvc-guide-title="Local Weather" tvc-guide-description="Enjoy your local weather with a touch of nostalgia." tvc-guide-art="${baseUrl}/logo/ws4000.png" tvg-logo="${baseUrl}/logo/ws4000.png",WeatherStar 4000
${baseUrl}${streamPath}
`;
  res.set('Content-Type','application/x-mpegURL'); res.send(m3uContent);
});

app.get('/guide.xml',(req,res)=>{
  const host = req.headers.host || `localhost:${STREAM_PORT}`;
  res.set('Content-Type','application/xml'); res.send(generateXMLTV(host));
});

app.get('/health',(req,res)=>{
  const avgScreenshotMs = framesWritten > 0 ? Math.round(totalScreenshotMs / framesWritten) : 0;
  const currentlyStuckMs = (isCapturing && captureStartedAt) ? (Date.now() - captureStartedAt) : 0;
  const msSinceLastSegmentChange = lastSegmentChangeAt ? (Date.now() - lastSegmentChangeAt) : null;
  const msSinceLastFfmpegProgress = lastProgressAt ? (Date.now() - lastProgressAt) : null;

  res.status(isStreamReady?200:503).json({
    ready:isStreamReady,
    version: VERSION,
    videoMode: activeVideoMode,
    videoModeRequested: VIDEO_MODE_REQUESTED,
    channelNumber: CHANNEL_NUMBER,
    frameRate: FRAME_RATE,
    captureMode: activeCaptureMode,
    effectiveFps: currentEffectiveFps(),
    screencastFramesReceived,
    framesRepeated,
    masterPlaylistInPlaylistM3u: MASTER_PLAYLIST_ENABLED,
    dailyRestartTime: DAILY_RESTART.label,
    nextDailyRestart: nextDailyRestartAt ? new Date(nextDailyRestartAt).toISOString() : null,
    lastDailyRestart: lastDailyRestartAt ? new Date(lastDailyRestartAt).toISOString() : null,
    dailyRestartCount,
    browserRestarts: browserRestartCount,
    framesWritten,
    framesSkippedBackpressure,
    framesSkippedOverlap,
    framesSkippedRestarting,
    avgScreenshotMs,
    maxScreenshotMs,
    currentlyStuckMs,
    segmentStallWarningsIssued,
    segmentStallActive,
    msSinceLastSegmentChange,
    msSinceLastFfmpegProgress,
    lastFfmpegTimemark: lastProgress ? lastProgress.timemark : null
  });
});

const { cpus, memoryMB } = getContainerLimits();
console.log(`Version ${VERSION} | Running with ${cpus} CPU cores, ${memoryMB}MB RAM`);

// Settings summary + warnings for anything that was set to an unusable value
const containerTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
console.log(`Channel number: ${CHANNEL_NUMBER} | Frame rate: ${FRAME_RATE} fps | Capture: ${CAPTURE_MODE}${onDemand.enabled ? ' | ON_DEMAND enabled' : ''}`);
console.log(`Container timezone: ${containerTimeZone} | Video mode: ${VIDEO_MODE_REQUESTED} | Daily restart: ${DAILY_RESTART.label} | Master playlist in playlist.m3u: ${MASTER_PLAYLIST_ENABLED}`);
if (FRAME_RATE_WARNING) console.warn(FRAME_RATE_WARNING);
if (CHANNEL_NUMBER_WARNING) console.warn(CHANNEL_NUMBER_WARNING);
if (!CAPTURE_SETTING_VALID) console.warn(`CAPTURE_MODE="${CAPTURE_SETTING}" is not recognized - use "auto", "screenshot" or "screencast". Using auto.`);
if (CAPTURE_MODE === 'screenshot' && FRAME_RATE > 10) console.warn(`FRAME_RATE=${FRAME_RATE} with screenshot capture: screenshots usually limit this to about 10-15 frames per second. Remove CAPTURE_MODE=screenshot to allow higher rates.`);
if (!VIDEO_SETTING_VALID) {
  console.warn(`VIDEO_OPTIONS="${VIDEO_SETTING}" is not recognized - use "software" or "hardware". Using software encoding.`);
}
if (DAILY_RESTART.invalid) {
  console.warn(`DAILY_RESTART_TIME="${DAILY_RESTART.invalid}" is not a valid HH:MM time (24-hour) or "off". Using 03:00.`);
}
if (DAILY_RESTART.enabled && (containerTimeZone === 'UTC' || containerTimeZone === 'Etc/UTC')) {
  console.warn(`The container timezone is UTC, so the daily restart will happen at ${DAILY_RESTART.label} UTC. To use your local time, set the TZ environment variable (for example TZ=America/Chicago) or mount /etc/localtime into the container.`);
}

app.listen(STREAM_PORT, async ()=>{
  console.log(`Streaming server running on port ${STREAM_PORT}`);
  if (onDemand.enabled) {
    // On-demand mode: the browser stays warm and the encoder only runs while someone is watching.
    // The daily restart is not used here because the encoder already restarts for every viewer session.
    logTS('ON_DEMAND=true: the daily restart is not used in on-demand mode');
    await onDemand.start({
      outputDir: OUTPUT_DIR,
      hlsFile: HLS_FILE,
      startBrowser,
      startTranscoding,
      stopTranscoding,
      scheduleBrowserRefresh,
      resetCapture: () => { isCapturing = false; captureStartedAt = null; canWrite = true; },
      get: () => ({ browser, page, ffmpegProc, isRestartingBrowser }),
    });
    return;
  }
  await startTranscoding();
  scheduleDailyRestart();
});

process.on('SIGINT', async ()=>{ console.log('SIGINT received'); await stopTranscoding(); process.exit(); });
process.on('SIGTERM', async ()=>{ console.log('SIGTERM received'); await stopTranscoding(); process.exit(); });
