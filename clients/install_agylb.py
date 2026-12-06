#!/usr/bin/env python3
"""Install a JSON bundle read on stdin; never print its station key."""

import contextlib
import hashlib
import io
import json
import os
import shlex
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

POSIX_YOLO_SHIM = (
    '#!/bin/sh\n'
    'AGYLB_SKIP_PERMISSIONS=1 exec "$(dirname "$0")/agylb" "$@"\n'
)
POSIX_PATH_MARKER = '# agylb-path'
POSIX_PATH_LINE = (
    'case ":$PATH:" in *":$HOME/.local/bin:"*) ;; '
    '*) export PATH="$HOME/.local/bin:$PATH" ;; esac  # agylb-path'
)


def install_file(path, content, mode):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if path.exists():
        if path.is_symlink():
            raise RuntimeError('Refusing to replace symlink')
        previous = path.read_bytes()
        if previous == content:
            if os.name != 'nt':
                path.chmod(mode)
            return
        backup = path.with_name(path.name + '.bak-' + hashlib.sha256(previous).hexdigest()[:12])
        if not backup.exists():
            fd = os.open(backup, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, 'wb') as stream:
                stream.write(previous)
    fd, temporary = tempfile.mkstemp(prefix='.' + path.name, dir=str(path.parent))
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(content)
            if hasattr(os, 'fchmod'):
                os.fchmod(stream.fileno(), mode)
        try:
            os.replace(temporary, path)
        except PermissionError:
            if os.name != 'nt' or not path.exists():
                raise
            # Windows blocks overwriting a running .exe in place, but allows renaming it aside.
            old_path = path.with_name(path.name + '.old')
            with contextlib.suppress(OSError):
                if old_path.exists():
                    old_path.unlink()
            os.replace(path, old_path)
            os.replace(temporary, path)
            with contextlib.suppress(OSError):
                old_path.unlink()
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def windows_oem_encoding():
    if os.name == 'nt':
        with contextlib.suppress(OSError, AttributeError):
            import ctypes
            cp = ctypes.windll.kernel32.GetOEMCP()
            if cp:
                return f'cp{cp}'
        return 'mbcs'
    return 'utf-8'


def windows_shims(python_executable, encoding=None):
    exe = python_executable or 'python'
    if any(ch in exe for ch in '"\r\n'):
        exe = 'python'
    escaped_exe = exe.replace('%', '%%')
    enc = encoding or windows_oem_encoding()
    agylb_cmd = (
        '@echo off\r\n'
        'setlocal\r\n'
        f'"{escaped_exe}" "%~dp0agylb.py" %*\r\n'
        'exit /b %ERRORLEVEL%\r\n'
    )
    yolo_cmd = (
        '@echo off\r\n'
        'setlocal\r\n'
        'set "AGYLB_SKIP_PERMISSIONS=1"\r\n'
        f'"{escaped_exe}" "%~dp0agylb.py" %*\r\n'
        'exit /b %ERRORLEVEL%\r\n'
    )
    return agylb_cmd.encode(enc), yolo_cmd.encode(enc)


def posix_t3_shim(home, agylb_bin):
    return (
        '#!/bin/sh\n'
        f'AGYLB_T3_SHIM=1 AGYLB_REAL_HOME={shlex.quote(str(home))} '
        f'exec {shlex.quote(str(agylb_bin))} "$@"\n'
    ).encode('utf-8')


def windows_t3_shim(python_executable, home, agylb_py, encoding=None):
    exe = python_executable or 'python'
    if any(ch in exe for ch in '"\r\n'):
        exe = 'python'
    home_str = str(home)
    py_str = str(agylb_py)
    if any(ch in home_str for ch in '"\r\n') or any(ch in py_str for ch in '"\r\n'):
        raise RuntimeError('Unsafe characters in installation path')
    escaped_exe = exe.replace('%', '%%')
    escaped_home = home_str.replace('%', '%%')
    escaped_py = py_str.replace('%', '%%')
    enc = encoding or windows_oem_encoding()
    cmd = (
        '@echo off\r\n'
        'setlocal\r\n'
        'set "AGYLB_T3_SHIM=1"\r\n'
        f'set "AGYLB_REAL_HOME={escaped_home}"\r\n'
        f'"{escaped_exe}" "{escaped_py}" %*\r\n'
        'exit /b %ERRORLEVEL%\r\n'
    )
    try:
        return cmd.encode(enc)
    except UnicodeEncodeError:
        utf8_cmd = (
            '@echo off\r\n'
            'setlocal\r\n'
            'chcp 65001 >nul\r\n'
            'set "AGYLB_T3_SHIM=1"\r\n'
            f'set "AGYLB_REAL_HOME={escaped_home}"\r\n'
            f'"{escaped_exe}" "{escaped_py}" %*\r\n'
            'exit /b %ERRORLEVEL%\r\n'
        )
        return utf8_cmd.encode('utf-8')


