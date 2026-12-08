'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const { Logger } = require('../utils/logger');

const logger = new Logger('GStreamerRuntimeDetector');

class GStreamerRuntimeDetector {
  constructor() {
    this._cachedInfo = null;
    this._pluginCache = new Map();
    this._pythonCache = null;
    this._warmupPromise = null;
    this._audioDevicesCache = null;
    this._audioDevicesCacheTime = 0;
  }

  /**
   * Resolves the filesystem path to gstreamer_engine.py outside app.asar
   * so external python.exe can execute it cleanly in packaged Electron builds.
   */
  resolveEngineScriptPath() {
    const candidates = [];

    if (process.resourcesPath) {
      candidates.push(path.join(process.resourcesPath, 'app.asar.unpacked', 'backend', 'services', 'gstreamer_engine.py'));
      candidates.push(path.join(process.resourcesPath, 'backend', 'services', 'gstreamer_engine.py'));
    }

    const localCandidate = path.resolve(__dirname, 'gstreamer_engine.py');
    if (localCandidate.includes(`app.asar${path.sep}`) || localCandidate.includes('app.asar/')) {
      candidates.push(localCandidate.replace(/app\.asar([\\/])/g, 'app.asar.unpacked$1'));
    } else {
      candidates.push(localCandidate);
    }

    candidates.push(path.join(process.cwd(), 'backend', 'services', 'gstreamer_engine.py'));

    for (const candidate of candidates) {
      if (candidate && !candidate.includes(`app.asar${path.sep}`) && !candidate.includes('app.asar/') && fs.existsSync(candidate)) {
        return candidate;
      }
    }

    throw new Error(`GStreamer Python daemon script not found on disk (checked: ${candidates.join(', ')})`);
  }

