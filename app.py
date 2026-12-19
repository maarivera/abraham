"""Abraham server: song library, background separation queue, YouTube audio, sheet music, the web player and Studio."""

import json
import os
import queue
import re
import shutil
import socket
import threading
import time
import traceback
import uuid
import webbrowser
import zipfile
from pathlib import Path
from typing import Callable

import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse
from starlette.background import BackgroundTask
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from separator import DEFAULT_MODEL, MAX_SEMITONES, MODELS, device_name, encode_mp3, separate, silence_outside, stems_key, transpose_stem
from study import ANALYSIS_VERSION, DEFAULT_TUNING, TUNINGS, analyse, build_sheet, pitch_range, song_beats
from youtube import DEFAULT_QUALITY, QUALITIES, clean_error, download_audio, file_name, is_youtube_url

ROOT = Path(__file__).parent
LIBRARY = ROOT / "library"
DOWNLOADS = ROOT / "downloads"
STUDIO = ROOT / "studio"
STATIC = ROOT / "static"
EXPORT_FORMATS = ("wav", 320, 256, 192, 128)  # lossless WAV, or MP3 bitrates in kbps
AUDIO_EXTS = {".mp3", ".wav", ".flac", ".m4a", ".aac", ".ogg", ".opus", ".wma", ".aiff", ".aif", ".mp4"}

songs: dict[str, dict] = {}
lock = threading.Lock()
jobs: queue.Queue[str] = queue.Queue()
downloads: dict[str, dict] = {}
download_jobs: queue.Queue[str] = queue.Queue()


def song_dir(song_id: str) -> Path:
    return LIBRARY / song_id


def save_meta(song: dict) -> None:
    (song_dir(song["id"]) / "meta.json").write_text(json.dumps(song, indent=2))


def update(song_id: str, persist: bool = True, **fields) -> None:
    with lock:
        song = songs[song_id]
        song.update(fields)
        if persist:
            save_meta(song)


def load_library() -> None:
    LIBRARY.mkdir(exist_ok=True)
    for meta in LIBRARY.glob("*/meta.json"):
        song = json.loads(meta.read_text())
        if song["status"] in ("queued", "processing"):
            song.update(status="queued", progress=0)
            jobs.put(song["id"])
        songs[song["id"]] = song


def download_dir(download_id: str) -> Path:
    return DOWNLOADS / download_id


def audio_path(item: dict) -> Path:
    return download_dir(item["id"]) / file_name(item["quality"])


def update_download(download_id: str, persist: bool = True, **fields) -> None:
    with lock:
        item = downloads[download_id]
        item.update(fields)
        if persist:
            (download_dir(download_id) / "meta.json").write_text(json.dumps(item, indent=2))


def load_downloads() -> None:
    DOWNLOADS.mkdir(exist_ok=True)
    for meta in DOWNLOADS.glob("*/meta.json"):
        item = json.loads(meta.read_text())
        item.setdefault("quality", item.get("kbps", DEFAULT_QUALITY))  # saved before WAV existed
        if item["status"] in ("queued", "downloading"):
            item.update(status="queued", progress=0)
            download_jobs.put(item["id"])
        downloads[item["id"]] = item


def download_worker() -> None:
    while True:
        download_id = download_jobs.get()
        with lock:
            item = downloads.get(download_id)
        if item is None:  # deleted while queued
            continue
        update_download(download_id, status="downloading", progress=0)

        def on_progress(frac: float) -> None:
            update_download(download_id, persist=False, progress=round(frac, 3))

        try:
            result = download_audio(url=item["url"], dest=audio_path(item), quality=item["quality"], on_progress=on_progress)
            update_download(
                download_id, status="ready", progress=1,
                title=result["title"], artist=result["artist"], duration=result["duration"],
            )
        except Exception as e:
            traceback.print_exc()
            update_download(download_id, status="error", error=clean_error(e))


def find_key(song: dict) -> dict:
    """The song's detected key, worked out once and kept with the song."""
    if not song.get("key"):
        stems = song_dir(song["id"]) / "stems"
        pitched = [stems / f"{name}.wav" for name in song["stems"] if name != "drums"]
        update(song["id"], key=stems_key(pitched))
    return song["key"]


