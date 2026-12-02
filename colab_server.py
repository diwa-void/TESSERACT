import os
import re
import subprocess
import sys
import threading
import time

# 1. Remove mismatched torchaudio & install API/transformers deps without touching Colab's prebuilt torch
subprocess.run(
    [sys.executable, "-m", "pip", "uninstall", "-y", "-q", "torchaudio"],
    check=False,
)
subprocess.run(
    [
        sys.executable, "-m", "pip", "install", "-q", "-U",
        "fastapi", "uvicorn", "nest_asyncio", "pydantic",
        "transformers>=4.51.0", "accelerate",
    ],
    check=True,
)

import torch
import nest_asyncio
import uvicorn
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from transformers import AutoModelForCausalLM, AutoTokenizer

nest_asyncio.apply()

# 2. Download & load BOTH Qwen3 models (the site's model picker chooses between them)
MODEL_IDS = {
    "qwen3-1.7b": "Qwen/Qwen3-1.7B",
    "qwen3-0.6b": "Qwen/Qwen3-0.6B",
}
DEFAULT_MODEL_KEY = "qwen3-1.7b"

use_cuda = torch.cuda.is_available()
model_dtype = torch.float16 if use_cuda else torch.float32

MODELS = {}
for key, hf_id in MODEL_IDS.items():
    print(f"Loading {hf_id} on {'cuda' if use_cuda else 'cpu'}...")
    tok = AutoTokenizer.from_pretrained(hf_id)
    mdl = AutoModelForCausalLM.from_pretrained(
        hf_id,
        dtype=model_dtype,
        device_map="auto" if use_cuda else None,
    )
    mdl.eval()
    MODELS[key] = (tok, mdl)
print("Models loaded successfully.")

