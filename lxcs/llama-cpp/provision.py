"""Install pinned llama.cpp and its model router, then start llama-server."""

import base64
import hashlib
import io
import json
import math
import os
import pwd
import re
import shutil
import struct
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
import wave
from pathlib import Path

LLAMA_BUILD = "b13509"
LLAMA_SHA256 = "e80180d43a56a8738a19e8dbf65b8c756c598636fa4f8506db2372d3f8c75976"
LLAMA_URL = (
    "https://github.com/ggml-org/llama.cpp/releases/download/"
    f"{LLAMA_BUILD}/llama-{LLAMA_BUILD}-bin-ubuntu-vulkan-x64.tar.gz"
)

MODELS = {
    "Julia-1-Q8_0.gguf": (
        "https://huggingface.co/ggml-org/Julia-1-GGUF/resolve/main/Julia-1-Q8_0.gguf",
        "ff6cbbe856f1810a8b171528ea908d3b43b5742e73f0698689467559078f347d",
    ),
    "d1-omni-600M-Q8_0.gguf": (
        "https://huggingface.co/LiquidAI/d1-omni-600M-GGUF/resolve/main/d1-omni-600M-Q8_0.gguf",
        "cd94463f4cac9c700ec6750df8df005bb6846de410e159d1f5e985e1171693d3",
    ),
    "mmproj-d1-omni-600M-Q8_0.gguf": (
        "https://huggingface.co/LiquidAI/d1-omni-600M-GGUF/resolve/main/mmproj-d1-omni-600M-Q8_0.gguf",
        "df887978550cdbb45f0f57d7b436a0f844689f9f561395a144ced500606c3a89",
    ),
    "Qwen3-TTS-12Hz-0.6B-CustomVoice-Q4_K_M.gguf": (
        "https://huggingface.co/super-libre/Qwen3-TTS-12Hz-0.6B-CustomVoice-GGUF/resolve/main/Qwen3-TTS-12Hz-0.6B-CustomVoice-Q4_K_M.gguf",
        "3e613240639925654d4d1463aff4935d1b5f48c3501d4e8d1deca7b047e264b9",
    ),
    "mmproj-Qwen3-TTS-12Hz-0.6B-CustomVoice-bf16.gguf": (
        "https://huggingface.co/super-libre/Qwen3-TTS-12Hz-0.6B-CustomVoice-GGUF/resolve/main/mmproj-Qwen3-TTS-12Hz-0.6B-CustomVoice-bf16.gguf",
        "ca81d42b9781a7138fb2ab0170725c29bf5ebbe09c9eb052a8be26e2efe51f77",
    ),
}
ROUTER_MODELS = (
    "julia-1",
    "d1-omni-600m",
    "qwen3-tts-0.6b",
)

PORT = 8080
SERVICE = "llama-cpp.service"
PRESET_PATH = "/etc/llama-cpp/models.ini"
LOADER_PATH = "/usr/local/lib/llama-cpp/load-models.py"

GW_URL = "https://ai.raygen.dev/gw.mjs"
GW_BIN = "/usr/local/bin/gw"
GW_HOME = "/var/lib/gw-agent"
GW_SERVICE = "gw-agent.service"

# Streaming speech-to-text, a separate CPU service on port 8090 (stt_server.py).
# Kroko EN (a 2025 streaming zipformer, CC-BY-SA) instead of Nemotron Speech
# Streaming 0.6B: on this LXC's 2 Athlon cores Nemotron ran at RTF 1.0 (560 ms
# chunks) and 0.66 (1120 ms), and 1.46 while d1-omni was busy; Kroko runs at
# 0.12, 0.25 under the same load, with casing and punctuation.
STT_MODEL_ID = "kroko-asr-en-streaming"
STT_MODEL = "sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06"
STT_MODEL_SHA256 = "c8676e5ff9ac2a85296e53ee0fd4d5fb1db6770e7a7647166eeafe349ade6834"
STT_MODEL_URL = (
    "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
    f"{STT_MODEL}.tar.bz2"
)
STT_REQUIREMENTS = "sherpa-onnx==2.0.4\nnumpy==2.5.5\naiohttp==3.14.5\n"
STT_HOME = Path("/var/lib/stt")
STT_APP = Path("/opt/stt")
STT_PORT = 8090
STT_SERVICE = "stt.service"


