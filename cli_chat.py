from tesseract_client import TesseractClient

TESSERACT_URL = "https://reasonably-realtors-layer-allied.trycloudflare.com"

client = TesseractClient(base_url=TESSERACT_URL, app_name="study-assistant")
print("Connected:", client.health())
print("Type 'exit' to quit or 'clear' to reset memory.\n")

history = []

while True:
    user_input = input("You: ").strip()
    if not user_input:
        continue
    if user_input.lower() == "exit":
        break
    if user_input.lower() == "clear":
        history.clear()
        print("[Memory cleared]\n")
        continue

    history.append({"role": "user", "content": user_input})
    res = client.chat(history, thinking=False, max_new_tokens=256)
    reply = res["reply"]
    history.append({"role": "assistant", "content": reply})

    print(f"\nTESSERACT ({res['latency_sec']}s): {reply}\n")