def worker() -> None:
    while True:
        song_id = jobs.get()
        with lock:
            song = songs.get(song_id)
        if song is None:  # deleted while queued
            continue
        update(song_id, status="processing", progress=0)
        last_saved = 0.0

        def on_progress(frac: float) -> None:
            nonlocal last_saved
            update(song_id, persist=False, progress=round(frac, 3))
            if time.time() - last_saved > 5:
                last_saved = time.time()
                update(song_id)

        try:
            src = song_dir(song_id) / song["file"]
            result = separate(src, song_dir(song_id) / "stems", song["model"], on_progress=on_progress)
            update(
                song_id, status="ready", progress=1,
                stems=list(result["stems"]), duration=result["duration"],
                zip=result["zip"].name,
            )
        except Exception as e:
            traceback.print_exc()
            update(song_id, status="error", error=str(e) or type(e).__name__)
            continue
        try:
            find_key(song)
        except Exception:  # the stems are fine; the player can ask again later
            traceback.print_exc()


app = FastAPI(title="Abraham")


@app.middleware("http")
async def always_revalidate(request: Request, call_next):
    """Make browsers check for changes, so an update never runs against a cached app.js."""
    response = await call_next(request)
    response.headers["Cache-Control"] = "no-cache"
    return response


@app.get("/api/info")
def info():
    models = [{"id": k, "description": v} for k, v in MODELS.items()]
    return {
        "device": device_name(), "models": models, "default_model": DEFAULT_MODEL,
        "qualities": QUALITIES, "default_quality": DEFAULT_QUALITY, "export_formats": EXPORT_FORMATS,
        "tunings": [{"id": k, "label": v[0]} for k, v in TUNINGS.items()], "default_tuning": DEFAULT_TUNING,
    }


@app.get("/api/songs")
def list_songs():
    with lock:
        return sorted(songs.values(), key=lambda s: s["created"], reverse=True)


def add_song(title: str, ext: str, model: str, write: Callable[[Path], None]) -> dict:
    """Create a library entry, let `write` put the audio at the given path, and queue it."""
    song_id = uuid.uuid4().hex[:12]
    folder = song_dir(song_id)
    folder.mkdir(parents=True)
    write(folder / f"original{ext}")
    song = {
        "id": song_id, "title": title, "file": f"original{ext}",
        "model": model, "status": "queued", "progress": 0, "error": None,
        "stems": [], "duration": None, "zip": None, "created": time.time(),
    }
    with lock:
        songs[song_id] = song
        save_meta(song)
    jobs.put(song_id)
    return song


@app.post("/api/songs")
async def upload(files: list[UploadFile] = File(...), model: str = Form(DEFAULT_MODEL)):
    if model not in MODELS:
        raise HTTPException(400, f"Unknown model {model}")
    created = []
    for f in files:
        ext = Path(f.filename or "").suffix.lower()
        if ext not in AUDIO_EXTS:
            raise HTTPException(400, f"{f.filename}: unsupported file type")
        def write(path: Path) -> None:
            with open(path, "wb") as out:
                shutil.copyfileobj(f.file, out)

        created.append(add_song(Path(f.filename).stem, ext, model, write))
    return created


def get_song(song_id: str) -> dict:
    with lock:
        song = songs.get(song_id)
    if song is None:
        raise HTTPException(404, "Song not found")
    return song


@app.get("/api/songs/{song_id}")
def song_detail(song_id: str):
    return get_song(song_id)


@app.delete("/api/songs/{song_id}")
def delete_song(song_id: str):
    song = get_song(song_id)
    if song["status"] == "processing":
        raise HTTPException(409, "Song is being processed; wait for it to finish")
    with lock:
        songs.pop(song_id, None)
    shutil.rmtree(song_dir(song_id), ignore_errors=True)
    return {"ok": True}


@app.get("/api/songs/{song_id}/key")
def song_key(song_id: str):
    song = get_song(song_id)
    if song["status"] != "ready":
        raise HTTPException(409, "Song isn't separated yet")
    return find_key(song)


def find_analysis(song: dict, stem: str) -> dict:
    """The stem's notes and beats, worked out once and kept with the song."""
    path = song_dir(song["id"]) / "study" / f"{stem}.json"
    if path.exists():
        analysis = json.loads(path.read_text())
        if analysis.get("version") == ANALYSIS_VERSION:
            return analysis
    stems = song_dir(song["id"]) / "stems"
    drums = stems / "drums.wav" if "drums" in song["stems"] else None
    analysis = analyse(stems / f"{stem}.wav", drums, *pitch_range(stem))
    path.parent.mkdir(exist_ok=True)
    path.write_text(json.dumps(analysis))
    return analysis


