#!/usr/bin/env python3
"""
GStreamer Daemon Engine for Facebook Live Streamer 2.0
Persistent, zero-disconnect media engine managing in-process GStreamer pipelines,
D3D11 zero-copy hardware acceleration, and dynamic input-selector camera switching.
Communicates with Node.js backend via JSON-RPC over stdio.
"""

import sys
import os
import re
import json
import time
import threading
import ctypes
import signal

# Ensure unbuffered stdout/stdin
sys.stdout.reconfigure(line_buffering=True)
sys.stdin.reconfigure(line_buffering=True)

# GStreamer enum constants
GST_STATE_VOID_PENDING = 0
GST_STATE_NULL = 1
GST_STATE_READY = 2
GST_STATE_PAUSED = 3
GST_STATE_PLAYING = 4

GST_MESSAGE_UNKNOWN = 0
GST_MESSAGE_EOS = (1 << 0)
GST_MESSAGE_ERROR = (1 << 1)
GST_MESSAGE_WARNING = (1 << 2)
GST_MESSAGE_INFO = (1 << 3)
GST_MESSAGE_TAG = (1 << 4)
GST_MESSAGE_BUFFERING = (1 << 5)
GST_MESSAGE_STATE_CHANGED = (1 << 6)
GST_MESSAGE_ANY = 0xFFFFFFFF

GST_CLOCK_TIME_NONE = 0xFFFFFFFFFFFFFFFF
GST_FORMAT_TIME = 3


class GError(ctypes.Structure):
    _fields_ = [
        ("domain", ctypes.c_uint32),
        ("code", ctypes.c_int),
        ("message", ctypes.c_char_p),
    ]


