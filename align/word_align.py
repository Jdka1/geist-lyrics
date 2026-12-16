"""Align known lyric lines to the exact local recording, word by word.

Reads JSON on stdin: {"audio": path, "lines": [{"at": ms, "text": str}, ...]}
Writes JSON on stdout: {"words": [{"text", "at", "end", "score", "line"}], ...}

Pipeline: ffmpeg decode -> Demucs (htdemucs) vocal stem -> MMS_FA CTC
emissions -> Viterbi forced alignment of each line's words inside a window
around its published line time. Runs entirely on this machine.
"""
import json, os, re, subprocess, sys, unicodedata

import numpy as np
import torch
import torchaudio

FRAME_S = 0.02  # MMS_FA emits one frame per 20 ms
torch.set_num_threads(max(1, int(os.environ.get("GEIST_ALIGN_THREADS", "2"))))


def log(*args):
    print(*args, file=sys.stderr, flush=True)


def device():
    pref = os.environ.get("GEIST_ALIGN_DEVICE")
    if pref:
        return torch.device(pref)
    return torch.device("mps" if torch.backends.mps.is_available() else "cpu")


def decode(path, rate, channels):
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-nostdin", "-i", path, "-f", "f32le", "-ac", str(channels), "-ar", str(rate), "-"],
        check=True, stdout=subprocess.PIPE).stdout
    return torch.from_numpy(np.frombuffer(raw, dtype=np.float32).copy()).reshape(-1, channels).T


def decoder_delay_ms(path):
    """Samples ffmpeg trims from the start (MP3 encoder delay, AAC priming).

    Rekordbox's deck clock counts them: on this library its beat grids sit
    25 ms later against ffmpeg's trimmed decode than against the untrimmed
    one. Adding this delay puts aligned times on Rekordbox's clock.
    """
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=start_time",
                          "-of", "csv=p=0", path], stdout=subprocess.PIPE, text=True).stdout.strip()
    try:
        return max(0.0, float(out.split(",")[0]) * 1000)
    except ValueError:
        return 0.0


def vocals(path, dev):
    from demucs.apply import apply_model
    from demucs.pretrained import get_model
    model = get_model("htdemucs")
    model.eval()
    mix = decode(path, model.samplerate, 2)
    ref = mix.mean(0)
    mix = (mix - ref.mean()) / (ref.std() + 1e-8)
    with torch.inference_mode():
        out = apply_model(model, mix[None], device=dev, shifts=0, split=True, overlap=0.25, progress=False)[0]
    stem = out[model.sources.index("vocals")] * ref.std() + ref.mean()
    return torchaudio.functional.resample(stem.mean(0).cpu(), model.samplerate, 16000)


def emissions(wave, dev):
    bundle = torchaudio.pipelines.MMS_FA
    model = bundle.get_model(with_star=False).to(dev).eval()
    chunk, hop = 16000 * 30, 16000 * 28  # 30 s windows, 2 s overlap
    parts, total = [], wave.shape[0]
    with torch.inference_mode():
        for start in range(0, total, hop):
            piece = wave[start:start + chunk]
            if piece.shape[0] < 400:
                break
            em, _ = model(piece[None].to(dev))
            em = torch.log_softmax(em[0].float().cpu(), dim=-1)
            skip = 0 if start == 0 else int(1.0 / FRAME_S)  # drop the first 1 s of overlap
            keep_end = em.shape[0] if start + chunk >= total else em.shape[0] - int(1.0 / FRAME_S)
            parts.append(em[skip:keep_end])
            if start + chunk >= total:
                break
    return torch.cat(parts), bundle.get_dict(star=None)


def romanize(word):
    text = unicodedata.normalize("NFKD", word.lower())
    text = "".join(c for c in text if not unicodedata.combining(c))
    text = text.replace("ß", "ss").replace("æ", "ae").replace("ø", "o").replace("’", "'")
    return re.sub(r"[^a-z']", "", text).strip("'")


def tokens_of(line_text):
    """Split a line into display words; parenthesised backing vocals are skipped."""
    depth, kept = 0, []
    for ch in line_text:
        if ch == "(":
            depth += 1
        elif ch == ")" and depth:
            depth -= 1
        elif not depth:
            kept.append(ch)
    words = []
    for raw in "".join(kept).split():
        shown = re.sub(r"^[^\w]+|[^\w]+$", "", raw, flags=re.UNICODE)
        if shown:
            words.append((shown, romanize(raw)))
    return words


