"""Local Russian STT/TTS. Audio is bounded and exists only in temporary files."""
from contextlib import asynccontextmanager
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
import asyncio
import json
import subprocess
import threading
import wave

from fastapi import FastAPI, HTTPException, Request, Response
from faster_whisper import WhisperModel
from piper import PiperVoice
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

MAX_BYTES = 8 * 1024 * 1024
MAX_SECONDS = 120
lock = threading.Lock()
whisper = None
voice = None


@asynccontextmanager
async def lifespan(app):
    global whisper, voice
    whisper = WhisperModel("/models/whisper", device="cpu", compute_type="int8", cpu_threads=2, local_files_only=True)
    voice = PiperVoice.load("/models/piper/ru_RU-denis-medium.onnx")
    # Warm the voice before declaring the service ready.
    with wave.open(BytesIO(), "wb") as target:
        voice.synthesize_wav("Привет", target)
    yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None,
              telemetry={"tracing": False, "metrics": False, "logs": False})
gate = asyncio.Semaphore(2)


@app.get("/health")
def health():
    return {"ready": whisper is not None and voice is not None, "stt": "faster-whisper-small:int8", "tts": "ru_RU-denis-medium", "local": True}


def transcribe(data):
    with lock, TemporaryDirectory(prefix="context-stt-") as temp:
        source = Path(temp) / "input.ogg"
        source.write_bytes(data)
        try:
            probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "json", str(source)], capture_output=True, timeout=10, check=True)
            duration = float(json.loads(probe.stdout)["format"]["duration"])
            if not 0 < duration <= MAX_SECONDS:
                raise HTTPException(413, "VOICE_TOO_LONG")
            segments, info = whisper.transcribe(str(source), language="ru", beam_size=5, vad_filter=True,
                                               condition_on_previous_text=False,
                                               initial_prompt="Контекст — имя ассистента в нашей переписке.")
            text = " ".join(segment.text.strip() for segment in segments).strip()
            if not text:
                raise HTTPException(422, "SPEECH_NOT_RECOGNIZED")
            return {"text": text[:4000], "language": info.language, "duration": duration}
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(422, "INVALID_AUDIO")


@app.post("/transcribe")
async def transcribe_route(request: Request):
    if int(request.headers.get("content-length", "0")) > MAX_BYTES:
        raise HTTPException(413, "VOICE_TOO_LARGE")
    data = bytearray()
    async for part in request.stream():
        data.extend(part)
        if len(data) > MAX_BYTES:
            raise HTTPException(413, "VOICE_TOO_LARGE")
    if not data:
        raise HTTPException(422, "EMPTY_AUDIO")
    async with gate:
        return await run_in_threadpool(transcribe, bytes(data))


class SpeechRequest(BaseModel):
    text: str = Field(min_length=1, max_length=3600)


def synthesize(text):
    with lock, TemporaryDirectory(prefix="context-tts-") as temp:
        source, target = Path(temp) / "voice.wav", Path(temp) / "voice.ogg"
        with wave.open(str(source), "wb") as wav:
            voice.synthesize_wav(text, wav)
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", str(source), "-c:a", "libopus", "-b:a", "32k", str(target)], capture_output=True, timeout=30, check=True)
        return target.read_bytes()


@app.post("/synthesize")
async def synthesize_route(body: SpeechRequest):
    async with gate:
        try:
            data = await run_in_threadpool(synthesize, body.text)
            return Response(data, media_type="audio/ogg")
        except Exception:
            raise HTTPException(503, "SYNTHESIS_FAILED")