class GstCtypesBindings:
    """Encapsulates GStreamer and GObject CTypes function bindings with 64-bit safety."""

    def __init__(self, bin_dir=None):
        self.bin_dir = self._resolve_bin_dir(bin_dir)
        self._load_libraries()
        self._bind_functions()

    def _resolve_bin_dir(self, explicit_dir):
        if explicit_dir and os.path.isdir(explicit_dir):
            return explicit_dir

        env_vars = ['GSTREAMER_BIN', 'GSTREAMER_1_0_ROOT_MSVC_X86_64', 'GSTREAMER_ROOT']
        for var in env_vars:
            val = os.environ.get(var)
            if val:
                candidate = val if os.path.basename(val.rstrip('\\/')) == 'bin' else os.path.join(val, 'bin')
                if os.path.isdir(candidate) and os.path.isfile(os.path.join(candidate, 'gst-launch-1.0.exe')):
                    return candidate

        # Check bundled relative locations (packaged Electron resources and workspace)
        script_dir = os.path.dirname(os.path.abspath(__file__))
        bundled_candidates = [
            os.path.abspath(os.path.join(os.path.dirname(sys.executable), '..', 'gstreamer', 'bin')),
            os.path.abspath(os.path.join(script_dir, '..', '..', '..', 'gstreamer', 'bin')),
            os.path.abspath(os.path.join(script_dir, '..', '..', 'build-resources', 'gstreamer', 'bin')),
            os.path.abspath(os.path.join(script_dir, '..', 'bin', 'gstreamer', 'bin')),
            os.path.abspath(os.path.join(os.getcwd(), 'build-resources', 'gstreamer', 'bin'))
        ]
        for d in bundled_candidates:
            if os.path.isdir(d) and os.path.isfile(os.path.join(d, 'gst-launch-1.0.exe')):
                return d

        user_home = os.path.expanduser('~')
        standard_dirs = [
            os.path.join(user_home, 'AppData', 'Local', 'Programs', 'gstreamer', '1.0', 'msvc_x86_64', 'bin'),
            r'C:\gstreamer\1.0\msvc_x86_64\bin',
            r'C:\Program Files\gstreamer\1.0\msvc_x86_64\bin'
        ]
        for d in standard_dirs:
            if os.path.isdir(d):
                return d

        raise RuntimeError("GStreamer MSVC x86_64 bin directory not found.")

    def _load_libraries(self):
        os.environ['PATH'] = self.bin_dir + os.pathsep + os.environ.get('PATH', '')
        if hasattr(os, 'add_dll_directory'):
            os.add_dll_directory(self.bin_dir)

        # Configure plugin directory, scanner, and TLS GIO modules for standalone RTMPS
        gst_root = os.path.abspath(os.path.join(self.bin_dir, '..'))
        plugin_dir = os.path.join(gst_root, 'lib', 'gstreamer-1.0')
        scanner_exe = os.path.join(gst_root, 'libexec', 'gstreamer-1.0', 'gst-plugin-scanner.exe')
        gio_mod_dir = os.path.join(gst_root, 'lib', 'gio', 'modules')
        ca_cert_file = os.path.join(gst_root, 'etc', 'ssl', 'certs', 'ca-certificates.crt')
        if os.path.isdir(plugin_dir):
            if 'GST_PLUGIN_PATH' not in os.environ:
                os.environ['GST_PLUGIN_PATH'] = plugin_dir
            if 'GST_PLUGIN_SYSTEM_PATH' not in os.environ:
                os.environ['GST_PLUGIN_SYSTEM_PATH'] = plugin_dir
        if os.path.isfile(scanner_exe) and 'GST_PLUGIN_SCANNER' not in os.environ:
            os.environ['GST_PLUGIN_SCANNER'] = scanner_exe
        if os.path.isdir(gio_mod_dir):
            if 'GIO_MODULE_DIR' not in os.environ:
                os.environ['GIO_MODULE_DIR'] = gio_mod_dir
            if 'GIO_EXTRA_MODULES' not in os.environ:
                os.environ['GIO_EXTRA_MODULES'] = gio_mod_dir
        if os.path.isfile(ca_cert_file) and 'SSL_CERT_FILE' not in os.environ:
            os.environ['SSL_CERT_FILE'] = ca_cert_file

        gst_dll_path = os.path.join(self.bin_dir, 'gstreamer-1.0-0.dll')
        gobj_dll_path = os.path.join(self.bin_dir, 'gobject-2.0-0.dll')
        glib_dll_path = os.path.join(self.bin_dir, 'glib-2.0-0.dll')

        if not os.path.isfile(gst_dll_path):
            raise FileNotFoundError(f"Missing {gst_dll_path}")
        if not os.path.isfile(gobj_dll_path):
            raise FileNotFoundError(f"Missing {gobj_dll_path}")
        if not os.path.isfile(glib_dll_path):
            raise FileNotFoundError(f"Missing {glib_dll_path}")

        self.libgst = ctypes.CDLL(gst_dll_path)
        self.libgobj = ctypes.CDLL(gobj_dll_path)
        self.libglib = ctypes.CDLL(glib_dll_path)

    def _bind_functions(self):
        # gst_init
        self.libgst.gst_init.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        self.libgst.gst_init.restype = None

        # gst_parse_launch
        self.libgst.gst_parse_launch.argtypes = [ctypes.c_char_p, ctypes.POINTER(ctypes.c_void_p)]
        self.libgst.gst_parse_launch.restype = ctypes.c_void_p

        # gst_element_set_state
        self.libgst.gst_element_set_state.argtypes = [ctypes.c_void_p, ctypes.c_int]
        self.libgst.gst_element_set_state.restype = ctypes.c_int

        # gst_element_get_state
        self.libgst.gst_element_get_state.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int),
            ctypes.c_uint64
        ]
        self.libgst.gst_element_get_state.restype = ctypes.c_int

        # gst_bin_get_by_name
        self.libgst.gst_bin_get_by_name.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        self.libgst.gst_bin_get_by_name.restype = ctypes.c_void_p

        # gst_element_get_static_pad
        self.libgst.gst_element_get_static_pad.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        self.libgst.gst_element_get_static_pad.restype = ctypes.c_void_p

        # gst_pipeline_get_bus
        self.libgst.gst_pipeline_get_bus.argtypes = [ctypes.c_void_p]
        self.libgst.gst_pipeline_get_bus.restype = ctypes.c_void_p

        # gst_bus_timed_pop_filtered
        self.libgst.gst_bus_timed_pop_filtered.argtypes = [ctypes.c_void_p, ctypes.c_uint64, ctypes.c_int]
        self.libgst.gst_bus_timed_pop_filtered.restype = ctypes.c_void_p

        # gst_bus_pop_filtered (non-blocking drain)
        self.libgst.gst_bus_pop_filtered.argtypes = [ctypes.c_void_p, ctypes.c_int]
        self.libgst.gst_bus_pop_filtered.restype = ctypes.c_void_p

        # gst_message constructors (used for safe ABI field-offset calibration)
        self.libgst.gst_message_new_eos.argtypes = [ctypes.c_void_p]
        self.libgst.gst_message_new_eos.restype = ctypes.c_void_p

        self.libgst.gst_message_new_warning.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_char_p]
        self.libgst.gst_message_new_warning.restype = ctypes.c_void_p

        # gst_message_parse_error (use c_void_p for dbg so g_free receives exact raw pointer)
        self.libgst.gst_message_parse_error.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(ctypes.c_void_p)
        ]
        self.libgst.gst_message_parse_error.restype = None

        # gst_message_parse_warning
        self.libgst.gst_message_parse_warning.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_void_p),
            ctypes.POINTER(ctypes.c_void_p)
        ]
        self.libgst.gst_message_parse_warning.restype = None

        # GstStructure helpers for sink/probe stats telemetry
        self.libgst.gst_structure_to_string.argtypes = [ctypes.c_void_p]
        self.libgst.gst_structure_to_string.restype = ctypes.c_void_p

        self.libgst.gst_structure_free.argtypes = [ctypes.c_void_p]
        self.libgst.gst_structure_free.restype = None

        # gst_message_parse_state_changed
        self.libgst.gst_message_parse_state_changed.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int),
            ctypes.POINTER(ctypes.c_int)
        ]
        self.libgst.gst_message_parse_state_changed.restype = None

        # gst_element_query_position
        self.libgst.gst_element_query_position.argtypes = [
            ctypes.c_void_p,
            ctypes.c_int,
            ctypes.POINTER(ctypes.c_int64)
        ]
        self.libgst.gst_element_query_position.restype = ctypes.c_int

        # cleanup functions
        self.libgst.gst_message_unref.argtypes = [ctypes.c_void_p]
        self.libgst.gst_message_unref.restype = None

        self.libgst.gst_object_unref.argtypes = [ctypes.c_void_p]
        self.libgst.gst_object_unref.restype = None

        # GObject functions
        self.libgobj.g_object_set.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_void_p]
        self.libgobj.g_object_set.restype = None

        self.libgobj.g_object_get.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p]
        self.libgobj.g_object_get.restype = None

        # GLib functions
        self.libglib.g_free.argtypes = [ctypes.c_void_p]
        self.libglib.g_free.restype = None

        self.libglib.g_error_free.argtypes = [ctypes.c_void_p]
        self.libglib.g_error_free.restype = None

        self.libglib.g_list_free.argtypes = [ctypes.c_void_p]
        self.libglib.g_list_free.restype = None

        # DeviceMonitor & GstStructure getters for WASAPI device discovery
        self.libgst.gst_device_monitor_new.argtypes = []
        self.libgst.gst_device_monitor_new.restype = ctypes.c_void_p

        self.libgst.gst_device_monitor_add_filter.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_void_p]
        self.libgst.gst_device_monitor_add_filter.restype = ctypes.c_uint

        self.libgst.gst_device_monitor_start.argtypes = [ctypes.c_void_p]
        self.libgst.gst_device_monitor_start.restype = ctypes.c_int

        self.libgst.gst_device_monitor_stop.argtypes = [ctypes.c_void_p]
        self.libgst.gst_device_monitor_stop.restype = None

        self.libgst.gst_device_monitor_get_devices.argtypes = [ctypes.c_void_p]
        self.libgst.gst_device_monitor_get_devices.restype = ctypes.c_void_p

        self.libgst.gst_device_get_display_name.argtypes = [ctypes.c_void_p]
        self.libgst.gst_device_get_display_name.restype = ctypes.c_void_p

        self.libgst.gst_device_get_properties.argtypes = [ctypes.c_void_p]
        self.libgst.gst_device_get_properties.restype = ctypes.c_void_p

        self.libgst.gst_structure_get_string.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        self.libgst.gst_structure_get_string.restype = ctypes.c_char_p

        self.libgst.gst_structure_get_boolean.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_int)]
        self.libgst.gst_structure_get_boolean.restype = ctypes.c_int


