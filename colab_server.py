import base64
import io
import os
import re
import shutil
import subprocess
import threading
import time
from typing import List, Optional

import torch
import uvicorn
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from PIL import Image
from pydantic import BaseModel, Field
from transformers import AutoModelForCausalLM

MODEL_ID = "vikhyatk/moondream2"
MODEL_REVISION = "2025-06-21"
PORT = int(os.environ.get("PORT", "8000"))

app = FastAPI(title="TESSERACT Moondream2 Backend", version="2.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


class ChatMessage(BaseModel):
    role: str
    content: str


class ChatRequest(BaseModel):
    app_name: str = "default"
    model: Optional[str] = "moondream2"
    messages: List[ChatMessage]
    image_base64: Optional[str] = None
    image_name: Optional[str] = None
    max_new_tokens: int = Field(default=384, ge=32, le=1024)
    stream: bool = False


class ChatResponse(BaseModel):
    reply: str
    model: str
    latency_sec: float


def load_moondream():
    device = "cuda" if torch.cuda.is_available() else "cpu"
    dtype = torch.float16 if device == "cuda" else torch.float32
    print(f"Loading {MODEL_ID} ({MODEL_REVISION}) on {device} ({dtype})...")
    model = AutoModelForCausalLM.from_pretrained(
        MODEL_ID,
        revision=MODEL_REVISION,
        trust_remote_code=True,
        torch_dtype=dtype,
    ).to(device)
    model.eval()
    print("Moondream2 ready.")
    return model


MODEL = load_moondream()
BLANK_IMAGE = Image.new("RGB", (64, 64), color=(12, 22, 42))


def decode_image(image_base64: Optional[str]) -> Image.Image:
    if not image_base64:
        return BLANK_IMAGE
    raw = re.sub(r"^data:image/[^;]+;base64,", "", image_base64.strip())
    img_bytes = base64.b64decode(raw)
    return Image.open(io.BytesIO(img_bytes)).convert("RGB")


def build_prompt(messages: List[ChatMessage], has_image: bool) -> str:
    cleaned = [
        {"role": m.role.strip().lower(), "content": (m.content or "").strip()}
        for m in messages
        if (m.content or "").strip()
    ]
    if not cleaned:
        return "Describe this image in clear detail." if has_image else "Hello."

    latest_user = cleaned[-1]["content"]
    prior = cleaned[:-1][-4:]
    if not prior:
        return latest_user

    history_lines = []
    for item in prior:
        speaker = "User" if item["role"] == "user" else "Assistant"
        history_lines.append(f"{speaker}: {item['content']}")
    history_block = "\n".join(history_lines)
    return f"Previous context:\n{history_block}\n\nCurrent request: {latest_user}"


@app.get("/health")
def health():
    return {
        "status": "ok",
        "model": MODEL_ID,
        "revision": MODEL_REVISION,
        "vision": True,
        "cuda": torch.cuda.is_available(),
    }


@app.post("/chat", response_model=ChatResponse)
def chat(req: ChatRequest):
    t0 = time.perf_counter()
    has_image = bool(req.image_base64)
    image = decode_image(req.image_base64)
    prompt = build_prompt(req.messages, has_image)

    with torch.inference_mode():
        result = MODEL.query(image, prompt)

    reply = ""
    if isinstance(result, dict):
        reply = str(result.get("answer", "")).strip()
    else:
        reply = str(result).strip()

    elapsed = round(time.perf_counter() - t0, 2)
    return ChatResponse(
        reply=reply or "(No response generated)",
        model=MODEL_ID,
        latency_sec=elapsed,
    )


def ensure_cloudflared() -> str:
    existing = shutil.which("cloudflared")
    if existing:
        return existing
    local_bin = "/usr/local/bin/cloudflared"
    if os.path.exists(local_bin):
        return local_bin
    print("Installing cloudflared...")
    subprocess.run(
        [
            "wget",
            "-q",
            "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64",
            "-O",
            local_bin,
        ],
        check=True,
    )
    os.chmod(local_bin, 0o755)
    return local_bin


def start_tunnel(port: int):
    bin_path = ensure_cloudflared()
    proc = subprocess.Popen(
        [bin_path, "tunnel", "--url", f"http://127.0.0.1:{port}", "--no-autoupdate"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )
    url_pattern = re.compile(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com")
    for line in proc.stdout:
        match = url_pattern.search(line)
        if match:
            print("\n" + "=" * 60)
            print("TESSERACT MOONDREAM2 TUNNEL URL:")
            print(match.group(0))
            print("=" * 60 + "\n", flush=True)


if __name__ == "__main__":
    threading.Thread(target=start_tunnel, args=(PORT,), daemon=True).start()
    uvicorn.run(app, host="0.0.0.0", port=PORT, log_level="warning")
