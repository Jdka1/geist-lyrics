#!/bin/zsh
# Installs the optional word aligner into build/align-venv (ignored by Git)
# and downloads its models (~1.3 GB) so the first alignment does not wait.
set -euo pipefail
cd "$(dirname "$0")/.."
command -v ffmpeg >/dev/null || { echo "ffmpeg is required (brew install ffmpeg)." >&2; exit 1; }
python="${GEIST_PYTHON:-$(command -v python3.12 || command -v python3)}"
"$python" -m venv build/align-venv
build/align-venv/bin/pip install --quiet --upgrade pip
build/align-venv/bin/pip install --quiet -r align/requirements.txt
build/align-venv/bin/python - <<'PY'
import torchaudio
from demucs.pretrained import get_model
get_model("htdemucs")
torchaudio.pipelines.MMS_FA.get_model(with_star=False)
print("Word aligner ready.")
PY