def _enquote_shebang_executable(executable):
    if ' ' in executable and not (executable.startswith('"') and executable.endswith('"')):
        return f'"{executable}"'
    return executable


def build_windows_t3_exe_distlib(python_executable, home, agylb_py, launcher_bytes=None):
    """Build a native Windows .exe shim using PyPA's distlib console launcher.

    T3 Code spawns Antigravity with `shell: false`, which rejects `.cmd` scripts on Windows.
    Appending `#!<python>` + a tiny zipapp `__main__.py` to distlib's `t64.exe`/`t32.exe`
    produces a real PE executable with zero external downloads and exact argv passthrough.
    """
    exe = python_executable or sys.executable or 'python'
    home_str = str(home)
    py_str = str(agylb_py)
    if any(ch in val for val in (exe, home_str, py_str) for ch in ('\r', '\n', '\0')):
        raise RuntimeError('Unsafe characters in installation path')
    launcher = launcher_bytes
    if launcher is None:
        script_maker_cls = None
        for mod_name in ('pip._vendor.distlib.scripts', 'distlib.scripts'):
            try:
                mod = __import__(mod_name, fromlist=['ScriptMaker'])
                script_maker_cls = getattr(mod, 'ScriptMaker', None)
                if script_maker_cls is not None:
                    break
            except Exception:
                continue
        if script_maker_cls is None:
            return None
        try:
            maker = script_maker_cls(None, None)
            launcher = maker._get_launcher('t')
        except Exception:
            return None
    if not isinstance(launcher, (bytes, bytearray)) or not bytes(launcher).startswith(b'MZ'):
        return None
    shebang = f'#!{_enquote_shebang_executable(exe)}\n'.encode('utf-8')
    main_py = (
        'import os, runpy, sys\n'
        "os.environ['AGYLB_T3_SHIM'] = '1'\n"
        f"os.environ['AGYLB_REAL_HOME'] = {home_str!r}\n"
        f'sys.argv[0] = {py_str!r}\n'
        f"runpy.run_path({py_str!r}, run_name='__main__')\n"
    ).encode('utf-8')
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', compression=zipfile.ZIP_STORED) as zf:
        info = zipfile.ZipInfo(filename='__main__.py', date_time=(2026, 1, 1, 0, 0, 0))
        zf.writestr(info, main_py)
    return bytes(launcher) + shebang + buf.getvalue()


def _cs_string_literal(value):
    if any(ch in value for ch in ('\r', '\n', '\0')):
        raise RuntimeError('Unsafe characters in installation path')
    return '"' + value.replace('\\', '\\\\').replace('"', '\\"') + '"'


