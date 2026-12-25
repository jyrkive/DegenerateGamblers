"""OmniVoice speech worker for the harness.

Loads OmniVoice once, prints {"type": "ready", "samplingRate": <n>}, then answers one JSON request per stdin line:
{"id": <n>, "text": "...", "instruct": "...", "out": "path.wav"}. Each reply is {"id": <n>, "ok": true} or
{"id": <n>, "ok": false, "error": "..."}. A model load failure prints {"type": "error", "error": "..."} and exits 1.
"""

import argparse
import json
import os
import sys


def emit(payload: dict) -> None:
    print(json.dumps(payload), flush=True)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--device", default=None)
    args = parser.parse_args()

    try:
        import soundfile as sf
        import torch
        from omnivoice import OmniVoice
        from omnivoice.utils.common import get_best_device

        device = args.device or get_best_device()
        model = OmniVoice.from_pretrained(args.model, device_map=device, dtype=torch.float16)
        sampling_rate = model.sampling_rate
    except Exception as error:  # noqa: BLE001 - reported as the worker's startup failure
        emit({"type": "error", "error": f"{type(error).__name__}: {error}"})
        return 1

    emit({"type": "ready", "samplingRate": sampling_rate})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line)
            request_id = request["id"]
            out_path = os.path.abspath(request["out"])
            os.makedirs(os.path.dirname(out_path), exist_ok=True)
            audio = model.generate(text=request["text"], instruct=request["instruct"], language="en")
            sf.write(out_path, audio[0], sampling_rate)
            emit({"id": request_id, "ok": True})
        except Exception as error:  # noqa: BLE001 - reported per request, the worker keeps running
            emit({"id": request_id, "ok": False, "error": f"{type(error).__name__}: {error}"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
