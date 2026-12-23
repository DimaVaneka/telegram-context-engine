"""Download pinned model artifacts at build time; runtime needs no model account."""
from pathlib import Path
from urllib.request import urlretrieve
from huggingface_hub import snapshot_download

snapshot_download(
    "Systran/faster-whisper-small",
    revision="536b0662742c02347bc0e980a01041f333bce120",
    local_dir="/models/whisper",
    allow_patterns=["config.json", "model.bin", "tokenizer.json", "vocabulary.json"],
)
root = Path("/models/piper")
root.mkdir(parents=True, exist_ok=True)
base = "https://huggingface.co/rhasspy/piper-voices/resolve/0e65c26a78e9a841beb05f417d0240aca74d38cb/ru/ru_RU/denis/medium/"
for name in ["ru_RU-denis-medium.onnx", "ru_RU-denis-medium.onnx.json", "MODEL_CARD"]:
    urlretrieve(base + name, root / name)
