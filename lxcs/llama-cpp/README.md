# llama.cpp models on Tower

Unprivileged Debian 13 LXC **223** (`llama-cpp`), `192.168.0.223`, on **tower**:
2 CPU cores, 8 GiB RAM, 1 GiB swap, 32 GiB on `local-lvm`. It shares Tower's
Radeon RX 550/540-class GPU (4 GiB VRAM) through `/dev/dri/renderD128` while
`amdgpu` stays on the host. No PCI passthrough or host reboot is needed.

## Models

llama.cpp `b13509` (Ubuntu Vulkan x64 build, SHA-256 verified) runs in router
mode on port **8080**. H2O Lightning is removed. All four lighter models are
loaded together at startup and stay resident; the measured total is about
**3.13 GB of VRAM**, leaving roughly 1.1 GB free. No model swapping is needed.

| Model ID | Model | Purpose | Endpoint |
| --- | --- | --- | --- |
| `julia-1` | Julia-1 144M Q8_0 | Fast text decisions, 50+ languages | `POST /v1/systemone` |
| `d1-omni-600m` | LiquidAI d1-omni-600M Q8_0 + projector | Text/image/audio decisions (QAJ equivalent) | `POST /v1/systemone` |
| `qwen3-asr-0.6b` | Qwen3-ASR-0.6B Q8_0 + projector | Speech recognition, 30 languages | `POST /v1/audio/transcriptions` |
| `qwen3-tts-0.6b` | Qwen3-TTS-12Hz-0.6B-CustomVoice Q4_K_M + projector | Speech synthesis, default voice | `POST /v1/audio/speech` or `/tts` |

Julia-1, Qwen3-ASR, and Qwen3-TTS are Apache 2.0. d1-omni-600M uses the LFM Open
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

Speech recognition and synthesis use the OpenAI-compatible endpoints:

```bash
curl http://192.168.0.223:8080/v1/audio/transcriptions \
  -F model=qwen3-asr-0.6b -F file=@speech.wav

curl http://192.168.0.223:8080/v1/audio/speech \
  -H 'Content-Type: application/json' \
  -d '{"model":"qwen3-tts-0.6b","input":"Hello, this is a test."}' \
  -o out.wav
```

`llama-server` currently synthesizes Qwen3-TTS with its default voice; the
`voice` field is ignored for this model in this build. Generated speech was
round-tripped through Qwen3-ASR and transcribed correctly.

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
writes `/etc/llama-cpp/models.ini`, starts the router with all four models
preloaded, warms each model, confirms they all stay loaded, and verifies a
llama-server process has the render node open. Model changes go in
`provision.py`; rerunning the update re-downloads only what changed and removes
unmanaged `.gguf` files (including the removed H2O files). It restarts
`llama-cpp.service` only when the build, a model, the preset, or the unit changed,
so unrelated provisioning changes leave the loaded models serving.

The root password is Infisical `prod` `/llama-cpp` `lxc-root-llama-cpp`, created
by `lxcPassword`. The service is LAN-only and has no reverse proxy or API key.

## Host metrics agent

`gw-agent.service` runs `gw agent` (the ai.raygen.dev CLI, on Debian's Node 20)
as the unprivileged `gw-agent` user and reports CPU, RAM, GPU, VRAM, disk,
network, and the largest processes to the gateway's Hosts page every 30 seconds.
Its host key (scope `host: tower`) is Infisical `prod` `/llama-cpp`
`GW_AGENT_TOKEN`; provisioning writes it to
`/var/lib/gw-agent/.config/gw/agent-token` with mode 600. Each provisioning
run fetches the latest `gw.mjs`.

Tower runtime-suspends the RX 550 about 5 seconds after its last request. While
it is suspended, amdgpu refuses the hwmon and `gpu_busy_percent` reads, so idle
samples carry VRAM but no temperature, power, fan, or utilization. Print a sample
without sending it:

    ssh -i ~/.ssh/proxmox-pulumi root@192.168.0.223 \
      'runuser -u gw-agent -- env HOME=/var/lib/gw-agent gw agent --once --dry-run'
