# TESSERACT

A self-hosted chat interface backed by `HuggingFaceTB/SmolVLM2-2.2B-Instruct` (vision) and a small text model for plain questions, running on a Google Colab GPU behind a Cloudflare tunnel.

## What it is

- **`index.html` / `app.js` / `styles.css`** — a single-page chat UI. No build step, no framework, no bundler.
- **`fonts/`** — self-hosted Figtree, Instrument Serif and JetBrains Mono, so the page needs no font CDN.
- **`vendor/`** — pdf.js and mammoth, used in the browser to read PDF and DOCX attachments. Nothing is uploaded for extraction; only the excerpts are sent.
- **`colab_server.py`** — one file you paste into a Colab cell. Installs what's missing, loads the models, serves FastAPI on port `8000`, and opens a quick tunnel that prints a public URL.
- **`test_server_units.py`** — unit tests for the pure backend helpers.
- **`tesseract_client.py` / `cli_chat.py` / `test_client.py`** — small Python clients for the same API.

## Run it

1. Open Colab, choose a **T4 GPU** runtime, and run `colab_server.py` in one cell.
2. Copy the `https://….trycloudflare.com` URL it prints.
3. Serve this folder (for example `python -m http.server 8080`) and open it, or host the static files anywhere.
4. Paste the URL into **Colab tunnel URL** in the sidebar and press **Connect**.

Re-running the cell is safe: an existing server on the port is reused instead of loading a second copy of the model.

### Optional Colab settings

| Variable | Effect |
| --- | --- |
| `TESSERACT_TOKEN` | Requires `X-TESSERACT-Token` on `/chat`, `/search` and `/stop`. Paste the same value into the sidebar's **Access token** field. |
| `TESSERACT_TEXT_MODEL` | Text model id (default `Qwen/Qwen2.5-3B-Instruct`). Set to `""` to answer text with the vision model only. |
| `TESSERACT_FAKE_MODEL=1` | Skip the GPU and return canned text, for UI testing. |
| `PORT` | Server port, default `8000`. |

## Behaviour

- **Web search is automatic.** Questions that look time-sensitive or factual get a search before the answer; the sources appear as chips under the reply. There is no command to type.
- **Answers stream** and are formatted as prose paragraphs, with lists only where the model actually used them.
- **Attachments stay** on the composer so follow-up questions keep the photo or document in context until you remove it with ×.
- **Photos are downscaled** to 1024px in the browser before upload; PDF, DOCX and text files are read in the browser and only relevant excerpts are sent.
- **Typing `@`** offers Photo and Documents, and `/` offers quick commands such as `/summarize`.
- **Dictation** uses the browser's speech recognition and writes words into the composer as you speak. Chrome and Edge support it; Firefox does not.
- **Appearance**: dark or light from the topbar switch or the collapsible sidebar panel, plus six accent colours (ice, violet, ember, mint, rose, sand), all remembered locally.

## Tests

```bash
python -m unittest test_server_units -v
```

They run without a GPU, torch, or a model, and cover search parsing, the search heuristic, prompt budgeting, image placement and the grounding block.

## History

- Replaced `moondream2` with SmolVLM2-2.2B-Instruct and added a separate text model for non-image turns.
- Added streaming answers, automatic source chips, an optional access token, and prompt budgeting.
- Moved to a softer neutral design with a floating sidebar, suggestion cards and self-hosted fonts; added six accent themes and live dictation.
