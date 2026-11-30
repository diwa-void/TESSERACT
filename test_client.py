import json
import urllib.request

TESSERACT_URL = "https://reasonably-realtors-layer-allied.trycloudflare.com"

# 1. Check /health
with urllib.request.urlopen(f"{TESSERACT_URL}/health", timeout=15) as resp:
    health = json.loads(resp.read().decode("utf-8"))
print("HEALTH:", health)

# 2. Send a test chat request to /chat
payload = {
    "app_name": "code-helper",
    "thinking": False,
    "max_new_tokens": 180,
    "messages": [
        {
            "role": "user",
            "content": "Give a 2-line explanation of why `items=[]` is risky as a default argument in Python.",
        }
    ],
}

req = urllib.request.Request(
    f"{TESSERACT_URL}/chat",
    data=json.dumps(payload).encode("utf-8"),
    headers={"Content-Type": "application/json"},
    method="POST",
)

with urllib.request.urlopen(req, timeout=120) as resp:
    res = json.loads(resp.read().decode("utf-8"))

print("\nRESPONSE:", res["reply"])
print(
    f"Persona: {res['persona_applied']} | Tokens: {res['tokens_generated']} | Latency: {res['latency_sec']}s"
)