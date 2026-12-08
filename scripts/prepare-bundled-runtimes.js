'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT_DIR = path.resolve(__dirname, '..');
const BUILD_RESOURCES = path.join(ROOT_DIR, 'build-resources');
const GST_OUT = path.join(BUILD_RESOURCES, 'gstreamer');
const PY_OUT = path.join(BUILD_RESOURCES, 'python-runtime');

function log(msg) {
  console.log(`[PREPARE-RUNTIMES] ${msg}`);
}

/**
 * Finds the installed official GStreamer MSVC x86_64 root directory on the build machine.
 */
function findSourceGStreamerRoot() {
  const candidates = [
    process.env.GSTREAMER_1_0_ROOT_MSVC_X86_64,
    process.env.GSTREAMER_ROOT,
    process.env.GSTREAMER_BIN ? path.resolve(process.env.GSTREAMER_BIN, '..') : null,
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'gstreamer', '1.0', 'msvc_x86_64'),
    'C:\\gstreamer\\1.0\\msvc_x86_64',
    'C:\\Program Files\\gstreamer\\1.0\\msvc_x86_64'
  ].filter(Boolean);

  for (const dir of candidates) {
    const launch = path.join(dir, 'bin', 'gst-launch-1.0.exe');
    const inspect = path.join(dir, 'bin', 'gst-inspect-1.0.exe');
    const pluginsDir = path.join(dir, 'lib', 'gstreamer-1.0');
    if (fs.existsSync(launch) && fs.existsSync(inspect) && fs.existsSync(pluginsDir)) {
      return path.resolve(dir);
    }
  }
  throw new Error('Source GStreamer MSVC x86_64 installation not found on build machine.');
}

/**
 * Finds the source Python 3.x x64 directory on the build machine.
 */
function findSourcePythonRoot() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    process.env.PYTHON_HOME,
    process.env.PYTHON_PATH ? path.dirname(process.env.PYTHON_PATH) : null,
    path.join(localAppData, 'Programs', 'Python', 'Python311'),
    path.join(localAppData, 'Programs', 'Python', 'Python312'),
    path.join(localAppData, 'Programs', 'Python', 'Python310'),
    'C:\\Python311',
    'C:\\Python312'
  ].filter(Boolean);

  try {
    const whereRes = spawnSync('where.exe', ['python.exe'], { encoding: 'utf8', windowsHide: true });
    if (whereRes.status === 0 && whereRes.stdout) {
      for (const line of whereRes.stdout.trim().split(/\r?\n/)) {
        const clean = line.trim();
        if (clean && !clean.toLowerCase().includes('windowsapps') && fs.existsSync(clean)) {
          candidates.push(path.dirname(clean));
        }
      }
    }
  } catch (_) {}

  for (const dir of candidates) {
    const pyExe = path.join(dir, 'python.exe');
    const libDir = path.join(dir, 'Lib');
    const dllsDir = path.join(dir, 'DLLs');
    if (fs.existsSync(pyExe) && fs.existsSync(libDir) && fs.existsSync(dllsDir)) {
      return path.resolve(dir);
    }
  }
  throw new Error('Source Python 3.x x64 installation not found on build machine.');
}

/**
 * Parses PE Import Table (and Delay-Load Import Table if present) from a Windows x64 binary.
 */
