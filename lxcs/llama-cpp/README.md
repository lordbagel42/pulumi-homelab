# llama.cpp models on Tower

Unprivileged Debian 13 LXC **223** (`llama-cpp`), `192.168.0.223`, on **tower**:
2 CPU cores, 8 GiB RAM, 1 GiB swap, 32 GiB on `local-lvm`. It shares Tower's
Radeon RX 550/540-class GPU (4 GiB VRAM) through `/dev/dri/renderD128` while
`amdgpu` stays on the host. No PCI passthrough or host reboot is needed.

## Models

llama.cpp `b13509` (Ubuntu Vulkan x64 build, SHA-256 verified) runs in router
mode on port **8080**. Its three models stay loaded and fully resident in VRAM:
about **3 GiB** of the card's 4 GiB, with every layer and both projectors on the
GPU. Speech recognition is a separate CPU service on port 8090 (below).

- TTS uses a 1024-token context and ubatch 64 (26 s of speech still fits).
- Only TTS loads at startup; `ExecStartPost` loads the others after it. TTS
  briefly reserves a 1.5 GiB worst-case estimate while loading, and if VRAM is
  full then, amdgpu puts its 908 MiB vocoder buffer in system memory for good.

Tower keeps the GPU out of runtime suspend (`80-llama-cpp-gpu-runpm.rules`,
installed by `host-gpu.sh`). On suspend, amdgpu evicts every VRAM buffer to
system memory, so the first request after a few idle seconds used to run with
its weights in system memory and ran about 5x slower.

Check where each model's buffers live; `drm-resident-vram` should match
`drm-total-vram`:

    ssh -i ~/.ssh/proxmox-pulumi root@192.168.0.223 \
      'for p in $(pgrep -f "^/opt/llama.cpp/releases/.*--host 127"); do fd=$(ls -l /proc/$p/fd | awk "/renderD128/{print \$9; exit}"); grep -E "drm-(total|resident)-vram" /proc/$p/fdinfo/$fd; done'

| Model ID | Model | Purpose | Endpoint |
| --- | --- | --- | --- |
| `julia-1` | Julia-1 144M Q8_0 | Fast text decisions, 50+ languages | `POST /v1/systemone` |
| `d1-omni-600m` | LiquidAI d1-omni-600M Q8_0 + projector | Text/image/audio decisions (QAJ equivalent) | `POST /v1/systemone` |
| `qwen3-tts-0.6b` | Qwen3-TTS-12Hz-0.6B-CustomVoice Q4_K_M + projector | Speech synthesis, default voice | `POST /v1/audio/speech` or `/tts` |

Julia-1 and Qwen3-TTS are Apache 2.0. d1-omni-600M uses the LFM Open
License 1.0, so review its terms before commercial use.

Qwen-Audio-Jev itself is not used: upstream llama.cpp has no public port for its
`funaudiollm-qwen-audio-jev` type yet, and its weights are CC BY-NC-SA 4.0.
d1-omni-600M is the natively supported audio/vision decision equivalent.

## Request examples

Router mode requires the model ID on each request.

```bash
curl http://192.168.0.223:8080/v1/systemone \
  -H 'Content-Type: application/json' \
  -d '{"model":"julia-1","state":"I was charged twice and nobody replied.","questions":{"route":{"type":"choice","instructions":"Which team should handle this?","criteria":{"billing":"payments and refunds","technical":"bugs"}}}}'
```

For audio decisions, pass the clip as a data URL in `files`:

```json
{
  "model": "d1-omni-600m",
  "state": "Recording from a public event.",
  "files": ["data:audio/wav;base64,..."],
  "questions": {
    "kind": {
      "type": "choice",
      "instructions": "What kind of utterance is this?",
      "criteria": {"request": "A request", "question": "A question", "speech": "A speech"}
    }
  }
}
```

Speech synthesis uses the OpenAI-compatible endpoint:

```bash
curl http://192.168.0.223:8080/v1/audio/speech \
  -H 'Content-Type: application/json' \
  -d '{"model":"qwen3-tts-0.6b","input":"Hello, this is a test."}' \
  -o out.wav
```

`llama-server` currently synthesizes Qwen3-TTS with its default voice; the
`voice` field is ignored for this model in this build.

## Operations

