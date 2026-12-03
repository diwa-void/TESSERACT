import base64
import html as html_lib
import io
import json
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.parse
import urllib.request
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


class SearchResult(BaseModel):
    title: str
    url: str
    snippet: str
    domain: str


class SearchResponse(BaseModel):
    query: str
    provider: str
    results: List[SearchResult]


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


SEARCH_UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)
_ANCHOR = re.compile(r"<a\b[^>]*>(.*?)</a>", re.S | re.I)
_HREF = re.compile(r"href=[\"']([^\"']+)[\"']", re.I)
_SNIPPET = re.compile(
    r"<(a|td|div)\b[^>]*class=[\"'][^\"']*(?:result__snippet|result-snippet)[^\"']*[\"'][^>]*>(.*?)</\1>",
    re.S | re.I,
)


def _strip_tags(fragment: str) -> str:
    return html_lib.unescape(re.sub(r"<[^>]+>", "", fragment)).strip()


def _unwrap_ddg_link(href: str) -> str:
    if href.startswith("//"):
        href = "https:" + href
    parsed = urllib.parse.urlparse(href)
    if "duckduckgo.com" in parsed.netloc and parsed.path.startswith("/l/"):
        target = urllib.parse.parse_qs(parsed.query).get("uddg")
        if target:
            return urllib.parse.unquote(target[0])
    return href


def _fetch(url: str, data: Optional[bytes] = None, accept: str = "text/html") -> str:
    request = urllib.request.Request(
        url,
        data=data,
        headers={
            "User-Agent": SEARCH_UA,
            "Accept-Language": "en-US,en;q=0.9",
            "Accept": accept,
            "Referer": "https://duckduckgo.com/",
        },
    )
    with urllib.request.urlopen(request, timeout=12) as response:
        return response.read().decode("utf-8", "replace")


def _parse_anchors(page: str, class_name: str, limit: int) -> List[SearchResult]:
    """Collect result anchors by class name, tolerating any attribute order."""
    snippets = [_strip_tags(m.group(2)) for m in _SNIPPET.finditer(page)]
    pattern = re.compile(r"class=[\"'][^\"']*\b%s\b" % re.escape(class_name), re.I)
    results: List[SearchResult] = []
    for match in _ANCHOR.finditer(page):
        tag, inner = match.group(0), match.group(1)
        if not pattern.search(tag):
            continue
        href = _HREF.search(tag)
        if not href:
            continue
        url = _unwrap_ddg_link(href.group(1))
        if not url.startswith("http"):
            continue
        domain = urllib.parse.urlparse(url).netloc.replace("www.", "")
        index = len(results)
        results.append(
            SearchResult(
                title=(_strip_tags(inner) or domain or url)[:160],
                url=url,
                snippet=(snippets[index] if index < len(snippets) else "")[:500],
                domain=domain,
            )
        )
        if len(results) >= limit:
            break
    return results


def _search_ddg_html(query: str, limit: int) -> List[SearchResult]:
    body = urllib.parse.urlencode({"q": query, "kl": "us-en"}).encode()
    page = _fetch("https://html.duckduckgo.com/html/", data=body)
    return _parse_anchors(page, "result__a", limit)


def _search_ddg_lite(query: str, limit: int) -> List[SearchResult]:
    page = _fetch("https://lite.duckduckgo.com/lite/?" + urllib.parse.urlencode({"q": query}))
    return _parse_anchors(page, "result-link", limit)


def _search_wikipedia(query: str, limit: int) -> List[SearchResult]:
    url = "https://en.wikipedia.org/w/api.php?" + urllib.parse.urlencode(
        {
            "action": "query",
            "list": "search",
            "srsearch": query,
            "srlimit": limit,
            "srprop": "snippet",
            "format": "json",
            "utf8": 1,
        }
    )
    payload = json.loads(_fetch(url, accept="application/json"))
    results: List[SearchResult] = []
    for item in payload.get("query", {}).get("search", []):
        title = str(item.get("title", "")).strip()
        if not title:
            continue
        results.append(
            SearchResult(
                title=title[:160],
                url="https://en.wikipedia.org/wiki/" + urllib.parse.quote(title.replace(" ", "_")),
                snippet=_strip_tags(str(item.get("snippet", "")))[:500],
                domain="en.wikipedia.org",
            )
        )
    return results


SEARCH_PROVIDERS = (
    ("duckduckgo-html", _search_ddg_html),
    ("duckduckgo-lite", _search_ddg_lite),
    ("wikipedia", _search_wikipedia),
)


@app.get("/search", response_model=SearchResponse)
def search(q: str, limit: int = 4):
    """Keyless web search. Tries each provider in turn and reports which one answered."""
    query = (q or "").strip()
    if len(query) < 2:
        raise HTTPException(status_code=400, detail="Search query is too short")
    limit = max(1, min(int(limit), 8))

    failures = []
    for name, provider in SEARCH_PROVIDERS:
        try:
            results = provider(query, limit)
        except Exception as exc:
            failures.append(f"{name}: {type(exc).__name__}")
            continue
        if results:
            return SearchResponse(query=query, provider=name, results=results)
        failures.append(f"{name}: no results")

    raise HTTPException(status_code=502, detail="Search unavailable (" + "; ".join(failures) + ")")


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