def models_preset():
    # All three models must stay resident in the RX 550's 4 GiB at once (about
    # 3 GiB of buffers). The TTS vocoder needs a smaller context and ubatch to
    # fit (1024 still holds 26 s of speech). d1-omni keeps b/ub 4096: it reads
    # each question in one batch. Every model keeps its quant and all layers on
    # the GPU. Speech recognition runs on the CPU in stt.service instead.
    #
    # Only TTS loads at startup. Its vocoder reserves a 1.5 GiB worst-case
    # estimate while loading; if the other models already fill VRAM, amdgpu
    # places its 908 MiB compute buffer in system memory and never moves it
    # back. The unit's ExecStartPost loads the others once TTS is in.
    return """version = 1

[*]
ngl = 99
t = 2

[julia-1]
model = /var/lib/llama-cpp/models/Julia-1-Q8_0.gguf
c = 2048
flash-attn = on
load-on-startup = false

[d1-omni-600m]
model = /var/lib/llama-cpp/models/d1-omni-600M-Q8_0.gguf
mmproj = /var/lib/llama-cpp/models/mmproj-d1-omni-600M-Q8_0.gguf
c = 4096
b = 4096
ub = 4096
flash-attn = on
load-on-startup = false

[qwen3-tts-0.6b]
model = /var/lib/llama-cpp/models/Qwen3-TTS-12Hz-0.6B-CustomVoice-Q4_K_M.gguf
mmproj = /var/lib/llama-cpp/models/mmproj-Qwen3-TTS-12Hz-0.6B-CustomVoice-bf16.gguf
c = 1024
ub = 64
flash-attn = on
tts-lang = en
load-on-startup = true
"""


def run(*args, **kwargs):
    subprocess.run(args, check=True, stdin=subprocess.DEVNULL, **kwargs)


def sha256(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def download(url, destination, expected_sha256):
    destination = Path(destination)
    destination.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=destination.parent,
            prefix=destination.name + ".",
            suffix=".tmp",
            delete=False,
        ) as staged:
            temporary = Path(staged.name)
            digest = hashlib.sha256()
            request = urllib.request.Request(
                url, headers={"User-Agent": "pulumi-homelab/llama-cpp"}
            )
            with urllib.request.urlopen(request, timeout=120) as response:
                while chunk := response.read(1024 * 1024):
                    digest.update(chunk)
                    staged.write(chunk)
            if digest.hexdigest() != expected_sha256:
                raise ValueError(f"SHA-256 mismatch for {url}")
        os.replace(temporary, destination)
    except BaseException:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
        raise


def write(path, content, mode=0o644):
    """Write a file atomically; return False when it already matched."""
    path = Path(path)
    if (
        path.is_file()
        and path.read_text() == content
        and path.stat().st_mode & 0o7777 == mode
    ):
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        dir=path.parent, prefix=path.name + ".", delete=False
    ) as staged:
        staged.write(content.encode())
        os.fchmod(staged.fileno(), mode)
        temporary = Path(staged.name)
    os.replace(temporary, path)
    return True