def build_windows_t3_exe_csc(python_executable, home, agylb_py):
    """Fallback native Windows .exe builder via built-in .NET Framework csc.exe."""
    if os.name != 'nt':
        return None
    windir = Path(os.environ.get('WINDIR') or os.environ.get('SystemRoot') or r'C:\Windows')
    csc = None
    for sub in ('Microsoft.NET/Framework64/v4.0.30319/csc.exe', 'Microsoft.NET/Framework/v4.0.30319/csc.exe'):
        candidate = windir / sub
        if candidate.is_file():
            csc = candidate
            break
    if csc is None:
        return None
    exe = python_executable or sys.executable or 'python'
    cs_source = (
        'using System;\n'
        'using System.Diagnostics;\n'
        'using System.Text;\n'
        'internal static class AgylbT3Shim {\n'
        '    private static string Quote(string arg) {\n'
        '        if (arg.Length == 0) return "\\"\\"";\n'
        '        bool need = false;\n'
        '        foreach (char c in arg) { if (c == \' \' || c == \'\\t\' || c == \'\\"\') { need = true; break; } }\n'
        '        if (!need) return arg;\n'
        '        var sb = new StringBuilder();\n'
        '        sb.Append(\'\\"\');\n'
        '        int bs = 0;\n'
        '        foreach (char c in arg) {\n'
        '            if (c == \'\\\\\') { bs++; continue; }\n'
        '            if (c == \'\\"\') { sb.Append(\'\\\\\', bs * 2 + 1); sb.Append(\'\\"\'); bs = 0; continue; }\n'
        '            if (bs > 0) { sb.Append(\'\\\\\', bs); bs = 0; }\n'
        '            sb.Append(c);\n'
        '        }\n'
        '        if (bs > 0) sb.Append(\'\\\\\', bs * 2);\n'
        '        sb.Append(\'\\"\');\n'
        '        return sb.ToString();\n'
        '    }\n'
        '    public static int Main(string[] args) {\n'
        '        Console.CancelKeyPress += delegate(object s, ConsoleCancelEventArgs e) { e.Cancel = true; };\n'
        '        var sb = new StringBuilder();\n'
        f'        sb.Append(Quote({_cs_string_literal(str(agylb_py))}));\n'
        '        foreach (string a in args) { sb.Append(\' \'); sb.Append(Quote(a)); }\n'
        '        var psi = new ProcessStartInfo();\n'
        f'        psi.FileName = {_cs_string_literal(exe)};\n'
        '        psi.Arguments = sb.ToString();\n'
        '        psi.UseShellExecute = false;\n'
        '        psi.EnvironmentVariables["AGYLB_T3_SHIM"] = "1";\n'
        f'        psi.EnvironmentVariables["AGYLB_REAL_HOME"] = {_cs_string_literal(str(home))};\n'
        '        using (var p = Process.Start(psi)) {\n'
        '            p.WaitForExit();\n'
        '            return p.ExitCode;\n'
        '        }\n'
        '    }\n'
        '}\n'
    )
    with tempfile.TemporaryDirectory(prefix='agylb-csc-') as tmpdir:
        cs_path = Path(tmpdir) / 'shim.cs'
        exe_path = Path(tmpdir) / 'agy.exe'
        cs_path.write_text(cs_source, encoding='utf-8')
        try:
            res = subprocess.run(
                [str(csc), '/nologo', '/target:exe', '/optimize+', f'/out:{exe_path}', str(cs_path)],
                capture_output=True,
                timeout=30,
                check=False,
            )
            if res.returncode == 0 and exe_path.is_file():
                data = exe_path.read_bytes()
                if data.startswith(b'MZ'):
                    return data
        except (OSError, subprocess.SubprocessError):
            return None
    return None


def build_windows_t3_exe(python_executable, home, agylb_py):
    return (
        build_windows_t3_exe_distlib(python_executable, home, agylb_py)
        or build_windows_t3_exe_csc(python_executable, home, agylb_py)
    )