Check the router, loaded models, and GPU offload:

    ssh -i ~/.ssh/proxmox-pulumi root@192.168.0.223 \
      'systemctl status llama-cpp.service --no-pager; curl -s http://127.0.0.1:8080/v1/models | jq ".data[] | {id, status}"'

    ssh -i ~/.ssh/proxmox-pulumi root@192.168.0.223 'vulkaninfo --summary'

## Provisioning

The LXC is created first. Enroll its host key from Tower, then set
`llama-cpp:sshHostKey` in `Pulumi.homelab.yaml`:

    ssh -i ~/.ssh/proxmox-pulumi root@192.168.0.9 \
      'pct exec 223 -- cat /etc/ssh/ssh_host_ed25519_key.pub'

The next targeted Pulumi update runs `provision.py` over verified SSH. It
installs Mesa's RADV Vulkan driver, verifies the GPU is visible to Vulkan,
downloads and SHA-256-verifies every pinned model into `/var/lib/llama-cpp/models`,
writes `/etc/llama-cpp/models.ini`, starts the router with all three models
loaded, warms each model, confirms they all stay loaded, and verifies a
llama-server process has the render node open. Model changes go in
`provision.py`; rerunning the update re-downloads only what changed and removes
unmanaged `.gguf` files (including the removed H2O files). It restarts
`llama-cpp.service` only when the build, a model, the preset, or the unit changed,
so unrelated provisioning changes leave the loaded models serving.

The root password is Infisical `prod` `/llama-cpp` `lxc-root-llama-cpp`, created
by `lxcPassword`. The service is LAN-only and has no reverse proxy or API key.

## Streaming speech-to-text

`stt.service` serves streaming speech recognition on **port 8090**, on the CPU,
as the unprivileged `stt` user (`/opt/stt/server.py` from `stt_server.py`, in a
venv pinned by `provision.py`). The gateway reaches it through the Workers VPC
service `rx550-stt`. The model is **Kroko EN** (`kroko-asr-en-streaming`), a 2025
sherpa-onnx streaming zipformer with casing and punctuation, licensed CC-BY-SA.

| Endpoint | Behavior |
| --- | --- |
| `GET /health` | `{"status":"ok"}` |
| `GET /v1/models` | OpenAI model list |
| `POST /v1/audio/transcriptions` | OpenAI multipart (`file`, `model`, `response_format` json/text/verbose_json); any format via ffmpeg; `stream=true` replies with `transcript.text.delta` and `transcript.text.done` SSE events; sets `x-audio-duration` |
| `GET /v1/audio/transcriptions/stream` | WebSocket: binary 16-bit LE PCM (16 kHz mono, or `?sample_rate=`), then `{"type":"end"}`; replies `ready`, `partial`, `final` (after 0.8 s of silence), then `done` |

Each process runs at most 2 transcriptions or streams at once (others get HTTP
503 or WebSocket close 1013), and a stream ends after 30 minutes.

Nemotron Speech Streaming EN 0.6B was the first choice, but this LXC's two
Athlon X4 950 cores are too slow for it. Real-time factor (lower is faster) on
the same 30 s LibriSpeech clip, 2 threads:

| Model | Idle | d1-omni busy | WER (30 s clip) |
| --- | --- | --- | --- |
| Nemotron 0.6B, 560 ms chunks | 0.99 | not run | 0% |
| Nemotron 0.6B, 1120 ms chunks | 0.66 | 1.46 | 0% |
| NeMo FastConformer, 480 ms (no casing) | 0.30 | 0.66 | 0% |
| **Kroko EN zipformer (~1.3 s chunks)** | **0.12** | **0.25** | 1.3% |

Extra threads do not help: the container's cgroup allows 2 CPUs. Live partials
arrive about every 1.3 s.

## Host metrics agent

`gw-agent.service` runs `gw agent` (the ai.raygen.dev CLI, on Debian's Node 20)
as the unprivileged `gw-agent` user and reports CPU, RAM, GPU, VRAM, disk,
network, and the largest processes to the gateway's Hosts page every 30 seconds.
Its host key (scope `host: tower`) is Infisical `prod` `/llama-cpp`
`GW_AGENT_TOKEN`; provisioning writes it to
`/var/lib/gw-agent/.config/gw/agent-token` with mode 600. Each provisioning
run fetches the latest `gw.mjs`.

Because the GPU never suspends, every sample carries its temperature, power, fan,
and utilization. Print a sample without sending it:

    ssh -i ~/.ssh/proxmox-pulumi root@192.168.0.223 \
      'runuser -u gw-agent -- env HOME=/var/lib/gw-agent gw agent --once --dry-run'