def install_llama():
    """Install the pinned build; return True when `current` changed."""
    root = Path("/opt/llama.cpp")
    releases = root / "releases"
    release = releases / LLAMA_BUILD
    root.mkdir(parents=True, exist_ok=True)
    root.chmod(0o755)
    releases.mkdir(parents=True, exist_ok=True)
    releases.chmod(0o755)
    marker = release / ".sha256"
    installed = False
    if not (
        marker.is_file()
        and marker.read_text().strip() == LLAMA_SHA256
        and (release / "llama-server").is_file()
    ):
        with tempfile.TemporaryDirectory(prefix="llama-install-") as folder:
            archive = Path(folder) / "llama.tar.gz"
            download(LLAMA_URL, archive, LLAMA_SHA256)
            with tarfile.open(archive) as package:
                for member in package.getmembers():
                    name = Path(member.name)
                    if name.is_absolute() or ".." in name.parts:
                        raise ValueError(f"Unsafe archive member: {member.name}")
                    if member.issym() or member.islnk():
                        target = Path(member.linkname)
                        if target.is_absolute() or ".." in target.parts:
                            raise ValueError(f"Unsafe archive link: {member.linkname}")
                package.extractall(folder, filter="tar")
            extracted = [entry for entry in Path(folder).iterdir() if entry.is_dir()]
            if len(extracted) != 1:
                raise ValueError("Unexpected llama.cpp archive layout")
            candidate = releases / f".{LLAMA_BUILD}.new"
            if candidate.exists():
                shutil.rmtree(candidate)
            shutil.move(str(extracted[0]), candidate)
            candidate.chmod(0o755)
            for path in candidate.rglob("*"):
                if path.is_symlink():
                    continue
                if path.is_dir():
                    path.chmod(0o755)
                else:
                    path.chmod(0o755 if path.stat().st_mode & 0o111 else 0o644)
            write(candidate / ".sha256", LLAMA_SHA256 + "\n")
            if release.exists():
                shutil.rmtree(release)
            os.rename(candidate, release)
            installed = True
    current = root / "current"
    if current.is_symlink() and os.readlink(current) == str(release):
        return installed
    replacement = root / "current.new"
    replacement.unlink(missing_ok=True)
    replacement.symlink_to(release)
    os.replace(replacement, current)
    return True


def install_model():
    """Download missing or changed models; return True when any changed."""
    models = Path("/var/lib/llama-cpp/models")
    models.mkdir(parents=True, exist_ok=True)
    models.chmod(0o755)
    changed = False
    for name, (url, expected_sha256) in MODELS.items():
        path = models / name
        if path.is_file() and sha256(path) == expected_sha256:
            continue
        download(url, path, expected_sha256)
        path.chmod(0o644)
        changed = True
    for path in models.glob("*.gguf"):
        if path.name not in MODELS:
            path.unlink()
            changed = True
    return changed


def loader_script():
    """Load the remaining router models one at a time after TTS."""
    return f"""import json, time, urllib.request

URL = "http://127.0.0.1:{PORT}"
FIRST = "qwen3-tts-0.6b"
REST = {[m for m in ROUTER_MODELS if m != "qwen3-tts-0.6b"]!r}


def status():
    try:
        with urllib.request.urlopen(URL + "/v1/models", timeout=5) as response:
            data = json.load(response)
    except OSError:
        return {{}}
    return {{m["id"]: (m.get("status") or {{}}).get("value") for m in data.get("data", [])}}


def wait(model):
    for _ in range(240):
        state = status().get(model)
        if state == "loaded":
            return
        if state == "failed":
            raise SystemExit(model + " failed to load")
        time.sleep(1)
    raise SystemExit(model + " did not load")


wait(FIRST)
for model in REST:
    if status().get(model) != "loaded":
        request = urllib.request.Request(
            URL + "/models/load",
            data=json.dumps({{"model": model}}).encode(),
            headers={{"Content-Type": "application/json"}},
        )
        urllib.request.urlopen(request, timeout=30).read()
    wait(model)
"""


def service_unit():
    return f"""[Unit]
Description=llama.cpp router (Julia-1, d1-omni, TTS, Vulkan)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=llama
Group=llama
Environment=HOME=/var/lib/llama-cpp
ExecStart=/opt/llama.cpp/current/llama-server --metrics --models-preset {PRESET_PATH} --host 0.0.0.0 --port {PORT} --models-max 4
ExecStartPost=/usr/bin/python3 {LOADER_PATH}
Restart=on-failure
RestartSec=5
TimeoutStartSec=300
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict
ReadWritePaths=/var/lib/llama-cpp

[Install]
WantedBy=multi-user.target
"""