def migrate_windows_t3_settings(home, old_shim_path, new_shim_path):
    """Upgrade legacy Windows T3 settings binaryPath from t3\\agy.cmd to native t3\\agy.exe."""
    raw_t3 = (os.environ.get('T3CODE_HOME') or '').strip()
    t3_home = Path(raw_t3).expanduser() if raw_t3 else (home / '.t3')
    settings_path = t3_home / 'userdata/settings.json'
    if not settings_path.is_file() or settings_path.is_symlink():
        return False
    try:
        data = json.loads(settings_path.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return False
    if not isinstance(data, dict):
        return False
    instances = data.get('providerInstances')
    if not isinstance(instances, dict):
        return False
    old_norm = os.path.normcase(os.path.normpath(str(old_shim_path)))
    changed = False
    for inst in instances.values():
        if not isinstance(inst, dict):
            continue
        cfg = inst.get('config')
        if not isinstance(cfg, dict):
            continue
        cur = cfg.get('binaryPath')
        if isinstance(cur, str) and os.path.normcase(os.path.normpath(cur)) == old_norm:
            cfg['binaryPath'] = str(new_shim_path)
            changed = True
    if changed:
        install_file(settings_path, (json.dumps(data, indent=2) + '\n').encode('utf-8'), 0o600)
    return changed


def ensure_posix_path(home):
    updated = []
    for rc_name in ('.bashrc', '.zshrc', '.profile'):
        rc = home / rc_name
        if not rc.is_file() or rc.is_symlink():
            continue
        try:
            content = rc.read_text(encoding='utf-8')
        except OSError:
            continue
        if POSIX_PATH_MARKER in content or '.local/bin' in content:
            continue
        try:
            sep = '' if (not content or content.endswith('\n')) else '\n'
            with rc.open('a', encoding='utf-8') as stream:
                stream.write(sep + POSIX_PATH_LINE + '\n')
            updated.append(rc_name)
        except OSError:
            continue
    return updated


def ensure_windows_user_path(bin_dir):
    if os.name != 'nt':
        return False
    try:
        import winreg
        target = str(bin_dir)
        norm_target = os.path.normcase(os.path.normpath(target))
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, 'Environment', 0, winreg.KEY_READ | winreg.KEY_WRITE) as key:
            try:
                current, reg_type = winreg.QueryValueEx(key, 'Path')
            except FileNotFoundError:
                current, reg_type = '', winreg.REG_EXPAND_SZ
            entries = [p for p in str(current).split(';') if p]
            if any(os.path.normcase(os.path.normpath(p)) == norm_target for p in entries):
                return False
            updated = ';'.join([*entries, target]) if entries else target
            winreg.SetValueEx(key, 'Path', 0, reg_type if reg_type in (winreg.REG_SZ, winreg.REG_EXPAND_SZ) else winreg.REG_EXPAND_SZ, updated)
        with contextlib.suppress(OSError, AttributeError):
            import ctypes
            # Notify Explorer and new shells about the updated HKCU Environment.
            ctypes.windll.user32.SendMessageTimeoutW(0xFFFF, 0x001A, 0, 'Environment', 0x0002, 5000, ctypes.byref(ctypes.c_ulong()))
        return True
    except OSError:
        return False


def main():
    payload = json.load(sys.stdin)
    source = payload['source']
    compile(source, 'agylb', 'exec')
    settings = payload['settings']
    if not isinstance(settings.get('url'), str) or not isinstance(settings.get('key'), str) or not settings['key']:
        raise RuntimeError('Invalid station configuration')
    home = Path.home()
    config_dir = home / '.config/agylb'
    config_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    if os.name != 'nt':
        config_dir.chmod(0o700)
    bin_dir = home / '.local/bin'
    raw_agylb_home = (os.environ.get('AGYLB_HOME') or '').strip()
    t3_dir = (Path(raw_agylb_home).expanduser() if raw_agylb_home else (home / '.local/share/agylb')) / 't3'
    source_bytes = source.encode('utf-8')
    if os.name == 'nt':
        agylb_cmd, yolo_cmd = windows_shims(sys.executable)
        install_file(bin_dir / 'agylb.py', source_bytes, 0o700)
        install_file(bin_dir / 'agylb.cmd', agylb_cmd, 0o700)
        install_file(bin_dir / 'agylb-yolo.cmd', yolo_cmd, 0o700)
        t3_exe_bytes = build_windows_t3_exe(sys.executable, home, bin_dir / 'agylb.py')
        if t3_exe_bytes:
            t3_exe = t3_dir / 'agy.exe'
            t3_cmd_old = t3_dir / 'agy.cmd'
            install_file(t3_exe, t3_exe_bytes, 0o700)
            migrate_windows_t3_settings(home, t3_cmd_old, t3_exe)
            with contextlib.suppress(OSError):
                if t3_cmd_old.is_file() and not t3_cmd_old.is_symlink():
                    t3_cmd_old.unlink()
        else:
            t3_cmd = windows_t3_shim(sys.executable, home, bin_dir / 'agylb.py')
            install_file(t3_dir / 'agy.cmd', t3_cmd, 0o700)
        ensure_windows_user_path(bin_dir)
    else:
        install_file(bin_dir / 'agylb', source_bytes, 0o700)
        install_file(bin_dir / 'agylb-yolo', POSIX_YOLO_SHIM.encode('utf-8'), 0o700)
        install_file(t3_dir / 'agy', posix_t3_shim(home, bin_dir / 'agylb'), 0o700)
        ensure_posix_path(home)
    install_file(config_dir / 'config.json', json.dumps(settings).encode('utf-8'), 0o600)
    print('Installed agylb and agylb-yolo; source sha256=' + hashlib.sha256(source_bytes).hexdigest())


if __name__ == '__main__':
    main()
