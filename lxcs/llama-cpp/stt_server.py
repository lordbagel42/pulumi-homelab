"""Streaming speech-to-text server for the tower LXC (sherpa-onnx, CPU).

The ai.raygen.dev gateway proxies this contract:

    GET  /health                          {"status":"ok"}
    GET  /v1/models                       OpenAI model list
    POST /v1/audio/transcriptions         OpenAI multipart; stream=true for SSE
    GET  /v1/audio/transcriptions/stream  WebSocket: 16-bit LE PCM in, JSON events out

Configured by STT_MODEL_ID, STT_MODEL_DIR, STT_THREADS, STT_HOST, and STT_PORT.
"""

import asyncio
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import sherpa_onnx
from aiohttp import WSMsgType, web

MODEL_ID = os.environ["STT_MODEL_ID"]
MODEL_DIR = Path(os.environ["STT_MODEL_DIR"])
THREADS = int(os.environ.get("STT_THREADS", "2"))
SAMPLE_RATE = 16000
MAX_STREAMS = 2
MAX_SESSION_SECONDS = 30 * 60
MAX_UPLOAD_BYTES = 100 * 1024 * 1024
# Feed batch audio in 1 s steps so stream=true can report text as it grows.
BATCH_STEP = SAMPLE_RATE
# Seconds of silence that flush the last chunk out of the streaming encoder.
TAIL_PADDING_SECONDS = 1.2


def model_file(pattern):
    # Prefer the int8 build when a directory ships both.
    found = sorted(MODEL_DIR.glob(pattern), key=lambda p: ".int8." not in p.name)
    if not found:
        raise FileNotFoundError(f"{MODEL_DIR}/{pattern}")
    return str(found[0])


recognizer = sherpa_onnx.OnlineRecognizer.from_transducer(
    tokens=model_file("tokens.txt"),
    encoder=model_file("encoder*.onnx"),
    decoder=model_file("decoder*.onnx"),
    joiner=model_file("joiner*.onnx"),
    num_threads=THREADS,
    sample_rate=SAMPLE_RATE,
    feature_dim=80,
    decoding_method="greedy_search",
    enable_endpoint_detection=True,
    # Close a segment after 0.8 s of silence following speech. A forced cut
    # (rule 3) can split a word, so keep it well past normal utterances.
    rule1_min_trailing_silence=2.4,
    rule2_min_trailing_silence=0.8,
    rule3_min_utterance_length=60,
)
# One decode thread per allowed stream; the semaphore bounds both.
executor = ThreadPoolExecutor(max_workers=MAX_STREAMS)
slots = asyncio.Semaphore(MAX_STREAMS)


class Session:
    """One recognizer stream split into segments by endpoint detection."""

    def __init__(self, sample_rate=SAMPLE_RATE):
        # sherpa resamples to 16 kHz, but aborts if one stream mixes rates.
        self.rate = sample_rate
        self.stream = recognizer.create_stream()
        self.segments = []  # [start_seconds, end_seconds, text] of closed segments
        self.segment_start = 0.0
        self.partial = ""
        self.samples = 0

    @property
    def duration(self):
        return round(self.samples / SAMPLE_RATE, 3)

    @property
    def text(self):
        parts = [s[2] for s in self.segments] + ([self.partial] if self.partial else [])
        return " ".join(parts)

    def _decode(self):
        """Run every ready chunk and return the events it produced."""
        events = []
        while recognizer.is_ready(self.stream):
            recognizer.decode_stream(self.stream)
        text = recognizer.get_result(self.stream).strip()
        if text != self.partial:
            self.partial = text
            if text:
                events.append({"type": "partial", "segment": len(self.segments), "text": text})
        if recognizer.is_endpoint(self.stream):
            events += self._close_segment()
            recognizer.reset(self.stream)
        return events

    def _close_segment(self):
        events = []
        if self.partial:
            events.append({"type": "final", "segment": len(self.segments), "text": self.partial})
            self.segments.append([self.segment_start, self.duration, self.partial])
        self.partial = ""
        self.segment_start = self.duration
        return events

    def accept(self, samples):
        """Feed float32 samples at the session's rate and decode. Blocking."""
        self.samples += round(len(samples) * SAMPLE_RATE / self.rate)
        self.stream.accept_waveform(self.rate, samples)
        return self._decode()

    def finish(self):
        """Flush the encoder and close the last segment. Blocking."""
        padding = np.zeros(int(TAIL_PADDING_SECONDS * self.rate), dtype=np.float32)
        self.stream.accept_waveform(self.rate, padding)
        self.stream.input_finished()
        events = self._decode()
        return events + self._close_segment()


async def run(fn, *args):
    return await asyncio.get_running_loop().run_in_executor(executor, fn, *args)