def gw_agent_unit():
    # The agent only reads /proc and world-readable sysfs (/sys/class/drm and
    # the RX 550's hwmon), so it runs unprivileged with a read-only system.
    return f"""[Unit]
Description=gw host agent (metrics to ai.raygen.dev)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=gw-agent
Group=gw-agent
Environment=HOME={GW_HOME}
ExecStart={GW_BIN} agent
Restart=always
RestartSec=30
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict

[Install]
WantedBy=multi-user.target
"""


def install_gw_agent(token):
    """Install Node, the gw CLI, its host key, and gw-agent.service."""
    if not token:
        raise ValueError("Missing gw agent token")
    run(
        "apt-get",
        "install",
        "-y",
        "--no-install-recommends",
        "nodejs",
    )
    try:
        account = pwd.getpwnam("gw-agent")
    except KeyError:
        run(
            "useradd",
            "--system",
            "--user-group",
            "--home-dir",
            GW_HOME,
            "--shell",
            "/usr/sbin/nologin",
            "gw-agent",
        )
        account = pwd.getpwnam("gw-agent")

    request = urllib.request.Request(GW_URL, headers={"User-Agent": "pulumi-homelab/llama-cpp"})
    with urllib.request.urlopen(request, timeout=60) as response:
        cli = response.read().decode()
    if not cli.startswith("#!/usr/bin/env node\n"):
        raise ValueError(f"{GW_URL} is not the gw CLI")
    changed = write(GW_BIN, cli, 0o755)

    config = Path(GW_HOME) / ".config" / "gw"
    for folder in (Path(GW_HOME), config.parent, config):
        folder.mkdir(mode=0o700, exist_ok=True)
        folder.chmod(0o700)
        os.chown(folder, account.pw_uid, account.pw_gid)
    token_path = config / "agent-token"
    changed |= write(token_path, token.strip() + "\n", 0o600)
    os.chown(token_path, account.pw_uid, account.pw_gid)

    changed |= write(f"/etc/systemd/system/{GW_SERVICE}", gw_agent_unit())
    run("systemctl", "daemon-reload")
    run("systemctl", "enable", GW_SERVICE)
    if changed:
        run("systemctl", "restart", GW_SERVICE)
    else:
        run("systemctl", "start", GW_SERVICE)
    time.sleep(5)
    run("systemctl", "is-active", "--quiet", GW_SERVICE)


def stt_unit():
    return f"""[Unit]
Description=Streaming speech-to-text ({STT_MODEL_ID}, sherpa-onnx CPU)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=stt
Group=stt
Environment=HOME={STT_HOME}
Environment=STT_MODEL_ID={STT_MODEL_ID}
Environment=STT_MODEL_DIR={STT_HOME}/models/{STT_MODEL}
Environment=STT_THREADS=2
Environment=STT_PORT={STT_PORT}
ExecStart={STT_APP}/venv/bin/python {STT_APP}/server.py
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
ProtectHome=true
ProtectSystem=strict

[Install]
WantedBy=multi-user.target
"""


