import os

from tesseract_client import TesseractClient


def main():
    client = TesseractClient(
        base_url=os.getenv("TESSERACT_URL") or None,
        app_name="study-assistant",
    )
    print("Connected:", client.health())
    print("Type 'exit' to quit or 'clear' to reset conversation history.\n")

    history = []

    while True:
        user_input = input("You: ").strip()
        if not user_input:
            continue
        if user_input.lower() == "exit":
            break
        if user_input.lower() == "clear":
            history.clear()
            print("[History cleared]\n")
            continue

        history.append({"role": "user", "content": user_input})
        res = client.chat(history, model="auto", max_new_tokens=256)
        reply = res.get("reply", "")
        history.append({"role": "assistant", "content": reply})

        print(f"\nTESSERACT ({res.get('latency_sec', '?')}s): {reply}\n")


if __name__ == "__main__":
    main()
