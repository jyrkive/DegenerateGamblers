"""Qwen3-TTS speech worker for the harness.

Loads Qwen3-TTS once, prints {"type": "ready"}, then answers one JSON request per stdin line:
{"id": <n>, "text": "...", "speaker": "...", "language": "...", "instruct": "...", "out": "path.wav"}.
Speech streams through stream_generate_custom_voice (Qwen3-TTS PR #423; a small first chunk makes the first
packet arrive in under a second). Audio packets go out at once on fd 3, an anonymous pipe: each frame is a
4-byte little-endian header length, a JSON header (id, seq, sampleRate, pcmBytes, final), then int16 LE PCM.
Stdout stays NDJSON control only (ready, done, error); the final frame of a line carries final=true.
Installs without the streaming API (upstream qwen-tts before that PR) fall back to synthesizing the text
sentence chunk by sentence chunk the same way. The WAV at "out" is written packet by packet as they are
generated, for replay, with its header sizes re-patched after every packet (not only on close, as
soundfile does: a mid-stream file then declares 0 data bytes and browsers refuse to decode it, which
matters when the viewer plays the WAV of a line that is still generating). A failure answers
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


def wav_header(sample_rate: int, data_bytes: int) -> bytes:
    """The 44-byte PCM16 mono WAV header, with the given sizes."""
    return (
        b"RIFF" + (36 + data_bytes).to_bytes(4, "little") + b"WAVE"
        + b"fmt " + (16).to_bytes(4, "little") + (1).to_bytes(2, "little") + (1).to_bytes(2, "little")
        + sample_rate.to_bytes(4, "little") + (sample_rate * 2).to_bytes(4, "little")
        + (2).to_bytes(2, "little") + (16).to_bytes(2, "little")
        + b"data" + data_bytes.to_bytes(4, "little")
    )


def patch_wav_sizes(out_file, data_bytes: int) -> None:
    """Rewrite the RIFF and data sizes in place so a reader sees a decodable file mid-stream."""
    out_file.seek(4)
    out_file.write((36 + data_bytes).to_bytes(4, "little"))
    out_file.seek(40)
    out_file.write(data_bytes.to_bytes(4, "little"))
    out_file.flush()
    out_file.seek(0, os.SEEK_END)


def pcm16(samples) -> bytes:
    import numpy as np

    clipped = np.clip(np.asarray(samples, dtype=np.float64), -1.0, 1.0)
    values = (clipped * 32767).astype(np.int16)
    if sys.byteorder == "big":
        values = values.byteswap()
    return values.tobytes()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--device", default=None)
    args = parser.parse_args()

    try:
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
            data_bytes = 0
            for samples, rate, final in stream_packets(model, request):
                last_rate = rate
                pcm = pcm16(samples)
                if pcm:
                    if out_file is None:
                        out_file = open(out_path, "wb")
                        out_file.write(wav_header(rate, 0))
                        out_file.flush()
                    out_file.write(pcm)
                    data_bytes += len(pcm)
                    wrote_audio = True
                    patch_wav_sizes(out_file, data_bytes)
                write_audio_frame(request_id, seq, rate, pcm, final)
                seq += 1
            if out_file is not None:
                out_file.close()
                out_file = None
            if not wrote_audio:
                with open(out_path, "wb") as empty:
                    empty.write(wav_header(last_rate, 0))
            emit({"id": request_id, "type": "done"})
        except Exception as error:  # noqa: BLE001 - reported per request, the worker keeps running
            emit({"id": request_id, "type": "error", "error": f"{type(error).__name__}: {error}"})
        finally:
            if out_file is not None:
                out_file.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
