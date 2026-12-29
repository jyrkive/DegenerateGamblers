"""Qwen3-TTS speech worker for the harness.

Loads Qwen3-TTS once, prints {"type": "ready"}, then answers one JSON request per stdin line:
{"id": <n>, "text": "...", "speaker": "...", "language": "...", "instruct": "...", "out": "path.wav"}.
Speech streams through stream_generate_custom_voice (Qwen3-TTS PR #423; a small first chunk makes the first
packet arrive in under a second). Audio packets go out at once on fd 3, an anonymous pipe: each frame is a
4-byte little-endian header length, a JSON header (id, seq, sampleRate, pcmBytes, final), then int16 LE PCM.
Stdout stays NDJSON control only (ready, done, error); the final frame of a line carries final=true.
Installs without the streaming API (upstream qwen-tts before that PR) fall back to synthesizing the text
sentence chunk by sentence chunk the same way. The WAV at "out" is written packet by packet as they are
generated, for replay. A failure answers
{"id": <n>, "type": "error", "error": "..."}; a model load failure prints {"type": "error", "error": "..."}
with no id and exits 1.
"""

import argparse
import json
import os
import re
import sys

MAX_CHUNK_CHARS = 200
FIRST_CHUNK_FRAMES = 5
CHUNK_FRAMES = 10
AUDIO_FD = 3


def emit(payload: dict) -> None:
    print(json.dumps(payload), flush=True)


def write_audio_frame(request_id, seq: int, sample_rate: int, pcm: bytes, final: bool) -> None:
    header = json.dumps(
        {"id": request_id, "seq": seq, "sampleRate": sample_rate, "pcmBytes": len(pcm), "final": final}
    ).encode("utf-8")
    frame = memoryview(len(header).to_bytes(4, "little") + header + pcm)
    while len(frame) > 0:
        frame = frame[os.write(AUDIO_FD, frame):]


def split_chunks(text: str) -> list[str]:
    """Sentences in order, packed into chunks of at most MAX_CHUNK_CHARS (a longer sentence stays whole)."""
    sentences = [s.strip() for s in re.findall(r"[^.!?]+[.!?]*", text) if s.strip()]
    chunks: list[str] = []
    current = ""
    for sentence in sentences:
        if current and len(current) + 1 + len(sentence) > MAX_CHUNK_CHARS:
            chunks.append(current)
            current = sentence
        else:
            current = f"{current} {sentence}" if current else sentence
    if current:
        chunks.append(current)
    return chunks or [text]


def stream_packets(model, request: dict):
    """Yield (samples, sampleRate) packets for one line: true streaming when the installed qwen-tts has it
    (PR #423 stream_generate_*), else one generate_custom_voice per sentence chunk."""
    if hasattr(model, "stream_generate_custom_voice"):
        for chunk in model.stream_generate_custom_voice(
            text=request["text"],
            language=request["language"],
            speaker=request["speaker"],
            instruct=request["instruct"],
            first_chunk_frames=FIRST_CHUNK_FRAMES,
            chunk_frames=CHUNK_FRAMES,
        ):
            if chunk.is_final:
                yield chunk.audio, chunk.sample_rate, True
                return
            if len(chunk.audio):
                yield chunk.audio, chunk.sample_rate, False
        yield [], 24000, True
    texts = split_chunks(request["text"])
    for index, chunk_text in enumerate(texts):
        wavs, rate = model.generate_custom_voice(
            text=chunk_text,
            language=request["language"],
            speaker=request["speaker"],
            instruct=request["instruct"],
        )
        yield wavs[0], rate, index == len(texts) - 1


def pcm16(samples) -> bytes:
    import numpy as np

    clipped = np.clip(np.asarray(samples, dtype=np.float64), -1.0, 1.0)
    return (clipped * 32767).astype("<i2").tobytes()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--device", default=None)
    args = parser.parse_args()

    try:
        import soundfile as sf
        import torch
        from qwen_tts import Qwen3TTSModel

        model = Qwen3TTSModel.from_pretrained(
            args.model, device_map=args.device or "cuda", dtype=torch.bfloat16
        )
    except Exception as error:  # noqa: BLE001 - reported as the worker's startup failure
        emit({"type": "error", "error": f"{type(error).__name__}: {error}"})
        return 1

    emit({"type": "ready"})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request_id = None
        out_file = None
        try:
            request = json.loads(line)
            request_id = request["id"]
            out_path = os.path.abspath(request["out"])
            os.makedirs(os.path.dirname(out_path), exist_ok=True)
            seq = 0
            wrote_audio = False
            last_rate = 24000
            for samples, rate, final in stream_packets(model, request):
                last_rate = rate
                if len(samples):
                    if out_file is None:
                        out_file = sf.SoundFile(out_path, mode="w", samplerate=rate, channels=1, subtype="PCM_16")
                    out_file.write(samples)
                    wrote_audio = True
                write_audio_frame(request_id, seq, rate, pcm16(samples), final)
                seq += 1
            if out_file is not None:
                out_file.close()
                out_file = None
            if not wrote_audio:
                sf.SoundFile(out_path, mode="w", samplerate=last_rate, channels=1, subtype="PCM_16").close()
            emit({"id": request_id, "type": "done"})
        except Exception as error:  # noqa: BLE001 - reported per request, the worker keeps running
            emit({"id": request_id, "type": "error", "error": f"{type(error).__name__}: {error}"})
        finally:
            if out_file is not None:
                out_file.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