def install_stt(server):
    """Install the pinned venv, model, server, and stt.service; wait for /health."""
    if not server:
        raise ValueError("Missing stt_server.py")
    run("apt-get", "install", "-y", "--no-install-recommends", "ffmpeg", "python3-venv", "bzip2")
    try:
        account = pwd.getpwnam("stt")
    except KeyError:
        run(
            "useradd", "--system", "--user-group", "--home-dir", str(STT_HOME),
            "--shell", "/usr/sbin/nologin", "stt",
        )
        account = pwd.getpwnam("stt")
    STT_HOME.mkdir(mode=0o755, exist_ok=True)
    os.chown(STT_HOME, account.pw_uid, account.pw_gid)
    STT_APP.mkdir(mode=0o755, exist_ok=True)
    STT_APP.chmod(0o755)

    # Rebuild the venv only when the pinned requirements change.
    changed = False
    venv = STT_APP / "venv"
    if write(STT_APP / "requirements.txt", STT_REQUIREMENTS) or not (venv / "bin" / "python").exists():
        if venv.exists():
            shutil.rmtree(venv)
        run("python3", "-m", "venv", str(venv))
        run(str(venv / "bin" / "pip"), "install", "--quiet", "--no-cache-dir", "-r", str(STT_APP / "requirements.txt"))
        run("chmod", "-R", "a+rX", str(venv))
        changed = True

    models = STT_HOME / "models"
    models.mkdir(mode=0o755, exist_ok=True)
    models.chmod(0o755)
    target = models / STT_MODEL
    marker = target / ".sha256"
    if not (marker.is_file() and marker.read_text().strip() == STT_MODEL_SHA256):
        with tempfile.TemporaryDirectory(prefix="stt-model-", dir=models) as folder:
            archive = Path(folder) / "model.tar.bz2"
            download(STT_MODEL_URL, archive, STT_MODEL_SHA256)
            with tarfile.open(archive) as package:
                package.extractall(folder, filter="data")
            extracted = Path(folder) / STT_MODEL
            if not extracted.is_dir():
                raise ValueError("Unexpected speech model archive layout")
            write(extracted / ".sha256", STT_MODEL_SHA256 + "\n")
            run("chmod", "-R", "a+rX", str(extracted))
            if target.exists():
                shutil.rmtree(target)
            os.rename(extracted, target)
        changed = True
    for path in models.iterdir():
        if path.name != STT_MODEL and path.is_dir():
            shutil.rmtree(path)

    changed |= write(STT_APP / "server.py", server)
    changed |= write(f"/etc/systemd/system/{STT_SERVICE}", stt_unit())
    run("systemctl", "daemon-reload")
    run("systemctl", "enable", STT_SERVICE)
    run("systemctl", "restart" if changed else "start", STT_SERVICE)
    for _ in range(120):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{STT_PORT}/health", timeout=3) as response:
                if json.load(response).get("status") == "ok":
                    return
        except (OSError, ValueError):
            pass
        time.sleep(1)
    raise RuntimeError(f"{STT_SERVICE} did not become healthy")


def router_status():
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/v1/models", timeout=3) as response:
            data = json.load(response)
        return {
            model["id"]: (model.get("status") or {}).get("value")
            for model in data.get("data", [])
        }
    except (OSError, ValueError):
        return {}


def render_node_open():
    for proc in Path("/proc").iterdir():
        if not proc.name.isdigit():
            continue
        try:
            if b"llama-server" not in (proc / "cmdline").read_bytes():
                continue
            for fd in (proc / "fd").iterdir():
                try:
                    if os.readlink(fd) == "/dev/dri/renderD128":
                        return True
                except OSError:
                    continue
        except OSError:
            continue
    return False


def verify_vulkan():
    result = subprocess.run(
        ["vulkaninfo", "--summary"],
        capture_output=True,
        text=True,
        env={**os.environ, "DISPLAY": ""},
    )
    if result.returncode != 0 or "RADV" not in result.stdout or "AMD Radeon" not in result.stdout:
        raise RuntimeError(f"Vulkan RADV GPU is unavailable:\n{result.stdout}\n{result.stderr}")


def sample_wav():
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(16000)
        frames = b"".join(
            struct.pack("<h", int(8000 * math.sin(2 * math.pi * 440 * i / 16000)))
            for i in range(16000)
        )
        wav.writeframes(frames)
    return buffer.getvalue()