@app.get("/api/songs/{song_id}/sheet/{stem}")
def song_sheet(song_id: str, stem: str, tuning: str = DEFAULT_TUNING):
    song = get_song(song_id)
    if song["status"] != "ready":
        raise HTTPException(409, "Song isn't separated yet")
    if stem not in song["stems"] or stem == "drums":
        raise HTTPException(404, "No notes to write out for that track")
    if tuning not in TUNINGS:
        raise HTTPException(400, "Unknown tuning")
    return build_sheet(find_analysis(song, stem), stem, find_key(song), tuning)


BEATS_VERSION = 1  # raise when the same audio would give different beats, so saved ones are redone


@app.get("/api/songs/{song_id}/beats")
def beats(song_id: str):
    """The song's beats for the click track, from the drums when there are any, worked out once and kept."""
    song = get_song(song_id)
    if song["status"] != "ready":
        raise HTTPException(409, "Song isn't separated yet")
    stems = song_dir(song_id) / "stems"
    path = stems / "beats.json"
    if path.exists():
        saved = json.loads(path.read_text())
        if saved.get("version") == BEATS_VERSION:
            return saved
    names = ["drums"] if "drums" in song["stems"] else song["stems"]
    result = {"version": BEATS_VERSION, **song_beats([stems / f"{name}.wav" for name in names])}
    tmp = stems / f"{uuid.uuid4().hex}.json"
    tmp.write_text(json.dumps(result))
    tmp.replace(path)
    return result


@app.get("/api/songs/{song_id}/peaks")
def peaks(song_id: str):
    get_song(song_id)
    return FileResponse(song_dir(song_id) / "stems" / "peaks.json")


def stem_path(song_id: str, stem: str, semitones: int) -> Path:
    """The stem's WAV at this transposition, rendered the first time it's asked for."""
    stems = song_dir(song_id) / "stems"
    if not semitones:
        return stems / f"{stem}.wav"
    path = stems / "transposed" / f"{stem}{semitones:+d}.wav"
    if not path.exists():
        transpose_stem(stems / f"{stem}.wav", path, semitones)
    return path


def key_suffix(semitones: int) -> str:
    return f" ({semitones:+d})" if semitones else ""


def parse_format(text: str) -> int | None:
    """Read an export format: None for WAV, or an MP3 bitrate in kbps."""
    if text == "wav":
        return None
    if text.isdigit() and int(text) in EXPORT_FORMATS:
        return int(text)
    raise HTTPException(400, f"Bad format {text}")


def as_mp3(wav: Path, kbps: int) -> Path:
    """An MP3 of this WAV, kept in an mp3 folder next to it, encoded the first time it's asked for."""
    dest = wav.parent / "mp3" / f"{wav.stem} {kbps}.mp3"
    if not dest.exists():
        encode_mp3(wav, dest, kbps)
    return dest


@app.get("/api/songs/{song_id}/stems/{stem}")
def stem_file(
    song_id: str, stem: str,
    semitones: int = Query(0, ge=-MAX_SEMITONES, le=MAX_SEMITONES), format: str = "wav",
):
    song = get_song(song_id)
    if stem not in song["stems"]:
        raise HTTPException(404, "Stem not found")
    kbps = parse_format(format)
    path = stem_path(song_id, stem, semitones)
    name = f"{song['title']} - {stem}{key_suffix(semitones)}"
    if kbps is None:
        return FileResponse(path, filename=f"{name}.wav")
    return FileResponse(as_mp3(path, kbps), filename=f"{name}.mp3")


@app.post("/api/encode")
async def encode(request: Request, format: str):
    """Turn a WAV made in the browser (a mix, or a trimmed track) into an MP3."""
    kbps = parse_format(format)
    if kbps is None:
        raise HTTPException(400, "Only MP3 needs encoding")
    folder = ROOT / "tmp"
    folder.mkdir(exist_ok=True)
    src, dest = folder / f"{uuid.uuid4().hex}.wav", folder / f"{uuid.uuid4().hex}.mp3"
    try:
        with src.open("wb") as f:
            async for chunk in request.stream():
                f.write(chunk)
        encode_mp3(src, dest, kbps)
    except Exception:
        dest.unlink(missing_ok=True)
        raise HTTPException(400, "Couldn't encode that audio")
    finally:
        src.unlink(missing_ok=True)
    return FileResponse(dest, media_type="audio/mpeg", background=BackgroundTask(dest.unlink, missing_ok=True))