def align_window(em, labels, start_f, end_f, word_ids):
    seg = em[start_f:end_f]
    flat = [t for ids in word_ids for t in ids]
    # CTC needs at least one frame per token plus one per repeated letter.
    repeats = sum(1 for a, b in zip(flat, flat[1:]) if a == b)
    if not flat or seg.shape[0] < len(flat) + repeats:
        return None
    path, scores = torchaudio.functional.forced_align(seg[None], torch.tensor([flat], dtype=torch.int32), blank=0)
    spans = torchaudio.functional.merge_tokens(path[0], scores[0].exp())
    if len(spans) != len(flat):
        return None
    out, i = [], 0
    for ids in word_ids:
        group = spans[i:i + len(ids)]
        i += len(ids)
        score = sum(g.score * (g.end - g.start) for g in group) / sum(g.end - g.start for g in group)
        out.append(((start_f + group[0].start) * FRAME_S, (start_f + group[-1].end) * FRAME_S, float(score)))
    return out


def align_pass(em, labels, lines, shift, pre, post):
    n = em.shape[0]
    total = n * FRAME_S
    result, prev_end = [], 0.0
    for i, line in enumerate(lines):
        words = tokens_of(line["text"])
        if not words:
            continue
        at = line["at"] / 1000 + shift
        nxt = lines[i + 1]["at"] / 1000 + shift if i + 1 < len(lines) else min(at + 8, total)
        start = max(prev_end - 0.1, at - pre, 0)
        end = min(max(nxt + post, start + 0.5), total)
        alignable = [(k, [labels[c] for c in r]) for k, (_, r) in enumerate(words) if r]
        spans = None
        if alignable and end > start:
            spans = align_window(em, labels, int(start / FRAME_S), int(end / FRAME_S), [ids for _, ids in alignable])
        timed = {}
        if spans:
            for (k, _), span in zip(alignable, spans):
                timed[k] = span
            prev_end = max(prev_end, spans[-1][1])
        for k, (shown, _) in enumerate(words):
            s, e, score = timed.get(k, (None, None, 0.0))
            result.append({"text": shown, "at": None if s is None else round(s * 1000),
                           "end": None if e is None else round(e * 1000), "score": round(score, 3), "line": i})
    return result


def mean_score(words):
    return float(np.mean([w["score"] for w in words])) if words else 0.0


def search_shift(em, labels, lines):
    # Published line times can be offset from this recording (different
    # master, intro edit, or sloppy sync). Score tight-window alignments over
    # a range of constant shifts and keep the most confident.
    best = (-1.0, 0.0)
    for shift in np.arange(-2.0, 2.01, 0.25):
        best = max(best, (mean_score(align_pass(em, labels, lines, float(shift), 0.8, 0.4)), float(shift)))
    for shift in np.arange(best[1] - 0.2, best[1] + 0.21, 0.05):
        best = max(best, (mean_score(align_pass(em, labels, lines, float(shift), 0.8, 0.4)), float(shift)))
    return best[1]


def align_lines(em, labels, lines):
    shift = search_shift(em, labels, lines)
    words = align_pass(em, labels, lines, shift, 1.0, 0.6)
    # A word is verified only when the audio pins it down: after scrambling
    # the published line times (a constant offset plus per-line jitter) and
    # aligning again, it must land on the same frames. Lyrics that are not
    # actually sung drift with the windows and fail.
    rng = np.random.default_rng(20261215)
    for offset in (700, -700):
        jittered = [{"at": line["at"] + offset + rng.uniform(-400, 400), "text": line["text"]} for line in lines]
        probe = align_pass(em, labels, jittered, search_shift(em, labels, jittered), 1.0, 0.6)
        for word, other in zip(words, probe):
            ok = word["at"] is not None and other["at"] is not None and abs(other["at"] - word["at"]) <= 40
            word["verified"] = word.get("verified", True) and ok
    return words, shift


def align(audio, lines):
    dev = device()
    log("separating vocals on", dev)
    wave = vocals(audio, dev)
    log("computing emissions")
    em, labels = emissions(wave, dev)
    delay = decoder_delay_ms(audio)
    # Search with published times in Rekordbox's clock converted to the decoded clock.
    words, shift = align_lines(em, labels, [{**line, "at": line["at"] - delay} for line in lines])
    for word in words:
        if word["at"] is not None:
            word["at"] = round(word["at"] + delay)
            word["end"] = round(word["end"] + delay)
    verified = sum(w["verified"] for w in words) / max(1, len(words))
    return {"words": words, "lineShiftMs": round(shift * 1000), "decoderDelayMs": round(delay, 1), "verified": round(verified, 3),
            "frames": em.shape[0], "device": str(dev)}


if __name__ == "__main__":
    job = json.load(sys.stdin)
    json.dump(align(job["audio"], job["lines"]), sys.stdout)