  /**
   * Discovers and verifies the Python runtime.
   * Priority:
   * 1. Bundled application Python (resources/python-runtime/python.exe)
   * 2. Dev / Build Python (build-resources/python-runtime/python.exe)
   * 3. Environment variable PYTHON_PATH
   * 4. System Python
   */
  detectPythonRuntime(forceRevalidate = false) {
    if (this._pythonCache && !forceRevalidate) {
      return this._pythonCache;
    }

    const homedir = os.homedir();
    const candidatePaths = [];

    // 1. Packaged Electron resources
    if (process.resourcesPath) {
      candidatePaths.push({
        path: path.join(process.resourcesPath, 'python-runtime', 'python.exe'),
        source: 'bundled'
      });
    }

    // 2. Development / workspace build-resources
    candidatePaths.push({
      path: path.join(process.cwd(), 'build-resources', 'python-runtime', 'python.exe'),
      source: 'bundled'
    });
    candidatePaths.push({
      path: path.resolve(__dirname, '..', '..', 'build-resources', 'python-runtime', 'python.exe'),
      source: 'bundled'
    });

    // 3. Environment variable
    if (process.env.PYTHON_PATH) {
      candidatePaths.push({
        path: process.env.PYTHON_PATH,
        source: 'env'
      });
    }

    // 4. Known Windows installation directories
    candidatePaths.push({
      path: path.join(homedir, 'AppData', 'Local', 'Programs', 'Python', 'Python311', 'python.exe'),
      source: 'system'
    });
    candidatePaths.push({
      path: 'C:\\Python311\\python.exe',
      source: 'system'
    });

    for (const c of candidatePaths) {
      if (c.path && fs.existsSync(c.path)) {
        try {
          const res = spawnSync(c.path, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
          if (res.status === 0) {
            const ver = (res.stdout || res.stderr || '').trim();
            this._pythonCache = {
              available: true,
              path: c.path,
              dir: path.dirname(c.path),
              source: c.source,
              isBundled: c.source === 'bundled',
              version: ver
            };
            return this._pythonCache;
          }
        } catch (_) {}
      }
    }

    // 5. System PATH fallback
    try {
      const whereRes = spawnSync('where.exe', ['python.exe'], { encoding: 'utf8', windowsHide: true });
      if (whereRes.status === 0 && whereRes.stdout) {
        const first = whereRes.stdout.trim().split(/\r?\n/)[0];
        if (first && fs.existsSync(first)) {
          this._pythonCache = {
            available: true,
            path: first,
            dir: path.dirname(first),
            source: 'path',
            isBundled: false,
            version: 'Python 3'
          };
          return this._pythonCache;
        }
      }
    } catch (_) {}

    this._pythonCache = {
      available: false,
      path: 'python',
      dir: null,
      source: 'none',
      isBundled: false,
      version: null
    };
    return this._pythonCache;
  }

  /**
   * Resolves candidate GStreamer binary directory and runtime environment quickly via filesystem checks only.
   */
  _resolveRuntimePaths() {
    const homedir = os.homedir();
    const candidateDirs = [];

    const addDir = (dir, source) => {
      if (dir && typeof dir === 'string' && dir.trim()) {
        const cleanDir = path.normalize(dir.trim());
        if (!candidateDirs.some(c => c.dir.toLowerCase() === cleanDir.toLowerCase())) {
          candidateDirs.push({ dir: cleanDir, source });
        }
      }
    };

    if (process.resourcesPath) {
      addDir(path.join(process.resourcesPath, 'gstreamer', 'bin'), 'bundled');
      addDir(path.join(process.resourcesPath, 'bin', 'gstreamer', 'bin'), 'bundled');
    }
    if (process.execPath) {
      const execDir = path.dirname(process.execPath);
      addDir(path.join(execDir, 'resources', 'gstreamer', 'bin'), 'bundled');
      addDir(path.join(execDir, 'gstreamer', 'bin'), 'bundled');
    }

    addDir(path.join(process.cwd(), 'build-resources', 'gstreamer', 'bin'), 'bundled');
    addDir(path.resolve(__dirname, '..', '..', 'build-resources', 'gstreamer', 'bin'), 'bundled');
    addDir(path.resolve(__dirname, '..', 'bin', 'gstreamer', 'bin'), 'bundled');

    if (process.env.GSTREAMER_BIN) {
      addDir(process.env.GSTREAMER_BIN, 'env');
    }
    if (process.env.GSTREAMER_1_0_ROOT_MSVC_X86_64) {
      addDir(path.join(process.env.GSTREAMER_1_0_ROOT_MSVC_X86_64, 'bin'), 'env');
    }
    if (process.env.GSTREAMER_ROOT) {
      addDir(path.join(process.env.GSTREAMER_ROOT, 'bin'), 'env');
    }

    addDir(path.join(homedir, 'AppData', 'Local', 'Programs', 'gstreamer', '1.0', 'msvc_x86_64', 'bin'), 'system');
    addDir('C:\\gstreamer\\1.0\\msvc_x86_64\\bin', 'system');
    addDir('C:\\Program Files\\gstreamer\\1.0\\msvc_x86_64\\bin', 'system');

    let binDir = null;
    let source = null;
    let gstLaunchExe = null;
    let gstInspectExe = null;

    for (const item of candidateDirs) {
      const launchPath = path.join(item.dir, 'gst-launch-1.0.exe');
      const inspectPath = path.join(item.dir, 'gst-inspect-1.0.exe');
      if (fs.existsSync(launchPath) && fs.existsSync(inspectPath)) {
        binDir = item.dir;
        source = item.source;
        gstLaunchExe = launchPath;
        gstInspectExe = inspectPath;
        break;
      }
    }

    if (!gstLaunchExe) {
      try {
        const whereRes = spawnSync('where.exe', ['gst-launch-1.0.exe'], { encoding: 'utf8', windowsHide: true });
        if (whereRes.status === 0 && whereRes.stdout) {
          const firstLine = whereRes.stdout.trim().split(/\r?\n/)[0];
          if (firstLine && fs.existsSync(firstLine)) {
            gstLaunchExe = firstLine;
            binDir = path.dirname(firstLine);
            source = 'path';
            gstInspectExe = path.join(binDir, 'gst-inspect-1.0.exe');
          }
        }
      } catch (_) {}
    }

    if (!gstLaunchExe || !fs.existsSync(gstLaunchExe)) {
      return null;
    }

    const rootDir = path.resolve(binDir, '..');
    const pluginDir = path.join(rootDir, 'lib', 'gstreamer-1.0');
    const scannerCandidate = path.join(rootDir, 'libexec', 'gstreamer-1.0', 'gst-plugin-scanner.exe');
    const scannerExe = fs.existsSync(scannerCandidate) ? scannerCandidate : null;

    const userDataDir = process.env.ELECTRON_USER_DATA || os.tmpdir();
    const registryPath = process.env.GST_REGISTRY || path.join(userDataDir, 'gstreamer-registry.bin');
    try {
      fs.mkdirSync(path.dirname(registryPath), { recursive: true });
    } catch (_) {}

    const gioModulesDir = path.join(rootDir, 'lib', 'gio', 'modules');
    const caCertFile = path.join(rootDir, 'etc', 'ssl', 'certs', 'ca-certificates.crt');

    const runtimeEnv = {
      ...process.env,
      PATH: `${binDir};${process.env.PATH || ''}`,
      GSTREAMER_BIN: binDir,
      GSTREAMER_1_0_ROOT_MSVC_X86_64: rootDir,
      GST_REGISTRY: registryPath
    };
    if (fs.existsSync(pluginDir)) {
      runtimeEnv.GST_PLUGIN_PATH = pluginDir;
      runtimeEnv.GST_PLUGIN_SYSTEM_PATH = pluginDir;
    }
    if (scannerExe) {
      runtimeEnv.GST_PLUGIN_SCANNER = scannerExe;
    }
    if (fs.existsSync(gioModulesDir)) {
      if (!runtimeEnv.GIO_MODULE_DIR) runtimeEnv.GIO_MODULE_DIR = gioModulesDir;
      if (!runtimeEnv.GIO_EXTRA_MODULES) runtimeEnv.GIO_EXTRA_MODULES = gioModulesDir;
    }
    if (fs.existsSync(caCertFile) && !runtimeEnv.SSL_CERT_FILE) {
      runtimeEnv.SSL_CERT_FILE = caCertFile;
    }

    return {
      binDir,
      rootDir,
      source,
      pluginDir,
      scannerExe,
      registryPath,
      gstLaunchExe,
      gstInspectExe,
      runtimeEnv
    };
  }

  /**
   * Asynchronously warms up the GStreamer plugin registry cache so first cold gst_init
   * never blocks backend HTTP startup or hits RPC init timeouts.
   */
  warmupRegistryAsync() {
    if (this._warmupPromise) {
      return this._warmupPromise;
    }

    const resolved = this._resolveRuntimePaths();
    if (!resolved) {
      return Promise.resolve({ warmed: false, reason: 'not_found' });
    }

    const registryExists = fs.existsSync(resolved.registryPath) && fs.statSync(resolved.registryPath).size > 10240;
    if (registryExists) {
      return Promise.resolve({ warmed: true, cached: true, registryPath: resolved.registryPath });
    }

    logger.info(`[GStreamerDetector] Starting background cold GStreamer registry warmup -> ${resolved.registryPath}`);
    this._warmupPromise = new Promise((resolve) => {
      const startTs = Date.now();
      const child = spawn(resolved.gstInspectExe, ['d3d11'], {
        env: resolved.runtimeEnv,
        windowsHide: true,
        stdio: 'ignore'
      });

      const killTimer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch (_) {}
        logger.warn('[GStreamerDetector] Background registry warmup exceeded 60s limit.');
        this._warmupPromise = null;
        resolve({ warmed: false, timeout: true });
      }, 60000);

      child.on('close', (code) => {
        clearTimeout(killTimer);
        const durationMs = Date.now() - startTs;
        logger.info(`[GStreamerDetector] Background registry warmup finished in ${durationMs}ms (exit code: ${code})`);
        this._pluginCache.clear();
        this._cachedInfo = null;
        this._warmupPromise = null;
        resolve({ warmed: code === 0, durationMs });
      });

      child.on('error', (err) => {
        clearTimeout(killTimer);
        logger.warn(`[GStreamerDetector] Background registry warmup spawn error: ${err.message}`);
        this._warmupPromise = null;
        resolve({ warmed: false, error: err.message });
      });
    });