def parse_transpose(text: str, stems: list[str]) -> dict[str, int]:
    """Read "vocals:2,bass:-1" into {stem: semitones}, leaving out stems that aren't shifted."""
    shifts = {}
    for part in filter(None, text.split(",")):
        stem, _, value = part.partition(":")
        try:
            semitones = int(value)
        except ValueError:
            raise HTTPException(400, f"Bad transpose value {part}")
        if stem not in stems or abs(semitones) > MAX_SEMITONES:
            raise HTTPException(400, f"Bad transpose value {part}")
        if semitones:
            shifts[stem] = semitones
    return dict(sorted(shifts.items()))


def parse_trim(text: str, stems: list[str], duration: float) -> dict[str, tuple[float, float]]:
    """Read "vocals:1.25-30.50,bass:0.00-12.00" into {stem: (start seconds, end seconds)}."""
    trims = {}
    for part in filter(None, text.split(",")):
        stem, _, times = part.partition(":")
        start, _, end = times.partition("-")
        try:
            start, end = float(start), float(end)
        except ValueError:
            raise HTTPException(400, f"Bad trim value {part}")
        if stem not in stems or not 0 <= start < end <= duration + 1:
            raise HTTPException(400, f"Bad trim value {part}")
        trims[stem] = (start, end)
    return dict(sorted(trims.items()))


def trimmed_stem(path: Path, start: float, end: float) -> Path:
    """A copy of the stem, kept next to it, that's silent outside these times."""
    dest = path.parent / "trimmed" / f"{path.stem} {start:.2f}-{end:.2f}.wav"
    if not dest.exists():
        dest.parent.mkdir(exist_ok=True)
        silence_outside(path, dest, start, end)
    return dest


@app.get("/api/songs/{song_id}/zip")
def stems_zip(song_id: str, transpose: str = "", trim: str = "", format: str = "wav"):
    song = get_song(song_id)
    if not song["zip"]:
        raise HTTPException(404, "Stems not ready")
    filename = f"{song['title']} - stems.zip"
    kbps = parse_format(format)
    shifts = parse_transpose(transpose, song["stems"])
    trims = parse_trim(trim, song["stems"], song["duration"])
    if not shifts and not trims and kbps is None:
        return FileResponse(song_dir(song_id) / "stems" / song["zip"], filename=filename)
    # Rendered first, so the zip is only created once every stem has succeeded.
    paths = {stem: stem_path(song_id, stem, shifts.get(stem, 0)) for stem in song["stems"]}
    paths |= {stem: trimmed_stem(paths[stem], *times) for stem, times in trims.items()}
    if kbps:
        paths = {stem: as_mp3(path, kbps) for stem, path in paths.items()}
    folder = song_dir(song_id) / "stems" / "transposed"
    folder.mkdir(exist_ok=True)
    names = [f"{s}{n:+d}" for s, n in shifts.items()] + [f"{s}={a:.2f}-{b:.2f}" for s, (a, b) in trims.items()]
    names += [f"mp3={kbps}"] if kbps else []
    path = folder / f"stems {uuid.uuid5(uuid.NAMESPACE_OID, ' '.join(names)).hex}.zip"
    if not path.exists():
        tmp = folder / f"{uuid.uuid4().hex}.zip"
        with zipfile.ZipFile(tmp, "w") as zf:
            for stem, audio in paths.items():
                zf.write(audio, f"{stem}{key_suffix(shifts.get(stem, 0))}{audio.suffix}")
        tmp.replace(path)
    return FileResponse(path, filename=filename)


class DownloadRequest(BaseModel):
    url: str
    quality: int | str = DEFAULT_QUALITY


class SeparateRequest(BaseModel):
    model: str = DEFAULT_MODEL


def get_download(download_id: str) -> dict:
    with lock:
        item = downloads.get(download_id)
    if item is None:
        raise HTTPException(404, "Download not found")
    return item


@app.get("/api/downloads")
def list_downloads():
    with lock:
        return sorted(downloads.values(), key=lambda d: d["created"], reverse=True)


