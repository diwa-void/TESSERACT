import os
import re
import subprocess
import sys
import threading
import time

# Remove mismatched torchaudio and install API/model packages without replacing Colab's torch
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

import nest_asyncio
import torch
import uvicorn
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from transformers import AutoModelForCausalLM, AutoTokenizer

nest_asyncio.apply()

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
print("Models ready.")

app = FastAPI(
    title="TESSERACT Core AI Service",
    description="Inference server for TESSERACT web and CLI clients",
    version="0.2.0",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

SYSTEM_PROMPTS = {
    "study-assistant": (
        "You are TESSERACT in Study Mode. Explain concepts clearly in plain language "
        "with short steps or concrete examples."
    ),
    "code-helper": (
        "You are TESSERACT in Code Mode. Point out bugs directly, write clean code, "
        "and keep explanations concise."
    ),
    "game-ai": (
        "You are TESSERACT in Game Mode. Keep replies punchy and stay on topic."
    ),
    "default": (
        "You are TESSERACT, a practical and concise AI assistant."
    ),
}

THINK_BLOCK = re.compile(r"<think>.*?</think>", re.DOTALL)
FALLBACK_REPLY = "Couldn't produce an answer for that prompt. Try rephrasing or shortening it."


def clean_reply(text: str) -> str:
    cleaned = THINK_BLOCK.sub("", text)
    if "<think>" in cleaned:
        cleaned = cleaned.split("<think>")[0]
    elif "</think>" in cleaned:
        cleaned = cleaned.split("</think>")[-1]
    cleaned = cleaned.strip()
    return cleaned or FALLBACK_REPLY


class ChatMessage(BaseModel):
    role: str
    content: str


class ChatRequest(BaseModel):
    messages: list[ChatMessage]
    app_name: str = Field(default="default")
    model: str = Field(default=DEFAULT_MODEL_KEY)
    max_new_tokens: int = Field(default=512, ge=16, le=1024)


class ChatResponse(BaseModel):
    reply: str
    model: str
    app_name: str
    tokens_generated: int
    latency_sec: float


@app.get("/health")
def health_check():
    return {
        "status": "online",
        "service": "TESSERACT",
        "models": list(MODEL_IDS.keys()),
        "device": "cuda" if use_cuda else "cpu",
    }


@app.post("/chat", response_model=ChatResponse)
def chat_endpoint(req: ChatRequest):
    started = time.time()
    model_key = req.model if req.model in MODELS else DEFAULT_MODEL_KEY
    tokenizer, model = MODELS[model_key]

    system_prompt = SYSTEM_PROMPTS.get(req.app_name, SYSTEM_PROMPTS["default"])
    conversation = [{"role": "system", "content": system_prompt}] + [
        {"role": m.role, "content": m.content} for m in req.messages
    ]

    try:
        prompt_text = tokenizer.apply_chat_template(
            conversation,
            tokenize=False,
            add_generation_prompt=True,
            enable_thinking=False,
        )
    except TypeError:
        prompt_text = tokenizer.apply_chat_template(
            conversation,
            tokenize=False,
            add_generation_prompt=True,
        )

    inputs = tokenizer(prompt_text, return_tensors="pt").to(model.device)
    prompt_len = inputs["input_ids"].shape[1]

    with torch.no_grad():
        outputs = model.generate(
            **inputs,
            max_new_tokens=req.max_new_tokens,
            do_sample=True,
            temperature=0.7,
            top_p=0.9,
            pad_token_id=tokenizer.eos_token_id,
        )

    generated_ids = outputs[0][prompt_len:]
    raw_reply = tokenizer.decode(generated_ids, skip_special_tokens=True)
    reply_text = clean_reply(raw_reply)
    latency = round(time.time() - started, 2)

    return ChatResponse(
        reply=reply_text,
        model=MODEL_IDS[model_key],
        app_name=req.app_name,
        tokens_generated=int(len(generated_ids)),
        latency_sec=latency,
    )


def run_server():
    uvicorn.run(app, host="0.0.0.0", port=8000, log_level="warning")


if "tesseract_server_thread" not in globals() or not tesseract_server_thread.is_alive():
    tesseract_server_thread = threading.Thread(target=run_server, daemon=True)
    tesseract_server_thread.start()
    time.sleep(1.5)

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
subprocess.Popen(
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