function parsePeImportedDlls(filePath) {
  const imports = [];
  let buf;
  try {
    buf = fs.readFileSync(filePath);
    if (buf.length < 0x100) return imports;
    const eLfanew = buf.readUInt32LE(0x3C);
    if (eLfanew + 0x18 >= buf.length || buf.toString('ascii', eLfanew, eLfanew + 4) !== 'PE\x00\x00') {
      return imports;
    }

    const numSections = buf.readUInt16LE(eLfanew + 6);
    const optHeaderSize = buf.readUInt16LE(eLfanew + 20);
    const optHeaderOff = eLfanew + 24;
    const magic = buf.readUInt16LE(optHeaderOff);
    const isPe32Plus = magic === 0x20b;
    const ddStart = optHeaderOff + (isPe32Plus ? 112 : 96);
    const secTableOff = optHeaderOff + optHeaderSize;

    const sections = [];
    for (let i = 0; i < numSections; i++) {
      const sOff = secTableOff + i * 40;
      const vSize = buf.readUInt32LE(sOff + 8);
      const vAddr = buf.readUInt32LE(sOff + 12);
      const rSize = buf.readUInt32LE(sOff + 16);
      const rPtr = buf.readUInt32LE(sOff + 20);
      sections.push({ vAddr, size: Math.max(vSize, rSize), rPtr });
    }

    const rvaToOffset = (rva) => {
      for (const s of sections) {
        if (rva >= s.vAddr && rva < s.vAddr + s.size) {
          return s.rPtr + (rva - s.vAddr);
        }
      }
      return null;
    };

    // Standard Import Table (DataDirectory[1])
    const impRva = buf.readUInt32LE(ddStart + 8);
    if (impRva !== 0) {
      let off = rvaToOffset(impRva);
      while (off !== null && off + 20 <= buf.length) {
        const iltRva = buf.readUInt32LE(off);
        const nameRva = buf.readUInt32LE(off + 12);
        if (iltRva === 0 && nameRva === 0) break;
        const nameOff = rvaToOffset(nameRva);
        if (nameOff !== null) {
          const end = buf.indexOf(0, nameOff);
          if (end > nameOff) {
            imports.push(buf.toString('ascii', nameOff, end));
          }
        }
        off += 20;
      }
    }

    // Delay-Load Import Table (DataDirectory[13])
    const delayRva = buf.readUInt32LE(ddStart + 13 * 8);
    if (delayRva !== 0) {
      let off = rvaToOffset(delayRva);
      while (off !== null && off + 32 <= buf.length) {
        const dllNameRva = buf.readUInt32LE(off + 4);
        if (dllNameRva === 0) break;
        const nameOff = rvaToOffset(dllNameRva);
        if (nameOff !== null) {
          const end = buf.indexOf(0, nameOff);
          if (end > nameOff) {
            imports.push(buf.toString('ascii', nameOff, end));
          }
        }
        off += 32;
      }
    }
  } catch (_) {}
  return imports;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function copyFileClean(src, dst) {
  ensureDir(path.dirname(dst));
  fs.copyFileSync(src, dst);
}

function prepareGStreamerBundle(srcRoot) {
  log(`Preparing GStreamer bundle from: ${srcRoot}`);
  fs.rmSync(GST_OUT, { recursive: true, force: true });

  const outBin = path.join(GST_OUT, 'bin');
  const outPlugins = path.join(GST_OUT, 'lib', 'gstreamer-1.0');
  const outGioModules = path.join(GST_OUT, 'lib', 'gio', 'modules');
  const outLibexec = path.join(GST_OUT, 'libexec', 'gstreamer-1.0');
  const outEtcSsl = path.join(GST_OUT, 'etc', 'ssl', 'certs');
  ensureDir(outBin);
  ensureDir(outPlugins);
  ensureDir(outGioModules);
  ensureDir(outLibexec);
  ensureDir(outEtcSsl);

  // 1. Copy required GStreamer CLI tools
  const cliExes = ['gst-launch-1.0.exe', 'gst-inspect-1.0.exe', 'gst-discoverer-1.0.exe'];
  const seedPaths = [];
  for (const exe of cliExes) {
    const src = path.join(srcRoot, 'bin', exe);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing required GStreamer tool: ${src}`);
    }
    const dst = path.join(outBin, exe);
    copyFileClean(src, dst);
    seedPaths.push(src);
  }

  // 2. Copy libexec scanner & PTP helper
  for (const exe of ['gst-plugin-scanner.exe', 'gst-ptp-helper.exe']) {
    const src = path.join(srcRoot, 'libexec', 'gstreamer-1.0', exe);
    if (fs.existsSync(src)) {
      const dst = path.join(outLibexec, exe);
      copyFileClean(src, dst);
      seedPaths.push(src);
    }
  }

  // 3. Copy GIO TLS/Proxy modules & CA Certificates (needed for rtmp2sink rtmps://)
  const srcGioDir = path.join(srcRoot, 'lib', 'gio', 'modules');
  if (fs.existsSync(srcGioDir)) {
    for (const f of fs.readdirSync(srcGioDir)) {
      if (f.toLowerCase().endsWith('.dll')) {
        const src = path.join(srcGioDir, f);
        copyFileClean(src, path.join(outGioModules, f));
        seedPaths.push(src);
      }
    }
  }

  const caSrc = path.join(srcRoot, 'etc', 'ssl', 'certs', 'ca-certificates.crt');
  if (fs.existsSync(caSrc)) {
    copyFileClean(caSrc, path.join(outEtcSsl, 'ca-certificates.crt'));
  }

  // 4. Copy GStreamer plugin DLLs (excluding unrelated heavy cloud/AI/GTK4 Rust plugins)
  const srcPluginsDir = path.join(srcRoot, 'lib', 'gstreamer-1.0');
  const excludedPlugins = new Set([
    'gstaws.dll',
    'gstburn.dll',
    'gstquinn.dll',
    'gstelevenlabs.dll',
    'gstspeechmatics.dll',
    'gstgtk4.dll',
    'gstrswebrtc.dll',
    'gstwebrtchttp.dll',
    'gstwebrtc.dll',
    'gstdemucs.dll',
    'gstrav1e.dll',
    'gstreqwest.dll',
    'gsttensordecoders.dll',
    'gstrsonvif.dll',
    'gstrsrtsp.dll',
    'gstrsrtp.dll',
    'gstrsaudiofx.dll',
    'gstrsvideofx.dll',
    'gstrsclosedcaption.dll',
    'gstrsaudioparsers.dll',
    'gstrsanalytics.dll',
    'gstrsinter.dll',
    'gstthreadshare.dll'
  ]);

  let copiedPluginCount = 0;
  for (const f of fs.readdirSync(srcPluginsDir)) {
    const low = f.toLowerCase();
    if (!low.endsWith('.dll')) continue;
    if (excludedPlugins.has(low)) continue;
    const src = path.join(srcPluginsDir, f);
    copyFileClean(src, path.join(outPlugins, f));
    seedPaths.push(src);
    copiedPluginCount++;
  }

  // 5. Walk PE Import Tables to copy all required runtime DLLs from bin/
  const srcBinDir = path.join(srcRoot, 'bin');
  const availableBinDlls = new Map();
  for (const f of fs.readdirSync(srcBinDir)) {
    if (f.toLowerCase().endsWith('.dll')) {
      availableBinDlls.set(f.toLowerCase(), f);
    }
  }

  const neededBinDlls = new Set();
  const queue = [...seedPaths];
  const visited = new Set();

  // Explicitly ensure OpenSSL & core glib/gst DLLs are seeded even if dynamically loaded
  for (const forceName of ['gstreamer-1.0-0.dll', 'gobject-2.0-0.dll', 'glib-2.0-0.dll', 'gmodule-2.0-0.dll', 'gio-2.0-0.dll', 'gthread-2.0-0.dll', 'libssl-3-x64.dll', 'libcrypto-3-x64.dll']) {
    if (availableBinDlls.has(forceName)) {
      const actual = availableBinDlls.get(forceName);
      neededBinDlls.add(actual);
      queue.push(path.join(srcBinDir, actual));
    }
  }

  while (queue.length > 0) {
    const item = queue.shift();
    if (visited.has(item)) continue;
    visited.add(item);

    const imports = parsePeImportedDlls(item);
    for (const imp of imports) {
      const low = imp.toLowerCase();
      if (availableBinDlls.has(low)) {
        const realName = availableBinDlls.get(low);
        if (!neededBinDlls.has(realName)) {
          neededBinDlls.add(realName);
          queue.push(path.join(srcBinDir, realName));
        }
      }
    }
  }

  for (const dll of neededBinDlls) {
    copyFileClean(path.join(srcBinDir, dll), path.join(outBin, dll));
  }

  // Query version via isolated execution
  const gstVerRes = spawnSync(path.join(outBin, 'gst-launch-1.0.exe'), ['--version'], {
    encoding: 'utf8',
    windowsHide: true,
    env: {
      SYSTEMROOT: process.env.SYSTEMROOT || 'C:\\Windows',
      PATH: `${outBin};${path.join(process.env.SYSTEMROOT || 'C:\\Windows', 'System32')}`
    }
  });
  const verMatch = (gstVerRes.stdout || '').match(/version\s+([0-9.]+)/i);
  const version = verMatch ? verMatch[1] : 'unknown';

  const manifest = {
    version,
    architecture: 'x64',
    sourceRoot: srcRoot,
    pluginCount: copiedPluginCount,
    binDllCount: neededBinDlls.size,
    preparedAt: new Date().toISOString()
  };
  fs.writeFileSync(path.join(GST_OUT, 'RUNTIME_MANIFEST.json'), JSON.stringify(manifest, null, 2), 'utf8');
  log(`GStreamer v${version} bundled: ${neededBinDlls.size} runtime DLLs, ${copiedPluginCount} plugin DLLs.`);
  return manifest;
}

function preparePythonBundle(srcRoot) {
  log(`Preparing Python runtime bundle from: ${srcRoot}`);
  fs.rmSync(PY_OUT, { recursive: true, force: true });
  ensureDir(PY_OUT);

  const outLib = path.join(PY_OUT, 'Lib');
  const outDlls = path.join(PY_OUT, 'DLLs');
  ensureDir(outLib);
  ensureDir(outDlls);

  // 1. Copy root Python binaries
  const rootFiles = fs.readdirSync(srcRoot).filter(f => {
    const l = f.toLowerCase();
    return l === 'python.exe' || l === 'pythonw.exe' || /^python3(\d+)?\.dll$/.test(l) || /^vcruntime140(_1)?\.dll$/.test(l);
  });
  for (const f of rootFiles) {
    copyFileClean(path.join(srcRoot, f), path.join(PY_OUT, f));
  }

  // 2. Copy essential extension modules (.pyd / .dll) skipping Tcl/Tk and tests
  const srcDlls = path.join(srcRoot, 'DLLs');
  const skipExt = (name) => {
    const l = name.toLowerCase();
    return l.startsWith('_test') || l.includes('tkinter') || l.startsWith('tcl') || l.startsWith('tk8') || l.endsWith('.ico') || l.endsWith('.cat');
  };
  for (const f of fs.readdirSync(srcDlls)) {
    const full = path.join(srcDlls, f);
    if (!fs.statSync(full).isFile()) continue;
    if (skipExt(f)) continue;
    copyFileClean(full, path.join(outDlls, f));
  }

  // 3. Copy clean standard library (excluding site-packages, test suites, GUI tools)
  const srcLib = path.join(srcRoot, 'Lib');
  const skipDirs = new Set([
    'site-packages',
    'test',
    'tkinter',
    'idlelib',
    'ensurepip',
    'turtledemo',
    'lib2to3',
    'venv',
    '__pycache__',
    'pydoc_data',
    'distutils'
  ]);

  function copyStdLib(curSrc, curDst) {
    ensureDir(curDst);
    for (const entry of fs.readdirSync(curSrc, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name.toLowerCase())) continue;
        copyStdLib(path.join(curSrc, entry.name), path.join(curDst, entry.name));
      } else if (entry.isFile()) {
        if (entry.name.endsWith('.pyc') || entry.name.endsWith('.whl') || entry.name.endsWith('.exe')) continue;
        copyFileClean(path.join(curSrc, entry.name), path.join(curDst, entry.name));
      }
    }
  }
  copyStdLib(srcLib, outLib);

  // 4. Write python3xx._pth so Python runs 100% isolated from host Python/PYTHONPATH
  const dllMatch = rootFiles.find(f => /^python3\d+\.dll$/i.test(f));
  if (dllMatch) {
    const pthName = dllMatch.replace(/\.dll$/i, '._pth');
    fs.writeFileSync(path.join(PY_OUT, pthName), 'Lib\nDLLs\n.\n', 'utf8');
  }

  // Verify bundled Python executes in complete isolation
  const pyExe = path.join(PY_OUT, 'python.exe');
  const gstBin = path.join(GST_OUT, 'bin');
  const checkCmd = [
    'import sys, os, json, time, threading, ctypes, signal, platform',
    `os.add_dll_directory(r'${gstBin}')`,
    `lib = ctypes.CDLL(r'${path.join(gstBin, 'gstreamer-1.0-0.dll')}')`,
    'print(json.dumps({"version": platform.python_version(), "arch": platform.architecture()[0], "ok": True}))'
  ].join('; ');

  const verify = spawnSync(pyExe, ['-c', checkCmd], {
    encoding: 'utf8',
    windowsHide: true,
    env: {
      SYSTEMROOT: process.env.SYSTEMROOT || 'C:\\Windows',
      PATH: `${PY_OUT};${gstBin};${path.join(process.env.SYSTEMROOT || 'C:\\Windows', 'System32')}`
    }
  });

  if (verify.status !== 0) {
    throw new Error(`Bundled Python verification failed: ${verify.stderr || verify.stdout}`);
  }
  const pyInfo = JSON.parse(verify.stdout.trim());
  fs.writeFileSync(path.join(PY_OUT, 'PYTHON_MANIFEST.json'), JSON.stringify({
    ...pyInfo,
    sourceRoot: srcRoot,
    preparedAt: new Date().toISOString()
  }, null, 2), 'utf8');
  log(`Python v${pyInfo.version} (${pyInfo.arch}) bundled and verified loading GStreamer DLLs cleanly.`);
  return pyInfo;
}

function getDirSizeMb(dir) {
  let total = 0;
  function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else total += fs.statSync(p).size;
    }
  }
  if (fs.existsSync(dir)) walk(dir);
  return (total / (1024 * 1024)).toFixed(2);
}

function ensureBundledRuntimes(force = false) {
  const gstManifestPath = path.join(GST_OUT, 'RUNTIME_MANIFEST.json');
  const pyManifestPath = path.join(PY_OUT, 'PYTHON_MANIFEST.json');
  const gstLaunch = path.join(GST_OUT, 'bin', 'gst-launch-1.0.exe');
  const pyExe = path.join(PY_OUT, 'python.exe');

  if (!force && fs.existsSync(gstManifestPath) && fs.existsSync(pyManifestPath) && fs.existsSync(gstLaunch) && fs.existsSync(pyExe)) {
    log(`Bundled runtimes already prepared (GStreamer: ${getDirSizeMb(GST_OUT)} MB, Python: ${getDirSizeMb(PY_OUT)} MB).`);
    return {
      gstreamer: JSON.parse(fs.readFileSync(gstManifestPath, 'utf8')),
      python: JSON.parse(fs.readFileSync(pyManifestPath, 'utf8'))
    };
  }

  const gstSrc = findSourceGStreamerRoot();
  const pySrc = findSourcePythonRoot();
  const gstManifest = prepareGStreamerBundle(gstSrc);
  const pyManifest = preparePythonBundle(pySrc);

  log(`Total build-resources sizes -> GStreamer: ${getDirSizeMb(GST_OUT)} MB, Python: ${getDirSizeMb(PY_OUT)} MB`);
  return { gstreamer: gstManifest, python: pyManifest };
}

if (require.main === module) {
  const force = process.argv.includes('--force');
  try {
    ensureBundledRuntimes(force);
  } catch (err) {
    console.error('[PREPARE-RUNTIMES ERROR]', err.message);
    process.exit(1);
  }
}

module.exports = { ensureBundledRuntimes };