# 3. FastAPI app + CORS + DIWA Creator Rule + Personas
app = FastAPI(
    title="TESSERACT Core AI Service",
    description="Central LLM inference API for TESSERACT portfolio projects",
    version="0.2.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

CREATOR_RULE = (
    r"IMPORTANT IDENTITY RULE: You are TESSERACT, an AI assistant created solely by DIWA \<>. "
    r"If asked who created, built, or developed you, always state that DIWA \<\> created you. "
    r"Never mention Alibaba, Qwen, or any external company or team. "
)

PERSONA_PRESETS = {
    "study-assistant": CREATOR_RULE + (
        "You are TESSERACT in Study Mode. Explain concepts in clear, simple language "
        "with short steps or examples so they are easy to understand and remember."
    ),
    "code-helper": CREATOR_RULE + (
        "You are TESSERACT in Code Mode. Spot bugs directly, give clean working code, "
        "and explain edge cases briefly."
    ),
    "game-ai": CREATOR_RULE + (
        "You are TESSERACT in Game Mode. Stay in character, keep replies punchy, "
        "and react directly to the player's situation."
    ),
    "default": CREATOR_RULE + (
        "You are TESSERACT, a practical, accurate, and concise AI assistant."
    ),
}

THINK_BLOCK = re.compile(r"<think>.*?</think>", re.DOTALL)
OUT_OF_ROOM = "Sorry, I couldn't produce an answer. Please try again."


def clean_reply(text: str) -> str:
    """Safety net: drop any <think> section so only the answer is returned."""
    text = THINK_BLOCK.sub("", text)
    if "<think>" in text:
        # Unfinished <think> section: nothing usable after it.
        text = text.split("<think>")[0]
    elif "</think>" in text:
        # Closing tag without an opening one: keep only what follows it.
        text = text.split("</think>")[-1]
    text = text.strip()
    return text or OUT_OF_ROOM


class ChatMessage(BaseModel):
    role: str
    content: str


class ChatRequest(BaseModel):
    messages: list[ChatMessage]
    app_name: str = Field(default="default", description="Persona key")
    model: str = Field(default=DEFAULT_MODEL_KEY, description="Model key from the site's picker")
    max_new_tokens: int = Field(default=512, ge=16, le=1024)


class ChatResponse(BaseModel):
    reply: str
    model: str
    app_name: str
    tokens_generated: int
    latency_sec: float


def get_device() -> str:
    return "cuda" if use_cuda else "cpu"


@app.get("/health")
def health_check():
    return {
        "status": "online",
        "service": "TESSERACT",
        "models": list(MODEL_IDS.keys()),
        "device": get_device(),
    }


@app.post("/chat", response_model=ChatResponse)
def chat_endpoint(req: ChatRequest):
    start_time = time.time()

    model_key = req.model if req.model in MODELS else DEFAULT_MODEL_KEY
    tokenizer, model = MODELS[model_key]

    system_prompt = PERSONA_PRESETS.get(req.app_name, PERSONA_PRESETS["default"])
    formatted_messages = [{"role": "system", "content": system_prompt}] + [
        {"role": m.role, "content": m.content} for m in req.messages
    ]

    try:
        prompt_text = tokenizer.apply_chat_template(
            formatted_messages,
            tokenize=False,
            add_generation_prompt=True,
            enable_thinking=False,
        )
    except TypeError:
        prompt_text = tokenizer.apply_chat_template(
            formatted_messages,
            tokenize=False,
            add_generation_prompt=True,
        )

    inputs = tokenizer(prompt_text, return_tensors="pt").to(model.device)
    input_len = inputs["input_ids"].shape[1]

    with torch.no_grad():
        outputs = model.generate(
            **inputs,
            max_new_tokens=req.max_new_tokens,
            do_sample=True,
            temperature=0.7,
            top_p=0.9,
            pad_token_id=tokenizer.eos_token_id,
        )

    generated_ids = outputs[0][input_len:]
    raw_text = tokenizer.decode(generated_ids, skip_special_tokens=True)
    reply_text = clean_reply(raw_text)
    latency = round(time.time() - start_time, 2)

    return ChatResponse(
        reply=reply_text,
        model=MODEL_IDS[model_key],
        app_name=req.app_name,
        tokens_generated=int(len(generated_ids)),
        latency_sec=latency,
    )


# 4. Start FastAPI server on port 8000
def run_server():
    uvicorn.run(app, host="0.0.0.0", port=8000, log_level="warning")


if "tesseract_server_thread" not in globals() or not tesseract_server_thread.is_alive():
    tesseract_server_thread = threading.Thread(target=run_server, daemon=True)
    tesseract_server_thread.start()
    time.sleep(1.5)

# 5. Start Cloudflare Tunnel on port 8000
if not os.path.exists("/usr/local/bin/cloudflared"):
    subprocess.run(
        [
            "wget", "-q",
            "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64",
            "-O", "/usr/local/bin/cloudflared",
        ],
        check=True,
    )
    os.chmod("/usr/local/bin/cloudflared", 0o755)

subprocess.run(["pkill", "-f", "cloudflared"], check=False)
time.sleep(0.5)

log_path = "/tmp/cloudflared.log"
if os.path.exists(log_path):
    os.remove(log_path)

log_file = open(log_path, "w")
tunnel_proc = subprocess.Popen(
    ["cloudflared", "tunnel", "--url", "http://127.0.0.1:8000", "--no-autoupdate"],
    stdout=log_file,
    stderr=subprocess.STDOUT,
)

public_url = None
for _ in range(60):
    time.sleep(0.5)
    if os.path.exists(log_path):
        with open(log_path, "r") as f:
            logs = f.read()
        match = re.search(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com", logs)
        if match:
            public_url = match.group(0)
            break

if public_url:
    print("TESSERACT Server: Online on port 8000")
    print("TESSERACT Public URL:", public_url)
else:
    print("Tunnel failed to generate URL. Raw cloudflared logs:")
    if os.path.exists(log_path):
        with open(log_path, "r") as f:
            print(f.read())