@app.post("/api/downloads")
def start_download(req: DownloadRequest):
    url = req.url.strip()
    if not is_youtube_url(url):
        raise HTTPException(400, "That doesn't look like a YouTube link")
    if req.quality not in QUALITIES:
        raise HTTPException(400, f"Unknown quality {req.quality}")
    download_id = uuid.uuid4().hex[:12]
    download_dir(download_id).mkdir(parents=True)
    item = {
        "id": download_id, "url": url, "quality": req.quality, "title": url, "artist": "",
        "status": "queued", "progress": 0, "error": None, "duration": None,
        "created": time.time(),
    }
    with lock:
        downloads[download_id] = item
    update_download(download_id)
    download_jobs.put(download_id)
    return item


@app.get("/api/downloads/{download_id}/file")
def download_file(download_id: str):
    item = get_download(download_id)
    if item["status"] != "ready":
        raise HTTPException(404, "Audio not ready")
    path = audio_path(item)
    return FileResponse(path, filename=f"{item['title']}{path.suffix}")


@app.post("/api/downloads/{download_id}/separate")
def separate_download(download_id: str, req: SeparateRequest):
    item = get_download(download_id)
    if item["status"] != "ready":
        raise HTTPException(409, "Audio not ready")
    if req.model not in MODELS:
        raise HTTPException(400, f"Unknown model {req.model}")
    source = audio_path(item)
    return add_song(item["title"], source.suffix, req.model, lambda path: shutil.copyfile(source, path))


@app.delete("/api/downloads/{download_id}")
def delete_download(download_id: str):
    item = get_download(download_id)
    if item["status"] == "downloading":
        raise HTTPException(409, "Still downloading; wait for it to finish")
    with lock:
        downloads.pop(download_id, None)
    shutil.rmtree(download_dir(download_id), ignore_errors=True)
    return {"ok": True}


# ---------- Studio: multitrack projects, each a folder with project.json and its audio files ----------

STUDIO_FILE = re.compile(r"^[0-9a-f]{32}\.(wav|mp3|flac|m4a|aac|ogg|opus|aiff|aif|mp4|webm)$")
STUDIO_MAX_JSON = 20 * 1024 * 1024
studio_lock = threading.Lock()


def project_dir(project_id: str) -> Path:
    if not re.fullmatch(r"[0-9a-f]{12}", project_id):
        raise HTTPException(404, "Project not found")
    folder = STUDIO / project_id
    if not (folder / "project.json").exists():
        raise HTTPException(404, "Project not found")
    return folder


def read_project(project_id: str) -> dict:
    return json.loads((project_dir(project_id) / "project.json").read_text())


def write_project(project: dict) -> None:
    folder = STUDIO / project["id"]
    tmp = folder / f"{uuid.uuid4().hex}.json.tmp"
    tmp.write_text(json.dumps(project))
    tmp.replace(folder / "project.json")


def project_files(project: dict) -> set[str]:
    """Every audio file the project uses: clips, a sampler's sound and pad samples."""
    used = set()
    for track in project.get("tracks", []):
        used.update(c["file"] for c in track.get("clips", []) if c.get("file"))
        if (track.get("sample") or {}).get("file"):
            used.add(track["sample"]["file"])
        used.update(p["file"] for p in track.get("pads") or [] if p and p.get("file"))
    return used


def drop_unused_files(project: dict) -> None:
    """Remove audio no version of the project uses any more (an undo history doesn't outlive the page)."""
    used, cutoff = project_files(project), time.time() - 600  # a file just uploaded may not be saved yet
    for path in (STUDIO / project["id"] / "files").glob("*"):
        if path.name not in used and path.stat().st_mtime < cutoff:
            path.unlink(missing_ok=True)


class NewProject(BaseModel):
    name: str = "Untitled project"


class SongStem(BaseModel):
    song_id: str
    stem: str


@app.get("/api/studio")
def list_projects():
    STUDIO.mkdir(exist_ok=True)
    out = []
    for meta in STUDIO.glob("*/project.json"):
        try:
            p = json.loads(meta.read_text())
        except (OSError, json.JSONDecodeError):
            continue
        out.append({"id": p["id"], "name": p.get("name", ""), "bpm": p.get("bpm"), "tracks": len(p.get("tracks", [])),
                    "created": p.get("created"), "updated": p.get("updated")})
    return sorted(out, key=lambda p: p["updated"] or 0, reverse=True)