def post(path, body, content_type, timeout=180):
    request = urllib.request.Request(
        f"http://127.0.0.1:{PORT}{path}",
        data=body,
        headers={"Content-Type": content_type},
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()


def post_json(path, payload):
    status, body = post(path, json.dumps(payload).encode(), "application/json")
    if status != 200:
        raise RuntimeError(f"{path} returned HTTP {status}: {body[:1000]!r}")
    return body


def warmup_all():
    wav = sample_wav()
    answers = json.loads(post_json("/v1/systemone", {
        "model": "julia-1",
        "state": "I was charged twice and nobody replied.",
        "questions": {
            "route": {
                "type": "choice",
                "instructions": "Which team should handle this?",
                "criteria": {"billing": "payments and refunds", "technical": "bugs"},
            }
        },
    }))
    if not answers.get("answers"):
        raise RuntimeError("julia-1 warmup returned an invalid response")

    answers = json.loads(post_json("/v1/systemone", {
        "model": "d1-omni-600m",
        "state": "Audio clip.",
        "files": ["data:audio/wav;base64," + base64.b64encode(wav).decode()],
        "questions": {
            "speech": {
                "type": "noul",
                "instructions": "Does this audio contain speech?",
            }
        },
    }))
    if not answers.get("answers"):
        raise RuntimeError("d1-omni-600m warmup returned an invalid response")

    speech = post_json("/v1/audio/speech", {
        "model": "qwen3-tts-0.6b",
        "input": "Hello.",
        "seed": 42,
        "n_predict": 32,
    })
    if speech[:4] != b"RIFF":
        raise RuntimeError("qwen3-tts-0.6b warmup did not return WAV audio")


def main(payload):
    os.umask(0o077)
    if not re.fullmatch(r"[0-9a-f]{64}", LLAMA_SHA256):
        raise ValueError("Invalid llama.cpp checksum")

    run("apt-get", "update", "-qq")
    run(
        "apt-get",
        "install",
        "-y",
        "--no-install-recommends",
        "ca-certificates",
        "libgomp1",
        "libssl3t64",
        "libvulkan1",
        "libzstd1",
        "mesa-vulkan-drivers",
        "vulkan-tools",
    )
    verify_vulkan()

    try:
        account = pwd.getpwnam("llama")
    except KeyError:
        run(
            "useradd",
            "--system",
            "--user-group",
            "--home-dir",
            "/var/lib/llama-cpp",
            "--shell",
            "/usr/sbin/nologin",
            "llama",
        )
        account = pwd.getpwnam("llama")
    home = Path("/var/lib/llama-cpp")
    home.mkdir(mode=0o700, exist_ok=True)
    home.chmod(0o700)
    os.chown(home, account.pw_uid, account.pw_gid)

    changed = install_llama()
    changed |= install_model()
    changed |= write(PRESET_PATH, models_preset())
    Path(PRESET_PATH).parent.chmod(0o755)
    changed |= write(LOADER_PATH, loader_script())
    Path(LOADER_PATH).parent.chmod(0o755)
    changed |= write(f"/etc/systemd/system/{SERVICE}", service_unit())

    run("systemctl", "daemon-reload")
    run("systemctl", "enable", SERVICE)
    # Restart only for a new build, model, preset, or unit, so applying
    # unrelated changes (such as the gw agent) does not drop the models in service.
    active = subprocess.run(["systemctl", "is-active", "--quiet", SERVICE]).returncode == 0
    if changed or not active:
        run("systemctl", "restart", SERVICE)
    for _ in range(300):
        statuses = router_status()
        if all(statuses.get(model) == "loaded" for model in ROUTER_MODELS):
            break
        time.sleep(1)
    else:
        logs = subprocess.run(
            ["journalctl", "-u", SERVICE, "-n", "120", "--no-pager"],
            capture_output=True,
            text=True,
        ).stdout
        raise RuntimeError(f"llama-server router did not become ready:\n{logs}")
    run("systemctl", "is-active", "--quiet", SERVICE)
    warmup_all()
    statuses = router_status()
    if not all(statuses.get(model) == "loaded" for model in ROUTER_MODELS):
        raise RuntimeError(f"models did not stay loaded: {statuses}")
    if not render_node_open():
        raise RuntimeError("llama-server did not open the Vulkan render node")

    install_gw_agent(payload.get("gwAgentToken"))
    install_stt(payload.get("sttServer"))


if __name__ == "__main__":
    main(json.load(sys.stdin))