class GStreamerEngine:
    def __init__(self, bin_dir=None):
        self.bindings = GstCtypesBindings(bin_dir)
        self.bindings.libgst.gst_init(None, None)
        self.pipeline = None
        self.bus = None
        self.selector_elem = None
        self.current_slot = 0
        self.current_pad_name = "sink_0"
        self.running = False
        self.started_at = None
        self.last_error = None
        self.lock = threading.Lock()
        self.bus_thread = None
        self.stop_bus_thread = threading.Event()
        self.switch_count = 0
        self.last_switch_latency_ms = 0.0
        self._last_telemetry_ts = None
        self._last_total_bytes = 0
        self._msg_type_offset = self._calibrate_msg_type_offset()

    def _calibrate_msg_type_offset(self):
        """
        GStreamer's gst_message_get_type() returns the GType of GstMessage, not msg->type.
        Calibrates the byte offset of GstMessage->type once at startup (64 on Win64 GStreamer 1.x).
        """
        try:
            msg_eos = self.bindings.libgst.gst_message_new_eos(None)
            msg_warn = self.bindings.libgst.gst_message_new_warning(None, None, b"probe")
            offset = 64
            if msg_eos and msg_warn:
                words_eos = (ctypes.c_uint32 * 24).from_address(msg_eos)
                words_warn = (ctypes.c_uint32 * 24).from_address(msg_warn)
                for idx in range(24):
                    if words_eos[idx] == GST_MESSAGE_EOS and words_warn[idx] == GST_MESSAGE_WARNING:
                        offset = idx * 4
                        break
            if msg_eos:
                self.bindings.libgst.gst_message_unref(msg_eos)
            if msg_warn:
                self.bindings.libgst.gst_message_unref(msg_warn)
            return offset
        except Exception:
            return 64

    def _get_message_type(self, msg):
        if not msg:
            return GST_MESSAGE_UNKNOWN
        return ctypes.c_uint32.from_address(msg + self._msg_type_offset).value

    def _parse_bus_error_or_warning(self, msg, is_warning=False):
        err_ptr = ctypes.c_void_p()
        dbg_ptr = ctypes.c_void_p()
        if is_warning:
            self.bindings.libgst.gst_message_parse_warning(msg, ctypes.byref(err_ptr), ctypes.byref(dbg_ptr))
        else:
            self.bindings.libgst.gst_message_parse_error(msg, ctypes.byref(err_ptr), ctypes.byref(dbg_ptr))

        err_msg = ""
        dbg_msg = ""
        if err_ptr.value:
            gerr = ctypes.cast(err_ptr.value, ctypes.POINTER(GError)).contents
            if gerr.message:
                err_msg = gerr.message.decode('utf-8', errors='replace')
            self.bindings.libglib.g_error_free(err_ptr)
        if dbg_ptr.value:
            dbg_msg = ctypes.string_at(dbg_ptr.value).decode('utf-8', errors='replace')
            self.bindings.libglib.g_free(dbg_ptr)

        combined = err_msg or dbg_msg or ("GStreamer pipeline warning" if is_warning else "GStreamer pipeline error")
        if err_msg and dbg_msg and err_msg not in dbg_msg:
            combined = f"{err_msg} ({dbg_msg})"
        elif dbg_msg and len(dbg_msg) > len(err_msg):
            combined = dbg_msg
        return err_msg or ("Warning" if is_warning else "GStreamer pipeline error"), combined

    def _drain_bus_messages(self, emit_events=True):
        """Drains any queued ERROR/WARNING/EOS messages from self.bus without blocking."""
        errors = []
        if not self.bus:
            return errors
        mask = GST_MESSAGE_ERROR | GST_MESSAGE_WARNING | GST_MESSAGE_EOS
        while True:
            msg = self.bindings.libgst.gst_bus_pop_filtered(self.bus, mask)
            if not msg:
                break
            msg_type = self._get_message_type(msg)
            if msg_type == GST_MESSAGE_ERROR:
                err_title, combined = self._parse_bus_error_or_warning(msg, is_warning=False)
                errors.append(combined)
                self.last_error = combined
                if emit_events:
                    self.emit_event("error", {
                        "fatal": True,
                        "message": err_title,
                        "debug": combined
                    })
            elif msg_type == GST_MESSAGE_WARNING:
                _, warn_msg = self._parse_bus_error_or_warning(msg, is_warning=True)
                if emit_events:
                    self.emit_event("warning", {"message": warn_msg})
            elif msg_type == GST_MESSAGE_EOS:
                errors.append("End of Stream reached unexpectedly")
                if emit_events:
                    self.emit_event("eos", {"fatal": True, "message": "End of Stream reached"})
            self.bindings.libgst.gst_message_unref(msg)
        return errors

    def _read_element_stats(self, element_name):
        """Reads GstStructure 'stats' property from a named GStreamer element cleanly."""
        if not self.pipeline:
            return {}
        elem = self.bindings.libgst.gst_bin_get_by_name(self.pipeline, element_name.encode('ascii'))
        if not elem:
            return None
        stats_ptr = ctypes.c_void_p()
        try:
            self.bindings.libgobj.g_object_get(elem, b"stats", ctypes.byref(stats_ptr), None)
            if not stats_ptr.value:
                return {}
            str_ptr = self.bindings.libgst.gst_structure_to_string(stats_ptr.value)
            if not str_ptr:
                return {}
            try:
                s = ctypes.string_at(str_ptr).decode('utf-8', errors='replace')
            finally:
                self.bindings.libglib.g_free(str_ptr)
            parsed = {}
            for key in ("out-bytes-total", "out-bytes-acked", "in-bytes-total", "num-bytes"):
                m = re.search(rf"{re.escape(key)}=\(guint64\)(\d+)", s)
                if m:
                    parsed[key] = int(m.group(1))
            return parsed
        except Exception:
            return {}
        finally:
            if stats_ptr.value:
                try:
                    self.bindings.libgst.gst_structure_free(stats_ptr.value)
                except Exception:
                    pass
            try:
                self.bindings.libgst.gst_object_unref(elem)
            except Exception:
                pass

    def emit_event(self, event_name, data=None):
        payload = {"event": event_name, "data": data or {}}
        try:
            sys.stdout.write(json.dumps(payload) + "\n")
            sys.stdout.flush()
        except Exception:
            pass

    def emit_response(self, req_id, result=None, error=None):
        payload = {"id": req_id, "result": result, "error": error}
        try:
            sys.stdout.write(json.dumps(payload) + "\n")
            sys.stdout.flush()
        except Exception:
            pass

    def init_pipeline(self, pipeline_desc):
        if self.pipeline:
            self.stop_pipeline()

        with self.lock:
            err_ptr = ctypes.c_void_p()
            desc_bytes = pipeline_desc.encode('utf-8')
            pipeline = self.bindings.libgst.gst_parse_launch(desc_bytes, ctypes.byref(err_ptr))
            if err_ptr.value:
                gerr = ctypes.cast(err_ptr.value, ctypes.POINTER(GError)).contents
                err_msg = gerr.message.decode('utf-8', errors='replace') if gerr.message else 'Unknown parse error'
                self.bindings.libglib.g_error_free(err_ptr)
                if not pipeline:
                    raise RuntimeError(f"Failed to parse GStreamer pipeline: {err_msg}")
                self.emit_event("warning", {"message": f"GStreamer pipeline warning: {err_msg}"})

            if not pipeline:
                raise RuntimeError("Failed to parse and construct GStreamer pipeline string")

            self.pipeline = pipeline
            self.last_error = None
            self.running = False
            self._last_telemetry_ts = None
            self._last_total_bytes = 0
            self.bus = self.bindings.libgst.gst_pipeline_get_bus(self.pipeline)
            self.selector_elem = self.bindings.libgst.gst_bin_get_by_name(self.pipeline, b"cam_selector")

            return {
                "initialized": True,
                "hasSelector": bool(self.selector_elem),
                "pipeline": id(self.pipeline)
            }

    def start_pipeline(self, verify_ms=3500):
        bus_errs = []
        try:
            with self.lock:
                if not self.pipeline:
                    raise RuntimeError("No pipeline initialized")

                ret = self.bindings.libgst.gst_element_set_state(self.pipeline, GST_STATE_PLAYING)
                if ret == 0:  # GST_STATE_CHANGE_FAILURE
                    bus_errs = self._drain_bus_messages(emit_events=True)
                    detail = bus_errs[0] if bus_errs else "Element rejected transition to PLAYING (check GPU/encoder caps, audio device, or sink URL)."
                    raise RuntimeError(f"Failed to transition pipeline to GST_STATE_PLAYING: {detail}")

                # Wait briefly for initial PAUSED/PLAYING transition or async preroll failure
                cur_state = ctypes.c_int(0)
                pend_state = ctypes.c_int(0)
                get_ret = self.bindings.libgst.gst_element_get_state(
                    self.pipeline,
                    ctypes.byref(cur_state),
                    ctypes.byref(pend_state),
                    1500 * 1000000
                )
                if get_ret == 0:  # GST_STATE_CHANGE_FAILURE
                    bus_errs = self._drain_bus_messages(emit_events=True)
                    detail = bus_errs[0] if bus_errs else "Pipeline failed async state transition to PLAYING."
                    raise RuntimeError(f"Failed to transition pipeline to GST_STATE_PLAYING: {detail}")

                # Monitor startup window up to verify_ms for early runtime negotiation / TLS / RTMP failures
                deadline = time.time() + (max(0, int(verify_ms)) / 1000.0)
                has_rtmp_sinks = (
                    self._read_element_stats("fb_sink") is not None or
                    self._read_element_stats("yt_sink") is not None
                )
                while time.time() < deadline:
                    bus_errs = self._drain_bus_messages(emit_events=True)
                    if bus_errs:
                        raise RuntimeError(f"GStreamer pipeline failed on startup: {bus_errs[0]}")

                    if has_rtmp_sinks:
                        fb_stats = self._read_element_stats("fb_sink")
                        yt_stats = self._read_element_stats("yt_sink")
                        fb_ok = (fb_stats is None) or (fb_stats.get("out-bytes-total", 0) > 1024)
                        yt_ok = (yt_stats is None) or (yt_stats.get("out-bytes-total", 0) > 1024)
                        if fb_ok and yt_ok:
                            break
                    elif time.time() + 0.1 > (deadline - (max(0, int(verify_ms)) / 1000.0) + 0.6):
                        # Non-RTMP test/HDMI pipeline settled cleanly without errors
                        break
                    time.sleep(0.1)

                # Final drain before handing off to bus monitor thread
                bus_errs = self._drain_bus_messages(emit_events=True)
                if bus_errs:
                    raise RuntimeError(f"GStreamer pipeline failed on startup: {bus_errs[0]}")

                self.running = True
                self.started_at = time.time()
                self._last_telemetry_ts = self.started_at

                # Start background bus listener safely after synchronous verification completes
                self.stop_bus_thread.clear()
                self.bus_thread = threading.Thread(target=self._bus_monitor_loop, daemon=True)
                self.bus_thread.start()

                return {"state": "PLAYING", "startedAt": self.started_at}
        except Exception:
            self.stop_pipeline()
            raise

    def switch_camera(self, slot_index):
        with self.lock:
            if not self.pipeline or not self.running:
                raise RuntimeError("Pipeline is not running")

            if not self.selector_elem:
                # If only 1 camera without input-selector
                self.current_slot = slot_index
                return {"slot": slot_index, "uninterrupted": True, "latencyMs": 0.0}

            t_start = time.perf_counter()
            pad_name = f"sink_{slot_index}".encode('ascii')
            target_pad = self.bindings.libgst.gst_element_get_static_pad(self.selector_elem, pad_name)
            if not target_pad:
                raise ValueError(f"Input selector pad not found: {pad_name.decode('ascii')}")

            # Switch active-pad dynamically in-process
            self.bindings.libgobj.g_object_set(self.selector_elem, b"active-pad", target_pad, None)
            self.bindings.libgst.gst_object_unref(target_pad)

            t_end = time.perf_counter()
            latency_ms = (t_end - t_start) * 1000.0

            self.current_slot = slot_index
            self.current_pad_name = f"sink_{slot_index}"
            self.switch_count += 1
            self.last_switch_latency_ms = latency_ms

            event_data = {
                "slot": slot_index,
                "pad": self.current_pad_name,
                "latencyMs": round(latency_ms, 3),
                "timestamp": time.time(),
                "switchCount": self.switch_count
            }
            self.emit_event("camera_switched", event_data)

            return {
                "success": True,
                "slot": slot_index,
                "pad": self.current_pad_name,
                "latencyMs": round(latency_ms, 3),
                "uninterrupted": True
            }

    def get_telemetry(self):
        with self.lock:
            if not self.pipeline:
                return {"status": "STOPPED", "running": False, "uptimeSeconds": 0, "lastError": self.last_error}

            pos_val = ctypes.c_int64(0)
            has_pos = self.bindings.libgst.gst_element_query_position(
                self.pipeline,
                GST_FORMAT_TIME,
                ctypes.byref(pos_val)
            )
            position_sec = (pos_val.value / 1e9) if (has_pos and pos_val.value >= 0) else 0.0
            uptime = (time.time() - self.started_at) if (self.started_at and self.running) else 0.0

            fb_stats = self._read_element_stats("fb_sink")
            yt_stats = self._read_element_stats("yt_sink")
            probe_stats = self._read_element_stats("program_probe")

            fb_bytes = fb_stats.get("out-bytes-total", 0) if fb_stats else 0
            yt_bytes = yt_stats.get("out-bytes-total", 0) if yt_stats else 0
            total_bytes = fb_bytes + yt_bytes

            now = time.time()
            bitrate_kbps = 0
            if self._last_telemetry_ts and now > self._last_telemetry_ts and total_bytes >= self._last_total_bytes:
                dt = now - self._last_telemetry_ts
                bitrate_kbps = round(((total_bytes - self._last_total_bytes) * 8.0) / (dt * 1000.0))
            elif uptime > 0 and total_bytes > 0:
                bitrate_kbps = round((total_bytes * 8.0) / (uptime * 1000.0))

            self._last_telemetry_ts = now
            self._last_total_bytes = total_bytes

            return {
                "status": "PLAYING" if self.running else ("ERROR" if self.last_error else "READY"),
                "running": self.running,
                "lastError": self.last_error,
                "activeSlot": self.current_slot,
                "activePad": self.current_pad_name,
                "uptimeSeconds": round(uptime, 1),
                "streamPositionSeconds": round(position_sec, 1),
                "switchCount": self.switch_count,
                "lastSwitchLatencyMs": round(self.last_switch_latency_ms, 3),
                "fbBytesSent": fb_bytes,
                "ytBytesSent": yt_bytes,
                "totalBytesSent": total_bytes,
                "programBytesProcessed": probe_stats.get("num-bytes", 0) if probe_stats else 0,
                "bitrateKbps": bitrate_kbps,
                "facebookConnected": bool(self.running and fb_stats is not None and fb_bytes > 0),
                "youtubeConnected": bool(self.running and yt_stats is not None and yt_bytes > 0)
            }

    def stop_pipeline(self):
        # Signal and join bus monitor thread outside lock so no deadlock/use-after-free occurs
        self.stop_bus_thread.set()
        if self.bus_thread and self.bus_thread.is_alive() and threading.current_thread() != self.bus_thread:
            self.bus_thread.join(timeout=0.8)
        self.bus_thread = None

        with self.lock:
            if not self.pipeline:
                return {"stopped": True}

            self.running = False

            # Set pipeline state to NULL
            try:
                self.bindings.libgst.gst_element_set_state(self.pipeline, GST_STATE_NULL)
            except Exception:
                pass

            if self.selector_elem:
                try:
                    self.bindings.libgst.gst_object_unref(self.selector_elem)
                except Exception:
                    pass
                self.selector_elem = None

            if self.bus:
                try:
                    self.bindings.libgst.gst_object_unref(self.bus)
                except Exception:
                    pass
                self.bus = None

            try:
                self.bindings.libgst.gst_object_unref(self.pipeline)
            except Exception:
                pass
            self.pipeline = None
            self.started_at = None

            return {"stopped": True}

    def _bus_monitor_loop(self):
        """Polls pipeline bus for events, errors, warnings, and state transitions."""
        if not self.bus:
            return

        while not self.stop_bus_thread.is_set():
            bus = self.bus
            if not bus:
                break
            # Wait up to 100ms for a message
            msg = self.bindings.libgst.gst_bus_timed_pop_filtered(
                bus,
                100 * 1000000,  # 100 ms in nanoseconds
                GST_MESSAGE_ERROR | GST_MESSAGE_WARNING | GST_MESSAGE_EOS | GST_MESSAGE_STATE_CHANGED
            )
            if not msg:
                continue

            msg_type = self._get_message_type(msg)

            if msg_type == GST_MESSAGE_ERROR:
                err_title, combined = self._parse_bus_error_or_warning(msg, is_warning=False)
                self.running = False
                self.last_error = combined
                self.emit_event("error", {
                    "fatal": True,
                    "message": err_title,
                    "debug": combined
                })

            elif msg_type == GST_MESSAGE_WARNING:
                _, warn_msg = self._parse_bus_error_or_warning(msg, is_warning=True)
                self.emit_event("warning", {"message": warn_msg})

            elif msg_type == GST_MESSAGE_EOS:
                self.running = False
                self.emit_event("eos", {"fatal": True, "message": "End of Stream reached"})

            elif msg_type == GST_MESSAGE_STATE_CHANGED:
                old_s = ctypes.c_int()
                new_s = ctypes.c_int()
                pend_s = ctypes.c_int()
                self.bindings.libgst.gst_message_parse_state_changed(
                    msg, ctypes.byref(old_s), ctypes.byref(new_s), ctypes.byref(pend_s)
                )

            self.bindings.libgst.gst_message_unref(msg)


