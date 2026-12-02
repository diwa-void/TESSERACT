import json
import urllib.request

DEFAULT_URL = "https://reasonably-realtors-layer-allied.trycloudflare.com"


def main():
    with urllib.request.urlopen(f"{DEFAULT_URL}/health", timeout=15) as resp:
        health = json.loads(resp.read().decode("utf-8"))
    print("HEALTH:", health)

    payload = {
        "app_name": "code-helper",
        "model": "qwen3-1.7b",
        "max_new_tokens": 180,
        "messages": [
            {
                "role": "user",
                "content": "Give a 2-line explanation of why `items=[]` is risky as a default argument in Python.",
            }
        ],
    }

    req = urllib.request.Request(
        f"{DEFAULT_URL}/chat",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )

    with urllib.request.urlopen(req, timeout=120) as resp:
        res = json.loads(resp.read().decode("utf-8"))

    print("\nRESPONSE:", res.get("reply", ""))
    print(
        f"Model: {res.get('model', 'unknown')} | "
        f"Tokens: {res.get('tokens_generated', 0)} | "
        f"Latency: {res.get('latency_sec', '?')}s"
    )


if __name__ == "__main__":
    main()