async def decode_audio(data):
    """Decode any container or codec to 16 kHz mono float32 with ffmpeg."""
    proc = await asyncio.create_subprocess_exec(
        "ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error",
        "-i", "pipe:0", "-f", "s16le", "-acodec", "pcm_s16le", "-ac", "1", "-ar", str(SAMPLE_RATE), "pipe:1",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    pcm, err = await proc.communicate(data)
    if proc.returncode != 0 or not pcm:
        raise web.HTTPBadRequest(
            text=json.dumps({"error": {"message": "could not decode audio: " + err.decode(errors="replace")[:300], "type": "invalid_request_error"}}),
            content_type="application/json",
        )
    return np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768


def error(status, message, kind="invalid_request_error"):
    return web.json_response({"error": {"message": message, "type": kind}}, status=status)


async def health(_request):
    return web.json_response({"status": "ok"})


async def models(_request):
    return web.json_response({
        "object": "list",
        "data": [{"id": MODEL_ID, "object": "model", "created": 0, "owned_by": "local"}],
    })


async def transcriptions(request):
    fields, audio = {}, None
    reader = await request.multipart()
    async for part in reader:
        if part.name == "file":
            audio = await part.read(decode=False)
        elif part.name:
            fields[part.name] = (await part.text()).strip()
    if not audio:
        return error(400, "missing file")
    fmt = fields.get("response_format", "json")
    if fmt not in ("json", "text", "verbose_json"):
        return error(400, f"unsupported response_format {fmt!r}; use json, text, or verbose_json")
    stream_reply = fields.get("stream", "").lower() == "true"
    model = fields.get("model") or MODEL_ID

    samples = await decode_audio(audio)
    if slots.locked():
        return error(503, "busy: 2 transcriptions already running", "server_error")
    async with slots:
        session = Session()
        duration = round(len(samples) / SAMPLE_RATE, 3)
        headers = {"x-audio-duration": str(duration)}
        usage = {"type": "duration", "seconds": duration}

        if stream_reply:
            response = web.StreamResponse(headers={
                **headers,
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
            })
            await response.prepare(request)
            sent = ""

            async def emit():
                nonlocal sent
                text = session.text
                if text.startswith(sent) and len(text) > len(sent):
                    delta = text[len(sent):]
                    sent = text
                    await response.write(f"data: {json.dumps({'type': 'transcript.text.delta', 'delta': delta})}\n\n".encode())

            for i in range(0, len(samples), BATCH_STEP):
                await run(session.accept, samples[i : i + BATCH_STEP])
                await emit()
            await run(session.finish)
            await emit()
            done = {"type": "transcript.text.done", "text": session.text, "usage": usage}
            await response.write(f"data: {json.dumps(done)}\n\n".encode())
            await response.write_eof()
            return response

        for i in range(0, len(samples), BATCH_STEP):
            await run(session.accept, samples[i : i + BATCH_STEP])
        await run(session.finish)

    text = session.text
    if fmt == "text":
        return web.Response(text=text + "\n", headers=headers)
    if fmt == "verbose_json":
        return web.json_response({
            "task": "transcribe",
            "language": "english",
            "duration": duration,
            "model": model,
            "text": text,
            "segments": [
                {"id": i, "start": round(start, 2), "end": round(end, 2), "text": seg}
                for i, (start, end, seg) in enumerate(session.segments)
            ],
            "usage": usage,
        }, headers=headers)
    return web.json_response({"text": text, "usage": usage}, headers=headers)


async def stream_socket(request):
    try:
        rate = int(request.query.get("sample_rate", SAMPLE_RATE))
    except ValueError:
        return error(400, "sample_rate must be an integer")
    if not 8000 <= rate <= 48000:
        return error(400, "sample_rate must be between 8000 and 48000")

    ws = web.WebSocketResponse(heartbeat=30, max_msg_size=4 * 1024 * 1024)
    await ws.prepare(request)
    if slots.locked():
        await ws.send_json({"type": "error", "message": "busy: 2 streams already open"})
        await ws.close(code=1013, message=b"busy")
        return ws

    async with slots:
        session = Session(rate)
        await ws.send_json({"type": "ready", "model": MODEL_ID, "sample_rate": rate})
        deadline = time.monotonic() + MAX_SESSION_SECONDS
        leftover = b""
        ended = False
        while not ended:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or session.duration >= MAX_SESSION_SECONDS:
                await ws.send_json({"type": "error", "message": "session limit of 30 minutes reached"})
                break
            try:
                msg = await asyncio.wait_for(ws.receive(), timeout=remaining)
            except asyncio.TimeoutError:
                continue
            if msg.type == WSMsgType.BINARY:
                data = leftover + msg.data
                usable = len(data) - len(data) % 2
                leftover = data[usable:]
                if usable:
                    samples = np.frombuffer(data[:usable], dtype="<i2").astype(np.float32) / 32768
                    for event in await run(session.accept, samples):
                        await ws.send_json(event)
            elif msg.type == WSMsgType.TEXT:
                try:
                    ended = json.loads(msg.data).get("type") == "end"
                except (ValueError, AttributeError):
                    await ws.send_json({"type": "error", "message": "text frames must be JSON"})
            else:
                # Client closed or the connection failed: nothing to report.
                return ws

        for event in await run(session.finish):
            await ws.send_json(event)
        await ws.send_json({
            "type": "done",
            "text": session.text,
            "usage": {"type": "duration", "seconds": session.duration},
        })
        await ws.close()
    return ws


def main():
    app = web.Application(client_max_size=MAX_UPLOAD_BYTES)
    app.add_routes([
        web.get("/health", health),
        web.get("/v1/models", models),
        web.post("/v1/audio/transcriptions", transcriptions),
        web.get("/v1/audio/transcriptions/stream", stream_socket),
    ])
    web.run_app(
        app,
        host=os.environ.get("STT_HOST", "0.0.0.0"),
        port=int(os.environ.get("STT_PORT", "8090")),
        access_log=None,
    )


if __name__ == "__main__":
    main()