def run_rpc_server():
    """Main JSON-RPC command processing loop reading commands from stdin."""
    engine = None

    def send_resp(req_id, result=None, error=None):
        payload = {"id": req_id, "result": result, "error": error}
        try:
            sys.stdout.write(json.dumps(payload) + "\n")
            sys.stdout.flush()
        except Exception:
            pass

    def handle_signal(sig, frame):
        nonlocal engine
        if engine:
            engine.stop_pipeline()
        sys.exit(0)

    signal.signal(signal.SIGINT, handle_signal)
    signal.signal(signal.SIGTERM, handle_signal)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue

        try:
            req = json.loads(line)
        except json.JSONDecodeError as e:
            send_resp(None, error=f"Invalid JSON: {str(e)}")
            continue

        req_id = req.get("id")
        method = req.get("method")
        params = req.get("params") or {}

        try:
            if method == "ping":
                send_resp(req_id, result="pong")

            elif method == "init":
                bin_dir = params.get("binDir")
                pipeline_desc = params.get("pipeline")
                if not pipeline_desc:
                    raise ValueError("Missing 'pipeline' parameter")

                if engine is None:
                    engine = GStreamerEngine(bin_dir)

                res = engine.init_pipeline(pipeline_desc)
                send_resp(req_id, result=res)

            elif method == "start":
                if not engine:
                    raise RuntimeError("Engine not initialized")
                verify_ms = int(params.get("verifyMs", 3500))
                res = engine.start_pipeline(verify_ms=verify_ms)
                send_resp(req_id, result=res)

            elif method == "switch_camera":
                if not engine:
                    raise RuntimeError("Engine not initialized")
                slot = int(params.get("slot", 0))
                res = engine.switch_camera(slot)
                send_resp(req_id, result=res)

            elif method == "get_telemetry":
                if not engine:
                    res = {"status": "UNINITIALIZED", "uptimeSeconds": 0}
                else:
                    res = engine.get_telemetry()
                send_resp(req_id, result=res)

            elif method == "stop":
                if engine:
                    res = engine.stop_pipeline()
                else:
                    res = {"stopped": True}
                send_resp(req_id, result=res)

            else:
                send_resp(req_id, error=f"Unknown method: {method}")

        except Exception as ex:
            send_resp(req_id, error=str(ex))

    # If stdin closes, gracefully cleanup
    if engine:
        engine.stop_pipeline()