    return this._warmupPromise;
  }

  /**
   * Awaits any in-flight GStreamer registry warmup (safe before launching Python daemon).
   */
  async ensureWarmedUp() {
    if (this._warmupPromise) {
      await this._warmupPromise.catch(() => {});
    }
  }

  /**
   * Discovers and verifies the GStreamer runtime installation on Windows.
   * Priority:
   * 1. Bundled application runtime (process.resourcesPath/gstreamer or build-resources/gstreamer)
   * 2. Environment variables: GSTREAMER_BIN, GSTREAMER_1_0_ROOT_MSVC_X86_64, GSTREAMER_ROOT
   * 3. System-wide MSVC 64-bit installation
   * 4. System PATH fallback
   */
  detectRuntime(forceRevalidate = false) {
    if (this._cachedInfo && !forceRevalidate) {
      return this._cachedInfo;
    }
    if (forceRevalidate) {
      this._pluginCache.clear();
    }

    const resolved = this._resolveRuntimePaths();
    if (!resolved) {
      this._cachedInfo = {
        available: false,
        source: 'none',
        isBundled: false,
        version: null,
        binDir: null,
        rootDir: null,
        pluginDir: null,
        scannerExe: null,
        registryPath: null,
        gstLaunchExe: null,
        gstInspectExe: null,
        gstDiscovererExe: null,
        plugins: {},
        encoders: {},
        decoders: {},
        readyForBroadcasting: false,
        missingRequiredPlugins: ['gstreamer-core'],
        error: 'GStreamer MSVC 64-bit runtime not detected. Live camera streaming engine requires GStreamer 1.20+.'
      };
      return this._cachedInfo;
    }

    const { binDir, rootDir, source, pluginDir, scannerExe, registryPath, gstLaunchExe, gstInspectExe, runtimeEnv } = resolved;
    const registryWasWarm = fs.existsSync(registryPath) && fs.statSync(registryPath).size > 10240;

    // On cold cache, allow generous timeout so initial 248-plugin registry scan finishes cleanly instead of aborting mid-scan
    const version = this._queryVersion(gstLaunchExe, runtimeEnv, registryWasWarm ? 5000 : 45000);
    const plugins = this._inspectCapabilities(gstInspectExe, binDir, runtimeEnv);
    const discPath = path.join(binDir, 'gst-discoverer-1.0.exe');
    const gstDiscovererExe = fs.existsSync(discPath) ? discPath : null;

    // Check required plugins for live camera broadcasting
    const missingRequiredPlugins = [];
    if (!plugins.features.d3d11) missingRequiredPlugins.push('d3d11');
    if (!plugins.features.inputSelector) missingRequiredPlugins.push('input-selector');
    if (!plugins.features.rtspSrc) missingRequiredPlugins.push('rtspsrc');
    if (!plugins.features.flvmux) missingRequiredPlugins.push('flvmux');
    if (!plugins.features.rtmp2sink) missingRequiredPlugins.push('rtmp2sink');

    const readyForBroadcasting = missingRequiredPlugins.length === 0;

    this._cachedInfo = {
      available: true,
      source,
      isBundled: source === 'bundled',
      version,
      binDir,
      rootDir,
      pluginDir: fs.existsSync(pluginDir) ? pluginDir : null,
      scannerExe,
      registryPath,
      gstLaunchExe,
      gstInspectExe,
      gstDiscovererExe,
      plugins: plugins.features,
      encoders: plugins.encoders,
      decoders: plugins.decoders,
      hwAcceleration: plugins.hwAcceleration,
      readyForBroadcasting,
      missingRequiredPlugins,
      env: runtimeEnv
    };

    logger.info(`[GStreamerDetector] Discovered GStreamer v${version} at ${binDir} [Source: ${source}, Bundled: ${this._cachedInfo.isBundled}, Ready: ${readyForBroadcasting}]`);
    return this._cachedInfo;
  }

  _queryVersion(gstLaunchExe, runtimeEnv, timeoutMs = 15000) {
    try {
      const res = spawnSync(gstLaunchExe, ['--version'], {
        encoding: 'utf8',
        env: runtimeEnv,
        windowsHide: true,
        timeout: timeoutMs
      });
      if (res.status === 0 && res.stdout) {
        const match = res.stdout.match(/version\s+([0-9.]+)/i);
        return match ? match[1] : '1.28.9';
      }
    } catch (_) {}
    return '1.0';
  }

  _inspectElement(gstInspectExe, binDir, elementName, runtimeEnv) {
    if (this._pluginCache.has(elementName)) {
      return this._pluginCache.get(elementName);
    }
    const env = runtimeEnv || { ...process.env, PATH: `${binDir};${process.env.PATH || ''}` };
    const regPath = env.GST_REGISTRY;
    const regWarm = regPath ? (fs.existsSync(regPath) && fs.statSync(regPath).size > 10240) : true;
    try {
      const res = spawnSync(gstInspectExe, [elementName], {
        encoding: 'utf8',
        env,
        windowsHide: true,
        timeout: regWarm ? 5000 : 30000
      });
      const available = res.status === 0 && Boolean(res.stdout) && !res.stdout.includes('No such element or plugin');
      this._pluginCache.set(elementName, available);
      return available;
    } catch (_) {
      this._pluginCache.set(elementName, false);
      return false;
    }
  }

  _inspectCapabilities(gstInspectExe, binDir, runtimeEnv) {
    const check = (name) => this._inspectElement(gstInspectExe, binDir, name, runtimeEnv);

    const hasD3d11 = check('d3d11');
    const hasD3d11H264Dec = check('d3d11h264dec');
    const hasD3d11H265Dec = check('d3d11h265dec');
    const hasD3d11Scale = check('d3d11scale');
    const hasD3d11Convert = check('d3d11convert');
    const hasD3d11VideoSink = check('d3d11videosink');
    const hasD3d11Upload = check('d3d11upload');
    const hasD3d11Download = check('d3d11download');
    const hasVideoRate = check('videorate');
    const hasMpg123 = check('mpg123audiodec');
    const hasAvdecMp3 = check('avdec_mp3');
    const hasInputSelector = check('input-selector');
    const hasRtspSrc = check('rtspsrc');
    const hasRtp264Depay = check('rtph264depay');
    const hasRtp265Depay = check('rtph265depay');
    const hasRtmp2Sink = check('rtmp2sink');
    const hasFlvMux = check('flvmux');
    const hasWasapi2Src = check('wasapi2src');
    const hasWasapiSrc = check('wasapisrc');
    const hasMfVideoSrc = check('mfvideosrc');
    const hasKsVideoSrc = check('ksvideosrc');
    const hasAutoVideoSrc = check('autovideosrc');
    const hasAudioTestSrc = check('audiotestsrc');
    const hasVideoScale = check('videoscale');
    const hasVideoConvert = check('videoconvert');

    // Hardware Encoders
    const hasQsvH264 = check('qsvh264enc');
    const hasQsvH265 = check('qsvh265enc');
    const hasAmfH264 = check('amfh264enc');
    const hasAmfH265 = check('amfh265enc');
    const hasNvH264 = check('nvh264enc');
    const hasNvH265 = check('nvh265enc');
    const hasD3d11H264Enc = check('d3d11h264enc');
    const hasD3d11H265Enc = check('d3d11h265enc');
    const hasX264 = check('x264enc');
    const hasX265 = check('x265enc');

    // Resolve best available H.264 Encoder (priority: QSV -> NVENC -> AMF -> D3D11 -> CPU)
    let bestH264Enc = 'x264enc';
    if (hasQsvH264) bestH264Enc = 'qsvh264enc';
    else if (hasNvH264) bestH264Enc = 'nvh264enc';
    else if (hasAmfH264) bestH264Enc = 'amfh264enc';
    else if (hasD3d11H264Enc) bestH264Enc = 'd3d11h264enc';
    else if (hasX264) bestH264Enc = 'x264enc';

    // Resolve best available H.265 / HEVC Encoder
    let bestH265Enc = 'x265enc';
    if (hasQsvH265) bestH265Enc = 'qsvh265enc';
    else if (hasNvH265) bestH265Enc = 'nvh265enc';
    else if (hasAmfH265) bestH265Enc = 'amfh265enc';
    else if (hasD3d11H265Enc) bestH265Enc = 'd3d11h265enc';
    else if (hasX265) bestH265Enc = 'x265enc';

    // Resolve best available Decoders
    const bestH264Dec = hasD3d11H264Dec ? 'd3d11h264dec' : (check('qsvh264dec') ? 'qsvh264dec' : 'avdec_h264');
    const bestH265Dec = hasD3d11H265Dec ? 'd3d11h265dec' : (check('qsvh265dec') ? 'qsvh265dec' : 'avdec_h265');

    return {
      features: {
        d3d11: hasD3d11,
        d3d11h264dec: hasD3d11H264Dec,
        d3d11h265dec: hasD3d11H265Dec,
        d3d11scale: hasD3d11Scale,
        d3d11convert: hasD3d11Convert,
        d3d11videosink: hasD3d11VideoSink,
        d3d11upload: hasD3d11Upload,
        d3d11download: hasD3d11Download,
        videorate: hasVideoRate,
        mpg123audiodec: hasMpg123,
        avdecMp3: hasAvdecMp3,
        inputSelector: hasInputSelector,
        rtspSrc: hasRtspSrc,
        rtpH264: hasRtp264Depay,
        rtpH265: hasRtp265Depay,
        rtmp2sink: hasRtmp2Sink,
        flvmux: hasFlvMux,
        wasapi2src: hasWasapi2Src,
        wasapisrc: hasWasapiSrc,
        mfvideosrc: hasMfVideoSrc,
        ksvideosrc: hasKsVideoSrc,
        autovideosrc: hasAutoVideoSrc,
        audiotestsrc: hasAudioTestSrc,
        videoscale: hasVideoScale,
        videoconvert: hasVideoConvert,
        intelQsv: hasQsvH264 || hasQsvH265,
        amdAmf: hasAmfH264 || hasAmfH265,
        nvidiaNvenc: hasNvH264 || hasNvH265
      },
      encoders: {
        h264: bestH264Enc,
        h265: bestH265Enc,
        h264IsHardware: bestH264Enc !== 'x264enc',
        h265IsHardware: bestH265Enc !== 'x265enc'
      },
      decoders: {
        h264: bestH264Dec,
        h265: bestH265Dec,
        h264IsHardware: bestH264Dec.startsWith('d3d11') || bestH264Dec.startsWith('qsv'),
        h265IsHardware: bestH265Dec.startsWith('d3d11') || bestH265Dec.startsWith('qsv')
      },
      hwAcceleration: {
        vendor: hasQsvH264 ? 'INTEL' : (hasNvH264 ? 'NVIDIA' : (hasAmfH264 ? 'AMD' : 'GENERIC_D3D11')),
        d3d11ZeroCopy: hasD3d11 && hasD3d11Scale && (hasD3d11H264Dec || hasD3d11H265Dec)
      }
    };
  }

  /**
   * Diagnostic summary payload for REST API and health checks.
   */
  getDiagnosticSummary(forceRevalidate = false) {
    const info = this.detectRuntime(forceRevalidate);
    if (!info.available) {
      return {
        gstreamerAvailable: false,
        readyForBroadcasting: false,
        missingRequiredPlugins: info.missingRequiredPlugins || ['gstreamer-core'],
        error: info.error
      };
    }

    return {
      gstreamerAvailable: true,
      readyForBroadcasting: info.readyForBroadcasting,
      missingRequiredPlugins: info.missingRequiredPlugins,
      source: info.source,
      isBundled: info.isBundled,
      version: info.version,
      binDir: info.binDir,
      rootDir: info.rootDir,
      pluginDir: info.pluginDir,
      scannerAvailable: Boolean(info.scannerExe),
      d3d11Available: info.plugins.d3d11,
      d3d11VideoSink: info.plugins.d3d11videosink,
      inputSelectorAvailable: info.plugins.inputSelector,
      rtspAvailable: info.plugins.rtspSrc,
      intelQsvAvailable: info.plugins.intelQsv,
      amdAmfAvailable: info.plugins.amdAmf,
      nvidiaNvencAvailable: info.plugins.nvidiaNvenc,
      activeH264Encoder: info.encoders.h264,
      activeH265Encoder: info.encoders.h265,
      activeH264Decoder: info.decoders.h264,
      activeH265Decoder: info.decoders.h265,
      d3d11ZeroCopyActive: info.hwAcceleration.d3d11ZeroCopy,
      gpuVendor: info.hwAcceleration.vendor
    };
  }

  /**
   * Enumerates Windows WASAPI audio capture endpoints via GstDeviceMonitor.
   * Returns friendly names paired with IMMDevice::GetId WASAPI endpoint GUIDs.
   */
  enumerateAudioDevices(forceRefresh = false) {
    if (process.platform !== 'win32') {
      return [];
    }

    if (!forceRefresh && this._audioDevicesCache && (Date.now() - this._audioDevicesCacheTime < 30000)) {
      return this._audioDevicesCache;
    }

    const resolved = this._resolveRuntimePaths();
    if (!resolved || !resolved.binDir) {
      return this._audioDevicesCache || [];
    }

    const pyRuntime = this.detectPythonRuntime();
    let scriptPath = null;
    try {
      scriptPath = this.resolveEngineScriptPath();
    } catch (_) {
      return this._audioDevicesCache || [];
    }

    const pythonExe = pyRuntime.available ? pyRuntime.path : (process.env.PYTHON_PATH || 'python');
    const env = {
      ...process.env,
      ...(resolved.runtimeEnv || {}),
      PYTHONUNBUFFERED: '1',
      GSTREAMER_BIN: resolved.binDir,
      PATH: `${resolved.binDir};${pyRuntime.dir ? pyRuntime.dir + ';' : ''}${process.env.PATH || ''}`
    };

    try {
      const res = spawnSync(pythonExe, [scriptPath, '--list-audio-devices'], {
        env,
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000
      });

      const stdout = (res.stdout || '').trim();
      const lastLine = stdout.split(/\r?\n/).filter(Boolean).pop() || '';
      if (lastLine) {
        const parsed = JSON.parse(lastLine);
        if (parsed && parsed.success && Array.isArray(parsed.devices)) {
          const sorted = [...parsed.devices].sort((a, b) => {
            const aStereo = (a.name || '').toLowerCase().includes('stereo mix') ? 1 : 0;
            const bStereo = (b.name || '').toLowerCase().includes('stereo mix') ? 1 : 0;
            if (aStereo !== bStereo) return aStereo - bStereo;
            if (Boolean(a.isDefault) !== Boolean(b.isDefault)) return a.isDefault ? -1 : 1;
            return 0;
          });
          this._audioDevicesCache = sorted;
          this._audioDevicesCacheTime = Date.now();
          return sorted;
        }
      }
    } catch (err) {
      logger.warn(`[GStreamerDetector] WASAPI audio device enumeration warning: ${err.message}`);
    }

    return this._audioDevicesCache || [];
  }

  /**
   * Maps a friendly microphone name (e.g. from UI or DirectShow) or GUID
   * to a valid Windows WASAPI IMMDevice::GetId endpoint ID.
   * Returns null (system default capture device) if no matching WASAPI endpoint exists
   * so wasapi2src/wasapisrc never fails trying to open a DirectShow display name.
   */
  resolveAudioDeviceId(requestedName) {
    if (!requestedName || typeof requestedName !== 'string') {
      return null;
    }

    const trimmed = requestedName.trim();
    if (!trimmed || trimmed.toLowerCase() === 'default') {
      return null;
    }

    // Already a WASAPI endpoint ID GUID (e.g. {0.0.1.00000000}.{...} or {...})
    if (/^\{[0-9a-f.]+\}(?:\.\{[0-9a-f-]+\})?$/i.test(trimmed)) {
      return trimmed;
    }

    const devices = this.enumerateAudioDevices();
    if (!Array.isArray(devices) || devices.length === 0) {
      logger.warn(`[GStreamerDetector] No WASAPI devices available while resolving "${trimmed}"; using default WASAPI capture device.`);
      return null;
    }

    const reqLower = trimmed.toLowerCase();
    const exact = devices.find(
      (d) => (d.name && d.name.toLowerCase() === reqLower) || (d.label && d.label.toLowerCase() === reqLower)
    );
    if (exact && exact.wasapiId) {
      return exact.wasapiId;
    }

    // Match DirectShow truncated (<=31 char) or slightly differing friendly strings
    const partial = devices.find((d) => {
      const n = (d.name || '').toLowerCase();
      return n && (n.startsWith(reqLower) || reqLower.startsWith(n) || n.includes(reqLower) || reqLower.includes(n));
    });
    if (partial && partial.wasapiId) {
      return partial.wasapiId;
    }

    logger.warn(`[GStreamerDetector] Microphone "${trimmed}" did not match any WASAPI capture endpoint ID; falling back to Windows default capture device.`);
    return null;
  }
}

const gstreamerRuntimeDetector = new GStreamerRuntimeDetector();
module.exports = { GStreamerRuntimeDetector, gstreamerRuntimeDetector };
