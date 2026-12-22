import os

# Must be set before torch is imported (generation loads it lazily).
os.environ["PYTORCH_ENABLE_MPS_FALLBACK"] = "1"
# Both must be set together: high alone at 0.55 leaves default low=1.4 → "invalid low watermark ratio".
# FLUX keeps T5 on CPU + sliced MPS attention so 0.0 does not trigger the old 44 GiB T5 buffer.
os.environ["PYTORCH_MPS_HIGH_WATERMARK_RATIO"] = "0.0"
os.environ["PYTORCH_MPS_LOW_WATERMARK_RATIO"] = "0.0"

# rembg → pymatting → numba: default cache next to site-packages fails under Electron.
_numba_cache = os.path.expanduser("~/Library/Caches/canvas-numba")
os.makedirs(_numba_cache, exist_ok=True)
os.environ.setdefault("NUMBA_CACHE_DIR", _numba_cache)

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
import faulthandler

# Dump Python stacks on native crashes (Metal assertions, SIGABRT/SIGSEGV).
faulthandler.enable()

from api import generation
from api import video as video_api
from api import audio as audio_api
from api import threed as threed_api
from api import script as script_api
from api import motion as motion_api
from api import face_swap as face_swap_api
from api import packer as packer_api
from api import intelligence as intelligence_api
from api import wan_animate as wan_animate_api
from api import compute as compute_api

app = FastAPI(title="AI Creative Workstation Inference Sidecar")

# Allow renderer (localhost:5173) to call the sidecar
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(generation.router, prefix="/api")
app.include_router(video_api.router, prefix="/api")
app.include_router(motion_api.router, prefix="/api")
app.include_router(audio_api.router, prefix="/api")
app.include_router(threed_api.router, prefix="/api")
app.include_router(script_api.router, prefix="/api")
app.include_router(face_swap_api.router, prefix="/api")
app.include_router(packer_api.router, prefix="/api")
app.include_router(intelligence_api.router, prefix="/api")
app.include_router(wan_animate_api.router, prefix="/api")
app.include_router(compute_api.router, prefix="/api")

@app.get("/health")
def health_check():
    return {"status": "ok", "service": "acw-sidecar"}

@app.get("/hardware")
def get_hardware():
    from intelligence.hardware import static_profile

    profile = static_profile()
    return {
        "os": profile["identity"]["os"],
        "arch": profile["identity"]["arch"],
        "memory_gb": profile["memory"]["total_gb"],
        "processor": profile["identity"]["cpu"],
        "memory_kind": profile["memory"]["kind"],
        "vram_bytes": profile["memory"]["vram_bytes"],
        "unified_bytes": profile["memory"]["unified_bytes"],
    }

if __name__ == "__main__":
    import uvicorn

    # No reload=True: the reloader leaves orphan workers holding the port.
    # Pass the app object, not "main:app", so uvicorn does not re-import from
    # Electron's cwd and block /health on heavy ML imports.
    uvicorn.run(app, host="127.0.0.1", port=57291, log_level="info")