class _GList(ctypes.Structure):
    pass


_GList._fields_ = [
    ("data", ctypes.c_void_p),
    ("next", ctypes.POINTER(_GList)),
    ("prev", ctypes.POINTER(_GList)),
]


def list_wasapi_audio_devices(bin_dir=None):
    """Enumerates Windows WASAPI capture devices using GstDeviceMonitor."""
    bindings = GstCtypesBindings(bin_dir)
    bindings.libgst.gst_init(None, None)

    def get_prop_str(props_ptr, field_name):
        if not props_ptr:
            return None
        val = bindings.libgst.gst_structure_get_string(props_ptr, field_name)
        return val.decode('utf-8', errors='replace') if val else None

    def get_prop_bool(props_ptr, field_name, default=False):
        if not props_ptr:
            return default
        out = ctypes.c_int(0)
        ok = bindings.libgst.gst_structure_get_boolean(props_ptr, field_name, ctypes.byref(out))
        return bool(out.value) if ok else default

    mon = bindings.libgst.gst_device_monitor_new()
    if not mon:
        return []

    raw_entries = []
    default_actual_id = None
    default_actual_name = None
    glist_head = None

    try:
        bindings.libgst.gst_device_monitor_add_filter(mon, b"Audio/Source", None)
        bindings.libgst.gst_device_monitor_start(mon)
        glist_head = bindings.libgst.gst_device_monitor_get_devices(mon)
        cur = glist_head
        while cur:
            node = _GList.from_address(cur)
            dev_ptr = node.data
            if dev_ptr:
                disp_ptr = bindings.libgst.gst_device_get_display_name(dev_ptr)
                display_name = ""
                if disp_ptr:
                    display_name = ctypes.string_at(disp_ptr).decode('utf-8', errors='replace')
                    bindings.libglib.g_free(disp_ptr)

                props_ptr = bindings.libgst.gst_device_get_properties(dev_ptr)
                device_id = get_prop_str(props_ptr, b"device.id")
                api = get_prop_str(props_ptr, b"device.api") or "wasapi"
                desc = get_prop_str(props_ptr, b"wasapi2.device.description") or display_name
                actual_id = get_prop_str(props_ptr, b"device.actual-id")
                actual_name = get_prop_str(props_ptr, b"device.actual-name")
                is_default = get_prop_bool(props_ptr, b"device.default", False)
                is_loopback = get_prop_bool(props_ptr, b"wasapi2.device.loopback", False)

                if props_ptr:
                    bindings.libgst.gst_structure_free(props_ptr)
                bindings.libgst.gst_object_unref(dev_ptr)

                if is_default and not is_loopback:
                    default_actual_id = actual_id or device_id
                    default_actual_name = actual_name or desc

                raw_entries.append({
                    "name": desc or display_name,
                    "label": desc or display_name,
                    "wasapiId": device_id,
                    "actualId": actual_id,
                    "actualName": actual_name,
                    "api": api,
                    "isDefault": is_default,
                    "isLoopback": is_loopback,
                })

            cur = ctypes.addressof(node.next.contents) if node.next else 0
    finally:
        if glist_head:
            bindings.libglib.g_list_free(glist_head)
        bindings.libgst.gst_device_monitor_stop(mon)
        bindings.libgst.gst_object_unref(mon)

    # Prefer physical non-loopback capture endpoints over virtual placeholder & speaker loopbacks
    physical_mics = [
        d for d in raw_entries
        if not d["isLoopback"]
        and d["wasapiId"]
        and d["name"].lower() != "default audio capture device"
    ]
    if physical_mics:
        results = []
        seen_ids = set()
        for d in physical_mics:
            if d["wasapiId"] in seen_ids:
                continue
            seen_ids.add(d["wasapiId"])
            matched_default = bool(
                d["isDefault"]
                or (default_actual_id and d["wasapiId"].lower() == default_actual_id.lower())
                or (default_actual_name and d["name"].lower() == default_actual_name.lower())
            )
            results.append({
                "name": d["name"],
                "label": d["label"],
                "wasapiId": d["wasapiId"],
                "api": d["api"],
                "isDefault": matched_default,
                "isLoopback": False,
            })
        if not any(r["isDefault"] for r in results):
            results[0]["isDefault"] = True
        return results

    return [
        {
            "name": d["name"],
            "label": d["label"],
            "wasapiId": d["wasapiId"],
            "api": d["api"],
            "isDefault": d["isDefault"],
            "isLoopback": d["isLoopback"],
        }
        for d in raw_entries
        if not d["isLoopback"] and d["wasapiId"]
    ]


if __name__ == "__main__":
    if "--list-audio-devices" in sys.argv:
        try:
            devices = list_wasapi_audio_devices(os.environ.get("GSTREAMER_BIN"))
            sys.stdout.write(json.dumps({"success": True, "devices": devices}) + "\n")
            sys.stdout.flush()
            sys.exit(0)
        except Exception as exc:
            sys.stdout.write(json.dumps({"success": False, "error": str(exc), "devices": []}) + "\n")
            sys.stdout.flush()
            sys.exit(1)
    run_rpc_server()