@app.post("/api/studio")
def create_project(req: NewProject):
    project_id = uuid.uuid4().hex[:12]
    (STUDIO / project_id / "files").mkdir(parents=True)
    now = time.time()
    project = {"id": project_id, "name": req.name.strip()[:120] or "Untitled project", "bpm": 120,
               "created": now, "updated": now, "tracks": []}
    write_project(project)
    return project


@app.get("/api/studio/{project_id}")
def get_project(project_id: str):
    with studio_lock:
        project = read_project(project_id)
        drop_unused_files(project)
    return project


@app.put("/api/studio/{project_id}")
async def save_project(project_id: str, request: Request):
    body = await request.body()
    if len(body) > STUDIO_MAX_JSON:
        raise HTTPException(413, "Project is too large")
    try:
        project = json.loads(body)
    except json.JSONDecodeError:
        raise HTTPException(400, "Bad project")
    if not isinstance(project, dict) or not isinstance(project.get("tracks"), list):
        raise HTTPException(400, "Bad project")
    with studio_lock:
        old = read_project(project_id)
        project.update(id=project_id, created=old.get("created"), updated=time.time())
        project["name"] = str(project.get("name") or "Untitled project")[:120]
        write_project(project)
    return {"updated": project["updated"]}


@app.delete("/api/studio/{project_id}")
def delete_project(project_id: str):
    shutil.rmtree(project_dir(project_id), ignore_errors=True)
    return {"ok": True}


@app.post("/api/studio/{project_id}/files")
async def upload_project_file(project_id: str, request: Request, ext: str = "wav"):
    """Store a recording or an imported sound; the body is the file itself."""
    ext = ext.lower().lstrip(".")
    name = f"{uuid.uuid4().hex}.{ext}"
    if not STUDIO_FILE.match(name):
        raise HTTPException(400, "Unsupported file type")
    folder = project_dir(project_id) / "files"
    folder.mkdir(exist_ok=True)
    tmp = folder / f"{name}.part"
    with open(tmp, "wb") as out:
        async for chunk in request.stream():
            out.write(chunk)
    tmp.replace(folder / name)
    return {"file": name}


@app.post("/api/studio/{project_id}/files/from-song")
def copy_song_stem(project_id: str, req: SongStem):
    """Bring a separated track from My Songs into the project."""
    song = get_song(req.song_id)
    if req.stem not in song["stems"]:
        raise HTTPException(404, "Stem not found")
    folder = project_dir(project_id) / "files"
    folder.mkdir(exist_ok=True)
    name = f"{uuid.uuid4().hex}.wav"
    shutil.copyfile(stem_path(req.song_id, req.stem, 0), folder / name)
    return {"file": name, "name": f"{song['title']} - {req.stem.replace("_", " ").title()}"}


@app.get("/api/studio/{project_id}/files/{name}")
def project_file(project_id: str, name: str):
    if not STUDIO_FILE.match(name):
        raise HTTPException(404, "File not found")
    path = project_dir(project_id) / "files" / name
    if not path.exists():
        raise HTTPException(404, "File not found")
    return FileResponse(path)


@app.get("/")
def index():
    return FileResponse(STATIC / "index.html")


app.mount("/static", StaticFiles(directory=STATIC), name="static")


if __name__ == "__main__":
    load_library()
    load_downloads()
    threading.Thread(target=worker, daemon=True).start()
    threading.Thread(target=download_worker, daemon=True).start()
    port = int(os.environ.get("PORT", 7860))
    # Under WSL, Windows can't always reach 127.0.0.1 inside WSL: listen on every address
    # and point the browser at WSL's own address instead.
    proc_version = Path("/proc/version")
    wsl = proc_version.exists() and "microsoft" in proc_version.read_text().lower()
    host = "127.0.0.1"
    if wsl:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))  # no packet is sent; this just picks the outgoing address
            host = s.getsockname()[0]
    url = f"http://{host}:{port}"
    print(f"Abraham running at {url}  (Ctrl+C to stop)")
    if os.environ.get("NO_BROWSER") != "1":
        threading.Timer(1.5, lambda: webbrowser.open(url)).start()
    uvicorn.run(app, host="0.0.0.0" if wsl else "127.0.0.1", port=port, log_level="warning")
