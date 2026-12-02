import json
import os
import urllib.request


class TesseractClient:
    def __init__(self, base_url: str | None = None, app_name: str = "default"):
        url = base_url or os.getenv("TESSERACT_URL", "")
        if not url:
            raise ValueError("Provide base_url or set the TESSERACT_URL environment variable.")
        self.base_url = url.rstrip("/")
        self.app_name = app_name
        self.headers = {
            "Content-Type": "application/json",
            "User-Agent": "TESSERACT-Client/0.2",
        }

    def health(self) -> dict:
        req = urllib.request.Request(f"{self.base_url}/health", headers=self.headers, method="GET")
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def chat(
        self,
        messages: list[dict],
        model: str = "qwen3-1.7b",
        max_new_tokens: int = 256,
    ) -> dict:
        payload = {
            "app_name": self.app_name,
            "model": model,
            "max_new_tokens": max_new_tokens,
            "messages": messages,
        }
        req = urllib.request.Request(
            f"{self.base_url}/chat",
            data=json.dumps(payload).encode("utf-8"),
            headers=self.headers,
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=120) as resp:
            return json.loads(resp.read().decode("utf-8"))
